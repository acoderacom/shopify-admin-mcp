import type { Config } from "../utils/cli.js";
import { freshTokens } from "./token-file.js";

interface TokenState {
  token: string;
  expiresAt: number;
}

const REFRESH_MARGIN_MS = 300_000;
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

export class AuthProvider {
  private config: Config;
  private tokenState: TokenState | null = null;
  private pendingToken: Promise<string> | null = null;

  constructor(config: Config) {
    this.config = config;
  }

  /** Whether a rejected token can be replaced by requesting a new one. */
  get canRefresh(): boolean {
    return this.config.auth.mode !== "access-token";
  }

  async getAccessToken(): Promise<string> {
    if (this.config.auth.mode === "access-token") {
      return this.config.auth.accessToken;
    }

    if (this.tokenState && Date.now() < this.tokenState.expiresAt - REFRESH_MARGIN_MS) {
      return this.tokenState.token;
    }

    return this.fetchToken();
  }

  async forceRefresh(): Promise<string> {
    if (this.config.auth.mode === "access-token") {
      return this.config.auth.accessToken;
    }
    const rejected = this.tokenState?.token;
    this.tokenState = null;
    return this.fetchToken(rejected);
  }

  // Concurrent callers share a single in-flight token request
  private fetchToken(rejected?: string): Promise<string> {
    this.pendingToken ??= this.requestToken(rejected).finally(() => {
      this.pendingToken = null;
    });
    return this.pendingToken;
  }

  private async requestToken(rejected?: string): Promise<string> {
    const { auth } = this.config;
    if (auth.mode === "access-token") {
      throw new Error("Cannot fetch token in access-token mode");
    }

    // The token file holds the current expiring token; another server may have refreshed it already
    if (auth.mode === "refresh-token") {
      const tokens = await freshTokens(
        auth.tokenFile,
        { store: this.config.store, clientId: auth.clientId, clientSecret: auth.clientSecret },
        REFRESH_MARGIN_MS,
        rejected
      );
      this.tokenState = { token: tokens.accessToken, expiresAt: tokens.accessTokenExpiresAt };
      return tokens.accessToken;
    }

    const { clientId, clientSecret } = auth;

    const res = await fetch(
      `https://${this.config.store}/admin/oauth/access_token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        }),
        signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
      }
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(
        `OAuth token exchange failed (${res.status}): ${text.slice(0, 200)}`
      );
    }

    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };

    this.tokenState = {
      token: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    };

    return this.tokenState.token;
  }
}
