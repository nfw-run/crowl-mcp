import {
  DASHBOARD_API_URL,
  type PublicScanListItem,
  type PublicScanListResponse,
} from "./dashboardApi.js";
import { auditHost, auditSiteKey, optOutKey } from "./auditSlug.js";
import { cachedFetch } from "./cache.js";
import { warn } from "./diagnostics.js";
import { optedOutSites } from "./optOut.js";
import { boundedSignal, timeLeft } from "./requestContext.js";

/**
 * Ported from src/lib/publicScans.ts of the website: the list of public audits
 * (`GET /state-of-the-web/v1/public-scans`, which needs the backend token) and
 * the audits that get a page. The list is kept for the TTL the caller passes
 * (the in memory cache of `cache.ts` stands in for the website's data cache).
 * `auditPages` asks the backend which sites opted out (`optOut.ts`).
 */

/** The API's largest page. */
const PAGE_SIZE = 500;

/** A ceiling on the pages read, so a runaway total cannot stall a call. */
const MAX_PAGES = 20;

/** One page of the list may take this long, and never past the request's deadline. */
const PAGE_TIMEOUT_MS = 10_000;
/** No new page is asked for with less than this left before the deadline. */
const MIN_TIME_FOR_PAGE_MS = 2_000;

let warned = false;

/**
 * Every public scan request, newest first. An empty list, never a throw, when
 * the token is missing or the dashboard is unreachable (what was read before
 * a failure is kept).
 */
export async function fetchPublicScanList(revalidateSeconds?: number): Promise<PublicScanListItem[]> {
  return (await readPublicScanList(revalidateSeconds)).scans;
}

/**
 * The list as `fetchPublicScanList` reads it, and whether it was read to its
 * end: `complete` is `false` when the token is missing, the dashboard refused
 * or could not be reached, or the deadline came first (the list then holds what
 * was read before). The `MAX_PAGES` ceiling counts as complete.
 */
export async function readPublicScanList(revalidateSeconds?: number): Promise<{ scans: PublicScanListItem[]; complete: boolean }> {
  const token = process.env.MCP_SERVER_API_TOKEN;
  if (!token) {
    if (!warned) {
      warn("backend_token_missing");
      warned = true;
    }
    return { scans: [], complete: false };
  }
  const scans: PublicScanListItem[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      if (timeLeft() < MIN_TIME_FOR_PAGE_MS) return { scans, complete: false };
      const response = await cachedFetch(
        `${DASHBOARD_API_URL}/public-scans?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
        { headers: { Authorization: `Bearer ${token}` }, signal: boundedSignal(PAGE_TIMEOUT_MS) },
        revalidateSeconds,
      );
      if (!response.ok) return { scans, complete: false };
      const data = (await response.json()) as PublicScanListResponse;
      if (data === null || typeof data !== "object") return { scans, complete: false };
      scans.push(...(Array.isArray(data.scans) ? data.scans : []));
      if (!data.scans?.length || scans.length >= data.total) break;
    }
  } catch {
    // What was read before the failure still makes pages.
    return { scans, complete: false };
  }
  return { scans, complete: true };
}

/**
 * An audit with a page: it has ended, and it was asked for a homepage.
 * `indexable` marks the latest audit of its site that succeeded, the only one
 * search engines are told to index and the only one in `/sitemap-audits.xml`:
 * the older ones stay reachable, `noindex`, so a site has one page in search
 * rather than one per rescan competing with each other.
 */
export type AuditPageRef = {
  slug: string;
  requestId: string;
  /** The audited host, as the visitor reads it ("www.example.com"). */
  host: string;
  requestedAt: string;
  finishedAt: string | null;
  indexable: boolean;
};

/**
 * The audits that get a page, newest first, one per slug: an audit that has
 * ended (`succeeded`, or `failed` with its reason to show) of a homepage,
 * leaving out every site whose owner opted out (the backend's answer, asked in
 * batches of 100 sites, see `optOut.ts`). `only` is a site key: the list is
 * narrowed to that site before the opt out is asked, so a lookup of one site
 * asks about one site.
 */
export async function auditPages(revalidateSeconds?: number, options: { only?: string } = {}): Promise<AuditPageRef[]> {
  return (await readAuditPages(revalidateSeconds, options)).pages;
}

/** `auditPages`, and whether the list behind them was read to its end (see `readPublicScanList`). */
export async function readAuditPages(
  revalidateSeconds?: number,
  { only }: { only?: string } = {},
): Promise<{ pages: AuditPageRef[]; complete: boolean }> {
  const list = await readPublicScanList(revalidateSeconds);
  const candidates = list.scans.filter(
    // Refused by the content policy: not listed, not in the sitemap, no static page.
    (scan) => (scan.status === "succeeded" || scan.status === "failed") && !scan.hidden && (only === undefined || auditSiteKey(scan.website) === only),
  );
  const optedOut = await optedOutSites(candidates.map((scan) => scan.website));
  const seen = new Set<string>();
  const indexedSites = new Set<string>();
  const pages: AuditPageRef[] = [];
  for (const scan of candidates) {
    // A request of a URL that is not a site's root has no slug, and no page.
    const slug = scan.slug;
    const site = auditSiteKey(scan.website);
    const host = auditHost(scan.website);
    if (!slug || !site || !host || optedOut.get(optOutKey(scan.website) ?? site) === true || seen.has(slug)) continue;
    seen.add(slug);
    // The list is newest first, so the first success of a site is its latest.
    const indexable = scan.status === "succeeded" && !indexedSites.has(site);
    if (indexable) indexedSites.add(site);
    pages.push({
      slug,
      requestId: scan.requestId,
      host,
      requestedAt: scan.requestedAt,
      finishedAt: scan.finishedAt,
      indexable,
    });
  }
  return { pages, complete: list.complete };
}
