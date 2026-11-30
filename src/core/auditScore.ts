/** Ported from src/lib/auditScore.ts of the website; only the import path of the types changed. */
import type {
  AiCheckKey,
  AiCrawlabilityScoreResult,
  ArdIssue,
  PercentileMetric,
  Percentiles,
  PublicScanPage,
  PublicScanResult,
} from "./dashboardApi.js";

/**
 * One website's audit (`GET /v1/public-scans/{id}`), turned into the figures
 * a division scan's report carries per site, so the two can be compared on
 * the same terms. The rules follow the dashboard's report
 * (the dashboard's own computation): the main page is the one
 * closest to the homepage, and Lighthouse figures are the main page's. The AI
 * score is the dashboard's own (`result.aiScore`): the website never computes
 * it.
 */

export type { AiCheckKey };

/** A page the report counts as analyzed: a 2xx answer that is not a soft 404. */
export const isAnalyzed = (page: PublicScanPage) =>
  page.httpStatus !== null &&
  page.httpStatus >= 200 &&
  page.httpStatus < 300 &&
  page.isSoft404 !== true;

/**
 * The main page: the one closest to the homepage (`depthFromHome` 0, when the
 * crawler tagged it), else the first page fetched. `null` with no page at all.
 */
export function mainPageOf(result: PublicScanResult): PublicScanPage | null {
  let best: PublicScanPage | null = null;
  for (const page of result.pages) {
    if (best === null) {
      best = page;
      continue;
    }
    const depth = page.depthFromHome ?? Infinity;
    const bestDepth = best.depthFromHome ?? Infinity;
    if (depth < bestDepth) best = page;
  }
  return best;
}

/**
 * The result cut down to its homepage (`mainPageOf`). A `public` scan audits
 * that one page already; an older `quick` one crawled the whole site, and the
 * report shows only the homepage of it too, so every audit reads the same.
 */
export function homepageResult(result: PublicScanResult): PublicScanResult {
  const home = mainPageOf(result);
  return { ...result, totalPages: home ? 1 : 0, pages: home ? [home] : [] };
}

/**
 * Which of an audit's two AI Crawlability Scores to read: `legacyScore`, stored when the
 * scan ended with the rules live then, or `currentScore`, with today's rules.
 */
export type AiCrawlabilityScoreKind = "legacyScore" | "currentScore";

/** The audit's AI Crawlability Score with one ruleset, or `null` on an answer without one. */
export const aiCrawlabilityScoreOf = (result: PublicScanResult, kind: AiCrawlabilityScoreKind): AiCrawlabilityScoreResult | null =>
  result.aiScore?.[kind] ?? null;

/** Whether the audit's two AI Crawlability Scores were computed with different rules. */
export const aiRulesDiffer = (result: PublicScanResult): boolean =>
  !!result.aiScore && result.aiScore.legacyScore.rulesVersion !== result.aiScore.currentScore.rulesVersion;

/** The site's value of every metric a scan report has percentiles for. */
export type SiteMetrics = Record<PercentileMetric, number | null>;

/**
 * The audit's figures, its AI Crawlability Score with the rules `kind` names: the report's
 * headline shows the score of its own day, comparisons and the timeline
 * today's, so two audits always meet on the same rules.
 */
export function siteMetricsOf(result: PublicScanResult, kind: AiCrawlabilityScoreKind = "legacyScore"): SiteMetrics {
  const lh = mainPageOf(result)?.lighthouse ?? null;
  return {
    aiScore: aiCrawlabilityScoreOf(result, kind)?.score ?? null,
    performance: lh?.performanceScore ?? null,
    accessibility: lh?.accessibilityScore ?? null,
    bestPractices: lh?.bpScore ?? null,
    seo: lh?.seoScore ?? null,
    fcpMs: lh?.fcpMs ?? null,
    lcpMs: lh?.lcpMs ?? null,
    ttfbMs: lh?.ttfbMs ?? null,
    speedIndexMs: lh?.speedIndexMs ?? null,
    tbtMs: lh?.tbtMs ?? null,
    cls: lh?.cls ?? null,
    totalJsBytes: lh?.totalJsBytes ?? null,
  };
}

