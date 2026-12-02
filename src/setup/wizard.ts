import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import * as p from "@clack/prompts";
import { TOKEN_DIR, TOKEN_FILE, readTokenFile, refreshTokenSet, type TokenSet } from "../auth/token-file.js";
import { isValidStore, normalizeStore } from "../utils/cli.js";
import {
  CONFIG_FILE,
  type AdvancedAnswers,
  type AuthAnswers,
  type ExistingSetup,
  type SaveResult,
  type SetupAnswers,
} from "./mcp-config.js";
import { THEME_DIR, type DownloadResult, type HorizonVersion } from "./horizon.js";
import type { NodeCheck } from "./node-version.js";
import { REDIRECT_URI, type ApprovalInput, type ApprovalResult } from "./oauth.js";
import {
  TEMPLATE_REPO,
  checkLiveTheme,
  claudeMdKind,
  type ProjectDetails,
  type ProjectDocsInput,
  type ProjectDocsResult,
  type TemplateIndex,
} from "./template.js";
import type { StoreInfo, StoreTheme, VerifyResult } from "./verify.js";

/** "stopped" means setup ended without writing anything, because a theme project couldn't be set up. */
export type SetupOutcome = "saved" | "cancelled" | "stopped" | "failed";

export interface WizardOptions {
  cwd: string;
  existing: ExistingSetup;
  /** The running Node.js version, e.g. v24.15.0. */
  nodeVersion: string;
  adminNode: NodeCheck;
  checkDevMcpNode: () => Promise<NodeCheck>;
  verify: (store: string, auth: AuthAnswers) => Promise<VerifyResult>;
  save: (answers: SetupAnswers) => Promise<SaveResult>;
  /** Reads the template's versions.json. */
  loadTemplateIndex: () => Promise<TemplateIndex>;
  /** Downloads Horizon into the theme folder, replacing what's there. */
  downloadHorizon: (horizon: HorizonVersion) => Promise<DownloadResult>;
  /** Saves an upload-ready zip of a Horizon version in the folder and returns its path. */
  saveHorizonZip: (horizon: HorizonVersion) => Promise<string>;
  writeProjectDocs: (input: ProjectDocsInput) => Promise<ProjectDocsResult>;
  /** Waits for the user to approve the app in the browser and returns its access token; onUrl gets the approval page. */
  approveInBrowser: (input: ApprovalInput, onUrl: (url: string) => void) => Promise<ApprovalResult>;
  openInBrowser: (url: string) => void;
  /** Creates the theme folder for a live-site project, emptying it first when asked. */
  prepareThemeDir: (empty: boolean) => Promise<void>;
  /** Renews an approval's expiring access token with its refresh token; defaults to asking Shopify. */
  renewApproval?: (tokens: TokenSet, clientSecret: string) => Promise<TokenSet>;
  /** Streams the prompts use instead of the terminal, for tests. */
  input?: Readable;
  output?: Writable;
}

// The folder local uploads come from in both modes, as CLAUDE.md describes for theme design
const UPLOADS_FOLDER = "uploads";

const AUTH_LABELS: Record<AuthAnswers["mode"], string> = {
  "access-token": "Access token",
  "client-credentials": "Client ID and secret",
  approved: "Client ID and secret, approved in the browser (expiring token, renewed automatically)",
};
// The client credentials grant only works on stores in the app's own organization; elsewhere the
// user approves the app in the browser and setup saves the expiring token that gives, with what renews it
type AuthChoice = "access-token" | "client-credentials" | "browser" | "keep";
const BROWSER_APPROVAL = "Client ID and secret, approved in the browser";
// An access token this close to expiring is renewed before setup uses it
const RENEW_MARGIN_MS = 5 * 60_000;

class Cancelled extends Error {}
// Ends setup without writing anything, after saying why
class Stopped extends Error {}

type Mode = "connect" | "theme" | "other";

const MODE_LABELS: Record<Mode, string> = {
  connect: "Connect to a store only",
  theme: "Full theme design with Horizon",
  other: "Full theme edit live site",
};

type ProjectAnswer =
  | {
      kind: "horizon";
      /** The live theme's version, which ./theme and THEME.md get too. */
      horizon: HorizonVersion;
      /** Whether the theme folder has files or THEME.md exists, which the project replaces. */
      replace: boolean;
      /** Whether to replace a CLAUDE.md setup didn't write, keeping it as a backup. */
      replaceClaudeMd: boolean;
      storefrontPassword?: string;
    }
  | {
      kind: "other";
      /** An unpublished copy the user made; the live theme can't be picked. */
      theme: StoreTheme;
      /** Whether to empty ./theme and start THEME.md blank again. */
      reset: boolean;
      /** Whether to replace a CLAUDE.md setup didn't write, keeping it as a backup. */
      replaceClaudeMd: boolean;
      storefrontPassword?: string;
    };

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function pathKind(target: string): "folder" | "file" | "missing" {
  try {
    return statSync(target).isDirectory() ? "folder" : "file";
  } catch {
    return "missing";
  }
}

