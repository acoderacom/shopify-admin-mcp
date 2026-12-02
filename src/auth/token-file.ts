import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { sleep } from "../utils/sleep.js";

/**
 * Expiring offline access tokens, which Shopify requires for apps created on or after December 1, 2026
 * (public apps since April 1, 2026). The authorization code grant with expiring=1 returns an access
 * token that lasts an hour and a refresh token that lasts 90 days. Every refresh returns a new pair,
 * and the refresh token presented stops working once the new one is used, so the current pair is kept
 * in a file the server updates, not in .mcp.json.
 */
export interface TokenSet {
  store: string;
  clientId: string;
  accessToken: string;
  /** Epoch milliseconds. */
  accessTokenExpiresAt: number;
  refreshToken: string;
  /** Epoch milliseconds. */
  refreshTokenExpiresAt: number;
  scope: string;
}

/** The token response for an expiring offline token, from the code exchange or a refresh. */
export interface ExpiringTokenResponse {
  access_token: string;
  scope?: string;
  expires_in: number;
  refresh_token: string;
  /** 90 days when issued; assumed when a response leaves it out. */
  refresh_token_expires_in?: number;
}

const REFRESH_TOKEN_LIFETIME_S = 90 * 24 * 60 * 60;

/** The folder setup keeps the token file in, next to .mcp.json. */
export const TOKEN_DIR = ".shopify-admin-mcp";
export const TOKEN_FILE = path.join(TOKEN_DIR, "token.json");

/** The refresh token is no longer accepted, so the app has to be approved in the browser again. */
export class ApprovalExpiredError extends Error {}

const TOKEN_REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_ATTEMPTS = 3;
// A lock older than this was left by a process that died while refreshing
const STALE_LOCK_MS = 60_000;
const LOCK_WAIT_MS = 45_000;

export const RUN_SETUP_AGAIN =
  "Run `npx -y @acodera/shopify-admin-mcp@latest setup` again and choose \"Client ID and secret, approved in the browser\" to approve the app again.";

/** Turns a token response into the set saved in the token file. */
export function tokenSetFrom(store: string, clientId: string, body: ExpiringTokenResponse, now = Date.now()): TokenSet {
  return {
    store,
    clientId,
    accessToken: body.access_token,
    accessTokenExpiresAt: now + body.expires_in * 1000,
    refreshToken: body.refresh_token,
    refreshTokenExpiresAt: now + (body.refresh_token_expires_in ?? REFRESH_TOKEN_LIFETIME_S) * 1000,
    scope: body.scope ?? "",
  };
}

/** Whether a token response carries an expiring token with its refresh token. */
export function isExpiringResponse(body: Partial<ExpiringTokenResponse>): body is ExpiringTokenResponse {
  return (
    typeof body.access_token === "string" &&
    typeof body.refresh_token === "string" &&
    typeof body.expires_in === "number"
  );
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the token file, refusing one that isn't a token set. */
export async function readTokenFile(file: string): Promise<TokenSet> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ApprovalExpiredError(`The token file ${file} doesn't exist. ${RUN_SETUP_AGAIN}`);
    }
    throw err;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`The token file ${file} isn't valid JSON. ${RUN_SETUP_AGAIN}`);
  }
  const strings = ["store", "clientId", "accessToken", "refreshToken"] as const;
  const numbers = ["accessTokenExpiresAt", "refreshTokenExpiresAt"] as const;
  if (
    !isObject(data) ||
    strings.some((key) => typeof data[key] !== "string" || !data[key]) ||
    numbers.some((key) => typeof data[key] !== "number")
  ) {
    throw new Error(`The token file ${file} is incomplete. ${RUN_SETUP_AGAIN}`);
  }
  return { ...(data as unknown as TokenSet), scope: typeof data.scope === "string" ? data.scope : "" };
}

