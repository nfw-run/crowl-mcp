import { backend } from "./backend.js";
import { auditSiteKey } from "./auditSlug.js";
import { warn } from "./diagnostics.js";
import { boundedSignal, currentContext, type ToolContext } from "./requestContext.js";

/**
 * Whether the owner of a site asked to stay out of the public audit. The list is
 * the backend's, not ours: `POST /website/v1/opt-outs/check` takes up to 100
 * sites and answers each in input order (`{ ok: true, results: [{ site, optedOut,
 * invalid? }] }`). The site sent is the site key (`auditSiteKey`: the host in
 * lower case, without `www.`); an `invalid` one is never opted out.
 *
 * Each site's answer is remembered for a minute (bounded). When the backend
 * cannot answer, the check fails open and says so once with the warning
 * `opt_out_check_failed`: the dashboard enforces the opt out itself (a 403 on a
 * new audit, no result on a read), so a missed check here never exposes a site.
 * A failed answer is never remembered, so the next call asks again.
 */

/** The backend's most sites in one call. */
export const OPT_OUT_BATCH = 100;

const CACHE_MS = 60_000;
const MAX_CACHED = 2_000;
/** A caller waits on this: far less than the backend's default, and never past the request's deadline. */
const CHECK_TIMEOUT_MS = 4_000;

const known = new Map<string, { optedOut: boolean; until: number }>();

/** Forgets every remembered answer (for the tests). */
export function clearOptOutCache(): void {
  known.clear();
}

/** How many sites' answers are kept (for the tests). */
export const optOutCacheSize = (): number => known.size;

function remember(site: string, optedOut: boolean): void {
  // Re-inserted, so the Map's order stays oldest first.
  known.delete(site);
  known.set(site, { optedOut, until: Date.now() + CACHE_MS });
  if (known.size > MAX_CACHED) {
    const now = Date.now();
    for (const [key, entry] of known) if (entry.until <= now) known.delete(key);
    for (const key of known.keys()) {
      if (known.size <= MAX_CACHED) break;
      known.delete(key);
    }
  }
}

type Answer = { results?: unknown };

/** Asks the backend about up to 100 sites; `false` when it could not answer (nothing is remembered then). */
async function ask(sites: string[], context: ToolContext | undefined): Promise<boolean> {
  try {
    const response = await backend<Answer>("POST", "/website/v1/opt-outs/check", {
      body: { sites },
      timeoutMs: CHECK_TIMEOUT_MS,
      signal: boundedSignal(CHECK_TIMEOUT_MS, context),
    });
    const results = response.body.results;
    if (!response.ok || !Array.isArray(results) || results.length !== sites.length) return false;
    const answers = results.map((row: { optedOut?: unknown; invalid?: unknown } | null) => (typeof row?.optedOut === "boolean" ? row : null));
    if (answers.some((row) => row === null)) return false;
    answers.forEach((row, i) => remember(sites[i], row!.optedOut === true && row!.invalid !== true));
    return true;
  } catch {
    return false;
  }
}

/**
 * The opt out answer of every site behind `websites` (URLs or hosts), by site
 * key. Cached answers are used, the rest are asked in batches of 100, in
 * parallel. A site the backend could not be asked about is `false`.
 */
export async function optedOutSites(websites: readonly string[], context: ToolContext | undefined = currentContext()): Promise<Map<string, boolean>> {
  const keys = [...new Set(websites.map((website) => auditSiteKey(website)).filter((key): key is string => key !== null))];
  const now = Date.now();
  const missing = keys.filter((key) => {
    const hit = known.get(key);
    return !hit || hit.until <= now;
  });
  const batches: string[][] = [];
  for (let i = 0; i < missing.length; i += OPT_OUT_BATCH) batches.push(missing.slice(i, i + OPT_OUT_BATCH));
  const outcomes = await Promise.all(batches.map((batch) => ask(batch, context)));
  if (outcomes.includes(false)) warn("opt_out_check_failed");
  // An answer that could not be renewed has expired: it counts as not opted out (fail open, see above).
  return new Map(
    keys.map((key) => {
      const entry = known.get(key);
      return [key, entry !== undefined && entry.until > now && entry.optedOut] as const;
    }),
  );
}

/** Whether the owner of the site behind `website` asked to stay out of the public audit. A string that is not a site is never opted out. */
export async function isOptedOut(website: string, context: ToolContext | undefined = currentContext()): Promise<boolean> {
  const key = auditSiteKey(website);
  if (key === null) return false;
  return (await optedOutSites([website], context)).get(key) === true;
}
