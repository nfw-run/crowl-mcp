// Ported from src/lib/backend.ts of the website: only `backend` is kept; the origin comes from `BACKEND_URL`.
import { BACKEND_ORIGIN } from "./dashboardApi.js";
import { boundedSignal } from "./requestContext.js";

/**
 * The server's way to the backend (the dashboard), which is the only thing that
 * touches a database: the check of a credential and the contact leads. Every
 * call is server to server and carries the backend token (`MCP_SERVER_API_TOKEN`)
 * as a bearer; a client must never hold it.
 *
 * Answers follow one envelope: success `{ ok: true, ... }`, failure a real 4xx
 * or 5xx with `{ ok: false, error }`. This module hands back the status and the
 * parsed body for every HTTP answer, and throws only when there was no answer
 * at all (`BackendUnavailable`: no token, no network, a timeout).
 */

/** How long a call may take at most: it is also cut short by the request's deadline and by the caller leaving (`requestContext.ts`). */
const TIMEOUT_MS = 30_000;

/** No answer: the token is not set, the backend cannot be reached, or it timed out. */
export class BackendUnavailable extends Error {}

/**
 * The origin the `/website/v1` routes live on: the dashboard API URL without
 * its `/state-of-the-web/v1` suffix. It comes from `BACKEND_URL`.
 */
export function backendOrigin(): string {
  return BACKEND_ORIGIN;
}

export type BackendOptions = {
  /** JSON body (sent as is, never pre-stringified by the caller). */
  body?: unknown;
  query?: Record<string, string | number | boolean | null | undefined>;
  headers?: Record<string, string>;
  /** A shorter time limit than the default, for a call whose caller must answer quickly. */
  timeoutMs?: number;
  /** Another reason to stop: the call is cancelled when it aborts, as it is when the request's own signal does. */
  signal?: AbortSignal;
};

export type BackendResponse<T> = {
  status: number;
  ok: boolean;
  /** The parsed JSON body; `{ ok: false, error }` when the answer was not JSON. */
  body: T & { ok?: boolean; error?: string };
  retryAfterSeconds: number | null;
  headers: Headers;
};

function url(path: string, query: BackendOptions["query"]): string {
  const target = new URL(`${backendOrigin()}${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) target.searchParams.set(name, String(value));
  }
  return target.toString();
}

function requestInit(method: string, options: BackendOptions): RequestInit {
  const token = process.env.MCP_SERVER_API_TOKEN;
  if (!token) throw new BackendUnavailable("MCP_SERVER_API_TOKEN is not set");
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...options.headers };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  return { method, headers, body, signal: boundedSignal(options.timeoutMs ?? TIMEOUT_MS, undefined, options.signal) };
}

async function send(method: string, path: string, options: BackendOptions): Promise<Response> {
  const init = requestInit(method, options);
  try {
    return await fetch(url(path, options.query), init);
  } catch (error) {
    throw new BackendUnavailable(error instanceof Error ? error.message : "the backend cannot be reached");
  }
}

function retryAfter(response: Response, body: unknown): number | null {
  const fromBody = (body as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  if (typeof fromBody === "number" && Number.isFinite(fromBody)) return fromBody;
  const header = Number(response.headers.get("retry-after"));
  return Number.isFinite(header) && header > 0 ? header : null;
}

/** One call to the backend. Throws `BackendUnavailable` only when there was no answer. */
export async function backend<T = Record<string, unknown>>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  options: BackendOptions = {},
): Promise<BackendResponse<T>> {
  const response = await send(method, path, options);
  let body: unknown;
  let status = response.status;
  try {
    body = await response.json();
  } catch {
    body = { ok: false, error: `the backend answered ${response.status} with a body that is not JSON` };
    // A page where JSON belongs (a sign-in redirect, a proxy error page) is a
    // failure whatever its status: 200 must not read as an empty success.
    if (response.ok) status = 502;
  }
  return {
    status,
    ok: status >= 200 && status < 300,
    body: body as BackendResponse<T>["body"],
    retryAfterSeconds: retryAfter(response, body),
    headers: response.headers,
  };
}
