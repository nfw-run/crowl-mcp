import { warn } from "../core/diagnostics.js";
import { raceAbort } from "../core/requestContext.js";
import { DOCUMENT_NAMES, DOCUMENT_SCHEMAS, SCHEMA_VERSION, type DocumentName, type Documents } from "./schemas.js";

/**
 * The content client: fetches a content document by name from the website
 * (`<MCP_CONTENT_BASE_URL>/api/mcp-content/v1/<name>.json`), keeps it in memory
 * with its ETag, and revalidates it with `If-None-Match` once it is stale.
 *
 * - Freshness is the website's `Cache-Control`: `max-age` less the `Age` the answer
 *   already had; `no-cache` and `max-age=0` revalidate every time, `no-store` keeps no copy.
 * - Stale while revalidate: a copy past its `max-age` but inside the website's
 *   `stale-while-revalidate` window is returned at once and refreshed in the
 *   background, through the same one request per document.
 * - A `304`, or a `200` with the ETag already held, keeps the copy (an unread body is cancelled).
 * - One request at a time per document: callers that arrive while it is out wait
 *   for it, so a burst of calls is one fetch (no stampede).
 * - A network error, a timeout, a 5xx or any other failure serves the last good
 *   copy, reports once per outage, and waits `FAILURE_BACKOFF_MS` before asking again
 *   (a website that is down is not asked on every call).
 * - With no copy at all, `get` throws `ContentUnavailable`: the tools turn it
 *   into their "temporarily unavailable" answer. Content is never invented. After
 *   such a failure the document is not asked for again for `NO_COPY_BACKOFF_MS`:
 *   a website that is down is not hit by every call that needs it.
 * - A document whose `schemaVersion` this server does not know, or whose body does
 *   not match its schema, is refused like a failure and never replaces the copy.
 * - Each request has a short timeout, well inside the request's own deadline.
 *
 * Nothing here reports a body, a header or an address: an outage is the document's name and a fixed reason (`ContentOutage`).
 */

/** The prefix of the documents on the website. A breaking change of a shape is a new prefix, never an edit. */
export const CONTENT_PATH = "/api/mcp-content/v1";

export const DEFAULT_BASE_URL = "https://www.nfw.run";

/** How long a copy is fresh when the website sends no `max-age`. */
const DEFAULT_MAX_AGE_SECONDS = 300;

/** After a failed revalidation the copy is served this long before the website is asked again. */
const FAILURE_BACKOFF_MS = 30_000;

/** With no copy to serve, a document that failed is not asked for again for this long. */
const NO_COPY_BACKOFF_MS = 10_000;

/** One request's time limit: a caller is waiting, and far inside the request's own deadline. */
const DEFAULT_TIMEOUT_MS = 4_000;

/** No copy of the document could be had: the website cannot be reached and nothing was held. */
export class ContentUnavailable extends Error {
  constructor(
    readonly document: string,
    reason: string,
  ) {
    super(`content "${document}" is unavailable: ${reason}`);
    this.name = "ContentUnavailable";
  }
}

export type ContentClientOptions = {
  /** The website's origin; `MCP_CONTENT_BASE_URL`, else the production site. */
  baseUrl?: string;
  /** For the tests. */
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Where outages are reported, once each: a PostHog warning by default (`core/diagnostics.ts`). */
  log?: (outage: ContentOutage) => void;
};

/** One outage of one document, as it is reported: a fixed reason, never free text. */
export type ContentOutage = {
  document: DocumentName;
  /** `timeout`, `http_error`, `unknown_schema_version`, `schema_mismatch`, `invalid_json` or `network`. */
  reason: string;
  status?: number;
  /** Whether a last good copy is served meanwhile. */
  stale: boolean;
};

/** A failed revalidation put in the fixed vocabulary of `ContentOutage.reason`. */
function contentReason(err: unknown): { reason: string; status?: number } {
  if (!(err instanceof Error)) return { reason: "network" };
  if (err.name === "TimeoutError" || err.name === "AbortError") return { reason: "timeout" };
  const answered = /^the website answered (\d+)/.exec(err.message);
  if (answered) return { reason: "http_error", status: Number(answered[1]) };
  if (err.message.startsWith("the body is not JSON")) return { reason: "invalid_json" };
  if (err.message.startsWith("unknown schemaVersion")) return { reason: "unknown_schema_version" };
  if (err.message.startsWith("the body does not match the schema")) return { reason: "schema_mismatch" };
  return { reason: "network" };
}

