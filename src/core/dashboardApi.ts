import { cachedFetch } from "./cache.js";

/**
 * Ported from src/lib/dashboardApi.ts of the website: the types of the
 * dashboard's public `/state-of-the-web/v1` answers, the backend's address and
 * the one fetch the server makes of its own accord (the AI Crawlability Score
 * rules). The website's axios client and its page build helpers are left out.
 */

/**
 * The backend's origin, from `BACKEND_URL` (no trailing slash, no
 * `/state-of-the-web/v1`). Production is the fallback so a checkout without the variable still
 * works; point it at a local backend to develop against one.
 */
export const BACKEND_ORIGIN = (process.env.BACKEND_URL?.trim() || "https://dashboard.nfw.run").replace(/\/+$/, "");

export const DASHBOARD_API_URL = `${BACKEND_ORIGIN}/state-of-the-web/v1`;

export type DivisionLevel = "country" | "region" | "county" | "city";

export type DivisionSearchResponse = {
  ok: true;
  term: string;
  count: number;
  divisions: { id: string; nameNorm: string; name: string; level: DivisionLevel }[];
};

export type DivisionResponse = {
  ok: true;
  division: {
    id: string;
    name: string;
    nameNorm: string;
    level: DivisionLevel;
    countryCode: string | null;
    bbox: Record<"xmin" | "ymin" | "xmax" | "ymax" | "west" | "south" | "east" | "north", number>;
  };
};

export type ScanType = "quick" | "normal";

/**
 * `finished` and `interrupted` both use up the month, but neither is final:
 * `POST /scans/{scanId}/resume` moves either back to `running`.
 */
export type ScanStatus = "preparing" | "running" | "finished" | "interrupted";

/**
 * The fields every scan answer carries: `GET /scans/{scanId}` (200 in every
 * state), `POST /scans/{scanId}/terminate`, the 201 of `POST /scans`, and the
 * 409s of both, which put them next to `error`. `total` and `remaining` are
 * `null` while `preparing`. `division.name` reads "(unknown division)" once the
 * division has been removed from the dashboard.
 */
export type ScanFields = {
  status: ScanStatus;
  scanId: string;
  /**
   * The scan's permanent address, unique (`verona-city-september-2026-v1-0-0`);
   * `GET /scans/{slug}` reads it. `null` only on a scan whose division was removed.
   */
  slug: string | null;
  division: {
    id: string;
    name: string;
    level: DivisionLevel;
    subtype?: string | null;
    countryCode: string | null;
    regionCode?: string | null;
    /** Overture's population of the division; `null` where it has none. */
    population?: number | null;
  };
  /** The month this scan belongs to, "YYYY-MM": a division is scanned once a month. */
  period: string;
  scanType: ScanType;
  total: number | null;
  done: number;
  failed: number;
  remaining: number | null;
  startedAt: string;
  finishedAt: string | null;
  interruptedAt: string | null;
  reason: string | null;
  /** How many times the scan was resumed. */
  resumes?: number;
  /**
   * The stats version of the stored report (`GET /stats-versions`); `null`
   * before a report was stored. Moves with each new version unless frozen.
   */
  statsVersion?: number | null;
  /** When the scan was frozen: its report, breakdowns and national average are then final. */
  frozenAt?: string | null;
  /**
   * The Zenodo deposit of a frozen report, `null` until one was asked for: the
   * version DOI of this scan, and the concept DOI every edition of the city shares.
   */
  zenodo?: {
    doi: string | null;
    conceptDoi: string | null;
    createdAt: string | null;
    requestedAt: string | null;
  } | null;
  /** Distinct server IPs of the scan's working sites on a spam blocklist. */
  blacklistedServers?: number;
  /**
   * `true` for a rescan: a further scan of the division on a places file it
   * was already scanned on (e.g. after the scanner changed); `false` for the
   * file's first scan. Absent on answers older than the flag.
   */
  rescan?: boolean;
  /** The Overture places export the scan (and the business map) was built from. */
  fileId?: string | null;
  /** When that export was registered: the date of the data the scan read. */
  fileCreatedAt?: string | null;
  /**
   * The scanner version the scan ran on, e.g. "1.1.0": two scans' figures
   * compare only when it is the same. `null` for scans from before
   * 2026-09-30, when versions were not recorded yet.
   */
  scannerVersion: string | null;
};

export type ScanStateResponse = { ok: true } & ScanFields & { stats: ScanStats };

/** The 201 of `POST /scans`: the new scan plus the breakdown of the sweep, which only it carries. */
export type ScanCreateResponse = ScanStateResponse & {
  crawls: number;
  features: number;
  targets: number;
  sites: number;
  alreadyScannedToday: number;
  duplicates: number;
  synced: { inserted: number; updated: number; skipped: number; invalid: number };
  websiteTagsBackfilled: number;
  areaId: string | null;
  tiles: number;
  zoom: number;
};

/** A 409 from `POST /scans` (the division already has a scan) or from terminate (already final). */
export type ScanConflictResponse = { ok: false; error: string } & ScanFields;

/**
 * A scan's report: what it found in the division and what the websites it
 * audited look like. Built from the businesses the scan found, so a later scan
 * of the city never changes it, and refreshed at most once a minute while the
 * scan runs. A finished report is recomputed on a new stats version unless the
 * scan is frozen (`frozenAt`): only a frozen report never changes. Counts are businesses; everything about the web counts
 * distinct websites, so one site shared by forty shops counts once.
 *
 * Percentages and averages are `null` when there is nothing to divide by,
 * which is the whole report while the scan is still `preparing`.
 */
export type ScanStats = {
  /**
   * The report's shape: `6` since the breakdown of failed sites (`issues`),
   * `7` since Speed Index and Total Blocking Time, `8` since
   * `issues.possiblyBlocked.byProtection`, `10` since a mean beside every
   * median and a median beside every mean, `11` since the AI Crawlability Score's
   * `rulesVersion` and `currentScore`.
   */
  version?: number;
  computedAt: string;
  activities: {
    total: number;
    withWebsite: number;
    withWorkingWebsite: number;
    audited: number;
    byLayer: { layer: string; total: number; withWebsite: number; withWorkingWebsite: number }[];
  };
  sites: { audited: number; working: number };
  /** Why the audited sites that are not working failed (report version 6). */
  issues?: ScanIssues;
  pages: { analyzed: number; withCanonicalPct: number | null; withJsonLdPct: number | null };
  searchConsole: { sites: number; verifiedPct: number | null };
  lighthouse: {
    sites: number;
    performance: number | null;
    accessibility: number | null;
    bestPractices: number | null;
    seo: number | null;
    /** The medians of the same scores (report version 10). */
    median?: {
      performance: number | null;
      accessibility: number | null;
      bestPractices: number | null;
      seo: number | null;
    };
  };
  /**
   * The AI Crawlability Score with the ruleset live when the scan started (`rulesVersion`):
   * these figures never move when a new ruleset ships. `currentScore` is the
   * same sites under the current ruleset (report version 11).
   */
  aiScore: {
    sites: number;
    average: number | null;
    /** Report version 10. */
    median?: number | null;
    /** One entry per check of the ruleset, e.g. `llmsTxt`, `robotsAllowsAi`. */
    checks: Record<string, AiCrawlabilityScoreCheckStats>;
    /** The ruleset these figures are scored with (report version 11). */
    rulesVersion?: string;
    /** The same sites under the current ruleset (report version 11). */
    currentScore?: {
      rulesVersion: string;
      sites: number;
      average: number | null;
      median: number | null;
      checks: Record<string, AiCrawlabilityScoreCheckStats>;
      /** The current ruleset's checks no site of the report could be judged on. */
      notMeasured: string[];
    };
  };
  // The blocks below arrived with report versions 2 to 4. They are optional so
  // a report read from an older cache still type checks where it is used.
  sitemap?: { sites: number; withSitemap: number; pct: number | null };
  blacklist?: {
    sites: number;
    listedSites: number;
    listedPct: number | null;
    unknownSites: number;
    servers: number;
    listedServers: number;
    byList: { list: string; listedSites: number; listedServers: number }[];
  };
  techs?: {
    sites: number;
    distinct: number;
    /** The 100 most used technologies, most sites first. */
    top: { name: string; categories: string[]; sites: number; pct: number | null }[];
    /** Every category, most sites first, each with its 10 most used technologies. */
    categories: {
      name: string;
      sites: number;
      pct: number | null;
      techs: { name: string; sites: number }[];
    }[];
  };
  jsonLd?: {
    sites: number;
    pct: number | null;
    /** The 30 most used top level schema.org types, most sites first. */
    types: { type: string; sites: number; pct: number | null }[];
    /**
     * The basic tags every business's site should carry (report version 5),
     * counted in businesses with a working website, not in sites. Complete
     * means a `LocalBusiness` (or subtype) with name, PostalAddress address,
     * telephone, url and opening hours, and a `WebSite` with name and url.
     */
    basic?: {
      activities: number;
      withJsonLd: number;
      withJsonLdPct: number | null;
      withAll: number;
      pct: number | null;
      localBusiness: JsonLdEntityStats;
      website: JsonLdEntityStats;
    };
  };
  percentiles?: Record<PercentileMetric, Percentiles>;
  media?: {
    sites: number;
    assets: number;
    sizeBytes: SizePercentiles;
    byKind: {
      kind: MediaKind;
      sites: number;
      pct: number | null;
      assets: number;
      sizeBytes: SizePercentiles;
      extensions: {
        extension: string;
        sites: number;
        assets: number;
        /** Share of the kind's assets, not of sites. */
        pct: number | null;
        sizeBytes: SizePercentiles;
      }[];
    }[];
  };
};

