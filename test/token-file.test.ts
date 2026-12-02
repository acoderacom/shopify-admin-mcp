import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../src/auth/provider.js";
import {
  ApprovalExpiredError,
  freshTokens,
  readTokenFile,
  withTokenLock,
  writeTokenFile,
  type TokenSet,
} from "../src/auth/token-file.js";
import { GraphQLClient } from "../src/graphql/client.js";
import type { Config } from "../src/utils/cli.js";

const STORE = "mystore.myshopify.com";
const TOKEN_URL = `https://${STORE}/admin/oauth/access_token`;
const EXPECTED = { store: STORE, clientId: "client-id", clientSecret: "shpss_secret" };
const MARGIN = 300_000;

const tokens = (overrides: Partial<TokenSet> = {}): TokenSet => ({
  store: STORE,
  clientId: "client-id",
  accessToken: "shpat_current",
  accessTokenExpiresAt: Date.now() + 3_600_000,
  refreshToken: "shprt_current",
  refreshTokenExpiresAt: Date.now() + 90 * 86_400_000,
  scope: "write_themes",
  ...overrides,
});

const refreshed = (access: string, refresh: string) =>
  Response.json({ access_token: access, scope: "write_themes", expires_in: 3600, refresh_token: refresh, refresh_token_expires_in: 7776000 });

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "shopify-mcp-tokens-"));
  file = path.join(dir, ".shopify-admin-mcp", "token.json");
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("token file", () => {
  it("writes the tokens readable only by the owner, in a private folder, and reads them back", async () => {
    const set = tokens();
    await writeTokenFile(file, set);
    await expect(readTokenFile(file)).resolves.toEqual(set);
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    }
  });

  it("explains a missing or incomplete file", async () => {
    await expect(readTokenFile(file)).rejects.toThrow(ApprovalExpiredError);
    await writeTokenFile(file, tokens());
    await writeFile(file, JSON.stringify({ store: STORE }));
    await expect(readTokenFile(file)).rejects.toThrow("is incomplete");
  });
});

describe("freshTokens", () => {
  it("uses a token that's still good without asking Shopify", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    await writeTokenFile(file, tokens());

    await expect(freshTokens(file, EXPECTED, MARGIN)).resolves.toMatchObject({ accessToken: "shpat_current" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes a token about to expire with the refresh token, and saves the new pair", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => refreshed("shpat_next", "shprt_next"));
    vi.stubGlobal("fetch", fetchMock);
    await writeTokenFile(file, tokens({ accessTokenExpiresAt: Date.now() + 60_000 }));

    await expect(freshTokens(file, EXPECTED, MARGIN)).resolves.toMatchObject({ accessToken: "shpat_next", refreshToken: "shprt_next" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(TOKEN_URL);
    expect(Object.fromEntries(new URLSearchParams(String(init!.body)))).toEqual({
      client_id: "client-id",
      client_secret: "shpss_secret",
      grant_type: "refresh_token",
      refresh_token: "shprt_current",
    });
    // The rotated refresh token is what the next refresh, or the next server, uses
    await expect(readTokenFile(file)).resolves.toMatchObject({ accessToken: "shpat_next", refreshToken: "shprt_next" });
    expect(existsLock()).toBe(false);
  });

  it("refreshes a token Shopify rejected, but uses a newer one another server already saved", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => refreshed("shpat_next", "shprt_next"));
    vi.stubGlobal("fetch", fetchMock);

    await writeTokenFile(file, tokens());
    await expect(freshTokens(file, EXPECTED, MARGIN, "shpat_current")).resolves.toMatchObject({ accessToken: "shpat_next" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Another server refreshed in the meantime: the file holds a token other than the rejected one
    await writeTokenFile(file, tokens({ accessToken: "shpat_other", refreshToken: "shprt_other" }));
    await expect(freshTokens(file, EXPECTED, MARGIN, "shpat_next")).resolves.toMatchObject({ accessToken: "shpat_other" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks to approve again when Shopify refuses the refresh token or it has expired", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_request" }, { status: 401 }));
    await writeTokenFile(file, tokens({ accessTokenExpiresAt: 0 }));
    await expect(freshTokens(file, EXPECTED, MARGIN)).rejects.toThrow(ApprovalExpiredError);
    await expect(freshTokens(file, EXPECTED, MARGIN)).rejects.toThrow("approved in the browser");

    await writeTokenFile(file, tokens({ accessTokenExpiresAt: 0, refreshTokenExpiresAt: Date.now() - 1 }));
    await expect(freshTokens(file, EXPECTED, MARGIN)).rejects.toThrow("The saved approval expired");
  });

  it("retries a refresh that hit a server error with the same refresh token", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("oops", { status: 502 }))
      .mockResolvedValueOnce(refreshed("shpat_next", "shprt_next"));
    vi.stubGlobal("fetch", fetchMock);
    await writeTokenFile(file, tokens({ accessTokenExpiresAt: 0 }));

    await expect(freshTokens(file, EXPECTED, MARGIN)).resolves.toMatchObject({ accessToken: "shpat_next" });
    const bodies = fetchMock.mock.calls.map(([, init]) => new URLSearchParams(String(init!.body)).get("refresh_token"));
    expect(bodies).toEqual(["shprt_current", "shprt_current"]);
  });

  it("refuses a token file for another store or app", async () => {
    await writeTokenFile(file, tokens({ store: "other.myshopify.com" }));
    await expect(freshTokens(file, EXPECTED, MARGIN)).rejects.toThrow("is for other.myshopify.com");
  });

  it("waits for another process's lock, and takes over a stale one", async () => {
    await writeTokenFile(file, tokens());
    const order: string[] = [];
    const first = withTokenLock(file, async () => {
      order.push("first start");
      await new Promise((resolve) => setTimeout(resolve, 300));
      order.push("first end");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await withTokenLock(file, async () => {
      order.push("second");
    });
    await first;
    expect(order).toEqual(["first start", "first end", "second"]);

    // A lock left by a process that died long ago doesn't block
    await writeFile(`${file}.lock`, "123");
    const old = new Date(Date.now() - 120_000);
    await utimes(`${file}.lock`, old, old);
    await expect(withTokenLock(file, async () => "ran")).resolves.toBe("ran");
  });
});

describe("AuthProvider with a token file", () => {
  const config = (): Config => ({
    store: STORE,
    apiVersion: "2026-10",
    readOnly: false,
    allowLiveThemeWrites: false,
    disableThemeWrites: false,
    lockThemes: false,
    disableRawGraphql: false,
    auth: { mode: "refresh-token", clientId: "client-id", clientSecret: "shpss_secret", tokenFile: file },
  });

  it("sends the saved token, and refreshes once when Shopify answers 401", async () => {
    await writeTokenFile(file, tokens());
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url, init) => {
        if (String(url) === TOKEN_URL) return refreshed("shpat_next", "shprt_next");
        const token = new Headers(init!.headers).get("X-Shopify-Access-Token")!;
        sent.push(token);
        return token === "shpat_current"
          ? new Response("Unauthorized", { status: 401 })
          : Response.json({ data: { shop: { name: "My Store" } } });
      })
    );
    const provider = new AuthProvider(config());
    expect(provider.canRefresh).toBe(true);
    const client = new GraphQLClient(provider, config());

    await expect(client.execute("{ shop { name } }")).resolves.toEqual({ data: { shop: { name: "My Store" } } });
    expect(sent).toEqual(["shpat_current", "shpat_next"]);
    await expect(readTokenFile(file)).resolves.toMatchObject({ refreshToken: "shprt_next" });
  });
});

const existsLock = () => existsSync(`${file}.lock`);