type Held = {
  document: unknown;
  etag: string | null;
  /** Until when the copy is fresh, in epoch milliseconds. */
  freshUntil: number;
  /** The `max-age` the website last gave, in milliseconds, before the `Age` is taken off. */
  maxAgeMs: number;
  /** How long past `freshUntil` the copy may be served while it is refreshed in the background. */
  staleWhileRevalidateMs: number;
};

/** What a response's `Cache-Control` and `Age` say about its freshness, in milliseconds. */
type Freshness = { freshMs: number; maxAgeMs: number; staleWhileRevalidateMs: number; noStore: boolean };

/** The argument of a `Cache-Control` directive (`""` when it has none), or `null` when the header does not carry it. */
function directive(value: string, name: string): string | null {
  for (const part of value.split(",")) {
    const [key, argument] = part.trim().split("=");
    if (key.toLowerCase() === name) return argument?.trim() ?? "";
  }
  return null;
}

function freshnessOf(response: Response, fallback: { maxAgeMs: number; staleWhileRevalidateMs: number }): Freshness {
  const control = response.headers.get("cache-control") ?? "";
  const maxAge = directive(control, "max-age");
  const swr = directive(control, "stale-while-revalidate");
  const noStore = directive(control, "no-store") !== null;
  const noCache = directive(control, "no-cache") !== null;
  const age = Number(response.headers.get("age"));
  const maxAgeMs = maxAge ? Number(maxAge) * 1000 : fallback.maxAgeMs;
  const staleWhileRevalidateMs = swr ? Number(swr) * 1000 : fallback.staleWhileRevalidateMs;
  return {
    maxAgeMs,
    staleWhileRevalidateMs: noStore || noCache ? 0 : staleWhileRevalidateMs,
    noStore,
    // A copy that has already sat in a cache for `age` seconds has that much less life left.
    freshMs: noStore || noCache ? 0 : Math.max(0, maxAgeMs - (Number.isFinite(age) && age > 0 ? age * 1000 : 0)),
  };
}

/** Lets go of a body nobody will read, so the connection is not held for it. */
function discard(response: Response): void {
  response.body?.cancel().catch(() => {});
}

export type ContentClient = {
  /** `signal` ends this caller's wait only: the fetch is shared with other callers and carries on. */
  get<N extends DocumentName>(name: N, signal?: AbortSignal): Promise<Documents[N]>;
  /** Fetches every document once, so the first call does not wait. Never throws: the names that could not be had are returned. */
  warm(): Promise<DocumentName[]>;
};