function readText(target: string): string | undefined {
  try {
    return readFileSync(target, "utf8");
  } catch {
    return undefined;
  }
}

function describeTheme(theme: StoreTheme): string {
  const stock = [theme.themeName, theme.version].filter(Boolean).join(" ");
  const role = theme.role === "MAIN" ? "live theme" : theme.role === "DEVELOPMENT" ? "development theme" : "unpublished";
  return `${theme.name}: ${stock ? `${stock}, ` : ""}${role}`;
}

function describeNode(check: NodeCheck, nodeVersion: string): string {
  const shortfall = check.ok ? "" : `, but this is ${nodeVersion}`;
  const note = check.note ? ` (${check.note})` : "";
  return `${check.label} needs Node.js ${check.range}${shortfall}${note}`;
}

function describeAdvanced(advanced: AdvancedAnswers): string {
  const parts: string[] = [];
  if (advanced.readOnly) parts.push("read-only");
  if (advanced.allowLiveThemeWrites) parts.push("live theme writes allowed");
  if (advanced.uploadDir) parts.push(`uploads from ${advanced.uploadDir}`);
  if (advanced.themeDir) parts.push(`theme files from ${advanced.themeDir}`);
  if (advanced.toolsets) parts.push(`toolsets: ${advanced.toolsets.join(", ")}`);
  if (advanced.disableRawGraphql) parts.push("raw GraphQL off");
  return parts.length ? parts.join("; ") : "defaults";
}