/** One check of a report's AI Crawlability Score: its weight, the sites judged on it, their mean and median result (0 to 100). */
export type AiCrawlabilityScoreCheckStats = { weight: number; sites: number; score: number | null; median?: number | null };

/**
 * The AI Crawlability Score's checks, in the current ruleset's order (`GET
 * /v1/ai-score/rules`). The dashboard owns the score: the website only labels
 * these keys and never computes the score itself.
 */
export const AI_CHECK_KEYS = [
  "serverRendered",
  "llmsTxt",
  "robotsAllowsAi",
  "structuredData",
  "sitemap",
  "title",
  "metaDescription",
  "canonical",
  "https",
  "lighthouseSeo",
  "ardManifest",
] as const;

export type AiCheckKey = (typeof AI_CHECK_KEYS)[number];

/** One ruleset of the AI Crawlability Score: its version, when it went live, and each check's weight (they sum to 100). */
export type AiCrawlabilityScoreRuleset = {
  version: string;
  deployedAt: string;
  /** Check to weight, in the order the score adds them. */
  weights: Partial<Record<AiCheckKey, number>> & Record<string, number>;
};

/** `GET /ai-score/rules`: every ruleset, newest first, and the one new scans use. */
export type AiCrawlabilityScoreRulesResponse = { ok: true; current: string; rulesets: AiCrawlabilityScoreRuleset[] };

/**
 * The AI Crawlability Score rulesets, or `null` when the dashboard cannot be reached:
 * callers fall back to the rules they were written against. `signal` is a time limit for a caller that must answer in time.
 */
export async function fetchAiCrawlabilityScoreRules(
  revalidateSeconds?: number,
  signal?: AbortSignal,
): Promise<AiCrawlabilityScoreRulesResponse | null> {
  try {
    // The signal is the tool's time limit; the answer is kept for `revalidateSeconds`.
    const res = await cachedFetch(`${DASHBOARD_API_URL}/ai-score/rules`, signal ? { signal } : {}, revalidateSeconds);
    if (!res.ok) return null;
    const data = (await res.json()) as AiCrawlabilityScoreRulesResponse;
    return data.ok && Array.isArray(data.rulesets) ? data : null;
  } catch {
    return null;
  }
}

/**
 * The step a site that is not working stopped at, in the order the scan runs
 * them: a platform page listed as the website (no request sent), no answer at
 * all, a homepage turned away by bot protection (`202`, `403`, `406`, `999`:
 * a limit of the tool, not a broken site), one that answered 429 (too many
 * requests; `issues.rateLimited` on scans recomputed from October 2026, the
 * 429 row of `possiblyBlocked.byStatus` before), any other non 200 homepage
 * status, a transport failure or timeout, and anything else.
 */
export type IssueReason =
  | "platform"
  | "unreachable"
  | "possiblyBlocked"
  | "rateLimited"
  | "httpError"
  | "network"
  | "other";

/** Failed audits, and the businesses they answer for. */
export type IssueCount = { sites: number; activities: number };

export type PlatformKind = "social" | "marketplace" | "store";

/** The bot protections the scanner recognises from their checkpoint page. */
export type BotProtection = "SiteGround" | "Cloudflare" | "Vercel" | "DDoS-Guard" | "DataDome" | "PerimeterX";

/**
 * The reasons add up to `failedSites` / `failedActivities` (the six
 * always present, with `0`s when nothing failed that way, plus `rateLimited`
 * on scans recomputed from October 2026). Breakdowns are sorted
 * most businesses (or most sites, for statuses) first.
 */
export type ScanIssues = {
  failedSites: number;
  failedActivities: number;
  platform: IssueCount & {
    byKind: (IssueCount & { kind: PlatformKind })[];
    byPlatform: (IssueCount & { platform: string; kind: PlatformKind })[];
  };
  unreachable: IssueCount;
  /**
   * Listings whose server answered 429 (too many requests). Scans from the
   * October 2026 recompute onwards file them here; earlier reports counted
   * them under `possiblyBlocked.byStatus` (status 429). Absent on old reports.
   */
  rateLimited?: IssueCount;
  /** Sites that asked to be left out of the scan (`configs/auditOptOut.ts`'s counterpart on the dashboard). */
  optedOut?: IssueCount;
  possiblyBlocked: IssueCount & {
    byStatus: (IssueCount & { status: number })[];
    /**
     * Per bot protection recognised from its checkpoint page, most sites
     * first; `protection: null` last, for the checkpoints not recognised (and
     * every site audited before 2026-09-29). Report version 8.
     */
    byProtection?: (IssueCount & { protection: BotProtection | null })[];
  };
  httpError: IssueCount & { byStatus: (IssueCount & { status: number })[] };
  network: IssueCount;
  other: IssueCount;
};

/**
 * One basic JSON-LD entity: how many businesses' sites lack it, carry it with
 * a required property empty, or carry it complete (the three add up to
 * `activities`). `fields[].pct` is of the businesses that have the entity.
 */
export type JsonLdEntityStats = {
  missing: number;
  missingPct: number | null;
  incomplete: number;
  incompletePct: number | null;
  complete: number;
  completePct: number | null;
  fields: { field: string; missing: number; pct: number | null }[];
};

export type PercentileMetric =
  | "aiScore"
  | "performance"
  | "accessibility"
  | "bestPractices"
  | "seo"
  | "fcpMs"
  | "lcpMs"
  | "ttfbMs"
  | "speedIndexMs"
  | "tbtMs"
  | "cls"
  | "totalJsBytes";

/**
 * The distribution of a per site figure over the working sites that have it,
 * interpolated like SQL `percentile_cont`. Every value is `null` when no site
 * has the figure.
 */
export type Percentiles = {
  sites: number;
  /** The mean beside the median, rounded like the percentiles (report version 10). */
  mean?: number | null;
  p10: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p90: number | null;
};

/** As `Percentiles`, counted in assets with a known size instead of sites. */
export type SizePercentiles = Omit<Percentiles, "sites"> & { assets: number };

export type MediaKind = "image" | "video" | "audio" | "font" | "favicon" | "og_image" | "other";

/** A scan with its report, as the list and `GET /scans/{scanId}` return it. */
export type ScanWithStats = ScanFields & { stats: ScanStats };