export function createContentClient(options: ContentClientOptions = {}): ContentClient {
  const baseUrl = (options.baseUrl ?? process.env.MCP_CONTENT_BASE_URL?.trim() ?? "") || DEFAULT_BASE_URL;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const log =
    options.log ??
    ((outage: ContentOutage) =>
      warn(outage.stale ? "content_stale_copy" : "content_unavailable", { document: outage.document, reason: outage.reason, status: outage.status }));

  const held = new Map<DocumentName, Held>();
  const inFlight = new Map<DocumentName, Promise<unknown>>();
  /** Documents whose outage has been logged: cleared by the next success, so each outage is one line. */
  const failing = new Set<DocumentName>();
  /** Documents that failed with no copy to serve, until when they are not asked for again, and why. */
  const noCopyUntil = new Map<DocumentName, { until: number; reason: string }>();

  const urlOf = (name: DocumentName) => `${baseUrl.replace(/\/+$/, "")}${CONTENT_PATH}/${name}.json`;

  /** The document asked for again, or throws why not. Updates `held` on success. */
  async function revalidate(name: DocumentName): Promise<unknown> {
    const copy = held.get(name);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (copy?.etag) headers["If-None-Match"] = copy.etag;
    const response = await doFetch(urlOf(name), { headers, signal: AbortSignal.timeout(timeoutMs) });
    const fallback = { maxAgeMs: copy?.maxAgeMs ?? DEFAULT_MAX_AGE_SECONDS * 1000, staleWhileRevalidateMs: copy?.staleWhileRevalidateMs ?? 0 };

    if (response.status === 304 && copy) {
      const fresh = freshnessOf(response, fallback);
      held.set(name, { ...copy, maxAgeMs: fresh.maxAgeMs, staleWhileRevalidateMs: fresh.staleWhileRevalidateMs, freshUntil: now() + fresh.freshMs });
      return copy.document;
    }
    if (!response.ok) {
      discard(response);
      throw new Error(`the website answered ${response.status}`);
    }

    const etag = response.headers.get("etag");
    const fresh = freshnessOf(response, { maxAgeMs: DEFAULT_MAX_AGE_SECONDS * 1000, staleWhileRevalidateMs: 0 });
    // The same ETag again: nothing changed, so the copy is kept as it is.
    if (copy && etag && etag === copy.etag) {
      discard(response);
      held.set(name, { ...copy, maxAgeMs: fresh.maxAgeMs, staleWhileRevalidateMs: fresh.staleWhileRevalidateMs, freshUntil: now() + fresh.freshMs });
      return copy.document;
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("the body is not JSON");
    }
    const version = (body as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (version !== SCHEMA_VERSION) throw new Error(`unknown schemaVersion ${JSON.stringify(version)} (this server reads ${SCHEMA_VERSION})`);
    const parsed = DOCUMENT_SCHEMAS[name].safeParse(body);
    if (!parsed.success) throw new Error(`the body does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    // `no-store`: the document is used and not kept.
    if (fresh.noStore) held.delete(name);
    else held.set(name, { document: parsed.data, etag, maxAgeMs: fresh.maxAgeMs, staleWhileRevalidateMs: fresh.staleWhileRevalidateMs, freshUntil: now() + fresh.freshMs });
    return parsed.data;
  }

  /** `revalidate`, with the failure policy: the last good copy, or `ContentUnavailable`. */
  async function refresh(name: DocumentName): Promise<unknown> {
    try {
      const document = await revalidate(name);
      failing.delete(name);
      noCopyUntil.delete(name);
      return document;
    } catch (err) {
      const reason = err instanceof Error ? (err.name === "TimeoutError" || err.name === "AbortError" ? "the request timed out" : err.message) : "failed";
      const copy = held.get(name);
      if (!failing.has(name)) {
        failing.add(name);
        log({ document: name, ...contentReason(err), stale: copy !== undefined });
      }
      if (!copy) {
        noCopyUntil.set(name, { until: now() + NO_COPY_BACKOFF_MS, reason });
        throw new ContentUnavailable(name, reason);
      }
      held.set(name, { ...copy, freshUntil: now() + FAILURE_BACKOFF_MS });
      return copy.document;
    }
  }

  /** The one request per document: callers that come while it is out share it. */
  function shared(name: DocumentName): Promise<unknown> {
    let pending = inFlight.get(name);
    if (!pending) {
      pending = refresh(name).finally(() => inFlight.delete(name));
      inFlight.set(name, pending);
    }
    return pending;
  }

  return {
    async get(name, signal) {
      const copy = held.get(name);
      const at = now();
      if (copy && at < copy.freshUntil) return copy.document as never;
      if (copy && at < copy.freshUntil + copy.staleWhileRevalidateMs) {
        // Stale but inside the window: answer now, refresh behind the call.
        shared(name).catch(() => {});
        return copy.document as never;
      }
      if (!copy) {
        const failed = noCopyUntil.get(name);
        if (failed && at < failed.until) throw new ContentUnavailable(name, failed.reason);
      }
      return (await raceAbort(shared(name), signal)) as never;
    },
    async warm() {
      const results = await Promise.allSettled(DOCUMENT_NAMES.map((name) => this.get(name)));
      return DOCUMENT_NAMES.filter((_, i) => results[i].status === "rejected");
    },
  };
}
