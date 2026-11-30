/** Ported from src/lib/auditDown.ts of the website, unchanged. */
/**
 * When "the audit service is down" is the right thing to tell a visitor. One
 * small pure function, shared by the relays, the audit flow, the single check
 * pages and the browser extension, so the rule is the same everywhere and can be
 * unit tested.
 *
 * Down means exactly:
 * - the backend's own `503` with `code: "maintenance"` (the flag is on);
 * - no answer at all: a network error, or the time limit passed;
 * - a gateway answer that is not the backend's: `502`, `503` or `504` whose body
 *   is not the backend's `{ ok: false, error }` JSON (an HTML page from the host
 *   or a proxy).
 *
 * Everything else is the backend answering, and keeps its own message: its JSON
 * refusals of any status (a bad URL, an opted out site, a 429 with its wait, the
 * `queue_full` 503, a 503 with no code from a server missing a secret), a `500`
 * that carries its JSON, and an audit that ran and failed on the target site.
 *
 * Pure: no imports, so the extension may import it.
 */
export type AuditDownInput = {
  /** The HTTP status, `null` when there was no answer. */
  status: number | null;
  /** The parsed body: the object the backend sent, or anything else (a string, `null`) when it was not JSON. */
  json: unknown;
  /** The request got no answer (a network failure). */
  networkError?: boolean;
  /** The request ran out of time. */
  timedOut?: boolean;
};

/** The backend's own error body: `{ ok: false, error: "..." }`. */
export function isBackendJson(json: unknown): json is { ok: false; error: string; code?: string } {
  if (typeof json !== "object" || json === null) return false;
  const body = json as { ok?: unknown; error?: unknown };
  return body.ok === false && typeof body.error === "string";
}

/** The backend's maintenance refusal: `code: "maintenance"` (the site's relay sends `error: "maintenance"` too). */
export function isMaintenanceBody(json: unknown): boolean {
  if (typeof json !== "object" || json === null) return false;
  const body = json as { code?: unknown; error?: unknown };
  return body.code === "maintenance" || body.error === "maintenance";
}

export function isBackendDown(input: AuditDownInput): boolean {
  if (input.networkError || input.timedOut || input.status === null) return true;
  const { status, json } = input;
  if (status === 503 && isMaintenanceBody(json)) return true;
  if ((status === 502 || status === 503 || status === 504) && !isBackendJson(json)) return true;
  return false;
}

/** The expected end the backend gave (`until`, an ISO date), or `null`. */
export function maintenanceUntil(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const until = (json as { until?: unknown }).until;
  return typeof until === "string" && Number.isFinite(Date.parse(until)) ? until : null;
}

/** Consecutive down polls of a waiting audit before the screen says "saved, come back later". */
export const DOWN_POLLS_BEFORE_SCREEN = 3;