/**
 * `GET /scans/{scanId}/national-average`: the same report over the scan's
 * whole country, from each division's latest finished scan up to
 * `upToPeriod`: the scan's own month for scans before November 2026, the
 * previous (closed, frozen) month from then on. With no finished scan in the country, `divisions` is `0` and the
 * report is empty (every percentage `null`).
 */
export type NationalAverageResponse = {
  ok: true;
  scanId: string;
  period: string;
  countryCode: string;
  upToPeriod: string;
  /** The scan asked about's version: every scan in `scanIds` ran on it. */
  scannerVersion: string | null;
  divisions: number;
  scanIds: string[];
  stats: ScanStats;
};

/** `GET /scans`: every scan, newest first, paginated. */
export type ScanListResponse = {
  ok: true;
  count: number;
  limit: number;
  offset: number;
  scans: ScanWithStats[];
};

/** One finished scan of a division in `GET /map`: its address and the figures of a map point. */
export type ScanMapScan = {
  scanId: string;
  slug: string | null;
  /** "YYYY-MM". */
  period: string;
  scannerVersion: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** The division's businesses, those with a website, and those whose website works. */
  businesses: number;
  withWebsite: number;
  withWorkingWebsite: number;
  websites: number;
  pages: number;
  media: number;
  /** Share of the division's businesses whose website works, 0 to 100, one decimal. */
  workingPct: number | null;
  performance: number | null;
  seo: number | null;
  aiScore: number | null;
  /** The AI Crawlability Score ruleset `aiScore` was scored with. */
  aiRulesVersion: string | null;
};

/** A division with at least one finished scan, in `GET /map`. */
export type ScanMapDivision = {
  id: string;
  name: string;
  level: DivisionLevel;
  countryCode: string | null;
  regionCode: string | null;
  population: number | null;
  bbox: { west: number; south: number; east: number; north: number };
  /** Its finished scans, newest first. */
  scans: ScanMapScan[];
};

/**
 * `GET /map`: every division with a finished scan and its finished scans, read
 * from the stored reports. `totals` count each division's newest scan only.
 */
export type ScanMapResponse = {
  ok: true;
  totals: { cities: number; websites: number; pages: number; media: number };
  divisions: ScanMapDivision[];
};

/* ---------- public scans ---------- */

/** `queued` > `running` > `succeeded` or `failed`; the last two are final. */
export type PublicScanStatus = "queued" | "running" | "succeeded" | "failed";

/** One Lighthouse run's figures, as `runs[]` of an audit records them. */
export type PublicScanLighthouseMetrics = Omit<PublicScanLighthouse, "runs" | "runCount">;

/** One of an audit's Lighthouse runs, in the order they ran: its figures, or why it failed. */
export type PublicScanLighthouseRun =
  | { ok: true; metrics: PublicScanLighthouseMetrics }
  | { ok: false; error: string };

/**
 * The Lighthouse audit of the page. From 2026-09-29 every figure is the
 * average of 3 runs at a 1.2x CPU slowdown (what PageSpeed Insights uses);
 * earlier audits are a single run at Lighthouse's default 4x, which scores
 * lower. Every value can be missing, and the fields added with the 3 runs are
 * absent on earlier audits.
 */
export type PublicScanLighthouse = {
  performanceScore: number | null;
  accessibilityScore: number | null;
  /** Best practices. */
  bpScore: number | null;
  seoScore: number | null;
  fcpMs: number | null;
  ttfbMs: number | null;
  lcpMs: number | null;
  /** Speed Index, from 2026-09-29. */
  speedIndexMs?: number | null;
  /** Total Blocking Time, from 2026-09-29. */
  tbtMs?: number | null;
  cls: number | null;
  totalJsBytes: number | null;
  runtimeError?: string | null;
  /** The machine's CPU speed as Lighthouse measured it, averaged over the runs. */
  benchmarkIndex?: number | null;
  /** The CPU slowdown the runs used: 1.2 from 2026-09-29. */
  cpuSlowdownMultiplier?: number | null;
  lighthouseVersion?: string | null;
  /** The runs that succeeded and were averaged, 1 to 3. */
  runCount?: number | null;
  /** Every run, failed ones included, in the order they ran. */
  runs?: PublicScanLighthouseRun[] | null;
  /**
   * The main thread tasks over 50 ms, in ms from navigation start, of the run
   * whose performance score is closest to the average. For an audit older
   * than `tbtMs`, the report derives an approximate blocking time from it
   * (`blockingTimeOf`).
   */
  longTasks?: { start_ms: number; duration_ms: number }[] | null;
};

/** One audited page: the requested URL alone in a `public` scan, up to 5 in an older `quick` one. */
export type PublicScanPage = {
  url: string;
  httpStatus: number | null;
  isSoft404: boolean | null;
  title: string | null;
  detectedLanguage: string | null;
  hasMetaDescription: boolean | null;
  metaRobotsIndex: boolean | null;
  hasCanonical: boolean | null;
  hasJsonLd: boolean | null;
  hasOgTags: boolean | null;
  hasHeadings: boolean | null;
  depthFromHome: number | null;
  inSitemap: boolean | null;
  /** "SSR", "SSG", "CSR", ... as the crawler classified it; `null` when unknown. */
  renderingStrategy: string | null;
  lighthouse: PublicScanLighthouse | null;
  keywordDensityIssueCount: number | null;
  mediaCount: number | null;
  errors: unknown;
  /**
   * Wappalyzer's technologies on this page, at most 60; `null` when detection
   * did not run or failed. Absent on results from before 2026-10-11.
   */
  technologies?: { name: string; categories: string[]; version?: string }[] | null;
  /**
   * What the page shows to be reached, never the value. Absent on results before
   * 2026-10-21, `null` when the page was not measured, `[]` when measured and none.
   */
  contacts?: import("./contactsChannels.js").PageContact[] | null;
  /** The page's forms (looked at, never submitted); same three states as `contacts`. */
  forms?: import("./contactsChannels.js").PageForm[] | null;
  /**
   * LEGACY, no longer in the public answer: the security headers are owner only now
   * (`GET /public-scans/{id}/security`, `SecurityReportResponse.headers`). Only an
   * answer cached from before the Security score can still carry it; nothing reads it.
   */
  securityHeaders?: {
    strictTransportSecurity: boolean;
    contentSecurityPolicy: boolean;
    xFrameOptions: boolean;
    xContentTypeOptions: boolean;
    referrerPolicy: boolean;
    permissionsPolicy: boolean;
  } | null;
};

/** The domain's signals; `null` when the audit failed before reaching them. */
export type PublicScanHeader = {
  pingSuccessful: boolean | null;
  ipAddress: string | null;
  ipSharedWithSpam: boolean | null;
  ipReputationReport: unknown;
  httpVersion: string | null;
  httpsEnabled: boolean | null;
  httpToHttpsStatus: number | null;
  wwwCanonicalHost: string | null;
  wwwRedirectConsistent: boolean | null;
  tlsCertificate: unknown;
  cdnProvider: string | null;
  notes: unknown;
  hasRobotsTxt: boolean | null;
  hasSitemapXml: boolean | null;
  hasLlmsTxt: boolean | null;
  /**
   * robots.txt exists, is not blank and does not keep AI crawlers out, as the
   * AI Crawlability Score reads it; `false` without a robots.txt. `null` (or absent) on
   * results from before 2026-10-02.
   */
  robotsAllowsAi?: boolean | null;
  /** The ARD manifest, `null` (or absent) on results from before 2026-10-02. */
  ard?: ArdResult | null;
  /** `ard.valid`; `null` (or absent) on results from before 2026-10-02. */
  hasArdManifest?: boolean | null;
};

/** Where an ARD manifest was found, in the order the scan looks. */
export type ArdSource =
  | "robots-agentmap"
  | "html-link-ard"
  | "html-link-ai-catalog"
  | "link-header-ard"
  | "link-header-ai-catalog"
  | "well-known-ard"
  | "well-known-ai-catalog";

/** One finding of the ARD conformance test: `element` is `Root` or the entry's name. */
export type ArdIssue = { element: string; message: string };