/** Scores are better high; times, layout shift and JavaScript weight are better low. */
export const HIGHER_IS_BETTER: Record<PercentileMetric, boolean> = {
  aiScore: true,
  performance: true,
  accessibility: true,
  bestPractices: true,
  seo: true,
  fcpMs: false,
  lcpMs: false,
  ttfbMs: false,
  speedIndexMs: false,
  tbtMs: false,
  cls: false,
  totalJsBytes: false,
};

const QUANTILES = [
  [10, "p10"],
  [25, "p25"],
  [50, "p50"],
  [75, "p75"],
  [90, "p90"],
] as const;

/**
 * The share of the compared sites this site does better than, 0 to 100, or
 * `null` when there is no distribution to place it in.
 *
 * The distribution is known only at five points, so the site's position is
 * read off the line through them. Where several points share a value (half
 * the sites with a layout shift of exactly 0), a site on that value sits in
 * the middle of the tie rather than at either end of it. Below the 10th or
 * above the 90th percentile it is placed at 5 or 95: all we know is that it
 * is past the last point.
 */
export function betterThan(
  value: number | null,
  dist: Percentiles | null | undefined,
  higherIsBetter: boolean,
): number | null {
  if (value === null || !dist || dist.sites === 0) return null;
  const points = QUANTILES.flatMap(([q, key]) => {
    const v = dist[key];
    return v === null ? [] : [[q, v] as const];
  });
  if (points.length === 0) return null;

  const first = points[0];
  const last = points[points.length - 1];
  let position: number;
  if (value < first[1]) position = 5;
  else if (value > last[1]) position = 95;
  else {
    // The first and the last position where the line reaches `value`.
    let low = value === first[1] ? 0 : first[0];
    let high = value === last[1] ? 100 : last[0];
    let lowFound = value === first[1];
    for (let i = 0; i < points.length - 1; i++) {
      const [q0, v0] = points[i];
      const [q1, v1] = points[i + 1];
      if (value < v0 || value > v1) continue;
      const at = v1 === v0 ? null : q0 + ((value - v0) / (v1 - v0)) * (q1 - q0);
      if (!lowFound) {
        low = at ?? q0;
        lowFound = true;
      }
      if (value !== last[1]) high = at ?? q1;
    }
    position = (low + high) / 2;
  }
  const better = higherIsBetter ? position : 100 - position;
  return Math.round(better);
}

export type Verdict = "ahead" | "par" | "behind";

/**
 * Where the site stands overall: the median of its `betterThan` shares. Ahead
 * from 60, behind up to 40, on par between. `null` with nothing to compare.
 */
export function verdictOf(shares: (number | null)[]): Verdict | null {
  const known = shares.filter((s): s is number => s !== null).sort((a, b) => a - b);
  if (known.length === 0) return null;
  const mid = Math.floor(known.length / 2);
  const median = known.length % 2 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
  return median >= 60 ? "ahead" : median <= 40 ? "behind" : "par";
}

/* ---------- the checklist ---------- */

export type CheckStatus = "ok" | "warn" | "bad" | "info";

export type SiteCheckKey =
  | "https"
  | "httpRedirect"
  | "wwwConsistent"
  | "robotsTxt"
  | "robotsAllowsAi"
  | "sitemap"
  | "llmsTxt"
  | "ardManifest"
  | "searchConsole"
  | "blacklist"
  | "title"
  | "metaDescription"
  | "canonical"
  | "jsonLd"
  | "ogTags"
  | "headings"
  | "brokenPages"
  | "soft404"
  | "serverRendered";

/**
 * One line of the report's checklist. Page level checks count the analyzed
 * pages that fail them (`failing` of `total`); site level checks are one yes
 * or no. `null` values mean the audit could not tell, and the check is left
 * out of the list.
 */
