import { chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fetchArchive } from "./github.js";
import { createZip } from "./zip.js";

const REPO = "Shopify/horizon";

/** The folder in the project that Horizon is downloaded into. */
export const THEME_DIR = "theme";

/** A Horizon version and the Shopify/horizon commit that holds it. */
export interface HorizonVersion {
  version: string;
  sha: string;
}

export interface DownloadResult {
  dir: string;
  files: number;
}

const STAGING_PREFIX = `.${THEME_DIR}-download-`;
const PREVIOUS_PREFIX = `.${THEME_DIR}-previous-`;

/**
 * Downloads a Horizon version into <dir>/theme, replacing what's there. It unpacks into a
 * temporary folder first, so a failed download leaves an existing theme folder alone, and moves
 * the old folder aside rather than deleting it, so a failed swap (a locked folder on Windows, say)
 * puts it back.
 */
export async function downloadHorizon(dir: string, horizon: HorizonVersion): Promise<DownloadResult> {
  // Folders an interrupted earlier run left behind
  for (const entry of await readdir(dir).catch(() => [])) {
    if (entry.startsWith(STAGING_PREFIX) || entry.startsWith(PREVIOUS_PREFIX)) {
      await rm(path.join(dir, entry), { recursive: true, force: true });
    }
  }

  const files = await fetchArchive(REPO, horizon.sha);
  if (files.length === 0) throw new Error("The download had no files");

  const target = path.join(dir, THEME_DIR);
  const staging = await mkdtemp(path.join(dir, STAGING_PREFIX));
  const previous = path.join(dir, `${PREVIOUS_PREFIX}${process.pid}`);
  let moved = false;
  try {
    // mkdtemp makes a private folder; the theme is an ordinary project folder
    await chmod(staging, 0o755);
    for (const file of files) {
      const destination = path.join(staging, file.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.data);
    }
    try {
      await rename(target, previous);
      moved = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await rename(staging, target);
  } catch (err) {
    if (moved) await rename(previous, target).catch(() => {});
    await rm(staging, { recursive: true, force: true });
    throw err;
  }
  if (moved) await rm(previous, { recursive: true, force: true });
  return { dir: target, files: files.length };
}

/**
 * Saves a Horizon version as <dir>/horizon-<version>.zip with the theme folders at the top level,
 * ready for Online Store → Themes → Add theme → Upload zip file. The Shopify theme store only
 * installs the newest Horizon, so this is how a store gets a specific version.
 */
export async function saveHorizonZip(dir: string, horizon: HorizonVersion): Promise<string> {
  const files = await fetchArchive(REPO, horizon.sha);
  if (!files.some((file) => file.path === "layout/theme.liquid")) {
    throw new Error("The download has no layout/theme.liquid, so it isn't a theme");
  }
  const target = path.join(dir, `horizon-${horizon.version}.zip`);
  const staging = `${target}.part`;
  await writeFile(staging, createZip(files));
  await rename(staging, target);
  return target;
}
