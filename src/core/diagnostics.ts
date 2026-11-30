import type { PostHog } from "posthog-node";

/**
 * How the server tells its owner that something is off, without writing a line
 * to stdout or stderr: in normal operation this process prints nothing. Two
 * channels:
 *
 * - `debug`: for local work only, silent unless `MCP_DEBUG=1`.
 * - `warn`: one `mcp_server_warning` PostHog event with a fixed `code`, through
 *   the same dedicated client as the MCP analytics (`mcp/analytics.ts`). It
 *   carries no personal data and no free text: never a token, a key, a
 *   query string, an address, a tool argument or an error message.
 *
 * The one thing that may be printed is a fatal error that stops the process at
 * start (`main.ts`).
 */

/** Prints to stderr when `MCP_DEBUG=1`, and never otherwise. */
export function debug(...parts: unknown[]): void {
  if (process.env.MCP_DEBUG === "1") console.error("mcp:", ...parts);
}

/**
 * Where warnings go: the PostHog client of `mcp/analytics.ts`, which registers
 * itself here when it is loaded. This file holds no client of its own, so that the
 * content client and the tools can report without loading the SDK.
 */
let provider: () => PostHog | null = () => null;

export function useAnalyticsClient(next: () => PostHog | null): void {
  provider = next;
}

/** Everything the server may report as a warning. A new code is a new line here. */
export const WARNING_CODES = [
  /** The backend token is not set: credentials cannot be checked, audits cannot start. */
  "backend_token_missing",
  /** The backend could not check a credential (down, timed out or an answer that is not its contract). */
  "credential_check_failed",
  /** A content document of the website could not be fetched, and the last good copy is served. */
  "content_stale_copy",
  /** A content document could not be fetched and none is held: the tools that need it answer "temporarily unavailable". */
  "content_unavailable",
  /** At start, some documents could not be loaded (they are fetched on first use). */
  "content_not_loaded_at_start",
  /** The audit check catalog the website publishes differs from the one this server knows. */
  "content_catalog_drift",
  /** The `site` document gives addresses that differ from the ones written in `keysUrl.ts`. */
  "content_address_drift",
  /** The content check at start itself failed. */
  "content_check_failed",
  /** The backend did not store a quote request. */
  "quote_store_failed",
  /** Telegram did not accept the anonymous ping (the lead was stored). */
  "telegram_failed",
  /** A request failed in the HTTP server and was answered with a 500. */
  "request_failed",
  /** The backend could not say which sites opted out: the check failed open (the dashboard enforces the opt out itself). */
  "opt_out_check_failed",
  /** A promise nobody handled was rejected: the process carries on. */
  "unhandled_rejection",
  /** An exception nobody caught: reported, then the process exits and pm2 starts it again. */
  "uncaught_exception",
] as const;

export type WarningCode = (typeof WARNING_CODES)[number];

/** What a warning may say besides its code: all from a fixed vocabulary or a number. */
export type WarningDetail = {
  /** The name of a content document, or a number of documents. */
  document?: string;
  count?: number;
  /** A fixed reason, see `contentReason` in `content/client.ts`. */
  reason?: string;
  status?: number;
};

/** A code is reported at most once every ten minutes, so a long outage is one event, not one per request. */
const REPEAT_AFTER_MS = 10 * 60 * 1000;
const lastSent = new Map<string, number>();

/** Forgets that a warning was sent, so the next one is reported at once (after a recovery). For the tests. */
export function resetWarnings(): void {
  lastSent.clear();
}

/** Reports a warning (see above), and prints its detail when `MCP_DEBUG=1`. Never throws, never waits. */
export function warn(code: WarningCode, detail: WarningDetail = {}, local?: unknown): void {
  debug(code, detail, local ?? "");
  const key = `${code}:${detail.document ?? ""}`;
  const now = Date.now();
  const last = lastSent.get(key);
  if (last !== undefined && now - last < REPEAT_AFTER_MS) return;
  const posthog = provider();
  if (!posthog) return;
  lastSent.set(key, now);
  try {
    posthog.capture({
      distinctId: "mcp-server",
      event: "mcp_server_warning",
      properties: { code, ...detail, $ip: null },
      disableGeoip: true,
      options: { process_person_profile: false },
    });
  } catch {
    // A warning never breaks the call that raised it.
  }
}
