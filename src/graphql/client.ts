import type { AuthProvider } from "../auth/provider.js";
import type { Config } from "../utils/cli.js";
import { sleep } from "../utils/sleep.js";

export interface GraphQLResponse {
  data?: Record<string, unknown>;
  errors?: Array<{
    message: string;
    locations?: Array<{ line: number; column: number }>;
    path?: string[];
    extensions?: Record<string, unknown>;
  }>;
  extensions?: Record<string, unknown>;
}

interface QueryCost {
  requestedQueryCost?: number;
  throttleStatus?: { currentlyAvailable: number; restoreRate: number };
}

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_THROTTLE_RETRIES = 3;
// A 429 asking for a longer wait than this is reported rather than waited out
const MAX_RETRY_AFTER_MS = 60_000;

function isThrottled(res: GraphQLResponse): boolean {
  return res.errors?.some((e) => e.extensions?.code === "THROTTLED") ?? false;
}

// Wait until the leaky bucket has restored enough points for the request
function throttleDelayMs(res: GraphQLResponse, attempt: number): number {
  const cost = res.extensions?.cost as QueryCost | undefined;
  const status = cost?.throttleStatus;
  if (cost?.requestedQueryCost && status?.restoreRate) {
    const deficit = cost.requestedQueryCost - status.currentlyAvailable;
    return Math.max(1000, Math.ceil((deficit / status.restoreRate) * 1000));
  }
  return 1000 * (attempt + 1);
}

// Retry-After is seconds (Shopify sends e.g. "2.0") or an HTTP date
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after")?.trim();
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, Math.ceil(ms)) : null;
}

// A 403 for the whole request is usually the app's IP allowlist or a retired kind of token, not a missing scope
export function forbiddenHint(text: string): string {
  if (/non-expiring access tokens are no longer accepted/i.test(text)) {
    return " Shopify no longer accepts this app's non-expiring token. Run `npx -y @acodera/shopify-admin-mcp@latest setup` again and approve the app in the browser to get an expiring one.";
  }
  if (/blocks all admin api requests/i.test(text)) {
    return " The app's IP allowlist in the Dev Dashboard blocks every Admin API request. Allow this computer's public IP address instead.";
  }
  return " If the app has an IP allowlist (Dev Dashboard → the app → Settings → IP allowlist), add this computer's public IP address or your internet provider's network (ASN); otherwise check the app's access scopes.";
}

export class GraphQLClient {
  private auth: AuthProvider;
  private endpoint: string;
  private apiVersion: string;
  private versionMismatchReported = false;

  constructor(auth: AuthProvider, config: Config) {
    this.auth = auth;
    this.apiVersion = config.apiVersion;
    this.endpoint = `https://${config.store}/admin/api/${config.apiVersion}/graphql.json`;
  }

  async execute(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<GraphQLResponse> {
    const body = JSON.stringify(
      variables ? { query, variables } : { query }
    );

    // Throttled requests are rejected before execution, so retrying them is safe even for mutations
    for (let attempt = 0; ; attempt++) {
      let res = await this.post(body, await this.auth.getAccessToken());

      if (res.status === 401 && this.auth.canRefresh) {
        // Release the rejected response's connection before retrying
        await res.body?.cancel();
        res = await this.post(body, await this.auth.forceRefresh());
      }

      this.checkServedVersion(res);

      if (res.status === 429 && attempt < MAX_THROTTLE_RETRIES) {
        const delay = retryAfterMs(res) ?? 1000 * (attempt + 1);
        if (delay <= MAX_RETRY_AFTER_MS) {
          await res.body?.cancel();
          await sleep(delay);
          continue;
        }
      }

      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `Shopify API request failed (${res.status}): ${text.slice(0, 500)}${res.status === 403 ? forbiddenHint(text) : ""}`
        );
      }

      const json = (await res.json()) as GraphQLResponse;

      if (isThrottled(json) && attempt < MAX_THROTTLE_RETRIES) {
        await sleep(throttleDelayMs(json, attempt));
        continue;
      }

      return json;
    }
  }

  private post(body: string, token: string): Promise<Response> {
    return fetch(this.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Shopify-Access-Token": token,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  // Shopify silently serves the oldest supported version when the requested one is retired
  private checkServedVersion(res: Response) {
    const served = res.headers.get("x-shopify-api-version");
    if (served && served !== this.apiVersion && !this.versionMismatchReported) {
      this.versionMismatchReported = true;
      console.error(
        `Warning: requested API version ${this.apiVersion} but Shopify served ${served}. The requested version is unsupported or not yet released.`
      );
    }
  }
}