export type SiteCheck = {
  key: SiteCheckKey;
  group: "domain" | "pages";
  status: CheckStatus;
  failing?: number;
  total?: number;
  /** The first error of the ARD conformance test, for an ARD manifest found but invalid. */
  issue?: ArdIssue;
};

const yesNo = (key: SiteCheckKey, value: boolean | null | undefined, whenNo: CheckStatus = "bad"): SiteCheck[] =>
  value === null || value === undefined ? [] : [{ key, group: "domain", status: value ? "ok" : whenNo }];

/** A share of pages failing a check: none is fine, under a quarter a warning, more an error. */
const pageStatus = (failing: number, total: number): CheckStatus =>
  failing === 0 ? "ok" : failing / total <= 0.25 ? "warn" : "bad";

function pageCheck(
  key: SiteCheckKey,
  pages: PublicScanPage[],
  passes: (page: PublicScanPage) => boolean | null,
): SiteCheck[] {
  const judged = pages.filter((page) => passes(page) !== null);
  if (judged.length === 0) return [];
  const failing = judged.filter((page) => passes(page) === false).length;
  return [{ key, group: "pages", status: pageStatus(failing, judged.length), failing, total: judged.length }];
}

/** The ARD manifest row: a warning when missing or invalid, with the test's first error when it was found. */
function ardCheck(ard: NonNullable<PublicScanResult["header"]>["ard"], valid: boolean | null | undefined): SiteCheck[] {
  const rows = yesNo("ardManifest", valid, "warn");
  const issue = ard && ard.found && !ard.valid ? ard.errors[0] : undefined;
  return issue ? rows.map((row) => ({ ...row, issue })) : rows;
}

export function siteChecksOf(result: PublicScanResult): SiteCheck[] {
  const h = result.header;
  const analyzed = result.pages.filter(isAnalyzed);
  const withStatus = result.pages.filter((page) => page.httpStatus !== null);
  const redirect = h?.httpToHttpsStatus;
  const known = analyzed.filter((p) => p.renderingStrategy && p.renderingStrategy !== "unknown");

  const broken = withStatus.filter((page) => (page.httpStatus ?? 0) >= 400).length;
  const soft = result.pages.filter((page) => page.isSoft404 === true).length;
  const csr = known.filter((page) => page.renderingStrategy === "CSR").length;

  return [
    ...yesNo("https", h?.httpsEnabled),
    ...(redirect === null || redirect === undefined
      ? []
      : [
          {
            key: "httpRedirect" as const,
            group: "domain" as const,
            status: (redirect === 301 || redirect === 308 ? "ok" : redirect >= 300 && redirect < 400 ? "warn" : "bad") as CheckStatus,
          },
        ]),
    ...yesNo("wwwConsistent", h?.wwwRedirectConsistent, "warn"),
    ...yesNo("robotsTxt", h?.hasRobotsTxt),
    // Only beside a robots.txt that exists: without one, the row above says it.
    ...yesNo("robotsAllowsAi", h?.hasRobotsTxt ? h.robotsAllowsAi : null),
    ...yesNo("sitemap", h?.hasSitemapXml),
    ...yesNo("llmsTxt", h?.hasLlmsTxt, "warn"),
    ...ardCheck(h?.ard ?? null, h?.hasArdManifest),
    ...yesNo("searchConsole", result.completion?.googleSearchConsoleVerified, "info"),
    ...(h?.ipSharedWithSpam === null || h?.ipSharedWithSpam === undefined
      ? []
      : [{ key: "blacklist" as const, group: "domain" as const, status: (h.ipSharedWithSpam ? "bad" : "ok") as CheckStatus }]),
    ...pageCheck("title", analyzed, (p) => (p.title ?? "").trim() !== ""),
    ...pageCheck("metaDescription", analyzed, (p) => p.hasMetaDescription),
    ...pageCheck("canonical", analyzed, (p) => p.hasCanonical),
    ...pageCheck("jsonLd", analyzed, (p) => p.hasJsonLd),
    ...pageCheck("ogTags", analyzed, (p) => p.hasOgTags),
    ...pageCheck("headings", analyzed, (p) => p.hasHeadings),
    ...(withStatus.length
      ? [{ key: "brokenPages" as const, group: "pages" as const, status: pageStatus(broken, withStatus.length), failing: broken, total: withStatus.length }]
      : []),
    ...(result.pages.length
      ? [{ key: "soft404" as const, group: "pages" as const, status: pageStatus(soft, result.pages.length), failing: soft, total: result.pages.length }]
      : []),
    ...(known.length
      ? [{ key: "serverRendered" as const, group: "pages" as const, status: pageStatus(csr, known.length), failing: csr, total: known.length }]
      : []),
  ];
}

