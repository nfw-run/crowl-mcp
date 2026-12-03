import type {
  AuditBusinessClassification,
  AuditSafetyClassification,
  PublicScanBenchmark,
  PublicScanHistoryItem,
  PublicScanLocation,
  PublicScanRanking,
  PublicScanRankingRow,
  PublicScanResult,
  PublicScanScores,
  PublicScanScreenshots,
} from "../core/dashboardApi.js";

/**
 * What `get_audit` adds for an audit of 1 December 2026 or later: the
 * business category, the place, the city benchmark, the local ranking, the
 * earlier audits of the page, the safety tags and an index of the screenshots.
 * Each is `null` on an audit that does not carry it; none can fail the answer.
 * Pure functions of the dashboard's `result`, so the two copies of the server
 * (website and crowl-mcp) answer alike.
 */

/** Rows of a ranking kept: the top of the table, and the audited site with the rows beside it. */
export const RANKING_TOP_ROWS = 5;
export const RANKING_NEIGHBOURS = 2;
/** Earlier audits listed. */
export const EARLIER_AUDITS_CAP = 5;

/** An Overture category id as a readable label: underscores to spaces, first letter up. */
export function humanizeCategory(id: string): string {
  const text = id.replace(/_/g, " ").trim();
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

/** The business category of the audit; `null` when none was had (absent, or `other`). */
export function businessOf(classification: AuditBusinessClassification | null | undefined) {
  if (!classification) return null;
  const id = classification.primary;
  const known = !!id && id !== "other";
  return {
    category: { id: known ? id : null, label: known ? humanizeCategory(id) : null },
    secondary: known ? (classification.secondary ?? []).filter((s) => typeof s === "string") : [],
    source: classification.source,
  };
}

/** The business's place; `null` when none was found. */
export function locationOf(location: PublicScanLocation | null | undefined) {
  if (!location) return null;
  return {
    comune: location.comune,
    provinceCode: location.provinceCode,
    country: location.country,
    division: location.division?.name ?? null,
    precision: location.precision,
    method: location.method,
  };
}

const BENCHMARK_MEANING =
  "Compared with OUR OWN scans of the business websites of this city (the homepages of a sample of businesses from Overture Maps), not with every website and not with every business. percentile is the share of those sites below this one, with ties counting half. cityMedian is the median of those sites. security is the Security score (0 to 100, rules in get_security_score_rules); only the score is public, never what is behind it.";

/** How the site compares with its city's sites; `null` when the backend had too few to compare. */
export function benchmarkOf(benchmark: PublicScanBenchmark | null | undefined) {
  if (!benchmark) return null;
  const area = (id: "performance" | "accessibility" | "bestPractices" | "seo" | "ai" | "security") => {
    const a = benchmark.areas?.[id];
    return a ? { value: a.value, percentile: a.percentile, cityMedian: a.cityMedian } : null;
  };
  return {
    city: benchmark.division?.name ?? null,
    auditedSites: benchmark.auditedSites,
    scannerVersion: benchmark.scannerVersion,
    aiRulesVersion: benchmark.aiRulesVersion,
    areas: {
      performance: area("performance"),
      accessibility: area("accessibility"),
      bestPractices: area("bestPractices"),
      seo: area("seo"),
      ai: area("ai"),
      security: area("security"),
    },
    meaning: BENCHMARK_MEANING,
  };
}

/**
 * The rows of a ranking an assistant gets: the top five, the audited site's
 * row and up to two rows each side of it, in rank order. The backend gives up
 * to 500; a model does not need them. With `truncated`, a row counts as beside
 * the site only when its rank is within two of the site's.
 */
export function windowRows(rows: PublicScanRankingRow[], truncated = false): PublicScanRankingRow[] {
  const self = rows.findIndex((row) => row.self);
  const keep = new Set<number>();
  for (let i = 0; i < Math.min(RANKING_TOP_ROWS, rows.length); i++) keep.add(i);
  if (self >= 0) {
    const selfRank = rows[self]!.rank;
    for (let i = Math.max(0, self - RANKING_NEIGHBOURS); i <= Math.min(rows.length - 1, self + RANKING_NEIGHBOURS); i++) {
      // A scope over 500 businesses is sent as its best 499 and the audited site last: the row before it is its
      // neighbour only when its rank is next to the site's, else it is just the end of the cut.
      if (truncated && Math.abs(rows[i]!.rank - selfRank) > RANKING_NEIGHBOURS) continue;
      keep.add(i);
    }
  }
  return [...keep].sort((a, b) => a - b).map((i) => rows[i]!);
}

type Movement = { rank: number; of: number; sincePrevious: number | null; sinceFirst: number | null };
const movementOf = (scope: Movement) => ({
  rank: scope.rank,
  of: scope.of,
  sincePrevious: scope.sincePrevious ?? null,
  sinceFirst: scope.sinceFirst ?? null,
});

function scopeOf(scope: Movement & { rows?: PublicScanRankingRow[]; truncated?: boolean }) {
  const rows = windowRows(scope.rows ?? [], !!scope.truncated);
  return {
    ...movementOf(scope),
    rows: rows.map((row) => ({ rank: row.rank, self: row.self, total: row.total, scores: row.scores })),
    rowsShown: rows.length,
    truncated: !!scope.truncated,
  };
}

const RANKING_MEANING =
  "Where the site stands among the businesses of its Overture category in each scope. total is the sum of the scores named in formula: performance, accessibility, bestPractices, seo and ai (highest 500), plus security, the Security score 0 to 100, only for audits of scanner 1.3.0 or later (highest 600). Before 1.3.0 a row still shows its security score when it has one (null otherwise) but it is not summed, so never add it to total yourself. rank 1 is the best and ties share a rank; of counts the audited site too. sincePrevious and sinceFirst are the previous (or first) rank minus this one: positive means the site moved up, null means there is no earlier audit to compare. rows is a cut, not the whole table: the top 5, this site (self) and up to two rows each side whose ranks are next to its own (rowsShown of of). When truncated is true the scope has more than 500 businesses and the backend sent only its best 499 plus this site: if this site ranks below them, rows is the top 5 and this site only, and the ranks between are not shown, so never present the top rows as its neighbours. The other businesses are anonymous on purpose (many are sole traders): an assistant must never try to identify them. The pool is our own scans of a sample of business websites.";

/** Where the site stands among the businesses of its category; `null` when it could not be computed. */
export function rankingOf(ranking: PublicScanRanking | null | undefined) {
  if (!ranking) return null;
  return {
    category: { id: ranking.category.id, label: ranking.category.label || humanizeCategory(ranking.category.id) },
    formula: ranking.formula,
    city: ranking.city ? { division: ranking.city.division?.name ?? null, ...scopeOf(ranking.city) } : null,
    nearby: ranking.nearby ? { radiusKm: ranking.nearby.radiusKm, ...scopeOf(ranking.nearby) } : null,
    country: ranking.country ? { country: ranking.country.country, ...movementOf(ranking.country) } : null,
    meaning: RANKING_MEANING,
  };
}

/** The same page's earlier audits, newest first (the history lists them so), at most five, only the ones before this one. */
export function earlierAuditsOf(history: PublicScanHistoryItem[] | null | undefined, requestId: string) {
  const all = history ?? [];
  const at = all.findIndex((item) => item.requestId === requestId);
  const here = at >= 0 ? Date.parse(all[at]!.requestedAt) : NaN;
  // The history is every audit of the page, newest first, this one included: the earlier ones come after it.
  const earlier = at >= 0 ? all.slice(at + 1) : all.filter((item) => !(Date.parse(item.requestedAt) >= here));
  return earlier
    .filter((item) => item.requestId !== requestId)
    .slice(0, EARLIER_AUDITS_CAP)
    .map((item) => ({
      requestId: item.requestId,
      requestedAt: item.requestedAt,
      status: item.status,
      scannerVersion: item.scannerVersion,
      scores: (item.scores ?? null) as PublicScanScores | null,
    }));
}

const SAFETY_MEANING =
  "Tags (adult, gambling, drugs, violence, hate, dating, malware, piracy) a classifier of the page's text gave at a probability of 0.90 or more. An empty list means the page was checked and nothing was found; null means it could not be checked. flagged is true when either page has a tag. get_audit_screenshot withholds a page's images only when flagged is true: a page whose check is null (not checked) or empty has its images served.";

/** The safety tags of the audited pages; `null` on an audit that has none. */
export function safetyOf(classification: AuditSafetyClassification | null | undefined) {
  if (!classification) return null;
  const homepage = classification.homepage ?? null;
  const requestedPage = classification.requestedPage ?? null;
  return { homepage, requestedPage, flagged: flaggedTags(classification).length > 0, meaning: SAFETY_MEANING };
}

/** Every tag of either page, once. */
export function flaggedTags(classification: AuditSafetyClassification | null | undefined): string[] {
  if (!classification) return [];
  return [...new Set([...(classification.homepage ?? []), ...(classification.requestedPage ?? [])])];
}

/** What screenshots an audit has, never the images: `get_audit_screenshot` returns those. */
export function screenshotsIndexOf(screenshots: PublicScanScreenshots | null | undefined, withheld = false) {
  if (!screenshots) return null;
  const frames = screenshots.thumbnails?.length ?? 0;
  const favicon = screenshots.favicon ?? null;
  if (!screenshots.final && !screenshots.fullPage && frames === 0 && !favicon) return null;
  return {
    final: !!screenshots.final,
    fullPage: screenshots.fullPage ? { width: screenshots.fullPage.width ?? null, height: screenshots.fullPage.height ?? null } : null,
    filmstripFrames: frames,
    favicon: favicon ? { format: favicon.format, width: favicon.width ?? null, height: favicon.height ?? null } : null,
    next: withheld
      ? "The page was flagged by the safety check: its images are withheld from assistants."
      : 'Call get_audit_screenshot with this requestId and image "final", "fullPage" (one part at a time, with part), "filmstrip" or "favicon".',
  };
}

/** The new fields of a succeeded audit's answer. */
export function auditExtrasOf(result: PublicScanResult, history: PublicScanHistoryItem[] | null | undefined, requestId: string) {
  const safety = safetyOf(result.nfwClassification);
  return {
    business: businessOf(result.classification),
    location: locationOf(result.location),
    benchmark: benchmarkOf(result.benchmark),
    ranking: rankingOf(result.ranking),
    earlierAudits: earlierAuditsOf(history, requestId),
    safety,
    screenshots: screenshotsIndexOf(result.screenshots, !!safety?.flagged),
  };
}