/**
 * The site's ARD (Agentic Resource Discovery) manifest, validated with the
 * conformance test Lighthouse ships. Not found is `found: false`, `valid:
 * false`, `source` and `url` `null`, no errors. `errors` and `warnings` hold
 * at most 100 each.
 */
export type ArdResult = {
  found: boolean;
  valid: boolean;
  source: ArdSource | null;
  /** The manifest's URL, after redirects. */
  url: string | null;
  errors: ArdIssue[];
  warnings: ArdIssue[];
};

/**
 * A page's AI Crawlability Score with one ruleset: `score` 0 to 100 with one decimal
 * (`null` when no check could be judged), and every check of the ruleset in
 * its order, each 0 to 1, unrounded, or `null` (not measured: left out of the
 * score and listed in `notMeasured`).
 */
export type AiCrawlabilityScoreResult = {
  rulesVersion: string;
  score: number | null;
  checks: Partial<Record<AiCheckKey, number | null>> & Record<string, number | null>;
  notMeasured: string[];
};

/**
 * The AI Crawlability Score of an audit, twice: `legacyScore` was stored when the scan
 * ended, with the ruleset live then, and is never recomputed; `currentScore`
 * is the current ruleset's, computed on read. Deep equal when the two
 * rulesets are the same.
 */
export type PublicScanAiCrawlabilityScore = { legacyScore: AiCrawlabilityScoreResult; currentScore: AiCrawlabilityScoreResult };

/** What the crawl covered; `null` when it did not complete. */
export type PublicScanCompletion = {
  totalUrlsCrawled: number | null;
  validIndexableCrawled: number | null;
  crawlEfficiencyPct: number | null;
  googleSearchConsoleVerified: boolean | null;
  analyticsProviders: unknown;
  consentPlatform: unknown;
  /** The contact page the audited page links to; `null` when none. Absent on results before 2026-10-21. */
  contactPageUrl?: string | null;
  /** `true`: the contact page was the audited page; `false`: linked, not audited; `null`: none linked. */
  contactPageChecked?: boolean | null;
  /** Email domains looked up (free mailboxes excepted) and how many have no MX; `null` when there were none. */
  emailMx?: { checked: number; withoutMx: number } | null;
};

/** A full audit's business category (Overture IDs); `source: "other"` when none could be had. */
export type AuditBusinessClassification = {
  primary: string;
  secondary: string[];
  source: "overture" | "jev" | "other";
};

export type AuditSafetyTag = "adult" | "gambling" | "drugs" | "violence" | "hate" | "dating" | "malware" | "piracy";
/** Safety tags per page: `[]` checked and clean, `null` not checked (unavailable). */
export type AuditSafetyClassification = {
  homepage: AuditSafetyTag[] | null;
  requestedPage: AuditSafetyTag[] | null;
};

/**
 * The six scores a benchmark, a ranking and `history[].scores` compare, and
 * their sum (`total`, up to 600). `security` is the Security score (rules `securityScore.rulesVersion`).
 */
export type PublicScanScores = {
  performance: number;
  accessibility: number;
  bestPractices: number;
  seo: number;
  ai: number;
  security: number;
  total: number;
};

export type PublicScanDivisionRef = { id: number | string; name: string };

/** `result.location`: the business's place. */
export type PublicScanLocation = {
  precision: "point" | "street" | "comune" | "province";
  comune: string | null;
  provinceCode: string | null;
  country: string | null;
  division: PublicScanDivisionRef | null;
  method: string;
  sources: string[];
};

export type PublicScanBenchmarkArea = {
  value: number;
  /** 0-100. */
  percentile: number | null;
  cityMedian: number;
};

export type PublicScanBenchmarkAreaId = "performance" | "accessibility" | "bestPractices" | "seo" | "ai" | "security";

/** `result.benchmark`. */
export type PublicScanBenchmark = {
  division: PublicScanDivisionRef;
  auditedSites: number;
  scannerVersion: string;
  aiRulesVersion: string;
  computedAt: string;
  areas: Record<PublicScanBenchmarkAreaId, PublicScanBenchmarkArea>;
};

/** One business of a ranking: no name by design, only its rank and scores. `self` is the audited site. */
export type PublicScanRankingRow = {
  rank: number;
  self: boolean;
  scores: Omit<PublicScanScores, "total">;
  total: number;
};

/** Where the site moved since the same page's previous / first audit: positive is up, `null` without one. */
export type PublicScanRankMovement = { rank: number; of: number; sincePrevious: number | null; sinceFirst: number | null };

export type PublicScanRankingScope = PublicScanRankMovement & { rows: PublicScanRankingRow[]; truncated: boolean };

/** `result.ranking`. */
export type PublicScanRanking = {
  category: { id: string; label: string };
  formula: string;
  computedAt: string;
  city: (PublicScanRankingScope & { division: PublicScanDivisionRef }) | null;
  nearby: (PublicScanRankingScope & { radiusKm: number }) | null;
  country: (PublicScanRankMovement & { country: string }) | null;
};

/** One stored Lighthouse screenshot of an audit: `url` is relative to the dashboard API (add `?token=` for a hidden audit). */
export type PublicScanScreenshot = {
  /** SHA-256 of the image as Lighthouse took it: the image's id. */
  sha256: string;
  /** What is served: the smallest of the original, its WebP and its AVIF. */
  format: "avif" | "webp" | "jpeg" | "png" | "ico" | "gif" | "svg";
  bytes: number;
  url: string;
  /** ms from the start of the navigation; `null` on the full page. */
  timingMs: number | null;
};

/** `result.screenshots`: the filmstrip, the last frame and the whole page (a phone's width) of the reported run. */
export type PublicScanScreenshots = {
  thumbnails: PublicScanScreenshot[];
  final: PublicScanScreenshot | null;
  fullPage: (PublicScanScreenshot & { width: number | null; height: number | null }) | null;
  /** The homepage's favicon (any succeeded audit); `null` when none. Absent on older API answers. */
  favicon?: (PublicScanScreenshot & { width: number | null; height: number | null }) | null;
};

/** The audit of one website: there once `succeeded`, and for a `failed` scan that gathered something. */
export type PublicScanResult = {
  /**
   * The Security score (0-100): the only public security figure of a site. Every detail behind it is owner
   * only (`GET /public-scans/{id}/security`). `null` when it could not be computed, absent before it existed.
   */
  securityScore?: SecurityScore | null;
  /** Lighthouse's screenshots of the page; `null` on single checks, failed audits, audits before 2026-12-01 and servers without the store. */
  screenshots?: PublicScanScreenshots | null;
  classification?: AuditBusinessClassification;
  nfwClassification?: AuditSafetyClassification;
  /** Where the business is; `null` when no place was found, absent on audits from before 2026-12-01. */
  location?: PublicScanLocation | null;
  /** How the site compares with its city's sites, stored with the audit; `null` when it could not be computed, absent before 2026-12-01. */
  benchmark?: PublicScanBenchmark | null;
  /** Where the site stands among the businesses of its Overture category; `null` when it could not be computed, absent before 2026-12-01. */
  ranking?: PublicScanRanking | null;
  ok: boolean;
  url: string;
  scanType: string;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  header: PublicScanHeader | null;
  completion: PublicScanCompletion | null;
  totalPages: number;
  pages: PublicScanPage[];
  /** The page's AI Crawlability Score, from the dashboard; absent on an answer cached from before 2026-10-02. */
  aiScore?: PublicScanAiCrawlabilityScore | null;
  /** `true` when PHP was seen on the page and a fixed release could not be confirmed (PHP2Shell); absent on older answers. */
  php2shellMightBeAffected?: boolean;
};

/** One request of the same page, in `history`: follow `requestId` for its result. */
export type PublicScanHistoryItem = {
  requestId: string;
  /** The request's page address; `null` for a URL that is not a site's root. */
  slug: string | null;
  requestedAt: string;
  status: PublicScanStatus;
  scannerVersion: string | null;
  /** The score vector of that audit; `null` when a part is missing, absent on an answer from before 2026-12-01. */
  scores?: PublicScanScores | null;
};