/** Asks the setup questions, then saves .mcp.json when confirmed. */
export async function runWizard(options: WizardOptions): Promise<SetupOutcome> {
  const { cwd, existing, nodeVersion, adminNode, verify, save } = options;
  const io = { input: options.input, output: options.output };
  const file = path.join(cwd, CONFIG_FILE);

  // Prompts resolve to a cancel symbol on Ctrl+C or Escape; this ends the wizard instead
  const ask = async <T>(answer: Promise<T>): Promise<Exclude<T, symbol>> => {
    const value = await answer;
    if (p.isCancel(value)) throw new Cancelled();
    return value as Exclude<T, symbol>;
  };

  const askStore = async (current: string) =>
    normalizeStore(
      await ask(
        p.text({
          ...io,
          message: "Store domain",
          placeholder: "mystore.myshopify.com",
          initialValue: current,
          validate: (value) =>
            value?.trim() && isValidStore(normalizeStore(value))
              ? undefined
              : "Use your store's myshopify.com domain, e.g. mystore.myshopify.com",
        })
      )
    );

  // Enter on an empty secret keeps the one already known
  const askSecret = async (label: string, current: string) => {
    const value = await ask(
      p.password({
        ...io,
        message: current ? `${label} (press Enter to keep the current one)` : label,
        validate: (input) => (input?.trim() || current ? undefined : `Enter the ${label.toLowerCase()}`),
      })
    );
    return value.trim() || current;
  };

  // An approval saved by an earlier run, which can be kept for the same store and app
  const savedApproval = existing.authMode === "approved" && existing.tokenFile && existing.clientId && existing.clientSecret
    ? await readTokenFile(existing.tokenFile).catch(() => undefined)
    : undefined;
  const keepable = (store: string) =>
    savedApproval && savedApproval.store === store && savedApproval.clientId === existing.clientId ? savedApproval : undefined;

  const askApproval = async (store: string): Promise<AuthAnswers> => {
    p.note(
      [
        "For an app installed on a store outside the app's organization, where the client ID and secret alone are refused.",
        "1. In the Dev Dashboard, add this redirect URL to the app's version, then release the version:",
        `   ${REDIRECT_URI}`,
        "2. Shopify requires an IP allowlist on apps installed outside their organization. In the Dev Dashboard, open the app → Settings → IP allowlist and add this computer's public IP address (or your internet provider's network, ASN).",
        "3. Setup opens Shopify's approval page; approve the app there.",
        `Shopify gives an access token that expires every hour. The server renews it with the client secret in ${CONFIG_FILE} and a refresh token kept in ./${TOKEN_DIR}/token.json, both readable only by you.`,
      ].join("\n"),
      "Approve in the browser",
      io
    );
    const clientId = (
      await ask(
        p.text({
          ...io,
          message: "Client ID",
          initialValue: existing.clientId ?? "",
          validate: (value) => (value?.trim() ? undefined : "Enter the client ID"),
        })
      )
    ).trim();
    const clientSecret = await askSecret("Client secret", existing.clientSecret ?? "");
    const scopes = (
      await ask(
        p.text({
          ...io,
          message: "Access scopes to request, comma-separated (press Enter for the scopes on the app's version)",
          placeholder: "read_themes,write_themes,read_products",
        })
      )
    ) ?? "";
    for (;;) {
      if (!(await ask(p.confirm({ ...io, message: "Redirect URL added and the version released? Open the approval page", initialValue: true })))) {
        throw new Cancelled();
      }
      try {
        const result = await options.approveInBrowser({ store, clientId, clientSecret, scopes: scopes.trim() }, (url) => {
          p.log.info(`Opening Shopify's approval page. If it doesn't open, go to:\n${url}`, io);
          options.openInBrowser(url);
          p.log.message("Waiting for the approval (up to 5 minutes)...", io);
        });
        p.log.success(`Approved. Scopes granted: ${result.scope || "none listed"}`, io);
        if (result.tokens) {
          return { mode: "approved", clientId, clientSecret, tokens: result.tokens, tokenFile: path.join(cwd, TOKEN_FILE) };
        }
        // Only an app created before December 1, 2026 can still get a token that never expires
        p.log.warn("Shopify gave a token that never expires instead of an expiring one, so it's saved as an access token.", io);
        return { mode: "access-token", accessToken: result.accessToken };
      } catch (err) {
        p.log.error(`Couldn't get the approval: ${errorMessage(err)}`, io);
      }
    }
  };

  const askAuth = async (store: string, current: AuthAnswers | undefined): Promise<AuthAnswers> => {
    const saved = keepable(store);
    const previous = current?.mode ?? existing.authMode ?? "access-token";
    const choice = await ask(
      p.select<AuthChoice>({
        ...io,
        message: "How does the app authenticate?",
        initialValue: previous === "approved" ? (saved && !current ? "keep" : "browser") : previous,
        options: [
          ...(saved ? [{ value: "keep" as const, label: `${BROWSER_APPROVAL}: keep the approval saved here` }] : []),
          { value: "access-token", label: AUTH_LABELS["access-token"] },
          { value: "client-credentials", label: AUTH_LABELS["client-credentials"] },
          { value: "browser", label: saved ? `${BROWSER_APPROVAL}: approve again` : BROWSER_APPROVAL },
        ],
      })
    );
    if (choice === "keep") {
      return { mode: "approved", clientId: existing.clientId!, clientSecret: existing.clientSecret!, tokens: saved!, tokenFile: existing.tokenFile! };
    }
    if (choice === "browser") return askApproval(store);
    const mode = choice;
    if (mode === "access-token") {
      const known = current?.mode === "access-token" ? current.accessToken : (existing.accessToken ?? "");
      return { mode, accessToken: await askSecret("Admin API access token", known) };
    }
    const clientId = await ask(
      p.text({
        ...io,
        message: "Client ID",
        initialValue: current?.mode === "client-credentials" ? current.clientId : (existing.clientId ?? ""),
        validate: (value) => (value?.trim() ? undefined : "Enter the client ID"),
      })
    );
    const known = current?.mode === "client-credentials" ? current.clientSecret : (existing.clientSecret ?? "");
    return { mode, clientId: clientId.trim(), clientSecret: await askSecret("Client secret", known) };
  };

  // An approval's access token lasts an hour, so one about to expire is renewed before a check.
  // The renewed pair replaces the old one in the answers, and is what gets saved.
  const renew = options.renewApproval ?? refreshTokenSet;
  const checkStore = async (store: string, auth: AuthAnswers): Promise<{ result: VerifyResult; auth: AuthAnswers }> => {
    if (auth.mode === "approved" && auth.tokens.accessTokenExpiresAt - RENEW_MARGIN_MS < Date.now()) {
      try {
        auth = { ...auth, tokens: await renew(auth.tokens, auth.clientSecret) };
      } catch (err) {
        return { result: { ok: false, message: errorMessage(err) }, auth };
      }
    }
    return { result: await verify(store, auth), auth };
  };

  // Theme design: the theme from Shopify, and CLAUDE.md, THEME.md and customizations.md from the
  // template. Its versions.json is read first, so a problem shows before any store questions.
  const checkTemplate = async (): Promise<TemplateIndex> => {
    const themeDir = path.join(cwd, THEME_DIR);
    if (pathKind(themeDir) === "file") {
      p.log.warn(`${themeDir} is a file, so setup can't put the Horizon theme there. Move it, then run setup again.`, io);
      throw new Stopped();
    }
    const reading = p.spinner(io);
    reading.start("Checking the template on GitHub");
    let index: TemplateIndex;
    try {
      index = await options.loadTemplateIndex();
    } catch (err) {
      reading.error(`Couldn't read the template's versions from ${TEMPLATE_REPO}: ${errorMessage(err)}. Run setup again to retry.`);
      throw new Stopped();
    }
    const count = index.supported.length;
    reading.stop(`Found ${count} supported Horizon ${count === 1 ? "version" : "versions"} in ${TEMPLATE_REPO}`);
    return index;
  };

  // The first question of a Horizon project: which supported version it uses. The live theme must then be
  // that version. A folder set up before starts on its own version; otherwise the template's current one.
  const askHorizonVersion = async (index: TemplateIndex): Promise<HorizonVersion> => {
    const previous = claudeMd && /technical spec of stock Horizon (\d+\.\d+\.\d+)/.exec(claudeMd)?.[1];
    const initial = index.supported.find(({ version }) => version === previous) ?? index.current;
    const version = await ask(
      p.select<string>({
        ...io,
        message: "Which Horizon version will this project use?",
        initialValue: initial.version,
        options: index.supported.map(({ version }) => ({
          value: version,
          label: version === index.current.version ? `Horizon ${version} (recommended)` : `Horizon ${version}`,
        })),
      })
    );
    return index.supported.find((horizon) => horizon.version === version)!;
  };

  // The Shopify theme store only installs the newest Horizon, so a store gets a specific version by uploading it
  const saveZip = async (horizon: HorizonVersion): Promise<boolean> => {
    const saving = p.spinner(io);
    saving.start(`Saving horizon-${horizon.version}.zip, Horizon ${horizon.version} from GitHub, for you to upload`);
    try {
      saving.stop(`Saved ${await options.saveHorizonZip(horizon)}`);
      return true;
    } catch (err) {
      saving.error(`Couldn't save the zip: ${errorMessage(err)}`);
      return false;
    }
  };

  // After the credentials check. The live theme must be a supported Horizon version.
  const themeDir = path.join(cwd, THEME_DIR);
  const themeDirHasFiles = () => pathKind(themeDir) === "folder" && readdirSync(themeDir).length > 0;
  const claudeMd = readText(path.join(cwd, "CLAUDE.md"));
  const themeMd = readText(path.join(cwd, "THEME.md"));

  // A CLAUDE.md setup didn't write (from /init, or by hand) would otherwise stay as it is, without the
  // project's rules. Replacing it keeps the old one as a backup; keeping it means Claude lacks the rules.
  const askForeignClaudeMd = async (project: string): Promise<boolean> => {
    if (claudeMd === undefined || claudeMdKind(claudeMd) !== undefined) return false;
    const replace = await ask(
      p.confirm({
        ...io,
        message: `CLAUDE.md wasn't written by setup. Replace it with the ${project}'s CLAUDE.md? Yours is kept as CLAUDE.md.bak.`,
        initialValue: true,
      })
    );
    if (!replace) p.log.warn("Keeping your CLAUDE.md, so Claude won't get the project's rules. Merge them in from the template by hand.", io);
    return replace;
  };

  const askPassword = async (info: StoreInfo | undefined) => {
    if (info?.passwordProtected === false) return undefined;
    const entered = await ask(
      p.password({
        ...io,
        message: info?.passwordProtected
          ? "The storefront has a password. What is it? It goes in CLAUDE.md (press Enter to skip)"
          : "Storefront password, if it has one, for CLAUDE.md (press Enter to skip)",
      })
    );
    return (entered ?? "").trim() || undefined;
  };

  // The live theme must be the chosen version. When it isn't, setup saves an upload-ready zip of that
  // version and waits while the user switches the store, then checks again, so the answers given so far
  // are kept. Returns the store details from the last check along with the project.
  const askHorizonProject = async (
    store: string,
    auth: AuthAnswers,
    first: StoreInfo | undefined,
    index: TemplateIndex,
    chosen: HorizonVersion
  ): Promise<{ project: ProjectAnswer; info: StoreInfo | undefined; auth: AuthAnswers }> => {
    let info = first;
    const zips = new Set<string>();
    let horizon: HorizonVersion;
    let name: string;
    // Only the first check stops setup when the live theme can't be read; while waiting, a miss is retried
    let rechecked = false;
    for (;;) {
      const live = info?.liveTheme;
      const check = checkLiveTheme(
        live,
        info ? (info.liveThemeError ?? "no reason given") : "the credentials check didn't pass",
        { current: chosen, supported: [chosen] }
      );
      name = live ? ` "${live.name}"` : "";
      if (check.status === "match") {
        horizon = check.horizon;
        break;
      }
      const target = check.current;
      const zip = `horizon-${target.version}.zip`;

      // A live theme that can't be read at first means missing access, which switching themes can't fix.
      // A Horizon theme whose version can't be read is switched like any other mismatch.
      if (check.status === "unknown" && !live && !rechecked) {
        p.log.warn(
          `Couldn't read the live theme (${check.reason}), so setup can't check it's a Horizon version the template supports. The app needs the read_themes scope; then run setup again.`,
          io
        );
        throw new Stopped();
      }
      if (check.status === "unknown" && !live) {
        p.log.warn(`Couldn't read the live theme this time (${check.reason}). Check again in a moment.`, io);
      } else {
        // A live theme on another supported version can be kept by choosing that version instead
        const other =
          check.status === "older" || check.status === "newer"
            ? index.supported.some(({ version }) => version === check.version)
              ? `, or cancel and run setup again choosing Horizon ${check.version}`
              : check.status === "newer"
                ? `, or cancel and run setup again once the template supports ${check.version}`
                : ""
            : "";
      p.log.warn(
          check.status === "not-horizon"
            ? `The live theme${name} isn't Horizon. Switch the store to Horizon ${target.version}.`
            : check.status === "unknown"
              ? `The live theme${name} is Horizon, but its version couldn't be read. Switch the store to Horizon ${target.version}.`
              : `The live theme${name} is Horizon ${check.version}, ${check.status} than Horizon ${target.version}, the version you chose. Switch the store to Horizon ${target.version}${other}.`,
          io
        );
        if (!zips.has(target.version) && (await saveZip(target))) zips.add(target.version);
        p.log.info(
          `The Shopify theme store only installs the newest Horizon. To put Horizon ${target.version} on the store, upload ${zip} in the Shopify admin (Online Store → Themes → Add theme → Upload zip file) and publish it. Setup waits here and keeps your answers.`,
          io
        );
      }

      for (;;) {
        const next = await ask(
          p.select({
            ...io,
            message: "What next?",
            options: [
              { value: "check", label: `Check the live theme again (once Horizon ${target.version} is published)` },
              ...(zips.has(target.version) ? [] : [{ value: "zip", label: `Try saving ${zip} again` }]),
              { value: "cancel", label: "Cancel" },
            ],
          })
        );
        if (next === "cancel") throw new Cancelled();
        if (next === "zip") {
          if (await saveZip(target)) zips.add(target.version);
          continue;
        }
        const checking = p.spinner(io);
        checking.start(`Checking the live theme on ${store}`);
        const checked = await checkStore(store, auth);
        auth = checked.auth;
        const result = checked.result;
        if (result.ok) {
          checking.stop(`Checked the live theme on ${store}`);
          info = result;
          rechecked = true;
          break;
        }
        checking.error(`Couldn't connect: ${result.message}`);
      }
    }
    p.log.success(`The live theme${name} is Horizon ${horizon.version}, the version you chose.`, io);
    for (const saved of zips) p.log.info(`You can delete horizon-${saved}.zip now; setup doesn't need it.`, io);

    const current = [
      themeDirHasFiles() ? `the files in ./${THEME_DIR}` : "",
      themeMd !== undefined ? "THEME.md" : "",
    ].filter(Boolean);
    const replace = current.length > 0;
    // CLAUDE.md written for a live site is replaced along with them
    if (claudeMd !== undefined && claudeMdKind(claudeMd) === "other") current.push("CLAUDE.md");
    if (
      current.length > 0 &&
      !(await ask(
        p.confirm({
          ...io,
          message: `Replace ${current.join(" and ")} with Horizon ${horizon.version}? Changes made there will be lost.`,
          initialValue: false,
        })
      ))
    ) {
      throw new Cancelled();
    }
    const replaceClaudeMd = await askForeignClaudeMd("Horizon project");

    return {
      project: { kind: "horizon", horizon, replace, replaceClaudeMd, storefrontPassword: await askPassword(info) },
      info,
      auth,
    };
  };

  // After the credentials check. The user picks one of the store's unpublished themes (never the live one),
  // downloads it into ./theme by hand, and asks Claude to write THEME.md from it when they want.
  const askOtherProject = async (info: StoreInfo | undefined): Promise<ProjectAnswer> => {
    if (pathKind(themeDir) === "file") {
      p.log.warn(`${themeDir} is a file, so setup can't make the theme folder there. Move it, then run setup again.`, io);
      throw new Stopped();
    }
    const themes = info?.themes ?? [];
    if (themes.length === 0) {
      const reason = info ? (info.themesError ?? "the store has none Claude can edit") : "the credentials check didn't pass";
      p.log.warn(`Couldn't list the store's themes (${reason}). The app needs the read_themes scope; then run setup again.`, io);
      throw new Stopped();
    }

    let reset = false;
    if (claudeMd !== undefined && claudeMdKind(claudeMd) === "horizon") {
      // Switching a Horizon project over: its CLAUDE.md, THEME.md and theme files describe Horizon
      const switching = await ask(
        p.confirm({
          ...io,
          message: `This folder is set up for Horizon. Switch it to editing a live site? CLAUDE.md is replaced, THEME.md starts blank and ./${THEME_DIR} is emptied; changes made there will be lost.`,
          initialValue: false,
        })
      );
      if (!switching) throw new Cancelled();
      reset = true;
    } else if (themeDirHasFiles() || themeMd?.trim()) {
      // Running setup again keeps the theme files and the THEME.md Claude wrote, unless asked
      reset = await ask(
        p.confirm({
          ...io,
          message: `Start over? ./${THEME_DIR} is emptied and THEME.md starts blank, for you to download the theme again and Claude to write THEME.md again. Changes made there will be lost.`,
          initialValue: false,
        })
      );
    }
    // Claude only ever edits a copy, which the user duplicates from the live theme and publishes themselves
    const copies = themes.filter((theme) => theme.role !== "MAIN");
    if (copies.length === 0) {
      p.log.warn(
        "The store has no unpublished theme for Claude to edit. Duplicate the live theme in the Shopify admin (Online Store → Themes → ⋯ → Duplicate), give the copy a name, then run setup again.",
        io
      );
      throw new Stopped();
    }
    // Running setup again keeps the theme CLAUDE.md names, unless it has since been published
    const previousId = claudeMd && /^- Theme to edit: .*ID (gid:\/\/shopify\/OnlineStoreTheme\/\d+)/m.exec(claudeMd)?.[1];
    const previous = themes.find((theme) => theme.id === previousId);
    if (previous?.role === "MAIN") {
      p.log.warn(`"${previous.name}", the theme CLAUDE.md names, is now the live theme, so pick a copy to edit.`, io);
    }
    const id = await ask(
      p.select<string>({
        ...io,
        message: "Which theme will Claude edit?",
        initialValue: previous?.role !== "MAIN" && previous ? previous.id : copies[0]!.id,
        // The live theme is listed but can't be picked; two copies can share a name and version, so those also show their ID
        options: themes.map((theme) => {
          const label = describeTheme(theme);
          const twin = themes.some((other) => other !== theme && describeTheme(other) === label);
          return theme.role === "MAIN"
            ? { value: theme.id, label: `${label}, can't be edited here`, disabled: true }
            : { value: theme.id, label: twin ? `${label}, ID ${theme.id.split("/").pop()}` : label };
        }),
      })
    );
    const theme = themes.find((candidate) => candidate.id === id)!;
    const replaceClaudeMd = await askForeignClaudeMd("live-site project");
    return { kind: "other", theme, reset, replaceClaudeMd, storefrontPassword: await askPassword(info) };
  };

  try {
    p.intro("Shopify Admin MCP setup", io);
    p.log.info(
      `${existing.hasFile ? "Updating" : "Creating"} ${file}${existing.hasServer ? "; current values are filled in" : ""}`,
      io
    );

    const checking = p.spinner(io);
    checking.start("Checking Node.js requirements");
    const devMcpNode = await options.checkDevMcpNode();
    checking.stop(`Node.js ${nodeVersion}`);
    for (const check of [adminNode, devMcpNode]) {
      (check.ok ? p.log.success : p.log.warn)(describeNode(check, nodeVersion), io);
    }

    // A folder that already has a theme was most likely set up for theme development, and its CLAUDE.md says which kind
    const themeProject = pathKind(themeDir) === "folder" || themeMd !== undefined;
    const initialMode: Mode =
      claudeMd !== undefined && claudeMdKind(claudeMd) === "other" ? "other" : themeProject ? "theme" : "connect";
    const mode = await ask(
      p.select<Mode>({
        ...io,
        message: "What do you want to set up?",
        initialValue: initialMode,
        options: (["connect", "theme", "other"] as const).map((value) => ({ value, label: MODE_LABELS[value] })),
      })
    );
    const index = mode === "theme" ? await checkTemplate() : undefined;
    const chosen = index ? await askHorizonVersion(index) : undefined;

    let store = await askStore(existing.store ?? "");
    let auth = await askAuth(store, undefined);

    let info: StoreInfo | undefined;
    for (;;) {
      const verifying = p.spinner(io);
      verifying.start(`Checking the credentials with ${store}`);
      const checked = await checkStore(store, auth);
      auth = checked.auth;
      const check = checked.result;
      if (check.ok) {
        verifying.stop(`Connected to ${check.shopName}`);
        info = check;
        break;
      }
      verifying.error(`Couldn't connect: ${check.message}`);
      const next = await ask(
        p.select({
          ...io,
          message: "What next?",
          options: [
            { value: "retry", label: "Re-enter the store and credentials" },
            // Theme development needs the live theme, so it can't go on without the store
            ...(mode === "connect" ? [{ value: "continue", label: "Continue anyway" }] : []),
            { value: "cancel", label: "Cancel" },
          ],
        })
      );
      if (next === "continue") break;
      if (next === "cancel") throw new Cancelled();
      store = await askStore(store);
      auth = await askAuth(store, auth);
    }

    // A Horizon project may check the store again while waiting for the live theme, so its details replace info
    const horizonProject = mode === "theme" ? await askHorizonProject(store, auth, info, index!, chosen!) : undefined;
    if (horizonProject) ({ info, auth } = horizonProject);
    const project = horizonProject?.project ?? (mode === "other" ? await askOtherProject(info) : undefined);

    let includeDevMcp: boolean;
    let advanced: AdvancedAnswers | undefined;
    if (project) {
      // The settings CLAUDE.md describes; a live-site project edits a copy, so the live theme stays out of reach
      const liveWrites = project.kind === "horizon";
      includeDevMcp = true;
      advanced = {
        readOnly: false,
        allowLiveThemeWrites: liveWrites,
        uploadDir: path.join(cwd, UPLOADS_FOLDER),
        themeDir: path.join(cwd, THEME_DIR),
        toolsets: undefined,
        disableRawGraphql: false,
      };
      p.log.info(
        liveWrites
          ? `CLAUDE.md has Claude edit the live theme from ./${THEME_DIR}, upload files from ./${UPLOADS_FOLDER} and check code with the Shopify Dev MCP, so those are switched on.`
          : `CLAUDE.md has Claude edit "${project.kind === "other" ? project.theme.name : ""}" from ./${THEME_DIR}, upload files from ./${UPLOADS_FOLDER} and check code with the Shopify Dev MCP, so those are switched on. Live theme writes stay off and themes are locked, so Claude can't change the live theme or create, duplicate, rename, delete or publish themes.`,
        io
      );
      if (!devMcpNode.ok) {
        p.log.warn(`The Shopify Dev MCP won't start on ${nodeVersion} until you upgrade Node.js.`, io);
      }
    } else {
      // Product images and other local files can only be uploaded from a folder set in the file
      if (!existing.advanced.uploadDir) {
        advanced = { ...existing.advanced, allowLiveThemeWrites: false, uploadDir: path.join(cwd, UPLOADS_FOLDER) };
        p.log.info(
          `Local files to upload to the store, such as product images, go in ./${UPLOADS_FOLDER}, so uploads from it are switched on.`,
          io
        );
      }
      if (!devMcpNode.ok) {
        p.log.warn(`The Shopify Dev MCP won't start on ${nodeVersion} until you upgrade Node.js.`, io);
      }
      includeDevMcp = await ask(
        p.confirm({
          ...io,
          message: "Also add the Shopify Dev MCP server? (Shopify docs search and GraphQL validation)",
          // An entry that's already there stays the default; the editor may run servers with another Node.js
          initialValue: existing.hasDevMcp || (!existing.hasFile && devMcpNode.ok),
        })
      );
    }

    const devMcpChange = includeDevMcp
      ? existing.hasDevMcp ? "kept" : "added"
      : existing.hasDevMcp ? "removed" : "not included";
    p.note(
      [
        `Mode: ${MODE_LABELS[mode]}`,
        `File: ${file} (${existing.hasFile ? "update" : "new"})`,
        `Server: ${existing.serverName}`,
        `Store: ${store}`,
        `Authentication: ${AUTH_LABELS[auth.mode]}`,
        `Shopify Dev MCP: ${devMcpChange}`,
        `Theme edits: ${mode === "connect" ? "off" : mode === "other" ? "files of the chosen copy only; themes locked" : "on, including the live theme"}`,
        // Connecting to a store only keeps other settings already in the file, minus live theme writes
        `Settings: ${describeAdvanced(advanced ?? { ...existing.advanced, allowLiveThemeWrites: false })}`,
        ...(project?.kind === "horizon"
          ? [
              `Horizon project: Horizon ${project.horizon.version} in ./${THEME_DIR}, with its THEME.md${project.replace ? ", replacing current files" : ""}`,
            ]
          : []),
        ...(project?.kind === "other"
          ? [
              `Theme to edit: ${describeTheme(project.theme)}, ${project.theme.id}`,
              `Theme project: ./${THEME_DIR} for the theme you download, and THEME.md for Claude to write from it${project.reset ? `; ./${THEME_DIR} is emptied and THEME.md starts blank` : ""}`,
            ]
          : []),
      ].join("\n"),
      "Summary",
      io
    );
    p.log.message(
      auth.mode === "approved"
        ? `The client secret is saved in ${CONFIG_FILE} and the expiring token with its refresh token in ./${TOKEN_DIR}/token.json, in plain text and readable only by you. Both are added to .gitignore when this folder is a git repo.`
        : `The ${auth.mode === "access-token" ? "token" : "client secret"} is saved in plain text, readable only by you, and ${CONFIG_FILE} is added to .gitignore when this folder is a git repo.`,
      io
    );
    if (!(await ask(p.confirm({ ...io, message: `Save ${CONFIG_FILE}?`, initialValue: true })))) {
      throw new Cancelled();
    }

    // The theme comes first, so a failed download leaves .mcp.json and the docs as they were
    if (project?.kind === "horizon") {
      const version = project.horizon.version;
      const downloading = p.spinner(io);
      downloading.start(`Copying stock Horizon ${version} from GitHub into ./${THEME_DIR}, Claude's local copy (the store isn't changed)`);
      try {
        const download = await options.downloadHorizon(project.horizon);
        downloading.stop(`Copied stock Horizon ${version} into ${download.dir} (${download.files} files)`);
      } catch (err) {
        downloading.error(`Couldn't download Horizon: ${errorMessage(err)}`);
        p.cancel(`Setup stopped. ${CONFIG_FILE} and the project docs weren't changed. Run setup again to retry.`, io);
        return "failed";
      }
    }

    const saving = p.spinner(io);
    saving.start(`Saving ${CONFIG_FILE}`);
    let result: SaveResult;
    try {
      result = await save({ store, auth, includeDevMcp, advanced, disableThemeWrites: mode === "connect", lockThemes: mode === "other" });
    } catch (err) {
      saving.error(`Couldn't save ${CONFIG_FILE}: ${errorMessage(err)}`);
      return "failed";
    }
    saving.stop(result.tokenFile ? `Saved ${result.path} and ${result.tokenFile}` : `Saved ${result.path}`);

    const secrets = result.tokenFile ? `${CONFIG_FILE} and ${TOKEN_DIR}/` : CONFIG_FILE;
    if (result.createdUploadDir) p.log.info(`Created the upload folder ${result.createdUploadDir}`, io);
    if (result.gitignore === "added") p.log.info(`Added ${secrets} to .gitignore, so the credentials stay out of git.`, io);
    if (result.gitignore === "already-ignored") p.log.info(`${secrets} ${result.tokenFile ? "are" : "is"} already ignored by git.`, io);
    if (result.gitignore === "git-unavailable") {
      p.log.warn(`Couldn't run git to check .gitignore. Make sure ${secrets} ${result.tokenFile ? "aren't" : "isn't"} committed.`, io);
    }
    if (result.tracked) {
      p.log.warn(
        `${secrets} ${result.tokenFile ? "are" : "is"} already committed. Run \`git rm -r --cached ${result.tokenFile ? `${CONFIG_FILE} ${TOKEN_DIR}` : CONFIG_FILE}\` and commit, so the credentials aren't pushed.`,
        io
      );
    }

    let complete = true;
    if (project?.kind === "other") {
      try {
        await options.prepareThemeDir(project.reset);
        p.log.info(`${project.reset ? "Emptied" : "Ready:"} ./${THEME_DIR}, for the theme you download`, io);
      } catch (err) {
        complete = false;
        p.log.error(`Couldn't make ./${THEME_DIR}: ${errorMessage(err)}`, io);
      }
    }
    if (project) {
      const horizon = project.kind === "horizon";
      const live = info?.liveTheme;
      const details: ProjectDetails = {
        store,
        horizonVersion: horizon ? project.horizon.version : undefined,
        // A live-site project's CLAUDE.md always says "live store"
        devStore: horizon ? info?.devStore : undefined,
        // Another theme's live theme line is left for the user to fill in by hand
        liveTheme: horizon && live?.themeName === "Horizon" ? { id: live.id, version: live.version } : undefined,
        passwordProtected: info?.passwordProtected,
        storefrontPassword: project.storefrontPassword,
        editTheme: horizon
          ? undefined
          : {
              id: project.theme.id,
              name: project.theme.name,
              stock: [project.theme.themeName, project.theme.version].filter(Boolean).join(" ") || undefined,
            },
      };
      const writing = p.spinner(io);
      writing.start("Writing CLAUDE.md, THEME.md and customizations.md");
      try {
        const docs = await options.writeProjectDocs({
          kind: project.kind,
          replaceThemeMd: horizon ? project.replace : project.reset,
          replaceClaudeMd: project.replaceClaudeMd,
          details,
        });
        const list = docs.files.map((doc) => `${doc.name} ${doc.action}`).join(", ");
        writing.stop(horizon ? `Project docs for Horizon ${project.horizon.version}: ${list}` : `Project docs for the live site: ${list}`);
        if (docs.claudeMdBackup) p.log.info(`Your previous CLAUDE.md is in ${docs.claudeMdBackup}.`, io);
        if (docs.placeholdersLeft) {
          p.log.warn("CLAUDE.md still has [agent: …] placeholders. Ask Claude to fill them in.", io);
        }
      } catch (err) {
        complete = false;
        writing.error(`Couldn't write the project docs: ${errorMessage(err)}`);
      }
      if (!complete) p.log.warn(`${CONFIG_FILE} is saved. Run setup again to finish the theme project.`, io);
      if (!horizon && complete) {
        const name = project.theme.name;
        const download = themeDirHasFiles()
          ? `1. ./${THEME_DIR} already has files. If they aren't "${name}", empty it and copy that theme's files in again.`
          : `1. Copy the files of "${name}" into ./${THEME_DIR}: Shopify admin → Online Store → Themes → ⋯ on that theme → Download theme file (Shopify emails a link), then unzip it there.`;
        p.note(
          [
            download,
            "2. When you want Claude to learn the theme, ask it to: it writes THEME.md from ./theme. Until then THEME.md stays blank.",
          ].join("\n"),
          "Next, by hand",
          io
        );
      }
    }
    p.outro("Restart Claude Code in this folder (or run /mcp) to connect.", io);
    return complete ? "saved" : "failed";
  } catch (err) {
    if (err instanceof Stopped) {
      p.cancel(`Setup stopped. ${CONFIG_FILE} wasn't changed.`, io);
      return "stopped";
    }
    if (!(err instanceof Cancelled)) throw err;
    p.cancel(`Cancelled. ${CONFIG_FILE} wasn't changed.`, io);
    return "cancelled";
  }
}
