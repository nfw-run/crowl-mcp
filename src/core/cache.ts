import { raceAbort } from "./requestContext.js";

/**
 * A small in memory TTL cache for the dashboard reads that are the same for
 * every caller (scan reads, the public audit list). It replaces the website's
 * `memoFetch` and Next data cache (`next: { revalidate }`), which do not exist
 * outside Next. Only successful answers are kept; audits and checks are never
 * cached (they pass no TTL). The body is stored as text and every caller gets a
 * fresh `Response`, because a body can be read once.
 *
 * - Bounded in memory: 50 MB of bodies in all, and a body over 5 MB is passed on
 *   but never kept. The least recently used answer goes first.
 * - One fetch at a time per key: callers that arrive while one is out share it
 *   (a refusal is shared too, and never kept).
 * - Only for answers that are the same for every caller: a call that carries a
 *   caller's identity (`X-NFW-Client-IP`) or any credential but the server's own
 *   backend token is refused, so a per caller answer can never be served to another.
 */

type Entry = {
  status: number;
  statusText: string;
  /** Only the headers a reader of the answer uses. */
  headers: [string, string][];
  text: string;
  bytes: number;
  until: number;
};

/** The whole cache: the least recently used answer goes first. */
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** A bigger body is returned to its caller and never kept. */
export const MAX_BODY_BYTES = 5 * 1024 * 1024;
/** Most answers kept at once. */
const MAX_ENTRIES = 300;

const KEPT_HEADERS = ["content-type", "retry-after"];
const NULL_BODY = new Set([101, 204, 205, 304]);

const entries = new Map<string, Entry>();
const flights = new Map<string, Promise<Entry>>();
let totalBytes = 0;

/** Forgets every kept answer (for the tests). */
export function clearFetchCache(): void {
  entries.clear();
  flights.clear();
  totalBytes = 0;
}

/** How many bytes of bodies are kept (for the tests). */
export const cachedBytes = (): number => totalBytes;

function drop(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  totalBytes -= entry.bytes;
}

function keep(key: string, entry: Entry): void {
  drop(key);
  entries.set(key, entry);
  totalBytes += entry.bytes;
  // Oldest first: a hit re-inserts its entry, so the front of the Map is the least recently used.
  for (const oldest of entries.keys()) {
    if (totalBytes <= MAX_TOTAL_BYTES && entries.size <= MAX_ENTRIES) break;
    drop(oldest);
  }
}

/** Refuses what would share one caller's answer with another. */
function assertShareable(headers: Headers): void {
  if (headers.has("x-nfw-client-ip")) throw new Error("cachedFetch: a call with X-NFW-Client-IP is per caller and cannot be cached");
  const authorization = headers.get("authorization");
  if (authorization !== null) {
    const token = process.env.MCP_SERVER_API_TOKEN;
    if (!token || authorization !== `Bearer ${token}`) throw new Error("cachedFetch: only the server's own backend token may be sent with a cached call");
  }
}

/**
 * `fetch` with a time to live: a successful answer is kept for `ttlSeconds`
 * and served again to the next caller of the same method and URL. Without a
 * TTL it is a plain `fetch`.
 */
export async function cachedFetch(url: string, init: RequestInit = {}, ttlSeconds?: number): Promise<Response> {
  if (!ttlSeconds || ttlSeconds <= 0) return fetch(url, init);
  assertShareable(new Headers(init.headers));
  const key = `${init.method ?? "GET"} ${url}`;

  const hit = entries.get(key);
  if (hit && hit.until > Date.now()) {
    // Most recently used: to the back of the Map.
    entries.delete(key);
    entries.set(key, hit);
    return answerOf(hit);
  }
  drop(key);

  const waiting = flights.get(key);
  if (waiting) {
    try {
      return answerOf(await raceAbort(waiting, init.signal ?? undefined));
    } catch (err) {
      // The fetch we waited on failed, perhaps only because its own caller left: if we are still here, try once ourselves.
      if (init.signal?.aborted) throw err;
      return cachedFetch(url, init, ttlSeconds);
    }
  }

  const flight = load(key, url, init, ttlSeconds);
  flights.set(key, flight);
  // Registered before anyone else waits, so a caller that sees the flight fail finds the key free to try again.
  const done = () => {
    if (flights.get(key) === flight) flights.delete(key);
  };
  flight.then(done, done);
  return answerOf(await flight);
}

/** One real fetch, its body read in full (so no body is left unread), kept when it is a success of a size worth keeping. */
async function load(key: string, url: string, init: RequestInit, ttlSeconds: number): Promise<Entry> {
  const response = await fetch(url, init);
  const text = await response.text();
  const entry: Entry = {
    status: response.status,
    statusText: response.statusText,
    headers: KEPT_HEADERS.flatMap((name) => {
      const value = response.headers.get(name);
      return value === null ? [] : [[name, value] as [string, string]];
    }),
    text,
    bytes: Buffer.byteLength(text),
    until: Date.now() + ttlSeconds * 1000,
  };
  if (response.ok && entry.bytes <= MAX_BODY_BYTES) keep(key, entry);
  return entry;
}

function answerOf(entry: Entry): Response {
  return new Response(NULL_BODY.has(entry.status) ? null : entry.text, { status: entry.status, statusText: entry.statusText, headers: entry.headers });
}