/** The language of the result email. */
export type PublicScanLanguage = "it" | "en";

/**
 * `GET /public-scans/{requestId}`, and the 201 / 200 of `POST /state-of-the-web/v1/public-scans`
 * (which add `created` and `retryAt`). `queue` is there only while `queued`; the estimates
 * are recomputed on every call and are `null` once the scan has ended.
 * `history` is every request of the same page, this one included, newest
 * first (the scheme, a leading `www.` and a trailing slash are ignored).
 */
export type PublicScanResponse = {
  ok: true;
  created?: boolean;
  /**
   * On a `POST` only: when asking for the same page again will queue a new
   * scan (30 minutes after the repeated request), and the seconds until then.
   * Set on a repeat (`created: false`), `null` on a 201.
   */
  retryAt?: string | null;
  retryAfterSeconds?: number | null;
  requestId: string;
  /**
   * The audit's permanent address (`<host>-<dd>-<mm>-<yyyy>-<hh>-<mm>-<ss>`,
   * Europe/Rome), unique; `GET /public-scans/{slug}` reads it. `null` for a
   * URL that is not a site's root, which has no page.
   */
  slug: string | null;
  status: PublicScanStatus;
  website: string;
  /** `public` for every new request; `quick` on requests made before it existed. */
  scanType: "public" | "quick" | "normal";
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  /** The scanner version the audit ran on; `null` until it ends, and before 2026-09-30. */
  scannerVersion: string | null;
  queue: { position: number; estimatedStartSeconds: number } | null;
  estimatedResultSeconds: number | null;
  estimatedResultAt: string | null;
  result: PublicScanResult | null;
  error: string | null;
  pollAfterMs: number;
  history: PublicScanHistoryItem[];
  /**
   * `true` for an audit the content policy refused: it answers as a failed
   * audit with no result and an empty `history`, and has no page to show (the
   * site shows it as not audited, `noindex`, without the address). Absent on
   * an answer cached from before 2026-10-12.
   */
  hidden?: boolean;
  /**
   * Who may open the page. A single check tool's request is `private`: it
   * opens by id or slug but is not listed, not in any other page's `history`
   * and not to be indexed. Absent on an answer cached from before 2026-10-13.
   */
  visibility?: "public" | "private" | "hidden";
  /**
   * The audit's checks one by one, the reports of the single check tools
   * (`AuditToolReports`), read in the same answer. Absent on a dashboard from
   * before 2026-11-19: callers detect it with `"toolReports" in scan` and
   * behave as before when it is missing. `null` for a content policy audit and
   * for a run that ended with nothing stored and nothing to rebuild.
   */
  toolReports?: PublicScanToolReports | null;
};

/** Where a check stands in `toolReports`: `pending` until its stage ends, `not_computable` once the audit got past it with no report, `not_recorded` for an audit from before the reports were stored. */
export type PublicScanToolStatus = "ready" | "pending" | "not_computable" | "not_recorded";

/** One check of `toolReports`: `report` is there only when `ready`. */
export type PublicScanToolCheck<T extends AuditToolReportId = AuditToolReportId> = {
  status: PublicScanToolStatus;
  report: AuditToolReports[T] | null;
};

/**
 * `toolReports` of a public scan, keys in stage order (`blacklist`,
 * `llms-txt`, `ssl`, `redirect`, `robots-sitemap`, `schema`, `meta-tags`,
 * `techs`, `speed`, then `broken-links` on a request made for that tool).
 * `stored`: saved while the audit ran. `rebuilt`: an old audit, computed on
 * read from its result (blacklist, ssl, speed and techs only).
 */
export type PublicScanToolReports = {
  source: "stored" | "rebuilt";
  checks: { [T in AuditToolReportId]?: PublicScanToolCheck<T> };
};

/**
 * One item of `GET /public-scans` (sign in or backend token only): the
 * request without its requester and without its `result`.
 */
export type PublicScanListItem = {
  requestId: string;
  slug: string | null;
  status: PublicScanStatus;
  website: string;
  scanType: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationSeconds: number | null;
  error: string | null;
  scannerVersion: string | null;
  hasResult: boolean;
  /** The request has `toolReports`; absent on a dashboard from before 2026-11-19. */
  hasToolReports?: boolean;
  emailedAt: string | null;
  /** The list leaves hidden audits out; a field kept so a stray one is never listed. */
  hidden?: boolean;
};

export type PublicScanListResponse = {
  ok: true;
  total: number;
  count: number;
  limit: number;
  offset: number;
  scans: PublicScanListItem[];
};

/**
 * The body of `POST /state-of-the-web/v1/public-scans`. An email is accepted only together with
 * `acceptMarketing: true`; `language` is the result email's.
 */
export type PublicScanCreateBody = {
  url: string;
  language: PublicScanLanguage;
};

/**
 * The body of `POST /public-scans/{requestId}/email`: an address for a request
 * made without one. Without a body the email goes to the request's own address.
 */
export type PublicScanEmailBody = {
  email: string;
  acceptMarketing: true;
  language: PublicScanLanguage;
};

/**
 * The 200 / 202 of `POST /public-scans/{requestId}/email`. `pending` means the
 * scan has not ended yet and the email goes out when it does; `sending` that
 * another send of it is in progress.
 */
export type PublicScanEmailResponse = {
  ok: true;
  requestId: string;
  email: "sent" | "already_sent" | "pending" | "sending";
  emailedAt: string | null;
};

/** A refusal from `/public-scans`: 429, 502 and 503 add when to try again. */
export type PublicScanErrorResponse = {
  ok: false;
  error: string;
  retryAfterSeconds?: number;
  /** Why the request was refused, when the dashboard says (`opted_out`, ...). */
  reason?: string;
  code?: string;
};

/**
 * The single check tools (`GET /state-of-the-web/v1/tools`, `POST` and `GET
 * /tools/{check}`): one check of one page, read from the audit the page
 * produced. The ids are the dashboard's (`lib/auditToolSlugs.ts` spells them
 * in the URLs). A tool request is a public audit request, so it has the audit's
 * limits, queue and errors (`PublicScanErrorResponse`).
 */
export type AuditToolId =
  | "blacklist"
  | "ssl"
  | "schema"
  | "llms-txt"
  | "llms-txt-generator"
  | "robots-sitemap"
  | "redirect"
  | "meta-tags"
  | "speed"
  | "techs"
  | "broken-links";

/** One row of `GET /tools`: `hourlyLimit` is the caller's, `null` for a tool that is not available. */
export type AuditToolCatalogEntry = {
  id: AuditToolId;
  name: string;
  status: "available" | "coming_soon";
  hourlyLimit: number | null;
};

/** `nsfw.flagged` says only that the content policy flagged the site: a category is never named, here or anywhere. */
export type BlacklistToolReport = {
  /** `null` for a flagged site, which is never fetched. */
  ip: string | null;
  /** `true` listed, `false` clean, `null` unknown (a list refused to answer). */
  ipSharedWithSpam?: boolean | null;
  note?: string | null;
  lists?: { list: string; listed: boolean | null; note: string | null; error: string | null }[];
  nsfw: { flagged: boolean };
};

export type SslToolCertificate = {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  daysToExpiry: number;
  expired: boolean;
  notYetValid: boolean;
  verifyOk: boolean;
  hostnameCovered: boolean;
  alternativeNames: string[];
  /** Scanner 1.2.3+: the leaf's public key ("EC prime256v1", "RSA 2048"); `null` or absent on older audits. */
  key?: string | null;
  signatureAlgorithm?: string | null;
  /** openssl's text when verification failed. */
  verifyError?: string | null;
  /** `false`: the server did not send a needed intermediate. */
  chainComplete?: boolean | null;
  /** The trusted root the chain verified to; `null` when it did not verify. */
  trustAnchor?: string | null;
  /** Depth 0 is the leaf; `[]` on audits stored before scanner 1.2.3. */
  chain?: SslToolChainEntry[];
  /** SHA-256 fingerprint of the leaf (owner report only). */
  sha256?: string | null;
  /** The certificate chain's issuing CA is on the distrusted catalog (computed at read, owner report only). */
  distrust?: CertificateDistrust | null;
};