/* ---------- the Lighthouse scores, as fixes ---------- */

/** The four Lighthouse category scores the report can turn into a fix. */
export type ScoreKey = "performance" | "accessibility" | "bestPractices" | "seo";

/** A score below Lighthouse's "good" band. */
export type ScoreFinding = { key: ScoreKey; status: CheckStatus; score: number };

/** Lighthouse's own bands: 90 and up good, 50 to 89 to improve, under 50 poor. */
const SCORE_GOOD = 90;
const SCORE_POOR = 50;

/**
 * Every Lighthouse score that falls short, as a finding: poor ones are errors,
 * the "to improve" band warnings. Without these the fixes list only knew the
 * yes or no checks, and told a site scoring 79 on performance that there was
 * "nothing urgent to fix".
 */
export function scoreFindingsOf(metrics: SiteMetrics): ScoreFinding[] {
  return (["performance", "accessibility", "bestPractices", "seo"] as const).flatMap((key) => {
    const value = metrics[key];
    if (value === null) return [];
    // Rounded first, like the score tile above the fixes: an 89.6 shows as 90,
    // so it must not come back as a fix that says "89".
    const score = Math.round(value);
    if (score >= SCORE_GOOD) return [];
    return [{ key, status: (score < SCORE_POOR ? "bad" : "warn") as CheckStatus, score }];
  });
}

/**
 * Lighthouse's mobile bands for Total Blocking Time: good up to 200 ms, poor
 * above 600 ms (`tbtMs` of `GOOD_THRESHOLDS` / `POOR_THRESHOLDS`). Not a Core
 * Web Vital, but it weighs 30% of the Performance score, more than any other
 * measure.
 */
export const BLOCKING_GOOD_MS = 200;
export const BLOCKING_POOR_MS = 600;

export const blockingBand = (ms: number): "good" | "average" | "poor" =>
  ms <= BLOCKING_GOOD_MS ? "good" : ms > BLOCKING_POOR_MS ? "poor" : "average";

/**
 * The main thread blocking time after the first paint, approximated from the
 * long tasks the scanner records: what each task runs past 50 ms, summed.
 * Lighthouse's Total Blocking Time stops at Time to Interactive, which the
 * scan does not return, so this can read a little higher. Only for audits
 * made before 2026-09-29, which have no `tbtMs`. Null when the scan has no
 * long task data.
 */
export function blockingTimeOf(lighthouse: PublicScanPage["lighthouse"]): number | null {
  const tasks = lighthouse?.longTasks;
  if (!tasks || lighthouse.fcpMs === null) return null;
  const fcp = lighthouse.fcpMs;
  return tasks
    .filter((task) => task.start_ms >= fcp)
    .reduce((sum, task) => sum + Math.max(0, task.duration_ms - 50), 0);
}

/* ---------- how the Performance score is built ---------- */

/** The five measures Lighthouse's Performance score is made of. */
export type PerformancePart = "fcpMs" | "speedIndex" | "lcpMs" | "blocking" | "cls";

/**
 * Lighthouse's mobile scoring (v10 and later): each measure's weight in the
 * score, out of 100, and the log normal curve that turns its value into a 0
 * to 1 part score, fixed by the value that scores 0.9 (`p10`) and the one that
 * scores 0.5 (`median`).
 */
