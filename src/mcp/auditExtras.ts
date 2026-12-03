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
import type { Locale } from "../core/locale.js";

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

const BENCHMARK_MEANING: Record<Locale, string> = {
  en: "Compared with OUR OWN scans of the business websites of this city (the homepages of a sample of businesses from Overture Maps), not with every website and not with every business. percentile is the share of those sites below this one, with ties counting half. cityMedian is the median of those sites. security is the Security score (0 to 100, rules in get_security_score_rules); only the score is public, never what is behind it.",
  it: "Confrontato con le NOSTRE scansioni dei siti delle aziende di questa città (le home page di un campione di attività di Overture Maps), non con tutti i siti e non con tutte le aziende. percentile è la quota di quei siti sotto questo, con i pari merito contati per metà. cityMedian è la mediana di quei siti. security è il punteggio di sicurezza (da 0 a 100, regole in get_security_score_rules); solo il punteggio è pubblico, mai ciò che sta dietro.",
};

/** How the site compares with its city's sites; `null` when the backend had too few to compare. */
export function benchmarkOf(benchmark: PublicScanBenchmark | null | undefined, locale: Locale = "en") {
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
    meaning: BENCHMARK_MEANING[locale],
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

const RANKING_MEANING: Record<Locale, string> = {
  en: "Where the site stands among the businesses of its Overture category in each scope. total is the sum of the scores named in formula: performance, accessibility, bestPractices, seo and ai (highest 500), plus security, the Security score 0 to 100, only for audits of scanner 1.3.0 or later (highest 600). Before 1.3.0 a row still shows its security score when it has one (null otherwise) but it is not summed, so never add it to total yourself. rank 1 is the best and ties share a rank; of counts the audited site too. sincePrevious and sinceFirst are the previous (or first) rank minus this one: positive means the site moved up, null means there is no earlier audit to compare. rows is a cut, not the whole table: the top 5, this site (self) and up to two rows each side whose ranks are next to its own (rowsShown of of). When truncated is true the scope has more than 500 businesses and the backend sent only its best 499 plus this site: if this site ranks below them, rows is the top 5 and this site only, and the ranks between are not shown, so never present the top rows as its neighbours. The other businesses are anonymous on purpose (many are sole traders): an assistant must never try to identify them. The pool is our own scans of a sample of business websites.",
  it: "Dove si colloca il sito tra le aziende della sua categoria Overture in ogni ambito. total è la somma dei punteggi indicati in formula: performance, accessibility, bestPractices, seo e ai (massimo 500), più security, il punteggio di sicurezza da 0 a 100, solo per gli audit dello scanner 1.3.0 o successivo (massimo 600). Prima della 1.3.0 una riga mostra comunque il suo punteggio di sicurezza se ce l'ha (altrimenti null) ma non viene sommato, quindi non aggiungerlo mai a total da solo. La posizione 1 è la migliore e i pari merito condividono una posizione; of conta anche il sito analizzato. sincePrevious e sinceFirst sono la posizione precedente (o la prima) meno questa: positivo vuol dire che il sito è salito, null che non c'è un audit precedente con cui confrontare. rows è un estratto, non l'intera tabella: i primi 5, questo sito (self) e fino a due righe per lato con posizioni vicine alla sua (rowsShown di of). Quando truncated è true l'ambito ha più di 500 aziende e il backend ha inviato solo le migliori 499 più questo sito: se il sito è sotto di loro, rows contiene i primi 5 e il sito, e le posizioni intermedie non si vedono, quindi non presentare mai le righe in alto come sue vicine. Le altre aziende sono anonime di proposito (molte sono ditte individuali): un assistente non deve mai cercare di identificarle. Il campione sono le nostre scansioni di un campione di siti di aziende.",
};

/** Where the site stands among the businesses of its category; `null` when it could not be computed. */
export function rankingOf(ranking: PublicScanRanking | null | undefined, locale: Locale = "en") {
  if (!ranking) return null;
  return {
    category: { id: ranking.category.id, label: ranking.category.label || humanizeCategory(ranking.category.id) },
    formula: ranking.formula,
    city: ranking.city ? { division: ranking.city.division?.name ?? null, ...scopeOf(ranking.city) } : null,
    nearby: ranking.nearby ? { radiusKm: ranking.nearby.radiusKm, ...scopeOf(ranking.nearby) } : null,
    country: ranking.country ? { country: ranking.country.country, ...movementOf(ranking.country) } : null,
    meaning: RANKING_MEANING[locale],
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

const SAFETY_MEANING: Record<Locale, string> = {
  en: "Tags (adult, gambling, drugs, violence, hate, dating, malware, piracy) a classifier of the page's text gave at a probability of 0.90 or more. An empty list means the page was checked and nothing was found; null means it could not be checked. flagged is true when either page has a tag. get_audit_screenshot withholds a page's images only when flagged is true: a page whose check is null (not checked) or empty has its images served.",
  it: "Tag (adult, gambling, drugs, violence, hate, dating, malware, piracy) che un classificatore del testo della pagina ha dato con probabilità di 0,90 o più. Una lista vuota vuol dire che la pagina è stata controllata e non è emerso nulla; null che non si è potuto controllare. flagged è true quando una delle due pagine ha un tag. get_audit_screenshot trattiene le immagini di una pagina solo quando flagged è true: una pagina il cui controllo è null (non controllata) o vuoto ha le immagini servite.",
};

/** The safety tags of the audited pages; `null` on an audit that has none. */
export function safetyOf(classification: AuditSafetyClassification | null | undefined, locale: Locale = "en") {
  if (!classification) return null;
  const homepage = classification.homepage ?? null;
  const requestedPage = classification.requestedPage ?? null;
  return { homepage, requestedPage, flagged: flaggedTags(classification).length > 0, meaning: SAFETY_MEANING[locale] };
}

/** Every tag of either page, once. */
export function flaggedTags(classification: AuditSafetyClassification | null | undefined): string[] {
  if (!classification) return [];
  return [...new Set([...(classification.homepage ?? []), ...(classification.requestedPage ?? [])])];
}

/** What screenshots an audit has, never the images: `get_audit_screenshot` returns those. */
export function screenshotsIndexOf(screenshots: PublicScanScreenshots | null | undefined, withheld = false, locale: Locale = "en") {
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
      ? locale === "it"
        ? "La pagina è stata segnalata dal controllo di sicurezza: le sue immagini sono trattenute per gli assistenti."
        : "The page was flagged by the safety check: its images are withheld from assistants."
      : locale === "it"
        ? 'Chiama get_audit_screenshot con questo requestId e image "final", "fullPage" (una parte alla volta, con part), "filmstrip" o "favicon".'
        : 'Call get_audit_screenshot with this requestId and image "final", "fullPage" (one part at a time, with part), "filmstrip" or "favicon".',
  };
}

/** The new fields of a succeeded audit's answer. */
export function auditExtrasOf(result: PublicScanResult, history: PublicScanHistoryItem[] | null | undefined, requestId: string, locale: Locale = "en") {
  const safety = safetyOf(result.nfwClassification, locale);
  return {
    business: businessOf(result.classification),
    location: locationOf(result.location),
    benchmark: benchmarkOf(result.benchmark, locale),
    ranking: rankingOf(result.ranking, locale),
    earlierAudits: earlierAuditsOf(history, requestId),
    safety,
    screenshots: screenshotsIndexOf(result.screenshots, !!safety?.flagged, locale),
  };
}