/** A CA that browsers no longer trust, as the backend's catalog describes it. */
export type CertificateDistrust = {
  id: string;
  status: "compromised" | "distrusted-by-some";
  reason: string;
  since: string | null;
  /** Links to the root programs' posts. */
  sources: string[];
};

export type SslToolChainEntry = {
  depth: number;
  subject: string | null;
  issuer: string | null;
  key: string | null;
  signatureAlgorithm: string | null;
  validFrom: string | null;
  validTo: string | null;
  /** SHA-256 fingerprint (owner report only). */
  sha256?: string | null;
};

/** `http://` resources of an https page (scanner 1.2.3+): `blockable` ones are blocked by browsers, `upgradable` ones auto-upgraded. */
export type SslToolMixedContent = {
  blockable: { url: string; kind: string }[];
  upgradable: { url: string; kind: string }[];
  insecureForms: string[];
  /** Every distinct insecure resource and form, before the 50-per-list cap. */
  total: number;
  source: "rendered" | "raw";
};

/** `not_https`: the site is not on HTTPS, so the 3xx of its http:// address goes to another http:// URL. */
export type RedirectVerdict = "permanent" | "temporary" | "no_redirect" | "not_https" | "other" | "unknown";

/** What a non owner gets of the `ssl` tool report: the score and the flag, never a detail. */
export type SslOwnerOnlyReport = { securityScore: SecurityScore | null; ownerOnly: true };

/** The full ssl report (owner only: `SecurityReportResponse.ssl`). */
export type SslToolReport = {
  httpsEnabled: boolean;
  httpToHttpsStatus: number | null;
  httpToHttpsVerdict: RedirectVerdict;
  wwwCanonicalHost: string | null;
  wwwRedirectConsistent: boolean | null;
  httpVersion: string | null;
  /** `null` when no certificate was read. */
  certificate: SslToolCertificate | null;
  /** The negotiated TLS connection; `null` on audits before scanner 1.2.3. */
  connection?: { protocol: string | null; cipher: string | null; keyExchangeGroup: string | null } | null;
  /** Whether the server still accepts TLS 1.0 / 1.1 (`null`: not tested or unknown). */
  legacyProtocols?: { tls1_0: boolean | null; tls1_1: boolean | null } | null;
  /** `null` for an http page, a rebuilt audit without its HTML, and audits before 1.2.3. */
  mixedContent?: SslToolMixedContent | null;
};

export type RedirectToolReport = {
  hops: { url: string; status: number }[];
  hopCount: number;
  finalUrl: string | null;
  finalStatus: number | null;
  loop: boolean;
  /** Sentences about temporary hops where a permanent one is usually meant. */
  hints: string[];
  httpToHttpsStatus: number | null;
  httpToHttpsVerdict: RedirectVerdict;
  wwwCanonicalHost: string | null;
  wwwRedirectConsistent: boolean | null;
};

export type RobotsSitemapToolReport = {
  robots: {
    found: boolean;
    blocksAi: boolean;
    agents: { agent: string; access: "blocked" | "partly_blocked" | "allowed"; via: "own_group" | "wildcard" | "none" }[];
    blocksEveryone: boolean;
    sitemapDeclarations: string[];
    warnings: string[];
    /** The first few lines, never the whole file. */
    excerpt: string | null;
  };
  sitemap: {
    found: boolean;
    isIndex: boolean;
    urlCount: number | null;
    childSitemaps: number | null;
    /** The audited page is listed; `null` unknown. */
    inSitemap: boolean | null;
  };
};

export type LlmsTxtToolReport = {
  found: boolean;
  title: string | null;
  summary: string | null;
  sections: { name: string; links: number; optional: boolean }[];
  errors: string[];
  warnings: string[];
};

/** A feature Google retired: the markup stays valid, only the rich result is gone. */
export type SchemaNote = {
  code: string;
  kind: "retired";
  feature: string;
  /** ISO date. */
  retiredOn: string;
  property?: string;
  stillUseful: boolean;
};

export type SchemaToolReport = {
  blocks: number;
  /** Blocks in the raw HTML that are not valid JSON. */
  malformed: number;
  malformedExcerpts: string[];
  types: string[];
  entities: { type: string; errors: string[]; warnings: string[]; notes?: SchemaNote[] }[];
  /** Blocks whose `@context` is missing or not schema.org. */
  contextIssues: string[];
  /** Vocabularies other than schema.org (URLs), reported as information, not errors. Missing on reports saved before 23 November 2026. */
  otherVocabularies?: string[];
  /** Distinct codes of the retired Google features found, sorted. Missing on older reports. */
  retiredFeatures?: string[];
};

export type MetaTextStatus = "missing" | "short" | "good" | "long";

export type MetaTagsToolReport = {
  title: { value: string | null; length: number; status: MetaTextStatus };
  metaDescription: { value: string | null; length: number; status: MetaTextStatus };
  canonical: string | null;
  metaRobotsIndex: boolean | null;
  metaRobotsFollow: boolean | null;
  openGraph: { title: boolean; type: boolean; image: boolean; url: boolean; missing: string[] };
  twitterCard: boolean;
  issues: string[];
};

/** The page's Lighthouse mobile lab result, not field data. */
export type SpeedToolReport = {
  available: boolean;
  performanceScore: number | null;
  lcpMs: number | null;
  tbtMs: number | null;
  cls: number | null;
  fcpMs: number | null;
  speedIndexMs: number | null;
  ttfbMs: number | null;
  error: string | null;
};

/** `version` is sent only to an API key of priority 4 or more: the website never has one, and never shows one it is given. */
export type TechsToolReport = {
  /** `null` when detection did not run. */
  technologies: { name: string; categories: string[]; version?: string | null }[] | null;
};

export type BrokenLink = { url: string; status: number | null; error: string | null; internal: boolean };

export type BrokenLinksToolReport = {
  checked: number;
  ok: number;
  /** At most 1000 entries; `brokenInternal` and `brokenExternal` count them all. */
  broken: BrokenLink[];
  brokenInternal: number;
  brokenExternal: number;
  /** Answers that mean "not for bots" (401, 403, 429, 999): the link may work in a browser. */
  blocked: BrokenLink[];
  notChecked: BrokenLink[];
  truncated: boolean;
};

/* ---------- Security score ---------- */

/** The public Security score of a site: 0-100 and the rules it was computed with. */
export type SecurityScore = { score: number; rulesVersion: string };

export type SecurityGroupId = "certificate" | "tls" | "https" | "mixedContent" | "headers" | "cookies" | "email" | "ipReputation";

export type SecurityCap = "no-https" | "invalid-certificate" | "compromised-ca" | "legacy-protocol-only";

export type SecurityGroup = {
  id: SecurityGroupId;
  points: number;
  max: number;
  findings: { code: string; detail: string }[];
};

/** The score's breakdown, for the verified owner of the site. */
export type SecurityScoreDetail = SecurityScore & {
  /** The share of the weights that could be measured, 0-1. Below 1 the score is rescaled. */
  coverage: number;
  groups: SecurityGroup[];
  caps: SecurityCap[];
  vulnerabilities: {
    /** Points taken off for known vulnerabilities (at most 50). */
    malus: number;
    endOfLifeMalus: number;
    perTech: { tech: string; malus: number; cves: number; kev: number }[];
    dataAsOf: string | null;
  };
  distrustedCa: { id: string; status: "compromised" | "distrusted-by-some"; reason: string } | null;
};

export type SecurityCookie = {
  name: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string | null;
  session: boolean;
};

/**
 * `GET /state-of-the-web/v1/public-scans/{requestId}/security`: every security detail of an audit, owner only
 * (an account with a verified domain covering the host; 403 `sign_in_required` / `domain_not_verified` otherwise).
 */