/** Writes the token file atomically, readable only by the owner, in a folder only the owner can open. */
export async function writeTokenFile(file: string, tokens: TokenSet): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/**
 * Runs fn while holding a lock next to the token file, so two servers for the same store (two Claude
 * Code windows, say) don't refresh at once: a refresh retires the refresh token the other one holds.
 */
export async function withTokenLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = await stat(lock).then(
        (info) => Date.now() - info.mtimeMs,
        () => 0
      );
      if (age > STALE_LOCK_MS) {
        await rm(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for another process to refresh the token (${lock})`);
      await sleep(200);
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

/**
 * Exchanges a refresh token for a new access token and refresh token. A timeout, network error or 5xx
 * is retried with the same refresh token, which Shopify answers with the same new pair. A 401 means the
 * refresh token expired or was replaced, so the app has to be approved again.
 */
export async function refreshTokenSet(tokens: TokenSet, clientSecret: string): Promise<TokenSet> {
  let lastError: unknown;
  for (let attempt = 0; attempt < REFRESH_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(1000 * attempt);
    let res: Response;
    try {
      res = await fetch(`https://${tokens.store}/admin/oauth/access_token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          client_id: tokens.clientId,
          client_secret: clientSecret,
          grant_type: "refresh_token",
          refresh_token: tokens.refreshToken,
        }),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = err;
      continue;
    }
    const text = await res.text();
    if (res.status === 429 || res.status >= 500) {
      lastError = new Error(`Shopify returned ${res.status}`);
      continue;
    }
    let body: Partial<ExpiringTokenResponse> & { error?: string; error_description?: string } = {};
    try {
      body = JSON.parse(text);
    } catch {
      // Shopify answers some failures with an HTML page
    }
    if (res.status === 401 || (res.status === 400 && body.error === "invalid_grant")) {
      throw new ApprovalExpiredError(
        `Shopify no longer accepts the saved refresh token (${body.error_description ?? body.error ?? `HTTP ${res.status}`}): it expired after 90 days unused, or the app was approved again elsewhere. ${RUN_SETUP_AGAIN}`
      );
    }
    if (!res.ok || !isExpiringResponse(body)) {
      throw new Error(`Couldn't refresh the access token (${body.error_description ?? body.error ?? `HTTP ${res.status}`})`);
    }
    return tokenSetFrom(tokens.store, tokens.clientId, body);
  }
  throw new Error(`Couldn't reach Shopify to refresh the access token: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

/**
 * Returns a token set whose access token is good for at least `marginMs`, refreshing and saving it
 * when needed. The file is read again under the lock, so a refresh another process just made is used
 * instead of refreshing again. `rejected` is an access token Shopify just refused, which forces a refresh
 * unless the file already holds a newer one.
 */
export async function freshTokens(
  file: string,
  expected: { store: string; clientId: string; clientSecret: string },
  marginMs: number,
  rejected?: string
): Promise<TokenSet> {
  const usable = (tokens: TokenSet) => tokens.accessToken !== rejected && tokens.accessTokenExpiresAt - marginMs > Date.now();
  const check = (tokens: TokenSet) => {
    if (tokens.store !== expected.store || tokens.clientId !== expected.clientId) {
      throw new Error(
        `The token file ${file} is for ${tokens.store} with client ID ${tokens.clientId}, not ${expected.store} with client ID ${expected.clientId}. ${RUN_SETUP_AGAIN}`
      );
    }
    return tokens;
  };

  const current = check(await readTokenFile(file));
  if (usable(current)) return current;
  return withTokenLock(file, async () => {
    const latest = check(await readTokenFile(file));
    if (usable(latest)) return latest;
    if (latest.refreshTokenExpiresAt <= Date.now()) {
      throw new ApprovalExpiredError(`The saved approval expired on ${new Date(latest.refreshTokenExpiresAt).toISOString()}. ${RUN_SETUP_AGAIN}`);
    }
    const next = await refreshTokenSet(latest, expected.clientSecret);
    await writeTokenFile(file, next);
    return next;
  });
}