export const PERFORMANCE_CURVES: Record<PerformancePart, { weight: number; p10: number; median: number }> = {
  fcpMs: { weight: 10, p10: 1800, median: 3000 },
  speedIndex: { weight: 10, p10: 3387, median: 5800 },
  lcpMs: { weight: 25, p10: 2500, median: 4000 },
  blocking: { weight: 30, p10: 200, median: 600 },
  cls: { weight: 25, p10: 0.1, median: 0.25 },
};

export const PERFORMANCE_PARTS = Object.keys(PERFORMANCE_CURVES) as PerformancePart[];

/** The complementary error function, to 1.2e-7 (Numerical Recipes' `erfcc`). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/** The part score, 0 to 100, that Lighthouse gives `value` of `part`. */
export function partScoreOf(part: PerformancePart, value: number): number {
  const { p10, median } = PERFORMANCE_CURVES[part];
  if (value <= 0) return 100;
  // Lighthouse's `getLogNormalScore`: the constant is erfc's inverse at 0.2.
  const standardized = (Math.log(value / median) * 0.9061938024368232) / -Math.log(p10 / median);
  const score = Math.min(1, Math.max(0, erfc(standardized) / 2));
  return Math.round(score * 100);
}

/** One measure of the Performance score, as the report shows it. */
export type PerformanceRow = {
  part: PerformancePart;
  weight: number;
  /** The measured value, `null` when the scan does not return it. */
  value: number | null;
  /** The part score, 0 to 100, `null` without a value. */
  score: number | null;
  /** The points of the 100 this measure costs: its weight times what its part score misses. */
  lost: number | null;
  /** The value is an estimate (`blockingTimeOf`), not Lighthouse's own figure. */
  estimated: boolean;
};

/**
 * Every measure of the Performance score, with what it scores and what it
 * costs, so a reader sees why the total moved: a faster LCP can still end in a
 * lower score when the blocking time doubles, since blocking weighs 30 and LCP
 * 25. From 2026-09-29 the audit returns all five measures, averaged over its
 * runs; an earlier audit has no Speed Index (its row has no value) and only
 * `blockingTimeOf`'s estimate of the blocking time. Either way the parts come
 * close to Lighthouse's own total without always adding up to it: the total
 * is the average of the runs' scores, not the score of the averaged measures.
 */
export function performanceBreakdownOf(lighthouse: PublicScanPage["lighthouse"]): PerformanceRow[] {
  if (!lighthouse) return [];
  const tbt = lighthouse.tbtMs ?? null;
  const values: Record<PerformancePart, number | null> = {
    fcpMs: lighthouse.fcpMs,
    speedIndex: lighthouse.speedIndexMs ?? null,
    lcpMs: lighthouse.lcpMs,
    blocking: tbt ?? blockingTimeOf(lighthouse),
    cls: lighthouse.cls,
  };
  return PERFORMANCE_PARTS.map((part) => {
    const { weight } = PERFORMANCE_CURVES[part];
    const value = values[part];
    const score = value === null ? null : partScoreOf(part, value);
    const lost = score === null ? null : Math.round((weight * (100 - score)) / 10) / 10;
    return { part, weight, value, score, lost, estimated: part === "blocking" && tbt === null && value !== null };
  });
}

/** One Lighthouse run of an audit: its performance score, or `null` for a run that failed. */
export type LighthouseRunScore = { run: number; performance: number | null };

/**
 * The audit's Lighthouse runs (3 from 2026-09-29), each with its own
 * performance score, so the report can show how far apart the runs landed
 * around the average it prints. Empty for an audit made before the runs were
 * recorded, or with a single run: one figure has no spread to show.
 */
export function lighthouseRunsOf(lighthouse: PublicScanPage["lighthouse"]): LighthouseRunScore[] {
  const runs = lighthouse?.runs ?? [];
  if (runs.length < 2) return [];
  return runs.map((run, i) => ({
    run: i + 1,
    performance: run.ok ? (run.metrics.performanceScore ?? null) : null,
  }));
}