export type SecurityReportResponse = {
  ok: true;
  audit: { requestId: string; host: string; scannedAt?: string | null };
  securityScore: SecurityScoreDetail;
  ssl: SslToolReport | null;
  /** `null` when the audit did not capture the response headers. */
  headers: {
    presence: {
      strictTransportSecurity: boolean;
      contentSecurityPolicy: boolean;
      contentSecurityPolicyReportOnly?: boolean;
      xFrameOptions: boolean;
      xContentTypeOptions: boolean;
      referrerPolicy: boolean;
      permissionsPolicy: boolean;
    };
    /** The header values as sent (each at most 2 KiB); `null` when the audit stored none. */
    values: Record<string, string | null> | null;
  } | null;
  /** The cookies of the final page, never their values; `null` when not recorded. */
  cookies: SecurityCookie[] | null;
  emailAuth: {
    domain: string;
    spf: { record: string; all: string | null } | null;
    dmarc: { record: string; policy: string | null } | null;
    /** Why the records could not be read (a DNS error); `null` when they were. */
    error?: string | null;
    /** DKIM keys, MTA-STS, TLS-RPT and the MX hosts (2026-12-04); `null` or absent on audits from before. */
    extras?: EmailExtras | null;
  } | null;
  /** The post-quantum reading of the front door (2026-12-04); `null` or absent on audits from before. */
  pq?: PqReading | null;
  /** CAA and DNSSEC of the host (2026-12-04); `null` or absent when not gathered. */
  dns?: DnsReading | null;
  /** The ACN TLS v2.0 checklist (2026-12-04); `null` when there is no HTTPS certificate or no data. */
  acn?: AcnReading | null;
  /** The active post-quantum probes of the hosts (public full audits, 2026-12-04); `null` when none ran. */
  pqSurface?: PqSurfaceReading | null;
  /** The post-quantum readiness level 0-4 with its reason, computed when read (2026-12-04). */
  pqReadiness?: PqReadinessReading | null;
  /** Post-quantum signature algorithms in the served certificate chain (2026-12-04); `null` or absent without a certificate. */
  pqCertificate?: PqCertificateReading | null;
  /** The audited host's HTTPS/SVCB record and Encrypted Client Hello (2026-12-04); `null` or absent when not read. */
  ech?: EchReading | null;
  /** Who can fix each finding (2026-12-04). */
  whoFixes?: { finding: string; fixer: { kind: FixerKind; name: string | null } }[];
  /** Concrete upgrade steps for the detected server software (2026-12-04). */
  hints?: { code: string; text: { en: string; it: string } }[];
};

export interface PqSignatureReading {
  algorithm: string;
  oid: string;
  family: string;
  in: string;
  keyAlgorithm?: string;
}

export interface PqCertificateReading {
  status: "pq" | "none" | "unknown";
  clientOffersPqSignatures: boolean | null;
  leaf: PqSignatureReading | null;
  chain: { depth: number; subject: string | null; pqSignature: PqSignatureReading }[];
  merkleTreeCertificates: "not_detectable";
  text: { en: string; it: string };
  prepare: { en: string[]; it: string[] };
}

export interface EchSummaryReading {
  httpsRecord: boolean | null;
  echPresent: boolean | null;
  echPq: boolean | null;
}

export interface EchReading extends EchSummaryReading {
  names: {
    name: string;
    lookup: "ok" | "failed";
    https: {
      priority: number;
      target: string;
      via: string | null;
      alpn: string[];
      port: number | null;
      ech: { present: boolean; configs: { kem: string | null; pq: boolean | null; publicName: string | null }[] };
    }[];
  }[];
  apex: ({ name: string } & EchSummaryReading) | null;
  informational: true;
  text: { en: string; it: string };
}

export type PqVerdict = "accepted" | "refused" | "unknown" | string;

export type PqHostReading = {
  host: string;
  role: string;
  reachable: boolean | null;
  protocol: string | null;
  group: string | null;
  hybrid: boolean | null;
  reason: string | null;
  priority?: number;
  starttls?: boolean | null;
  /** A third party a form of the page posts to (role stays `third_party`). */
  formTarget?: boolean;
};

export type PqSurfaceReading = {
  version: number;
  truncated: boolean;
  client: { lib: string; openssl: string | null; canOfferHybrid: boolean };
  main: {
    host: string | null;
    matrix: Record<string, PqVerdict> | null;
    classicalFallback: { x25519: PqVerdict; p256: PqVerdict } | null;
    preference: { verdict: string; hrr: string; group: string | null } | null;
    /** TLS 1.2-only server: the TLS 1.3 group probes are `not_applicable`, not a finding. */
    tls12Only?: boolean;
    reason: string | null;
  };
  hosts: PqHostReading[];
  mx: { status: "probed" | "off" | "none" | "unknown"; reason: string | null; hosts: PqHostReading[] };
  ct: { source: string; total: number; names: string[]; probed: number };
  keyReuse: { spkiSha256: string; hosts: string[] }[];
  dropped: { own: number; thirdParty: number };
};

export type PqReadinessReading = {
  level: 0 | 1 | 2 | 3 | 4 | null;
  label: string;
  reasonCode: string;
  reason: string;
  cappedAt: number | null;
  capReason: string | null;
  /** What the level's definition asks for and is not measured: `ssh` (3, 4), `jwks_rotation` (4). */
  notAssessed?: string[];
  lagging: string[];
  checks: { id: string; status: string; detail?: string | null }[];
  basis: "surface" | "basic";
};

export type FixerKind = "you" | "host" | "cdn" | "platform" | "mailProvider" | "nobodyYet";

export type EmailExtras = {
  dkim: {
    selectors: { selector: string; type: string | null; bits: number | null; revoked: boolean; testing: boolean }[];
    checked: number;
    failed: number;
    minRsaBits: number | null;
  } | null;
  mtaSts: { present: boolean | null; id: string | null; mode: string | null; mx: string[]; maxAge: number | null; policyError: string | null } | null;
  tlsRpt: { present: boolean | null; rua: string[] } | null;
  mx: string[] | null;
  mailProvider: string | null;
};

export type TlsClientReading = { lib: "openssl" | "node" | null; version: string | null; pqCapable: boolean | null };

export type PqReading = {
  frontDoor: {
    group: string | null;
    /** `true` a post-quantum group, `false` classical, `null` unknown (no client able to offer a hybrid group asked). */
    hybrid: boolean | null;
    status: "pq" | "classical" | "unknown";
    protocol: string | null;
    source: "openssl" | "node" | null;
  };
  splitHello: { result: "ok" | "fail" | "unknown"; classicOk: boolean | null; error: string | null };
  client: { main: TlsClientReading | null; probe: TlsClientReading | null };
};

export type DnsReading = {
  caa: { present: boolean; foundAt: string | null; issue: string[]; issuewild: string[]; iodef: string[] } | null;
  dnssec: { signed: boolean | null; algorithms: { id: number; name: string; deprecated: boolean }[]; validated: boolean | null } | null;
};

export type AcnReading = {
  source: string;
  checks: { id: "tlsVersion" | "hybridGroup" | "certificateKey" | "cipherSuite"; status: "pass" | "fail" | "unknown"; value: string | null }[];
  conformant: boolean | null;
  automation: { validityDays: number | null; acmeIssuer: string | null; automated: boolean | null };
};

/** The report of each tool, by id. `llms-txt-generator` has none: it answers 501. */
export type AuditToolReports = {
  blacklist: BlacklistToolReport;
  ssl: SslToolReport;
  schema: SchemaToolReport;
  "llms-txt": LlmsTxtToolReport;
  "robots-sitemap": RobotsSitemapToolReport;
  redirect: RedirectToolReport;
  "meta-tags": MetaTagsToolReport;
  speed: SpeedToolReport;
  techs: TechsToolReport;
  "broken-links": BrokenLinksToolReport;
};

/** Every tool that has a report. */
export type AuditToolReportId = keyof AuditToolReports;

/** `GET /tools/{check}/{id}`, and the `check` of the POST: where one check stands, and its `report`. */
export type AuditToolCheck = {
  id: string;
  /** The tool the request was made for; `null` when the page's audit was reused. */
  tool: AuditToolId | null;
  website: string;
  status: PublicScanStatus;
  /** There only while `queued`. */
  queue: { position: number; estimatedStartSeconds: number } | null;
  estimatedResultSeconds: number | null;
  /** `null` until it exists. */
  report: AuditToolReports[AuditToolReportId] | null;
  error: string | null;
  requestedAt: string;
  finishedAt: string | null;
  scanner: string | null;
  pollAfterMs: number;
};

/** The answer of `GET /tools/{check}/{id}`: the check, wrapped (the API reference lists its fields without the wrapper). */
export type AuditToolCheckResponse = { ok: true; check: AuditToolCheck };

/** The 201 (new check) or 200 (`created: false`, a recent shareable request reused) of `POST /tools/{check}`. */
export type AuditToolCreateResponse = {
  ok: true;
  created: boolean;
  retryAt: string | null;
  retryAfterSeconds: number | null;
  check: AuditToolCheck;
};

/* ---------- domains and known vulnerabilities (`/domains`, `/public-scans/{id}/vulnerabilities`, `/cves`) ---------- */

export type DomainStatus = "pending" | "verified" | "lost";

/** A domain of an account and the DNS TXT record that proves it. */
export type Domain = {
  id: string;
  domain: string;
  status: DomainStatus;
  record: { type: "TXT"; name: string; value: string };
  createdAt: string;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  lastError: "record_not_found" | "dns_error" | null;
};

export type CveSeverity = "critical" | "high" | "medium" | "low" | "none";

export type CveMatch = {
  id: string;
  title: string | null;
  severity: CveSeverity | null;
  cvss: number | null;
  vector: string | null;
  kev: boolean;
  exploited: boolean;
  fixedIn: string[];
  match: "affected" | "possible";
  reason: string;
  publishedAt: string | null;
  url: string;
};

export type SeverityCounts = { critical: number; high: number; medium: number; low: number; none: number };

/** Counts over every match of a group, computed before any cap. */
export type MatchStats = { total: number; kev: number; exploited: number; bySeverity: SeverityCounts };

export type TechVulnerabilities = {
  name: string;
  version: string | null;
  /** False: no version was detected, so `cves` are the product's newest published CVEs, all "possible". */
  versionDetected: boolean;
  categories: string[];
  cpe: string | null;
  /** "risk": a detected version, affected first, at most 50. "published": no version, newest first, at most 20. */
  order: "risk" | "published";
  cves: CveMatch[];
  /** Matches before the cap. */
  total: number;
  counts: SeverityCounts;
  /** Every match before the cap, split by kind. */
  affected: number;
  possible: number;
  kev: number;
  exploited: number;
  /** Points this technology's affected CVEs take off the Security score (its own cap included); from 2026-12-03. */
  scoreMalus?: number;
};

/** The audit at a glance, before any cap. `unversioned` is context (technologies with no detected version), not findings. */
export type VulnerabilitySummary = {
  technologies: number;
  withVersion: number;
  withoutVersion: number;
  mapped: number;
  affected: MatchStats;
  possible: MatchStats;
  unversioned: MatchStats;
};

export type CveAffectedRange = {
  source: "cvelist" | "cvenow";
  vendor: string | null;
  product: string | null;
  cpe: string | null;
  ecosystem: string | null;
  package: string | null;
  status: "affected" | "unaffected" | "unknown";
  versionExact: string | null;
  introduced: string | null;
  fixed: string | null;
  lastAffected: string | null;
  versionType: string | null;
};

export type CveDetail = {
  id: string;
  state: "published" | "rejected" | "withdrawn" | "merged";
  mergedInto: string | null;
  title: string | null;
  description: string | null;
  severity: CveSeverity | null;
  cvss: number | null;
  vector: string | null;
  cvssSource: string | null;
  cwe: string[];
  aliases: string[];
  kev: { added: string; due: string | null } | null;
  exploits: Record<string, number>;
  epssReached: string | null;
  ssvc: Record<string, unknown> | null;
  fixedIn: string[];
  references: { url: string; type: string | null }[];
  affected: CveAffectedRange[];
  publishedAt: string | null;
  modifiedAt: string | null;
  url: string;
};

/** `GET /domains`, `POST /domains`, `POST /domains/{id}/check`: `domains` or `domain`. */
export type DomainsResponse = {
  ok: true;
  domains?: Domain[];
  domain?: Domain;
  /** `POST /domains` when a verified domain of the account already covers the requested one: that domain's name, with no new row. */
  coveredBy?: string;
  message?: string;
};

/** `GET /public-scans/{requestId}/vulnerabilities`. */
export type VulnerabilitiesResponse = {
  ok: true;
  audit: { id: string; slug: string | null; website: string; scannedAt: string | null };
  summary: VulnerabilitySummary;
  /** Absent with `?summary=1`. */
  technologies?: TechVulnerabilities[];
  dataAsOf: string | null;
  attribution: string;
};

/** `GET /cves/{id}`. */
export type CveResponse = { ok: true; cve: CveDetail; attribution?: string };

/** `GET /cves?tech=`. */
export type CveListResponse = {
  ok: true;
  name: string;
  version: string | null;
  categories: string[];
  cpe: string | null;
  versionDetected?: boolean;
  order?: "risk" | "published";
  cves: CveMatch[];
  total: number;
  counts: SeverityCounts;
  affected?: number;
  possible?: number;
  kev?: number;
  exploited?: number;
  dataAsOf: string | null;
  attribution: string;
};

/** The refusal of the domain and vulnerability routes: `error` is a sentence, `code` the machine reason. */
export type AccountErrorResponse = {
  ok: false;
  error: string;
  code?: string;
  domain?: string;
  hint?: string;
  retryAfterSeconds?: number;
  /** `schedule_limit`: how many enabled schedules the account may hold. Codes of the notification routes: `invalid_input`, `opted_out`,
   * `content_policy`, `unresolvable`, `private_address`, `schedule_limit`, `channel_not_connected` (Telegram only), `schedule_not_found`,
   * `payload_too_large` (413), `rate_limited` (429, `retryAfterSeconds` and `Retry-After`), `send_failed` (502),
   * `telegram_unavailable` (503, may carry `retryAfterSeconds`) and `email_unavailable` (503). */
  limit?: number;
};

/* ---------- notifications (`/notifications*`) ---------- */

export type NotificationRuleId =
  | "auditFinished"
  | "scoreDrop"
  | "certificateExpiring"
  | "blacklisted"
  | "classificationChanged"
  | "rankChanged";

/** A weekly scheduled audit of a site. */
export type NotificationSchedule = {
  id: string;
  website: string;
  websiteKey: string;
  /** 1 = Monday ... 7 = Sunday (ISO). */
  weekday: number;
  /** "HH:MM", 24 hours. */
  time: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRequestId: string | null;
  lastError: string | null;
  createdAt: string;
  /** Enabled but beyond the oldest N enabled schedules the account's priority allows: it will not run. Always false while paused. */
  overLimit: boolean;
};

export type NotificationsView = {
  rules: Record<NotificationRuleId, boolean>;
  email: { enabled: boolean; address: string };
  telegram: { connected: boolean; linkedAt: string | null; botUsername: string | null };
  timezone: string;
  /** At least one verified or lost domain: certificateExpiring can fire. */
  ownsDomains: boolean;
  schedules: NotificationSchedule[];
  limits: { maxSchedules: number; used: number };
  eventSource: "audits";
};

/** The answer of the notification routes: the view, a telegram link, a test result or a schedule. */
export type NotificationsResponse = {
  ok: true;
  notifications?: NotificationsView;
  telegram?: { deepLink: string; code: string; expiresAt: string };
  sent?: { channel: "telegram" | "email" };
  schedule?: NotificationSchedule;
  created?: boolean;
  removed?: boolean;
};
