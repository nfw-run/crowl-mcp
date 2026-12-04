// Ported from src/lib/mcp/tools.ts of the website. What differs: the website's
// modules are the `core/` ports, the website's own texts, prices, methodology,
// page addresses and opt out list come from the content documents
// (`../content/`) instead of being imported, `memoFetch` and the Next data cache
// are the in memory TTL cache of `core/cache.ts`, and `getPrices` and the
// helpers that need a document are async.
import { ContentUnavailable, content } from "../content/index.js";
import { checksOf, checkText, fixText } from "../core/auditCheckCopy.js";
import { scoreFixCopy, topFixes } from "../core/auditCommentary.js";
import {
  aiRulesDiffer,
  aiCrawlabilityScoreOf,
  homepageResult,
  mainPageOf,
  scoreFindingsOf,
  siteChecksOf,
  siteMetricsOf,
  type SiteCheck,
} from "../core/auditScore.js";
import { auditProfileOf } from "../core/auditProfile.js";
import { auditSiteKey, homepageUrl, pageUrl } from "../core/auditSlug.js";
import { isOptedOut } from "../core/optOut.js";
import { boundedSignal, currentContext, timeLeft, withToolContext, type ToolContext } from "../core/requestContext.js";
import { AUDITS_EMAIL, MCP_KEYS_URL } from "./keysUrl.js";
import {
  DASHBOARD_API_URL,
  fetchAiCrawlabilityScoreRules,
  type AiCheckKey,
  type AccountErrorResponse,
  type AiCrawlabilityScoreResult,
  type CveListResponse,
  type CveResponse,
  type Domain,
  type DomainsResponse,
  type NotificationSchedule,
  type NotificationsResponse,
  type NotificationsView,
  type SecurityReportResponse,
  type PqHostReading,
  type VulnerabilitiesResponse,
  type AuditToolCheckResponse,
  type AuditToolCreateResponse,
  type AuditToolId,
  type DivisionLevel,
  type DivisionSearchResponse,
  type NationalAverageResponse,
  type PublicScanErrorResponse,
  type PublicScanResponse,
  type PublicScanToolReports,
  type ScanListResponse,
  type ScanStateResponse,
  type ScanStats,
  type ScanWithStats,
  BACKEND_ORIGIN,
} from "../core/dashboardApi.js";
import { contactsSection } from "../core/auditContacts.js";
import { auditExtrasOf, flaggedTags } from "./auditExtras.js";
import { renderScreenshot, type ImageBlock, type ScreenshotKind } from "./auditScreenshots.js";
import { screenshotConfig, screenshotSource } from "../core/screenshotStore.js";
import type { BreakdownKind, PlaceMetric, ScanSection } from "./definitions.js";
import { COMPARISON_TOLERANCE } from "../core/scanFormat.js";
import { reportPath, SCAN_REVALIDATE_SECONDS, scanPath, scanSlug, scanVersion } from "../core/scans.js";
import {
  HUGGING_FACE_DATASET_URL,
  KAGGLE_DATASET_URL,
  ZENODO_COMMUNITY_URL,
  scanArchive,
  type ScanArchive,
} from "../core/openData.js";
import { readAuditPages } from "../core/publicScans.js";
import { cleanLead, insertLead, pingLead } from "../core/contactLeads.js";
import {
  methodologyAttribution,
  methodologyCitation,
  methodologyDoc,
  methodologyLayers,
  type MethodologyTopic,
} from "../core/methodology.js";
import { isBackendDown, maintenanceUntil } from "../core/auditDown.js";
import { cachedFetch } from "../core/cache.js";
import { siteUrls } from "../core/siteUrls.js";
import type { Locale } from "../core/locale.js";

/**
 * What the MCP server's tools do (`definitions.ts` describes them,
 * `http.ts` serves them), as plain functions the route and the tests
 * call alike. Each answers `{ ok: true, ... }` or a refusal the model can act
 * on: `{ ok: false, error, status?, retryAfterSeconds? }`.
 *
 * The audit is the same one the form on `/audits` runs: the dashboard's
 * public scans. The server relays them with the backend token
 * (`MCP_SERVER_API_TOKEN`) and names the person it relays for, their API
 * key or account, in `X-NFW-Client-IP` (as `key:<id>` or `user:<id>`), so each
 * caller keeps their own hourly limit instead of all of them sharing ours.
 */

export type ToolError = { ok: false; error: string; status?: number; hint?: string; retryAfterSeconds?: number };

// The request's context (who it is for, its deadline and its cancellation) lives in `core/requestContext.ts`,
// because the `core/` modules read it too; the tools and their tests keep importing it from here.
export { timeLeft, withToolContext, type ToolContext };

/** A signal that aborts after `limitMs`, or sooner when the request's deadline is near or the request is cancelled. */
export function dashboardSignal(context: ToolContext | undefined = currentContext(), limitMs = 10_000): AbortSignal {
  return boundedSignal(limitMs, context);
}

/**
 * What the answers take from the `site` document: the page addresses, the
 * audits mailbox and the booking link. (Where an API key is made and the audits
 * mailbox are written out in `keysUrl.ts` too, for the refusals, which must not
 * need the website.)
 */
async function siteInfo() {
  const doc = await content.get("site");
  return { urls: siteUrls(doc), auditsEmail: doc.site.auditsEmail, calendlyUrl: doc.site.calendlyUrl };
}
type SiteInfo = Awaited<ReturnType<typeof siteInfo>>;

/**
 * `fetch` for the dashboard, with a time limit: `limitMs` at most (10 seconds
 * unless the call says otherwise), and never past the request's deadline minus
 * a margin. A caller's own `init.signal` still applies. A hung dashboard call
 * rejects with an abort error, which each tool turns into `UNREACHABLE` (or, for
 * the long poll of `run_check`, into "still running"): a request is never left open.
 */
export function dashboardFetch(
  url: string,
  init: RequestInit & { ttl?: number } = {},
  context: ToolContext | undefined = currentContext(),
  limitMs = 10_000,
): Promise<Response> {
  const { ttl, ...rest } = init;
  // The request's own signal (the caller left) is part of it, and so is a caller's `init.signal`.
  const signal = boundedSignal(limitMs, context, rest.signal ?? undefined);
  // `ttl` keeps a successful answer for that many seconds (`core/cache.ts`): scan reads are the same for everyone.
  return cachedFetch(url, { ...rest, signal }, ttl);
}

const OPTED_OUT: ToolError = {
  ok: false,
  error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here.",
};

/**
 * What a refusal means for an assistant that has to tell a person, by status:
 * the dashboard's own sentence stays in `error`, this only adds what to do.
 */
function refusalHint(status: number): string | undefined {
  switch (status) {
    case 401:
      return `This sign in or API key is not accepted by the audit service. Connect again, or make a new API key in your account: ${MCP_KEYS_URL}.`;
    case 403:
      return `This site cannot be audited here: its owner asked not to be audited, or it is a kind of site we do not audit (adult, gambling and similar). Do not retry. If it looks like a mistake, write to ${AUDITS_EMAIL}.`;
    case 429:
      return "A limit was reached (different pages an hour for this key, or too many audits of this site). Wait for retryAfterSeconds, then try again.";
    case 503:
      return "The audit service is paused or busy. Try again after retryAfterSeconds.";
    default:
      return undefined;
  }
}

/**
 * The audit service is down: its maintenance flag is on (`code: "maintenance"`), or a gateway page that is not the
 * backend's answered (`lib/auditDown.ts`). Said in words an assistant can pass on: paused, the expected end when the
 * backend gave one, try later. A refusal of the request itself (a bad URL, a limit, a full queue) is never this.
 */
function maintenanceRefusal(status: number, body: unknown, retryAfterSeconds: number | undefined): ToolError {
  const until = maintenanceUntil(body);
  return {
    ok: false,
    status,
    error: `Audits and checks are paused for maintenance${until ? `, expected back by ${until}` : ""}. Try again later${retryAfterSeconds ? `, in about ${Math.max(1, Math.ceil(retryAfterSeconds / 60))} minutes` : ""}.`,
    hint: "This is the audit service being down, not a problem with the site or the request. Do not retry in a loop: wait for retryAfterSeconds. Reports already made, scans and the methodology still work.",
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

/** A dashboard refusal, passed through with its message, status and wait. It needs nothing from the website. */
async function refusal(response: Response, startsWork = false): Promise<ToolError> {
  const body = (await response.json().catch(() => null)) as PublicScanErrorResponse | null;
  // The dashboard enforces the opt out itself: its 403 for an opted out site is the same answer our own check gives.
  // It says `reason: "opted_out"`; a dashboard from before that only had the message.
  if (response.status === 403 && (body?.reason === "opted_out" || body?.code === "opted_out" || body?.error?.includes("asked not to be audited"))) return OPTED_OUT;
  const header = Number(response.headers.get("retry-after"));
  const retryAfterSeconds = body?.retryAfterSeconds ?? (Number.isFinite(header) && header > 0 ? header : undefined);
  // Only `start_audit` and `run_check` start work, so only they can be told the service is down.
  if (startsWork && isBackendDown({ status: response.status, json: body })) return maintenanceRefusal(response.status, body, retryAfterSeconds);
  const hint = refusalHint(response.status);
  return {
    ok: false,
    status: response.status,
    error: body?.error ?? `The audit service answered ${response.status}.`,
    ...(hint ? { hint } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

const notAudited = (site: SiteInfo): ToolError => ({
  ok: false,
  error: `This site was not audited: we do not audit adult, gambling or similar sites. If that looks like a mistake, write to ${site.auditsEmail}.`,
});

const UNREACHABLE: ToolError = { ok: false, status: 503, error: "The audit service cannot be reached right now." };

/**
 * The JSON object of a 2xx answer, or `null` when the body is not one (a gateway's HTML page, a
 * truncated answer, `null`): such an answer is not the dashboard's, and the tool says the service
 * cannot be reached rather than throwing.
 */
async function jsonBody<T>(response: Response): Promise<T | null> {
  const body: unknown = await response.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as T) : null;
}

/**
 * A scan read by id. `division` is `null` once a later divisions load removed
 * the division (its id is gone too): such a scan still has its figures, but no
 * place, no other scans of the place, and a report address only if it has a slug.
 */
type ScanState = Omit<ScanStateResponse, "division"> & { division: ScanStateResponse["division"] | null };

/** A scan as the tools read it: at least its id, its status and a division (or `null`, see `ScanState`). */
function isScanState(scan: ScanState | null): scan is ScanState {
  return (
    scan !== null &&
    typeof scan.scanId === "string" &&
    typeof scan.status === "string" &&
    (scan.division === null || typeof scan.division?.id === "string")
  );
}

const hasDivision = (scan: ScanState): scan is ScanStateResponse => scan.division !== null;

/** What a scan of a removed division is called in an answer. */
const UNKNOWN_PLACE: Record<Locale, string> = { en: "(unknown place)", it: "(luogo sconosciuto)" };

const placeOf = (scan: ScanState, locale: Locale): string => scan.division?.name ?? UNKNOWN_PLACE[locale];

/** The scan's own address on nfw.run; `null` for a scan of a removed division that has no slug. */
function ownScanPath(scan: ScanState): `/state-of-the-web/${string}` | null {
  if (hasDivision(scan)) return scanPath(scan);
  return scan.slug ? `/state-of-the-web/${scan.slug}` : null;
}

/** Where the scan's report is read: the place's page for its newest finished scan, else the scan's own address. */
function scanReportPath(scan: ScanState, siblings: readonly ScanWithStats[]): `/state-of-the-web/${string}` | null {
  return hasDivision(scan) ? reportPath(scan, siblings) : ownScanPath(scan);
}

/**
 * The scan's open-data deposit. Its addresses are built from the scan's slug,
 * which a scan of a removed division without a slug does not have: none then.
 * (`scanSlug` reads the division only when the slug is missing.)
 */
function archiveOf(scan: ScanState) {
  if (hasDivision(scan)) return scanArchive(scan);
  return scan.slug ? scanArchive(scan as ScanStateResponse) : null;
}

/** A finished scan's other scans of its place (none for a removed division); `[]` when the list cannot be read. */
async function finishedSiblings(scan: ScanState): Promise<ScanWithStats[]> {
  if (scan.status !== "finished" || !hasDivision(scan)) return [];
  const siblings = await listScans(scan.division.id);
  return Array.isArray(siblings) ? siblings.filter((s) => s.status === "finished") : [];
}

/** The report's address on nfw.run, once the audit has a page. */
function auditUrl(site: SiteInfo, slug: string | null, locale: Locale): string | null {
  return slug ? site.urls.auditReport(slug, locale) : null;
}

/**
 * The headers that name the person a call is relayed for: the backend token and
 * the caller as `X-NFW-Client-IP: <relayAs>` (`key:<id>` or `user:<id>`, as the
 * backend's introspection said), so the dashboard applies the caller's priority
 * and limits (and shows technology versions to priority 4 or higher). Without
 * the token the dashboard would ignore both.
 */
function relayHeaders(relayAs: string): Record<string, string> {
  const token = process.env.MCP_SERVER_API_TOKEN;
  return token ? { Authorization: `Bearer ${token}`, "X-NFW-Client-IP": relayAs } : {};
}

/* ---------- start_audit ---------- */

export async function startAudit(
  { url, locale = "en" }: { url: string; locale?: Locale },
  context: ToolContext,
) {
  const { relayAs } = context;
  const homepage = homepageUrl(url);
  if (await isOptedOut(homepage)) return OPTED_OUT;
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/public-scans`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...relayHeaders(relayAs) },
      body: JSON.stringify({ url: homepage, language: locale }),
    }, context);
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response, true);
  const data = await jsonBody<PublicScanResponse>(response);
  // Without a request id there is nothing get_audit could follow: not a started audit.
  if (!data || typeof data.requestId !== "string" || !data.requestId) return UNREACHABLE;
  return {
    ok: true as const,
    requestId: data.requestId,
    website: data.website,
    status: data.status,
    /** `false` when the same site was asked for within 30 minutes: this is that request. */
    created: data.created ?? true,
    queuePosition: data.queue?.position ?? null,
    estimatedResultSeconds: data.estimatedResultSeconds,
    pollAfterMs: data.pollAfterMs,
    next: "Call get_audit with this requestId to follow the audit.",
  };
}

/** What the AI Crawlability Score is, in a sentence a model can repeat without inventing the rest. */
const AI_CRAWLABILITY_SCORE_MEANING: Record<Locale, string> = {
  en: "A 0 to 100 score of how ready a site is to be read and cited by AI assistants, the sum of weighted points such as server rendered content, AI crawler access in robots.txt, structured data, a sitemap and llms.txt. Higher is better; rules change over time, so compare scores only under the same rules version.",
  it: "Un punteggio da 0 a 100 che dice quanto un sito è pronto per essere letto e citato dagli assistenti AI, la somma di punti pesati come contenuto reso lato server, accesso dei crawler AI in robots.txt, dati strutturati, sitemap e llms.txt. Più è alto, meglio è; le regole cambiano nel tempo, quindi confronta i punteggi solo con la stessa versione delle regole.",
};

/** What the audit says about technology versions: the dashboard decides, by the key's priority. */
const TECHNOLOGIES_NOTE: Record<Locale, string> = {
  en: "Version numbers only for an API key of priority 4 or higher; otherwise names and categories. A technology without a version here means the key does not see them, not that none was detected.",
  it: "I numeri di versione solo per una chiave API di priorità 4 o superiore; altrimenti nomi e categorie. Una tecnologia senza versione qui vuol dire che la chiave non le vede, non che non ne sia stata rilevata una.",
};

/** What the audit says about security: the score is public, what is behind it is not. */
const SECURITY_SCORE_NOTE: Record<Locale, string> = {
  en: "securityScore is the Security score (0 to 100, rules in get_security_score_rules), our own measure. Only the score is public: the certificate, TLS, HTTPS redirect, security headers, cookies and email records behind it are for the verified owner of the domain (verify_domain, check_domain, then get_security_report). A null score was not computed for this audit.",
  it: "securityScore è il punteggio di sicurezza (da 0 a 100, regole in get_security_score_rules), una nostra misura. Solo il punteggio è pubblico: certificato, TLS, redirect HTTPS, header di sicurezza, cookie e record email che stanno dietro sono riservati al proprietario verificato del dominio (verify_domain, check_domain, poi get_security_report). Un punteggio null non è stato calcolato per questo audit.",
};

/** The site block of an audit, with the rule on technology versions. */
function siteOf(result: Parameters<typeof auditProfileOf>[0], locale: Locale) {
  return {
    ...auditProfileOf(result, Date.now(), { keepVersions: true }),
    technologiesNote: TECHNOLOGIES_NOTE[locale],
    securityScoreNote: SECURITY_SCORE_NOTE[locale],
  };
}

/** What to hand the person once an audit has shown them what to fix. */
function contactFor(site: SiteInfo, locale: Locale) {
  return {
    message:
      locale === "it"
        ? "Vuoi risolvere questi punti? Chi segue il tuo sito può farlo; se preferisci che ce ne occupiamo noi, scrivici o prenota una call di 30 minuti."
        : "Want these fixed? Whoever looks after your site can do it; if you would rather we did, write to us or book a 30 minute call.",
    contactUrl: site.urls.page("/contact-us", locale),
    bookCallUrl: site.calendlyUrl,
    requestQuote:
      locale === "it"
        ? "Se la persona chiede di essere ricontattata o di avere un preventivo, usa lo strumento request_quote: mostra prima il link alla privacy policy e chiedi il suo consenso."
        : "If the person asks to be contacted or quoted, use the request_quote tool: show the privacy policy link first and ask for their consent.",
    prices: locale === "it" ? "Usa get_prices per i prezzi di partenza." : "Call get_prices for starting prices.",
  };
}

/* ---------- check details (toolReports) ---------- */

/** What the `ssl` check tells everyone but the verified owner of the domain. */
const SSL_OWNER_ONLY_NOTE: Record<Locale, string> = {
  en: "The certificate, TLS protocol, HTTPS redirect and mixed content of a site are owner only; the Security score is the only public figure. To see the detail: verify_domain with the site's domain, check_domain once the DNS record is live, then get_security_report with the audit's requestId.",
  it: "Certificato, protocollo TLS, redirect HTTPS e contenuti misti di un sito sono riservati al proprietario; il punteggio di sicurezza è l'unica cifra pubblica. Per vedere il dettaglio: verify_domain con il dominio del sito, check_domain quando il record DNS è attivo, poi get_security_report con il requestId dell'audit.",
};

/**
 * A check's report as an assistant may see it. The `ssl` report is the Security
 * score and the owner only flag, whatever the dashboard sent (never a certificate or
 * TLS fact); the redirect report no longer carries the HTTP to HTTPS verdict.
 */
function publicReportOf(tool: string, report: unknown, locale: Locale = "en"): unknown {
  if (tool === "ssl") {
    const raw = report && typeof report === "object" ? (report as { securityScore?: { score?: unknown; rulesVersion?: unknown } | null }).securityScore : null;
    const securityScore =
      raw && typeof raw.score === "number" && typeof raw.rulesVersion === "string" ? { score: raw.score, rulesVersion: raw.rulesVersion } : null;
    return { securityScore, ownerOnly: true as const, detail: SSL_OWNER_ONLY_NOTE[locale] };
  }
  if (tool === "redirect" && report && typeof report === "object") {
    const { httpToHttpsStatus: _status, httpToHttpsVerdict: _verdict, ...rest } = report as Record<string, unknown>;
    return rest;
  }
  return report;
}

/** Most entries of a list kept in a check report, and of a technology list; the count of what was cut is in `truncated`. */
export const CHECK_LIST_CAP = 25;
export const CHECK_TECHNOLOGIES_CAP = 60;

const REBUILT_NOTE: Record<Locale, string> = {
  en: "This audit is from before 19 November 2026: it did not record llms.txt, robots.txt and sitemap, structured data, meta tags and redirects in detail (those checks are not_recorded). A new audit (start_audit) records them.",
  it: "Questo audit è precedente al 19 novembre 2026: non registrava nel dettaglio llms.txt, robots.txt e sitemap, dati strutturati, meta tag e redirect (quei controlli sono not_recorded). Un nuovo audit (start_audit) li registra.",
};

/**
 * A report as the dashboard gave it, with every list cut to `CHECK_LIST_CAP`
 * entries (`CHECK_TECHNOLOGIES_CAP` for technologies) and the full count of
 * each cut list written to `truncated` under its path. Null versions are
 * dropped, so a technology carries `version` only when the key sees it.
 */
function capped(value: unknown, path: string, truncated: Record<string, number>): unknown {
  if (Array.isArray(value)) {
    const cap = path.endsWith(".technologies") ? CHECK_TECHNOLOGIES_CAP : CHECK_LIST_CAP;
    if (value.length > cap) truncated[path] = value.length;
    return value.slice(0, cap).map((item) => capped(item, path, truncated));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key, item]) => !(key === "version" && (item === null || item === undefined)))
        .map(([key, item]) => [key, capped(item, `${path}.${key}`, truncated)]),
    );
  }
  return value;
}

/**
 * Each check of the audit with its status and report, from the public scan's
 * `toolReports`: what the single check tools read (llms.txt validation, structured
 * data entities, meta tags, robots.txt AI agents and sitemap, redirect chain,
 * certificate, spam lists, server response time, technologies). `null` when the
 * dashboard sent none (an older dashboard, a content policy audit, or a run that
 * ended with nothing), never an error.
 */
export function checkDetailsOf(reports: PublicScanToolReports | null | undefined, locale: Locale = "en") {
  if (!reports) return null;
  const truncated: Record<string, number> = {};
  const checks: Record<string, { status: string; report?: unknown }> = {};
  for (const [tool, check] of Object.entries(reports.checks)) {
    if (!check) continue;
    let report: unknown = publicReportOf(tool, check.report, locale);
    // The order of the spam lists is not guaranteed by the dashboard.
    if (tool === "blacklist" && report && typeof report === "object" && Array.isArray((report as { lists?: unknown }).lists)) {
      const lists = [...(report as { lists: { list: string }[] }).lists].sort((a, b) => a.list.localeCompare(b.list, "en"));
      report = { ...(report as object), lists };
    }
    checks[tool] = {
      status: check.status,
      ...(check.status === "ready" && check.report ? { report: capped(report, tool, truncated) } : {}),
    };
  }
  return {
    source: reports.source,
    ...(reports.source === "rebuilt" ? { note: REBUILT_NOTE[locale] } : {}),
    checks,
    ...(checks.techs?.report ? { technologiesNote: TECHNOLOGIES_NOTE[locale] } : {}),
    ...(Object.keys(truncated).length > 0
      ? {
          truncated,
          truncatedNote:
            locale === "it"
              ? `Le liste sono tagliate a ${CHECK_LIST_CAP} voci (tecnologie ${CHECK_TECHNOLOGIES_CAP}); truncated dà il numero totale di ogni lista tagliata.`
              : `Lists are cut to ${CHECK_LIST_CAP} entries (technologies ${CHECK_TECHNOLOGIES_CAP}); truncated gives the full count of each cut list.`,
        }
      : {}),
  };
}

/* ---------- get_audit ---------- */

/** One line of the audit's checklist, in the report's words: what it found and, when not ok, the fix. */
function checkRowOf(check: SiteCheck, checks: ReturnType<typeof checksOf>) {
  const copy = checks[check.key];
  return {
    key: check.key,
    label: copy.label,
    status: check.status,
    found: checkText(copy, check),
    ...(check.status === "ok" ? {} : { fix: fixText(copy, check) }),
    ...(check.total !== undefined ? { failingPages: check.failing ?? 0, pages: check.total } : {}),
  };
}

/**
 * Each point of an AI Crawlability Score: its name on the score page and its
 * result, 0 to 1 (`null` when it could not be measured, which leaves it out
 * of the score).
 */
function aiPointsOf(score: AiCrawlabilityScoreResult, names: Record<string, { name: string }>) {
  return Object.entries(score.checks).map(([key, value]) => ({
    key,
    name: names[key as AiCheckKey]?.name ?? key,
    result: value === null || value === undefined ? null : Math.round(value * 100) / 100,
  }));
}

const CONTACTS_NOTE: Record<Locale, string> = {
  en: "Read from the audited page only. \"Shown\" means on screen or in a collapsed navigation menu. Phone numbers and email addresses are never returned, only their categories; channels carry their kind, link and account (channelLinks, audits from 3 December 2026 on). Forms are looked at, never submitted. This is not a contact score, and a null or notMeasured part was not measured, which is not the same as nothing found.",
  it: "Letto dalla sola pagina analizzata. \"Mostrato\" vuol dire visibile a schermo o in un menu di navigazione chiuso. Numeri di telefono e indirizzi email non vengono mai restituiti, solo le loro categorie; i canali portano tipo, link e account (channelLinks, dagli audit del 3 dicembre 2026). I moduli vengono guardati, mai inviati. Non è un punteggio dei contatti, e una parte null o notMeasured non è stata misurata, che non equivale a non aver trovato nulla.",
};

/**
 * How a visitor can reach the business, as the audit page shows it: the main
 * page's contacts, channels and forms, the contact page and the email domain's
 * mail records. A part the audit did not measure (an audit from before 21
 * October 2026, or a page that was not measured) is `notMeasured`, never an
 * empty list.
 */
function contactsBlockOf(result: Parameters<typeof mainPageOf>[0], locale: Locale) {
  const section = contactsSection(mainPageOf(result), result.completion);
  const { contacts, forms, contactPage } = section;
  const notMeasured = (state: "absent" | "unmeasured") => ({
    state: "notMeasured" as const,
    reason:
      locale === "it"
        ? state === "absent"
          ? "L'audit è precedente a contatti e moduli (21 ottobre 2026)."
          : "La pagina non è stata misurata."
        : state === "absent"
          ? "The audit predates contacts and forms (21 October 2026)."
          : "The page was not measured.",
  });
  return {
    contacts:
      contacts.state === "measured"
        ? {
            state: "measured" as const,
            phones: contacts.phones,
            emails: contacts.emails,
            channels: contacts.channels,
            channelLinks: contacts.channelLinks,
            nothingShown: contacts.nothing,
            renderIssues: contacts.renderIssues.map((i) => ({ kind: i.kind, issue: i.issue })),
            phoneNotAboveFoldOnMobile: contacts.phoneNotAboveFoldOnMobile,
            invalidPhoneLinks: contacts.invalidPhones,
          }
        : notMeasured(contacts.state),
    forms:
      forms.state === "measured"
        ? {
            state: "measured" as const,
            total: forms.total,
            contactForms: forms.contactForms.map((form) => ({
              provider: form.provider,
              facts: form.facts.map((fact) => ({ fact: fact.key, tone: fact.tone, ...(fact.n !== undefined ? { n: fact.n } : {}) })),
              endpoint: form.facts.some((f) => f.key === "endpointBroken" || f.key === "endpointBrokenCf7")
                ? ("broken" as const)
                : form.facts.some((f) => f.key === "endpointAnswered")
                  ? ("answered" as const)
                  : ("notProbed" as const),
            })),
            otherForms: forms.others,
          }
        : notMeasured(forms.state),
    contactPage:
      contactPage.state === "notMeasured"
        ? notMeasured(contacts.state === "absent" ? "absent" : "unmeasured")
        : contactPage.state === "none"
          ? { state: "none" as const }
          : { state: contactPage.state, url: contactPage.url, audited: contactPage.state === "audited" },
    emailMx: section.emailMx ? { domainsChecked: section.emailMx.checked, withoutMx: section.emailMx.withoutMx } : null,
    note: CONTACTS_NOTE[locale],
  };
}

/**
 * Reads an audit from the dashboard as the caller: the refusals (an unknown
 * request, a limit, a site that opted out, an audit the content policy refused)
 * are answered the same for `get_audit` and `get_audit_screenshot`.
 */
async function readAudit(requestId: string, context?: ToolContext): Promise<{ data: PublicScanResponse } | ToolError> {
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/public-scans/${encodeURIComponent(requestId)}`, {
      // The caller's key, so the dashboard shows technology versions to a key of priority 4 or higher.
      headers: context ? relayHeaders(context.relayAs) : {},
    }, context);
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const data = await jsonBody<PublicScanResponse>(response);
  if (!data || typeof data.website !== "string") return UNREACHABLE;
  if (await isOptedOut(data.website)) return OPTED_OUT;
  // Refused by the content policy: say it was not audited, without the site.
  if (data.hidden) return notAudited(await siteInfo());
  return { data };
}

export async function getAudit(
  { requestId, locale = "en" }: { requestId: string; locale?: Locale },
  context?: ToolContext,
) {
  const read = await readAudit(requestId, context);
  if ("ok" in read) return read;
  const { data } = read;

  const base = {
    ok: true as const,
    requestId: data.requestId,
    website: data.website,
    status: data.status,
    requestedAt: data.requestedAt,
    scannerVersion: data.scannerVersion,
  };
  if (data.status === "queued" || data.status === "running") {
    return {
      ...base,
      queuePosition: data.queue?.position ?? null,
      estimatedResultSeconds: data.estimatedResultSeconds,
      pollAfterMs: data.pollAfterMs,
      next:
        locale === "it"
          ? "Chiama di nuovo get_audit con questo requestId per seguire l'audit."
          : "Call get_audit with this requestId to follow the audit.",
    };
  }
  if (data.status === "failed" || !data.result) {
    return { ...base, error: data.error ?? data.result?.error ?? (locale === "it" ? "L'audit non è terminato." : "The audit did not finish.") };
  }

  const result = homepageResult(data.result);
  const metrics = siteMetricsOf(result);
  const lighthouse = mainPageOf(result)?.lighthouse ?? null;
  const siteChecks = siteChecksOf(result);
  const [checkCopy, site, scoreDocument] = await Promise.all([content.get("audit-checks"), siteInfo(), content.get("ai-crawlability-score")]);
  const checks = checksOf(checkCopy, locale);
  const pointNames = scoreDocument.points[locale];
  const fixes = topFixes(siteChecks, scoreFindingsOf(metrics)).map((fix) => {
    if (fix.kind === "score") return scoreFixCopy(fix, lighthouse, locale);
    const copy = checks[fix.key];
    return { label: copy.label, fix: fixText(copy, fix), detail: checkText(copy, fix) };
  });
  const legacy = aiCrawlabilityScoreOf(result, "legacyScore");
  const current = aiCrawlabilityScoreOf(result, "currentScore");

  return {
    ...base,
    partial: !result.ok,
    lighthouse: {
      performance: metrics.performance,
      accessibility: metrics.accessibility,
      bestPractices: metrics.bestPractices,
      seo: metrics.seo,
    },
    aiScore: {
      meaning: AI_CRAWLABILITY_SCORE_MEANING[locale],
      /** With the rules live when the audit ran: the report's headline. */
      atScanTime: legacy ? { rulesVersion: legacy.rulesVersion, score: legacy.score } : null,
      /** With today's rules: the one to compare audits on. */
      today: current ? { rulesVersion: current.rulesVersion, score: current.score, points: aiPointsOf(current, pointNames) } : null,
      ...(aiRulesDiffer(result) && current
        ? { rulesChangelog: site.urls.changelogVersion(current.rulesVersion, locale) }
        : {}),
    },
    topFixes: fixes,
    /** Every check the audit could judge, in the report's order: the same checklist a visitor reads. */
    checks: siteChecks.map((check) => checkRowOf(check, checks)),
    /** What the site runs on, how it is served, tracked and secured. A group the audit did not record is null and named in notRecorded. */
    site: siteOf(result, locale),
    /** How a visitor can reach the business: contacts, channels and forms of the main page, never the numbers or addresses themselves. */
    contacts: contactsBlockOf(result, locale),
    /** Each check's own report (llms.txt, structured data, meta tags, robots.txt and sitemap, redirects, certificate, spam lists, server response time, technologies), as the single check tools give it; null when the dashboard sent none. */
    checkDetails: checkDetailsOf(data.toolReports, locale),
    /** The business category, place, city benchmark, local ranking, earlier audits, safety tags and screenshot index; each null on an audit that has none. */
    ...auditExtrasOf(data.result, data.history, data.requestId, locale),
    reportUrl: auditUrl(site, data.slug, locale),
    contact: contactFor(site, locale),
  };
}

/* ---------- get_audit_screenshot ---------- */

const SCREENSHOTS_UNAVAILABLE: ToolError = {
  ok: false,
  status: 501,
  error: "Screenshots are not available on this server.",
};

/**
 * A screenshot of an audit, as image blocks (`images`, which the server turns
 * into MCP `image` content and leaves out of the JSON text). The audit is read
 * as `get_audit` reads it, with the same refusals; a page the safety check
 * flagged returns no image at all.
 */
export async function getAuditScreenshot(
  { requestId, image, part }: { requestId: string; image: ScreenshotKind; part?: number; locale?: Locale },
  context?: ToolContext,
): Promise<(Record<string, unknown> & { ok: boolean; images?: ImageBlock[] })> {
  if (!screenshotConfig()) return SCREENSHOTS_UNAVAILABLE;
  const read = await readAudit(requestId, context);
  if ("ok" in read) return read;
  const { data } = read;
  if (data.status === "queued" || data.status === "running") {
    return { ok: false, status: 409, error: "The audit has not finished: read it with get_audit and ask again once it has succeeded.", pollAfterMs: data.pollAfterMs };
  }
  if (data.status === "failed" || !data.result) return { ok: false, status: 404, error: "This audit did not succeed, so it has no screenshots." };
  const tags = flaggedTags(data.result.nfwClassification);
  if (tags.length > 0) {
    return {
      ok: false,
      status: 451,
      error: `The page was flagged by the safety check (${tags.join(", ")}), so its images are withheld from assistants. The report on nfw.run shows them behind a notice a person can click through.`,
    };
  }
  const screenshots = data.result.screenshots;
  if (!screenshots) return { ok: false, status: 404, error: "This audit has no screenshots (audits from before 1 December 2026 have none)." };
  const store = screenshotSource(dashboardSignal(context, 25_000));
  if (!store) return SCREENSHOTS_UNAVAILABLE;
  const rendered = await renderScreenshot(screenshots, { image, part, source: store });
  if (!rendered.ok) return { ok: false, status: rendered.status ?? 404, error: rendered.error };
  const { images, url, ...rest } = rendered;
  return {
    ...rest,
    // A favicon stored as ICO is not rendered: its address, absolute (the API's own is relative to its origin).
    ...(url ? { url: new URL(url, BACKEND_ORIGIN).toString() } : {}),
    ok: true,
    requestId: data.requestId,
    image,
    images,
    ...(rest.parts && rest.part && rest.part < rest.parts
      ? { next: `Call get_audit_screenshot again with part ${rest.part + 1} (of ${rest.parts}) for the next piece of the page.` }
      : {}),
  };
}

/* ---------- run_check and get_check ---------- */

/** What each check's answer means, so a model does not read more into it than it measures. */
const CHECK_MEANING: Partial<Record<AuditToolId, string>> = {
  blacklist: "A site flagged by the content policy is only said to be flagged: the category is never named. A spam list that did not answer is unknown, never clean.",
  ssl: "Owner only. Whoever asks, the report is the page's Security score (0 to 100, rules in get_security_score_rules) and ownerOnly: true: the certificate chain, TLS protocol, legacy versions, HTTPS redirect and mixed content are shown only to the verified owner of the domain (verify_domain, check_domain, then get_security_report). The check still runs against the homepage; a server's other pages are not read.",
  speed: "A Lighthouse mobile lab test of the page, not field data from real visitors.",
  techs: "Technologies by name and category; version numbers only with an API key of priority 4 or higher.",
};

/** The checks that wait for the end of the audit: `run_check` waits inline for them only when the dashboard's estimate fits. */
const LATE_CHECKS: readonly AuditToolId[] = ["speed", "broken-links"];

/** How long `run_check` waits for its own check (the request's deadline, `DEADLINE_MS`, is 120 seconds; this cap is its own and stays under the dashboard's), and the longest wait the dashboard accepts in one call. */
const RUN_CHECK_WAIT_MS = 45_000;
const DASHBOARD_MAX_WAIT_MS = 40_000;
/** Time kept back from the request's deadline: for the answer after the wait, and for the long poll to come back. */
const RUN_CHECK_RESERVE_MS = 5_000;
const POLL_RESERVE_MS = 8_000;

type CheckRecord = AuditToolCheckResponse["check"];

/** The estimate to give for a check that is not finished: the dashboard's own, `null` once the check is ready. */
function checkEstimate(data: CheckRecord): { estimatedResultSeconds?: number } {
  return data.estimatedResultSeconds === null || data.estimatedResultSeconds === undefined
    ? {}
    : { estimatedResultSeconds: data.estimatedResultSeconds };
}

/** Reads one check from the dashboard and shapes it as get_check answers. */
async function readCheck(check: AuditToolId, id: string, context?: ToolContext, waitMs?: number) {
  let response: Response;
  const wait = waitMs === undefined ? "" : `?waitMs=${Math.floor(waitMs)}`;
  try {
    // The dashboard holds a long poll for up to `waitMs`, so the call may take that and a little more.
    response = await dashboardFetch(`${DASHBOARD_API_URL}/tools/${encodeURIComponent(check)}/${encodeURIComponent(id)}${wait}`, {
      headers: context ? relayHeaders(context.relayAs) : {},
    }, context, waitMs === undefined ? undefined : waitMs + 5_000);
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const data = (await jsonBody<AuditToolCheckResponse>(response))?.check;
  if (!data || typeof data !== "object" || typeof data.website !== "string") return UNREACHABLE;
  if (await isOptedOut(data.website)) return OPTED_OUT;
  const truncated: Record<string, number> = {};
  const report = data.report ? capped(publicReportOf(check, data.report), check, truncated) : null;
  const finished = data.status === "succeeded" || data.status === "failed";
  // A check is saved as soon as its stage ends, so it can be succeeded while the audit goes on.
  const auditStillRunning = data.status === "succeeded" && data.finishedAt === null;
  return {
    ok: true as const,
    checkId: data.id,
    tool: data.tool ?? check,
    website: data.website,
    status: data.status,
    ...(data.status === "queued" ? { queuePosition: data.queue?.position ?? null } : {}),
    ...(finished ? {} : { ...checkEstimate(data), pollAfterMs: data.pollAfterMs }),
    report,
    ...(Object.keys(truncated).length > 0 ? { truncated } : {}),
    error: data.error,
    finishedAt: data.finishedAt,
    auditStillRunning,
    next: auditStillRunning
      ? "The audit of this page is still running in the background, at a lower priority now that this check is ready, so it can take longer: others may land later. Call get_check with the same checkId for another tool, or get_audit with it for everything."
      : "One audit answers every check of a page: call get_check with the same checkId for another tool, or get_audit with it for everything.",
    ...(CHECK_MEANING[check] ? { meaning: CHECK_MEANING[check] } : {}),
  };
}

/**
 * The tool's own page on the website, in English (the audit tool's page when the
 * catalog does not list it), or `null` when the website's content cannot be had:
 * a check that has been started must still hand back its id.
 */
async function checkPageUrl(check: AuditToolId): Promise<string | null> {
  try {
    const tool = (await content.get("audit-checks")).tools.find((entry) => entry.id === check);
    return tool?.pageUrl.en ?? (await siteInfo()).urls.page("/audits", "en");
  } catch (err) {
    if (err instanceof ContentUnavailable) return null;
    throw err;
  }
}

/** Test seams for `runCheck`: how long it waits, and the clock it uses. */
export type RunCheckOptions = {
  waitMs?: number;
  now?: () => number;
};

/**
 * Starts one single check of one page: the tool's report is read from our full
 * audit of that page. The call makes one long poll (`?waitMs=`, up to 40
 * seconds) for its own report and returns it. `speed` and `broken-links` wait
 * for the end of the audit, so they wait inline only when the dashboard's
 * estimate fits in the time left, and otherwise return at once. The audit keeps
 * running in the background either way.
 */
export async function runCheck(
  { check, url }: { check: AuditToolId; url: string },
  context: ToolContext,
  options: RunCheckOptions = {},
) {
  const { relayAs } = context;
  if (await isOptedOut(homepageUrl(url))) return OPTED_OUT;
  const { waitMs = RUN_CHECK_WAIT_MS, now = Date.now } = options;
  const begun = now();
  // Before the dashboard is asked to start the check: nothing after it may need the website, or a started check would end without its id.
  const page = await checkPageUrl(check);
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/tools/${encodeURIComponent(check)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...relayHeaders(relayAs) },
      body: JSON.stringify({ website: pageUrl(url) }),
    }, context);
  } catch {
    return UNREACHABLE;
  }
  if (response.status === 501) return { ok: false as const, status: 501, error: "This tool is coming soon." };
  if (!response.ok) return refusal(response, true);
  const data = await jsonBody<AuditToolCreateResponse>(response);
  if (!data?.check || typeof data.check !== "object" || typeof data.check.id !== "string") return UNREACHABLE;
  const started = data.check;
  const own = { created: data.created, page };

  let latest: CheckRecord = started;
  // Never wait past the request's deadline: keep 5 seconds to write the answer, and 8 for the dashboard's long poll to return.
  const left = Math.min(waitMs - (now() - begun), timeLeft(context) - RUN_CHECK_RESERVE_MS);
  const fits = !LATE_CHECKS.includes(check) || (started.estimatedResultSeconds ?? Infinity) * 1000 <= left;
  const wait = Math.min(DASHBOARD_MAX_WAIT_MS, left, timeLeft(context) - POLL_RESERVE_MS);
  if (fits && wait > 0) {
    const answer = await readCheck(check, started.id, context, wait);
    // A refusal (an invalid waitMs, an unreachable dashboard) leaves the started shape as it is.
    if (answer.ok && (answer.status === "succeeded" || answer.status === "failed")) return { ...answer, ...own };
    if (answer.ok) {
      latest = { ...started, status: answer.status, estimatedResultSeconds: "estimatedResultSeconds" in answer ? (answer.estimatedResultSeconds ?? null) : null };
    }
  }

  return {
    ok: true as const,
    checkId: started.id,
    tool: started.tool ?? check,
    website: started.website,
    status: latest.status,
    /** `false` when a recent audit of the same page was reused: this is that request. */
    created: own.created,
    queuePosition: started.queue?.position ?? null,
    ...checkEstimate(latest),
    pollAfterMs: started.pollAfterMs,
    page: own.page,
    next: "Call get_check with this check and checkId to follow it. The audit behind it keeps running in the background, at a lower priority once the check's report is in, and can take longer: get_audit follows it.",
  };
}

/** Where one check stands, and its report once it exists. */
export async function getCheck(
  { check, checkId, id: legacyId }: { check: AuditToolId; checkId?: string; id?: string },
  context?: ToolContext,
) {
  // `id` is the deprecated name of `checkId`, still accepted.
  const id = checkId ?? legacyId;
  if (!id) return { ok: false as const, status: 400, error: "checkId is required" };
  return readCheck(check, id, context);
}

/* ---------- find_audit ---------- */

export async function findAudit({ host, locale = "en" }: { host: string; locale?: Locale }) {
  const site = auditSiteKey(homepageUrl(host));
  if (!site) return { ok: false as const, error: "That is not a host: write it like example.com." };
  if (await isOptedOut(`https://${site}`)) return OPTED_OUT;
  const { urls } = await siteInfo();
  const { pages, complete } = await readAuditPages(300, { only: site });
  for (const page of pages) {
    if (!page.indexable || auditSiteKey(`https://${page.host}`) !== site) continue;
    return {
      ok: true as const,
      found: true as const,
      requestId: page.requestId,
      host: page.host,
      requestedAt: page.requestedAt,
      reportUrl: urls.auditReport(page.slug, locale),
      next: "Call get_audit with this requestId for its scores and fixes.",
    };
  }
  // The list could not be read to its end: "no audit yet" would be a guess, and would prompt a needless start_audit.
  if (!complete) return UNREACHABLE;
  return { ok: true as const, found: false as const, next: "No public audit of this site yet: start_audit makes one." };
}

/* ---------- get_prices ---------- */

/** The pricing page's own tables (the `prices` document), so the tool quotes nothing the page does not. */
export async function getPrices({ locale = "en" }: { locale?: Locale }) {
  const { prices } = await content.get("prices");
  return { ok: true as const, ...prices[locale] };
}

/* ---------- search_divisions ---------- */

export async function searchDivisions({
  term,
  country,
  level,
  limit,
}: {
  term: string;
  country?: string;
  level?: DivisionLevel;
  limit?: number;
}) {
  const name = term.trim();
  // A blank term would search nothing, and "." or ".." would leave the search path (URLs resolve them, even encoded).
  if (!name || /^\.+$/.test(name)) return { ok: false as const, status: 400, error: "term must be a place name, e.g. Verona" };
  const query = new URLSearchParams();
  if (country) query.set("country", country);
  if (level) query.set("level", level);
  if (limit) query.set("limit", String(limit));
  let response: Response;
  try {
    response = await dashboardFetch(
      `${DASHBOARD_API_URL}/divisions/search-norm/${encodeURIComponent(name)}?${query}`,
    );
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const data = await jsonBody<DivisionSearchResponse>(response);
  if (!data || !Array.isArray(data.divisions)) return UNREACHABLE;
  return {
    ok: true as const,
    term: data.term,
    count: data.count,
    divisions: data.divisions,
    next: "Call get_scan or find_scan with a division's id to read its scans.",
  };
}

/* ---------- find_scan ---------- */

/** Lowercase, accents removed: how the dashboard matches names too. */
const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

/** Every scan, newest first, optionally of one division; `null` when the dashboard fails. */
async function listScans(divisionId?: string): Promise<ScanWithStats[] | "unreachable" | Response> {
  const query = new URLSearchParams({ limit: "2000" });
  if (divisionId) query.set("divisionId", divisionId);
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/scans?${query}`, { ttl: SCAN_REVALIDATE_SECONDS });
  } catch {
    return "unreachable";
  }
  if (!response.ok) return response;
  const data = await jsonBody<ScanListResponse>(response);
  if (!data) return "unreachable";
  // A scan whose division was removed (`division: null`) belongs to no place: no name or id finds it, so it is left out.
  return Array.isArray(data.scans) ? data.scans.filter((scan) => typeof scan?.division?.id === "string") : [];
}

export async function findScan({
  place,
  divisionId,
  locale = "en",
}: {
  place?: string;
  divisionId?: string;
  locale?: Locale;
}) {
  if (!place?.trim() && !divisionId) {
    return { ok: false as const, error: "Give a place name (e.g. Verona) or a divisionId from search_divisions." };
  }
  const listed = await listScans(divisionId);
  if (listed === "unreachable") return UNREACHABLE;
  if (!Array.isArray(listed)) return refusal(listed);

  const term = place ? normalize(place) : null;
  const finished = listed.filter((scan) => scan.status === "finished");
  const matches = finished.filter((scan) => !term || normalize(scan.division.name).includes(term));
  if (matches.length === 0) {
    return {
      ok: true as const,
      found: false as const,
      next: "No finished scan of that place. search_divisions finds a place's exact name and id; only a few cities are scanned so far.",
    };
  }
  const { urls } = await siteInfo();
  return {
    ok: true as const,
    found: true as const,
    scans: matches.map((scan) => ({
      scanId: scan.scanId,
      slug: scanSlug(scan),
      division: scan.division,
      period: scan.period,
      scannerVersion: scanVersion(scan),
      startedAt: scan.startedAt,
      finishedAt: scan.finishedAt,
      /** The place's newest report: the one its permanent address shows. */
      latest: reportPath(scan, finished) !== `/state-of-the-web/${scanSlug(scan)}`,
      reportUrl: urls.scanReport(reportPath(scan, finished), locale),
    })),
    next: "Call get_scan with a scanId for the report's figures.",
  };
}

/* ---------- which scan a tool means ---------- */

/** What names a scan: its id or slug, or a place with an optional month and scanner version. */
export type ScanSelector = {
  scanId?: string;
  place?: string;
  divisionId?: string;
  /** The month, "YYYY-MM"; the newest scan of the place when omitted. */
  period?: string;
  scannerVersion?: string;
};

/**
 * The scan id a selector means. A `scanId` is used as given. A place (by name
 * or `divisionId`) means its newest finished scan, narrowed by `period` and
 * `scannerVersion` when given. A name that fits several places is never
 * guessed: an exact name beats a partial one, and a tie is handed back as
 * `candidates` for the caller to choose from with a `divisionId`.
 */
async function resolveScanId(
  selector: ScanSelector,
): Promise<{ scanId: string } | { answer: Record<string, unknown> & { ok: boolean } }> {
  if (selector.scanId) return { scanId: selector.scanId };
  if (!selector.place?.trim() && !selector.divisionId) {
    return {
      answer: {
        ok: false,
        error: "Give a scanId, or a place name (e.g. Verona) or a divisionId, to say which scan you mean.",
      },
    };
  }
  const listed = await listScans(selector.divisionId);
  if (listed === "unreachable") return { answer: UNREACHABLE };
  if (!Array.isArray(listed)) return { answer: await refusal(listed) };

  const term = selector.place ? normalize(selector.place) : null;
  const scans = listed
    .filter((scan) => scan.status === "finished")
    .filter((scan) => !selector.divisionId || scan.division.id === selector.divisionId)
    .filter((scan) => !term || normalize(scan.division.name).includes(term))
    .filter((scan) => !selector.period || scan.period === selector.period)
    .filter((scan) => !selector.scannerVersion || scanVersion(scan) === selector.scannerVersion)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));

  let places = [...new Set(scans.map((scan) => scan.division.id))];
  if (term && places.length > 1) {
    const exact = places.filter((id) => normalize(scans.find((s) => s.division.id === id)!.division.name) === term);
    if (exact.length > 0) places = exact;
  }
  if (places.length === 0) {
    return {
      answer: {
        ok: true,
        found: false,
        next: "No finished scan matches. find_scan lists a place's scans, and search_divisions finds a place's exact name and id.",
      },
    };
  }
  if (places.length > 1) {
    return {
      answer: {
        ok: true,
        found: false,
        ambiguous: true,
        candidates: places.map((id) => {
          const newest = scans.find((s) => s.division.id === id)!;
          return {
            divisionId: id,
            name: newest.division.name,
            level: newest.division.level,
            countryCode: newest.division.countryCode,
            newestScanId: newest.scanId,
            newestPeriod: newest.period,
          };
        }),
        next: "More than one place fits that name: call again with the divisionId of the one meant.",
      },
    };
  }
  return { scanId: scans.find((s) => s.division.id === places[0])!.scanId };
}

/* ---------- get_scan ---------- */

/** A report's headline figures, plus the sections the caller asked for. */
function summarizeStats(stats: ScanStats, sections: readonly ScanSection[], locale: Locale) {
  const has = (section: ScanSection) => sections.includes(section);
  const ai = stats.aiScore;
  return {
    businesses: {
      total: stats.activities.total,
      withWebsite: stats.activities.withWebsite,
      withWorkingWebsite: stats.activities.withWorkingWebsite,
    },
    sites: stats.sites,
    lighthouse: stats.lighthouse,
    aiScore: {
      meaning: AI_CRAWLABILITY_SCORE_MEANING[locale],
      sites: ai.sites,
      average: ai.average,
      median: ai.median ?? null,
      rulesVersion: ai.rulesVersion ?? null,
      today: ai.currentScore
        ? { rulesVersion: ai.currentScore.rulesVersion, average: ai.currentScore.average, median: ai.currentScore.median }
        : null,
    },
    pages: stats.pages,
    searchConsole: stats.searchConsole,
    sitemap: stats.sitemap ?? null,
    ...(has("layers") ? { byLayer: stats.activities.byLayer } : {}),
    ...(has("aiChecks")
      ? { aiChecks: { atScanTime: ai.checks, today: ai.currentScore?.checks ?? null } }
      : {}),
    ...(has("issues") ? { issues: stats.issues ?? null } : {}),
    ...(has("technologies")
      ? {
          technologies: stats.techs
            ? {
                distinct: stats.techs.distinct,
                top: stats.techs.top.slice(0, 25),
                categories: stats.techs.categories.map((c) => ({ name: c.name, sites: c.sites, pct: c.pct })),
              }
            : null,
        }
      : {}),
    ...(has("structuredData") ? { structuredData: stats.jsonLd ?? null } : {}),
    ...(has("blacklist") ? { blacklist: stats.blacklist ?? null } : {}),
    ...(has("percentiles") ? { percentiles: stats.percentiles ?? null } : {}),
    ...(has("media")
      ? {
          media: stats.media
            ? {
                sites: stats.media.sites,
                assets: stats.media.assets,
                sizeBytes: stats.media.sizeBytes,
                byKind: stats.media.byKind.map((k) => ({
                  kind: k.kind,
                  sites: k.sites,
                  pct: k.pct,
                  assets: k.assets,
                  sizeBytes: k.sizeBytes,
                })),
              }
            : null,
        }
      : {}),
  };
}

/** A scan's country figures: the headline of the same report over every place of its country. */
async function countryFigures(scanId: string, locale: Locale) {
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/scans/${encodeURIComponent(scanId)}/national-average`, {
      ttl: SCAN_REVALIDATE_SECONDS,
    });
  } catch {
    return { found: false as const, error: UNREACHABLE.error };
  }
  if (!response.ok) return { found: false as const, error: (await refusal(response)).error };
  const data = await jsonBody<NationalAverageResponse>(response);
  if (!data) return { found: false as const, error: UNREACHABLE.error };
  if (data.divisions === 0) {
    return { found: false as const, note: "No finished scan of that country yet to average." };
  }
  return {
    found: true as const,
    countryCode: data.countryCode,
    upToPeriod: data.upToPeriod,
    scannerVersion: data.scannerVersion,
    /** How many places the average covers, each by its latest finished scan on the same scanner version. */
    divisions: data.divisions,
    ...summarizeStats(data.stats, [], locale),
  };
}

/**
 * Where a scan's frozen report is archived, or `null` for a scan with no
 * deposit (cite its dated page instead). The version DOI is the one to cite:
 * the concept DOI groups every edition of the city.
 */
function archiveAnswer(archive: ScanArchive | null) {
  if (!archive) return null;
  return {
    doi: archive.doi,
    doiUrl: archive.doiUrl,
    conceptDoi: archive.conceptDoi,
    conceptDoiUrl: archive.conceptDoiUrl,
    recordUrl: archive.recordUrl,
    reportJsonUrl: archive.reportJsonUrl,
    metricsCsvUrl: archive.metricsCsvUrl,
    huggingFaceUrl: archive.huggingFaceUrl,
    kaggleUrl: archive.kaggleUrl,
    frozenAt: archive.frozenAt,
  };
}

export async function getScan({
  sections = [],
  compareToCountry = false,
  locale = "en",
  ...selector
}: ScanSelector & {
  sections?: ScanSection[];
  compareToCountry?: boolean;
  locale?: Locale;
}) {
  const resolved = await resolveScanId(selector);
  if ("answer" in resolved) return resolved.answer;
  const { scanId } = resolved;
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/scans/${encodeURIComponent(scanId)}`, {
      ttl: SCAN_REVALIDATE_SECONDS,
    });
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const scan = await jsonBody<ScanState>(response);
  if (!isScanState(scan)) return UNREACHABLE;
  const finished = await finishedSiblings(scan);
  const reportAt = scan.status === "finished" ? scanReportPath(scan, finished) : null;
  const ownAt = scan.status === "finished" ? ownScanPath(scan) : null;
  const archive = archiveOf(scan);
  const { urls } = await siteInfo();
  const meth = await content.get("methodology");
  return {
    ok: true as const,
    scanId: scan.scanId,
    slug: hasDivision(scan) ? scanSlug(scan) : scan.slug,
    status: scan.status,
    /** Figures of a scan that is not finished are provisional and still moving. */
    final: scan.status === "finished",
    division: scan.division,
    period: scan.period,
    scannerVersion: scanVersion(scan),
    startedAt: scan.startedAt,
    finishedAt: scan.finishedAt,
    progress: { total: scan.total, done: scan.done, failed: scan.failed, remaining: scan.remaining },
    ...summarizeStats(scan.stats, sections, locale),
    ...(compareToCountry ? { country: await countryFigures(scan.scanId, locale) } : {}),
    reportUrl: reportAt ? urls.scanReport(reportAt, locale) : null,
    archive: archiveAnswer(archive),
    citation: methodologyCitation(meth, locale, {
      place: placeOf(scan, locale),
      period: scan.period,
      scannerVersion: scanVersion(scan),
      datasetDate: scan.fileCreatedAt ?? null,
      reportUrl: ownAt ? urls.scanReport(ownAt, locale) : null,
      doi: archive?.doi ?? null,
    }),
    next: compareToCountry
      ? "sections adds more detail; find_scan lists this place's other scans."
      : "compareToCountry adds the country's figures to compare against; sections adds more detail.",
  };
}

/* ---------- get_ai_crawlability_score_rules ---------- */

export async function getAiCrawlabilityScoreRules({ locale = "en" }: { locale?: Locale }, context?: ToolContext) {
  const rules = await fetchAiCrawlabilityScoreRules(SCAN_REVALIDATE_SECONDS, dashboardSignal(context));
  if (!rules) return UNREACHABLE;
  const { urls } = await siteInfo();
  return {
    ok: true as const,
    current: rules.current,
    rulesets: rules.rulesets,
    meaning: AI_CRAWLABILITY_SCORE_MEANING[locale],
    methodUrl: urls.page("/state-of-the-web/ai-crawlability-score", locale),
  };
}

/* ---------- get_scan_breakdown, rank_places, compare_places, get_trend ---------- */

/** What every answer built on scan figures says about how to use them. */
const figuresNote = (locale: Locale) =>
  locale === "en"
    ? "Measured on the home page of each working website listed on Overture Maps: a sample of business websites, not every business. get_methodology says what the figures do not measure."
    : "Misurato sulla home di ogni sito funzionante indicato su Overture Maps: un campione di siti di aziende, non tutte le aziende. get_methodology dice cosa le cifre non misurano.";

/** One figure of a report, in the unit its name says, or `null` when the report lacks it. AI Crawlability Score under today's rules when the report has them. */
function metricOf(stats: ScanStats, metric: PlaceMetric): number | null {
  const ai = stats.aiScore.currentScore ?? stats.aiScore;
  const round = (n: number | null | undefined) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
  switch (metric) {
    case "aiScore":
      return round(ai.average);
    case "aiScoreMedian":
      return round("median" in ai ? ai.median : stats.aiScore.median);
    case "performance":
      return round(stats.lighthouse.performance);
    case "accessibility":
      return round(stats.lighthouse.accessibility);
    case "bestPractices":
      return round(stats.lighthouse.bestPractices);
    case "seo":
      return round(stats.lighthouse.seo);
    case "sitemapPct":
      return round(stats.sitemap?.pct);
    case "searchConsolePct":
      return round(stats.searchConsole.verifiedPct);
    case "canonicalPct":
      return round(stats.pages.withCanonicalPct);
    case "jsonLdPct":
      return round(stats.pages.withJsonLdPct);
    case "workingWebsitePct":
      return stats.activities.total > 0 ? round((100 * stats.activities.withWorkingWebsite) / stats.activities.total) : null;
  }
}

/**
 * The scanner line of a version: "1.2.1" is line "1.2". Patches of one minor are
 * comparable (the methodology and the dashboard's rankings pool them); a new minor
 * changes the instrument. `null` for a scan with no recorded version.
 */
export const scannerLine = (version: string | null | undefined): string | null => {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?/.exec(version ?? "");
  return match ? `${match[1]}.${match[2]}` : null;
};

/** The finished scans of a place by name or id, newest first; or an answer when the place is unknown or ambiguous. */
async function finishedScansOf(selector: {
  place?: string;
  divisionId?: string;
}): Promise<{ answer: Record<string, unknown> & { ok: boolean } } | { scans: ScanWithStats[] }> {
  const resolved = await resolveScanId(selector);
  if ("answer" in resolved) return { answer: resolved.answer };
  let divisionId = selector.divisionId;
  if (!divisionId) {
    const everyone = await listScans();
    if (everyone === "unreachable") return { answer: UNREACHABLE };
    if (!Array.isArray(everyone)) return { answer: await refusal(everyone) };
    divisionId = everyone.find((scan) => scan.scanId === resolved.scanId)?.division.id;
  }
  if (!divisionId) return { scans: [] };
  // The place's own scans: the unscoped list is cut to the newest 200 scans of every place, which dropped a place's older ones.
  const listed = await listScans(divisionId);
  if (listed === "unreachable") return { answer: UNREACHABLE };
  if (!Array.isArray(listed)) return { answer: await refusal(listed) };
  const scans = listed
    .filter((scan) => scan.status === "finished" && scan.division.id === divisionId)
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return { scans };
}

async function fetchScan(scanId: string): Promise<ScanState | ToolError> {
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/scans/${encodeURIComponent(scanId)}`, {
      ttl: SCAN_REVALIDATE_SECONDS,
    });
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const scan = await jsonBody<ScanState>(response);
  return isScanState(scan) ? scan : UNREACHABLE;
}

const CONTACT_BREAKDOWN_NOTE: Record<Locale, string> = {
  en: "Counts cover every audited page of each site (up to 5), a site counted once. A null percentage or a null block means not measured (scans from before 21 October 2026, or no site measured), never zero: read the base (sitesChecked for channels, sitesMeasured for contacts and forms) before quoting a share. \"Shown\" means on screen or in a collapsed navigation menu. Forms are looked at, never submitted, and no phone number, email or handle is returned. These are not a contact score, and a share of sites missing a contact is not a share of businesses without a website.",
  it: "I conteggi coprono ogni pagina analizzata di ogni sito (fino a 5), un sito contato una volta. Una percentuale null o un blocco null vuol dire non misurato (scansioni precedenti al 21 ottobre 2026, o nessun sito misurato), mai zero: leggi la base (sitesChecked per i canali, sitesMeasured per contatti e moduli) prima di citare una quota. \"Mostrato\" vuol dire visibile a schermo o in un menu di navigazione chiuso. I moduli vengono guardati, mai inviati, e non viene restituito nessun numero di telefono, email o profilo. Non sono un punteggio dei contatti, e una quota di siti senza un contatto non è una quota di imprese senza sito web.",
};

export async function getScanBreakdown({
  kind,
  minSites,
  limit,
  locale = "en",
  ...selector
}: ScanSelector & { kind: BreakdownKind; minSites?: number; limit?: number; locale?: Locale }) {
  const resolved = await resolveScanId(selector);
  if ("answer" in resolved) return resolved.answer;
  const query = new URLSearchParams();
  // The contact kinds are shares of a whole scan, not lists of small groups: keep every row unless asked.
  const contactKind = kind === "channels" || kind === "contacts" || kind === "forms";
  if (minSites ?? (contactKind ? 1 : undefined)) query.set("minSites", String(minSites ?? 1));
  if (limit ?? (contactKind ? 100 : undefined)) query.set("limit", String(limit ?? 100));
  let response: Response;
  try {
    response = await dashboardFetch(
      `${DASHBOARD_API_URL}/scans/${encodeURIComponent(resolved.scanId)}/breakdown/${kind}${query.size ? `?${query}` : ""}`,
      { ttl: SCAN_REVALIDATE_SECONDS },
    );
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const breakdown = await jsonBody<Record<string, unknown>>(response);
  if (!breakdown) return UNREACHABLE;
  const scan = await fetchScan(resolved.scanId);
  const { urls } = await siteInfo();
  const meth = await content.get("methodology");
  const meta =
    "scanId" in scan
      ? {
          place: placeOf(scan, locale),
          period: scan.period,
          scannerVersion: scanVersion(scan),
          dataset: { fileCreatedAt: scan.fileCreatedAt ?? null },
        }
      : null;
  return {
    ...breakdown,
    ok: true as const,
    ...(contactKind ? { measurement: CONTACT_BREAKDOWN_NOTE[locale] } : {}),
    ...(meta ? { scan: meta } : {}),
    note: figuresNote(locale),
    citation: methodologyCitation(
      meth,
      locale,
      meta
        ? { place: meta.place, period: meta.period, scannerVersion: meta.scannerVersion, datasetDate: meta.dataset.fileCreatedAt, reportUrl: null }
        : undefined,
    ),
    methodUrl: urls.page("/state-of-the-web/method", locale),
  };
}

export async function rankPlaces({
  metric = "aiScore",
  country,
  level,
  scannerVersion,
  minSites,
  limit,
  order,
  locale = "en",
}: {
  metric?: PlaceMetric;
  country?: string;
  level?: string;
  scannerVersion?: string;
  minSites?: number;
  limit?: number;
  order?: "desc" | "asc";
  locale?: Locale;
}) {
  const query = new URLSearchParams({ metric });
  if (country) query.set("country", country);
  if (level) query.set("level", level);
  if (scannerVersion) query.set("scannerVersion", scannerVersion);
  if (minSites) query.set("minSites", String(minSites));
  if (limit) query.set("limit", String(limit));
  if (order) query.set("order", order);
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/rankings?${query}`, { ttl: SCAN_REVALIDATE_SECONDS });
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return refusal(response);
  const ranking = await jsonBody<Record<string, unknown>>(response);
  if (!ranking) return UNREACHABLE;
  const { urls } = await siteInfo();
  const meth = await content.get("methodology");
  const line = scannerLine(typeof ranking.scannerVersion === "string" ? ranking.scannerVersion : null);
  return {
    ...ranking,
    ok: true as const,
    ...(line ? { scannerLine: `${line}.x` } : {}),
    note:
      locale === "en"
        ? "A ranking of measured business websites in an Overture Maps sample on one scanner line (patches of a minor, such as 1.2.0 and 1.2.1, are ranked together; scannerVersion is the highest patch among them): not the quality of a place or of its businesses."
        : "Una classifica di siti di aziende misurati in un campione di Overture Maps su una linea dello scanner (le patch di una minor, come 1.2.0 e 1.2.1, sono classificate insieme; scannerVersion è la patch più alta tra loro): non la qualità di un luogo o delle sue aziende.",
    citation: methodologyCitation(meth, locale),
    methodUrl: urls.page("/state-of-the-web/method", locale),
  };
}

const COMPARED: { metric: PlaceMetric; label: Record<Locale, string>; higherIsBetter: true }[] = [
  { metric: "aiScore", label: { en: "AI Crawlability Score (today's rules)", it: "Punteggio di leggibilità AI (regole di oggi)" }, higherIsBetter: true },
  { metric: "performance", label: { en: "Lighthouse performance", it: "Prestazioni Lighthouse" }, higherIsBetter: true },
  { metric: "accessibility", label: { en: "Lighthouse accessibility", it: "Accessibilità Lighthouse" }, higherIsBetter: true },
  { metric: "bestPractices", label: { en: "Lighthouse best practices", it: "Buone pratiche Lighthouse" }, higherIsBetter: true },
  { metric: "seo", label: { en: "Lighthouse SEO", it: "SEO Lighthouse" }, higherIsBetter: true },
  { metric: "sitemapPct", label: { en: "Sites with a sitemap (%)", it: "Siti con sitemap (%)" }, higherIsBetter: true },
  { metric: "searchConsolePct", label: { en: "Sites verified on Search Console (%)", it: "Siti verificati su Search Console (%)" }, higherIsBetter: true },
  { metric: "canonicalPct", label: { en: "Pages with a canonical (%)", it: "Pagine con canonical (%)" }, higherIsBetter: true },
  { metric: "jsonLdPct", label: { en: "Pages with structured data (%)", it: "Pagine con dati strutturati (%)" }, higherIsBetter: true },
  { metric: "workingWebsitePct", label: { en: "Businesses with a working website (%)", it: "Attività con un sito funzionante (%)" }, higherIsBetter: true },
];

export async function comparePlaces({
  placeA,
  placeB,
  scannerVersion,
  locale = "en",
}: {
  placeA: string;
  placeB: string;
  scannerVersion?: string;
  locale?: Locale;
}) {
  const a = await finishedScansOf({ place: placeA });
  if ("answer" in a) return a.answer;
  const b = await finishedScansOf({ place: placeB });
  if ("answer" in b) return b.answer;
  if (a.scans.length === 0 || b.scans.length === 0) {
    return { ok: true as const, found: false, next: "A place needs a finished scan: find_scan says which places have one." };
  }
  const lineOf = (scan: ScanWithStats) => scannerLine(scanVersion(scan));
  const linesB = new Set(b.scans.map(lineOf));
  const wanted = scannerVersion ? scannerLine(scannerVersion) : undefined;
  // The newest line both places have a scan on (a patch of a minor compares with the minor), or the one asked for.
  const common = (wanted !== undefined ? [wanted] : a.scans.map(lineOf)).find(
    (line): line is string => line !== null && linesB.has(line) && a.scans.some((s) => lineOf(s) === line),
  );
  const versionsOf = (scans: ScanWithStats[]) => [...new Set(scans.map((s) => scanVersion(s)))];
  if (!common) {
    return {
      ok: true as const,
      comparable: false,
      reason:
        locale === "en"
          ? "The two places have no finished scan in common on one scanner line (the same major and minor version, patches included), and figures from different versions do not compare."
          : "I due luoghi non hanno un'analisi conclusa sulla stessa linea dello scanner (stessa versione maggiore e minore, patch incluse), e le cifre di versioni diverse non si confrontano.",
      placeA: { place: placeA, scannerVersions: versionsOf(a.scans) },
      placeB: { place: placeB, scannerVersions: versionsOf(b.scans) },
    };
  }
  const scanA = a.scans.find((s) => lineOf(s) === common)!;
  const scanB = b.scans.find((s) => lineOf(s) === common)!;
  const rows = COMPARED.map(({ metric, label }) => {
    const va = metricOf(scanA.stats, metric);
    const vb = metricOf(scanB.stats, metric);
    const base = Math.max(Math.abs(va ?? 0), Math.abs(vb ?? 0));
    const better =
      va === null || vb === null ? null : base === 0 || Math.abs(va - vb) / base <= COMPARISON_TOLERANCE ? "inLine" : va > vb ? "a" : "b";
    return {
      metric,
      label: label[locale],
      a: va,
      b: vb,
      difference: va === null || vb === null ? null : Math.round((va - vb) * 10) / 10,
      better,
    };
  });
  const nameA = scanA.division.name;
  const nameB = scanB.division.name;
  const wins = (who: "a" | "b") => rows.filter((r) => r.better === who).map((r) => r.label);
  const winsA = wins("a");
  const winsB = wins("b");
  const sentence = (name: string, list: string[]) =>
    list.length === 0 ? null : locale === "en" ? `${name} is ahead on ${list.join(", ")}.` : `${name} è avanti su ${list.join(", ")}.`;
  const verdict =
    [sentence(nameA, winsA), sentence(nameB, winsB)].filter(Boolean).join(" ") ||
    (locale === "en" ? "The two places are in line on every figure." : "I due luoghi sono in linea su ogni cifra.");
  const { urls } = await siteInfo();
  const meth = await content.get("methodology");
  const reportA = urls.scanReport(reportPath(scanA, a.scans), locale);
  const reportB = urls.scanReport(reportPath(scanB, b.scans), locale);
  return {
    ok: true as const,
    comparable: true,
    scannerLine: `${common}.x`,
    scannerVersion: scanVersion(scanA) === scanVersion(scanB) ? scanVersion(scanA) : null,
    groupingNote:
      locale === "en"
        ? `Scans are grouped by scanner line: ${common}.x patches compare with each one. Each place's own version is in placeA and placeB.`
        : `Le analisi sono raggruppate per linea dello scanner: le patch ${common}.x si confrontano tra loro. La versione di ciascun luogo è in placeA e placeB.`,
    placeA: { place: nameA, scanId: scanA.scanId, period: scanA.period, scannerVersion: scanVersion(scanA), workingSites: scanA.stats.sites.working, reportUrl: reportA },
    placeB: { place: nameB, scanId: scanB.scanId, period: scanB.period, scannerVersion: scanVersion(scanB), workingSites: scanB.stats.sites.working, reportUrl: reportB },
    toleranceNote:
      locale === "en"
        ? `A difference within ${COMPARISON_TOLERANCE * 100}% counts as in line.`
        : `Una differenza entro il ${COMPARISON_TOLERANCE * 100}% è in linea.`,
    rows,
    verdict,
    note: figuresNote(locale),
    citation: methodologyCitation(meth, locale),
    methodUrl: urls.page("/state-of-the-web/method", locale),
  };
}

export async function getTrend({
  place,
  divisionId,
  metric = "aiScore",
  locale = "en",
}: {
  place?: string;
  divisionId?: string;
  metric?: PlaceMetric;
  locale?: Locale;
}) {
  const found = await finishedScansOf({ place, divisionId });
  if ("answer" in found) return found.answer;
  if (found.scans.length === 0) return { ok: true as const, found: false, next: "No finished scan: find_scan lists the scans a place has." };
  // One series per scanner line (1.2.0 and 1.2.1 are one line, "1.2.x"); a scan with no recorded version is its own series, never dropped.
  const byLine = new Map<string, typeof found.scans>();
  for (const scan of found.scans) {
    const key = scannerLine(scanVersion(scan)) ?? "unknown";
    (byLine.get(key) ?? byLine.set(key, []).get(key)!).push(scan);
  }
  const series = [...byLine.entries()].map(([line, scans]) => {
    const ordered = [...scans].sort((x, y) => Date.parse(x.startedAt) - Date.parse(y.startedAt));
    return {
      scannerLine: line === "unknown" ? null : `${line}.x`,
      scannerVersions: [...new Set(ordered.map((scan) => scanVersion(scan)))],
      points: ordered.map((scan) => ({
        period: scan.period,
        scanId: scan.scanId,
        scannerVersion: scanVersion(scan),
        value: metricOf(scan.stats, metric),
        workingSites: scan.stats.sites.working,
      })),
    };
  });
  const trend = series.find((entry) => entry.points.length > 1);
  const { urls } = await siteInfo();
  const meth = await content.get("methodology");
  return {
    ok: true as const,
    place: found.scans[0].division.name,
    metric,
    series,
    note:
      locale === "en"
        ? trend
          ? "Series are scanner lines (1.2.x groups 1.2.0 and 1.2.1, as patches compare with their minor). Compare points only within one series: a new minor version changes the instrument, not the place. A series with no scannerLine holds scans with no recorded version."
          : "Each scanner line has a single scan, so there is no trend to read yet: scans of different minor versions do not compare."
        : trend
          ? "Le serie sono linee dello scanner (1.2.x raggruppa 1.2.0 e 1.2.1, perché le patch si confrontano con la loro minor). Confronta i punti solo dentro una serie: una nuova versione minor cambia lo strumento, non il luogo. Una serie senza scannerLine contiene analisi senza versione registrata."
          : "Ogni linea dello scanner ha una sola analisi, quindi non c'è ancora un andamento da leggere: analisi di versioni minor diverse non si confrontano.",
    citation: methodologyCitation(meth, locale),
    methodUrl: urls.page("/state-of-the-web/method", locale),
  };
}

/* ---------- get_methodology ---------- */

/**
 * The methodology document of a topic (`lib/methodology.ts`, built from the
 * pages' own content modules), with the attribution and a citation line. With
 * a place, the city's latest finished scan adds the facts the methodology
 * leaves to each scan: the Overture dataset date, the scanner and rules
 * versions, the share of sites that failed and the AI Crawlability Score's statistics.
 */
export async function getMethodology({
  topic = "overview",
  place,
  divisionId,
  locale = "en",
}: {
  topic?: MethodologyTopic;
  place?: string;
  divisionId?: string;
  locale?: Locale;
}) {
  const meth = await content.get("methodology");
  const doc = methodologyDoc(meth, topic, locale);
  const base = {
    ok: true as const,
    topic,
    title: doc.title,
    pageUrl: doc.pageUrl,
    markdownUrl: doc.markdownUrl,
    sections: doc.sections,
    ...(topic === "layers" ? { layers: methodologyLayers(meth, locale) } : {}),
    ...methodologyAttribution(meth, locale),
    notAStandard:
      locale === "en"
        ? "The AI Crawlability Score is NFW Web Studio's own measure, not an industry standard: it is not comparable with outside tools, and two figures compare only on the same scanner version and AI Crawlability Score rules."
        : "Il punteggio di leggibilità AI è una misura di NFW Web Studio, non uno standard di mercato: non è confrontabile con strumenti esterni, e due cifre si confrontano solo con lo stesso scanner e le stesse regole.",
    openData: {
      description:
        locale === "en"
          ? "Every frozen city report is archived on Zenodo (a DOI per scan), mirrored on Hugging Face (one folder per scan) and published as one dataset on Kaggle. get_scan returns a scan's own archive."
          : "Ogni report di città congelato è archiviato su Zenodo (un DOI per analisi), replicato su Hugging Face (una cartella per analisi) e pubblicato come un unico dataset su Kaggle. get_scan restituisce l'archivio di ogni analisi.",
      zenodoCommunity: ZENODO_COMMUNITY_URL,
      huggingFace: HUGGING_FACE_DATASET_URL,
      kaggle: KAGGLE_DATASET_URL,
    },
    resources: ["nfw://methodology", "nfw://methodology/data-source", "nfw://methodology/layers", "nfw://methodology/ai-crawlability-score", "nfw://methodology/limits"],
  };
  if (!place?.trim() && !divisionId) return { ...base, citation: methodologyCitation(meth, locale) };

  // The methodology is answered whatever happens to the scan: a scan that cannot be read is said in `scan`
  // (with its status and wait), whether the list or the scan itself failed, as a place that cannot be found is.
  const withoutScan = (answer: Record<string, unknown>) => ({ ...base, citation: methodologyCitation(meth, locale), scan: answer });
  const resolved = await resolveScanId({ place, divisionId });
  if ("answer" in resolved) return withoutScan(resolved.answer);
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}/scans/${encodeURIComponent(resolved.scanId)}`, {
      ttl: SCAN_REVALIDATE_SECONDS,
    });
  } catch {
    return withoutScan(UNREACHABLE);
  }
  if (!response.ok) return withoutScan(await refusal(response));
  const scan = await jsonBody<ScanState>(response);
  if (!isScanState(scan) || !scan.stats?.sites) return withoutScan(UNREACHABLE);
  const finished = await finishedSiblings(scan);
  const { urls } = await siteInfo();
  const reportAt = scan.status === "finished" ? scanReportPath(scan, finished) : null;
  const ownAt = scan.status === "finished" ? ownScanPath(scan) : null;
  const reportUrl = reportAt ? urls.scanReport(reportAt, locale) : null;
  const { stats } = scan;
  const ai = stats.aiScore;
  const audited = stats.sites.audited;
  const failed = Math.max(0, audited - stats.sites.working);
  return {
    ...base,
    citation: methodologyCitation(meth, locale, {
      place: placeOf(scan, locale),
      period: scan.period,
      scannerVersion: scanVersion(scan),
      datasetDate: scan.fileCreatedAt ?? null,
      reportUrl: ownAt ? urls.scanReport(ownAt, locale) : null,
      doi: archiveOf(scan)?.doi ?? null,
    }),
    scan: {
      scanId: scan.scanId,
      final: scan.status === "finished",
      division: scan.division,
      period: scan.period,
      scannerVersion: scanVersion(scan),
      /** The Overture places export the scan was built from, and when it was registered. */
      dataset: { fileId: scan.fileId ?? null, fileCreatedAt: scan.fileCreatedAt ?? null },
      businesses: {
        total: stats.activities.total,
        withWebsite: stats.activities.withWebsite,
        withWorkingWebsite: stats.activities.withWorkingWebsite,
      },
      sites: {
        audited,
        working: stats.sites.working,
        failed,
        /** Failed sites as a share of audited sites, in percent: computed from this scan, not a constant. */
        failedPct: audited > 0 ? Math.round((failed / audited) * 1000) / 10 : null,
      },
      aiScore: {
        rulesVersion: ai.rulesVersion ?? null,
        sites: ai.sites,
        average: ai.average,
        median: ai.median ?? null,
        /** Per point: its weight, the sites it was judged on and their mean result (0 to 100). */
        checks: ai.checks,
        today: ai.currentScore ?? null,
        spread: stats.percentiles?.aiScore ?? null,
      },
      reportUrl,
    },
  };
}

/* ---------- request_quote ---------- */

export async function requestQuote({
  name,
  email,
  message,
  service,
  locale = "en",
  consent,
  consentText,
}: {
  name?: string;
  email?: string;
  message?: string;
  service?: string;
  locale?: Locale;
  consent?: boolean;
  consentText?: string;
}) {
  const contact = await content.get("contact");
  const sentence = contact.consentSentence[locale];
  // Nothing is validated or stored until the person has agreed.
  if (consent !== true || (consentText ?? "").trim() !== sentence) {
    return {
      ok: false as const,
      consentRequired: true as const,
      error:
        consent === true
          ? "consentText is not the exact consent sentence, so nothing was stored."
          : "The person has not consented yet, so nothing was stored.",
      privacyPolicyUrl: contact.privacyPolicyUrl[locale],
      consentText: sentence,
      instruction:
        "Show the person the privacy policy link and the consent sentence, and ask whether they agree. Only after they have said yes, and you have their name, email and message from them, call request_quote again with those details, consent: true and consentText set to the sentence above, unchanged. Do not infer consent.",
    };
  }

  const cleaned = cleanLead({ name, email, service, priority: "", message }, contact.limits);
  if (!cleaned.ok) {
    return {
      ok: false as const,
      error:
        cleaned.error === "invalid_email"
          ? "The email address is not valid. Ask the person for it again."
          : "Name, email and message are all required. Ask the person for what is missing.",
    };
  }

  // The caps (one per email, 20 in all, per hour) are the backend's: it counts
  // and inserts in one transaction, so two requests cannot both pass.
  const stored = await insertLead(cleaned.lead, "mcp");
  if (!stored.ok && stored.rateLimited) {
    return {
      ok: false as const,
      status: 429,
      error:
        stored.scope === "email"
          ? "A request from this email was already received in the last hour."
          : "Too many requests came in through assistants in the last hour. Try again later or use the contact page.",
      retryAfterSeconds: stored.retryAfterSeconds,
    };
  }
  if (!stored.ok) {
    return { ok: false as const, status: 503, error: "The request could not be stored right now. Try again later." };
  }
  await pingLead("mcp");
  return {
    ok: true as const,
    message:
      locale === "it"
        ? "Richiesta ricevuta: NFW Web Studio risponderà via email entro 24 ore."
        : "Request received: NFW Web Studio will reply by email within 24 hours.",
  };
}

/* ---------- domains and known vulnerabilities ---------- */

type AccountRefusal = ToolError & { code?: string; domain?: string; next?: string };

/** What a caller with no account is told: the backend's `sign_in_required`, or no caller to relay at all. */
const SIGN_IN_REQUIRED: AccountRefusal = {
  ok: false,
  status: 403,
  code: "sign_in_required",
  error: "Sign in to an NFW account to verify domains and see known vulnerabilities.",
  hint: `Connect this server by signing in to your NFW account (OAuth), or use an API key made in your account: ${MCP_KEYS_URL}. An anonymous API key or no account cannot hold domains.`,
};

/** Which owner only tool a refusal is for: the tool to call again once the domain is verified, and what only the owner can see. */
type RefusalFor = { again: string; hint: string; rateHint?: string; codeHints?: Record<string, string> };
const VULNERABILITIES_REFUSAL: RefusalFor = { again: "get_vulnerabilities", hint: "Only the verified owner of a site can see its known vulnerabilities." };
const SECURITY_REFUSAL: RefusalFor = {
  again: "get_security_report",
  hint: "Only the verified owner of a site can see its security details. The Security score itself is public: get_audit shows it.",
};

/** A refusal of the domain, vulnerability and security routes, read by its `code` (its `error` is a sentence for a person). */
async function accountRefusal(response: Response, refusalFor: RefusalFor = VULNERABILITIES_REFUSAL): Promise<AccountRefusal> {
  const body = (await response.json().catch(() => null)) as AccountErrorResponse | null;
  const header = Number(response.headers.get("retry-after"));
  const retryAfterSeconds = body?.retryAfterSeconds ?? (Number.isFinite(header) && header > 0 ? header : undefined);
  const code = body?.code;
  if (response.status === 403 && code === "sign_in_required") return SIGN_IN_REQUIRED;
  if (response.status === 403 && code === "domain_not_verified") {
    const domain = body?.domain;
    return {
      ok: false,
      status: 403,
      code,
      error: body?.error ?? "This account has no verified domain covering the audited site.",
      ...(domain ? { domain } : {}),
      hint: body?.hint ?? refusalFor.hint,
      next: `Call verify_domain${domain ? ` with domain "${domain}"` : ""} to get the DNS TXT record, publish it, call check_domain once it is live (DNS can take minutes to hours), then call ${refusalFor.again} again.`,
    };
  }
  const hint =
    refusalFor.codeHints && code && refusalFor.codeHints[code]
      ? refusalFor.codeHints[code]
      : response.status === 429 && refusalFor.rateHint
        ? refusalFor.rateHint
        : response.status === 429
          ? "A limit was reached (a domain can be checked once a minute, an account 30 times an hour). Wait for retryAfterSeconds, then try again."
          : response.status === 409 && code === "not_ready"
            ? "The audit has not finished. Call get_audit with its requestId until it has succeeded, then ask again."
            : response.status === 409 && code === "too_many_domains"
              ? "An account holds at most 20 domains. Remove one in your account first."
              : refusalHint(response.status);
  return {
    ok: false,
    status: response.status,
    error: body?.error ?? `The service answered ${response.status}.`,
    ...(code ? { code } : {}),
    ...(hint ? { hint } : {}),
    ...(typeof body?.limit === "number" ? { limit: body.limit } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

/** One call of the account routes, relayed for the caller. A caller with nobody to relay for is refused without a call. */
async function accountCall<T>(
  method: "GET" | "POST",
  path: string,
  context: ToolContext,
  body?: unknown,
  refusalFor?: RefusalFor,
): Promise<{ ok: true; status: number; data: T } | { ok: false; answer: AccountRefusal }> {
  if (!context.relayAs) return { ok: false, answer: SIGN_IN_REQUIRED };
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}${path}`, {
      method,
      headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...relayHeaders(context.relayAs) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, context);
  } catch {
    return { ok: false, answer: UNREACHABLE };
  }
  if (!response.ok) return { ok: false, answer: await accountRefusal(response, refusalFor) };
  const data = await jsonBody<T>(response);
  if (!data) return { ok: false, answer: UNREACHABLE };
  return { ok: true, status: response.status, data };
}

/** A domain's name as the backend stores it: a host in lower case, from a host or an address. */
function domainName(input: string): string {
  const text = input.trim().toLowerCase();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).hostname.replace(/\.$/, "");
  } catch {
    return text;
  }
}

/** What to do next with a domain, by its status. */
function domainNext(domain: Domain): string {
  // A pending or lost domain without its record (an unexpected body): the generic next step.
  if (domain.status !== "verified" && !domain.record) return "Call list_domains for the TXT record to publish, then check_domain.";
  if (domain.status === "verified") return "The domain is verified: it, and its subdomains when it is a root domain, can be read with get_vulnerabilities.";
  const record = `TXT record at ${domain.record.name} with the value ${domain.record.value}`;
  if (domain.status === "lost") return `The record is missing now (a verified domain still counts as owned for 7 days). Publish the ${record} again, then call check_domain.`;
  return `Publish this ${record} at the domain's DNS host, then call check_domain with this domain (DNS changes can take minutes to hours to show).`;
}

/** A verified domain of the account that already covers `name`: a root domain covers what is below it. */
function coveringDomain(domains: Domain[], name: string): Domain | undefined {
  return domains.find((entry) => entry.status === "verified" && entry.domain !== name && name.endsWith(`.${entry.domain}`));
}

function coveredAnswer(name: string, covering: Domain | { domain: string }) {
  return {
    ok: true as const,
    covered: true as const,
    requested: name,
    coveredBy: { domain: covering.domain, ...("id" in covering ? { id: covering.id, status: covering.status } : {}) },
    message: `"${name}" is already covered by the verified domain "${covering.domain}": a verified root domain covers its subdomains, so nothing was added and nothing needs verifying.`,
    next: "Call get_vulnerabilities or get_security_report for audits of this site: they already work for this account.",
  };
}

export async function verifyDomain({ domain }: { domain: string }, context: ToolContext) {
  const name = domainName(domain);
  // One cheap read first, so a subdomain of a verified domain never becomes a pending entry. A refusal here is left to the POST below.
  const listed = await accountCall<DomainsResponse>("GET", "/domains", context);
  if (listed.ok) {
    const covering = coveringDomain(listed.data.domains ?? [], name);
    if (covering) return coveredAnswer(name, covering);
  }
  const answer = await accountCall<DomainsResponse>("POST", "/domains", context, { domain });
  if (!answer.ok) return answer.answer;
  // The backend may itself answer that a verified domain covers this one (200 with `coveredBy`, no new row).
  if (typeof answer.data.coveredBy === "string" && answer.data.coveredBy) {
    const known = (listed.ok ? listed.data.domains ?? [] : []).find((entry) => entry.domain === answer.data.coveredBy);
    return { ...coveredAnswer(name, known ?? { domain: answer.data.coveredBy }), ...(answer.data.message ? { message: answer.data.message } : {}) };
  }
  const added = answer.data.domain as Domain;
  return {
    ok: true as const,
    domain: added,
    /** `true` when this account had already added the domain: the same row and record. */
    alreadyAdded: answer.status === 200,
    covers: "A verified root domain such as example.com covers its subdomains; a subdomain verified alone covers only itself and what is below it.",
    // An unexpected body without a record still renders: the next step is then the generic one.
    next: added?.record ? domainNext(added) : "Call list_domains for the TXT record to publish, then check_domain.",
  };
}

export async function checkDomain({ domain_id, domain }: { domain_id?: string; domain?: string }, context: ToolContext) {
  let id = domain_id?.trim();
  if (!id) {
    if (!domain?.trim()) return { ok: false as const, status: 400, error: "domain_id or domain is required" };
    const listed = await accountCall<DomainsResponse>("GET", "/domains", context);
    if (!listed.ok) return listed.answer;
    const name = domainName(domain);
    id = (listed.data.domains ?? []).find((entry) => entry.domain === name)?.id;
    if (!id) {
      return {
        ok: false as const,
        status: 404,
        error: `No domain "${name}" in this account.`,
        hint: "Call verify_domain with it first, or list_domains to see the account's domains.",
      };
    }
  }
  const answer = await accountCall<DomainsResponse>("POST", `/domains/${encodeURIComponent(id)}/check`, context);
  if (!answer.ok) return answer.answer;
  const checked = answer.data.domain as Domain | undefined;
  if (!checked || typeof checked !== "object" || typeof checked.status !== "string") return UNREACHABLE;
  return { ok: true as const, domain: checked, next: domainNext(checked) };
}

export async function listDomains(_args: Record<string, never>, context: ToolContext) {
  const answer = await accountCall<DomainsResponse>("GET", "/domains", context);
  if (!answer.ok) return answer.answer;
  const domains = answer.data.domains ?? [];
  return {
    ok: true as const,
    domains,
    count: domains.length,
    next:
      domains.length === 0
        ? "No domains yet: call verify_domain with a domain you own."
        : domains.some((entry) => entry.status !== "verified")
          ? "A pending or lost domain needs its TXT record published, then check_domain."
          : "Every domain is verified: get_vulnerabilities and get_security_report work for their audits.",
  };
}

/* ---------- infrastructure scan (the owner's explicit confirmation only) ---------- */

const INFRA_REFUSAL: RefusalFor = {
  again: "plan_infrastructure_scan",
  hint: "Only the verified owner of a domain can plan or run an infrastructure scan of it.",
  rateHint: "A limit was reached (10 plans an hour, one scan per domain per 24 hours, three per account a day). Wait for retryAfterSeconds, then try again.",
  codeHints: {
    plan_not_found: "There is no such plan for this account and domain: make a new one with plan_infrastructure_scan and show it to the person again.",
    plan_expired: "The plan expired (they last 15 minutes): make a new one with plan_infrastructure_scan, show it to the person again and ask for a new yes.",
    plan_used: "That plan was already confirmed: read its scan with get_infrastructure_scan. A new scan needs a new plan and a new yes.",
    scan_in_progress: "A scan of this domain is already queued or running: read it with get_infrastructure_scan and wait for it to finish.",
    confirmation_required: "Nothing was started: confirm must be true, and only after the person explicitly said yes to the whole plan.",
    authorization_required: "Nothing was started: authorized must be true, and only after the person explicitly agreed to the attestation sentence (the IP addresses are theirs, or they are authorised by their owner to test them). Show it to them and ask.",
    rate_limited: "A limit was reached (10 plans an hour, one scan per domain per 24 hours, three per account a day). Wait for retryAfterSeconds, then try again.",
  },
};

/** The id of the domain a tool is about: the given id, or the one the account lists under that name. */
async function infraDomainId(
  { domain_id, domain }: { domain_id?: string; domain?: string },
  context: ToolContext,
): Promise<{ id: string } | { answer: AccountRefusal }> {
  const given = domain_id?.trim();
  if (given) return { id: given };
  if (!domain?.trim()) return { answer: { ok: false as const, status: 400, error: "domain_id or domain is required" } };
  const listed = await accountCall<DomainsResponse>("GET", "/domains", context, undefined, INFRA_REFUSAL);
  if (!listed.ok) return { answer: listed.answer };
  const name = domainName(domain);
  const found = (listed.data.domains ?? []).find((entry) => entry.domain === name)?.id;
  if (!found) {
    return {
      answer: {
        ok: false as const,
        status: 404,
        error: `No domain "${name}" in this account.`,
        hint: "Call verify_domain with it first, or list_domains to see the account's domains.",
      },
    };
  }
  return { id: found };
}

/** The plan's attestation (`{ version, text: { it, en } }`), passed on as is for the assistant to show. */
function attestationOf(plan: Record<string, unknown>): unknown {
  return plan.attestation ?? null;
}

export async function planInfrastructureScan(args: { domain_id?: string; domain?: string }, context: ToolContext) {
  const resolved = await infraDomainId(args, context);
  if ("answer" in resolved) return resolved.answer;
  const answer = await accountCall<{ plan?: Record<string, unknown> }>(
    "POST",
    `/domains/${encodeURIComponent(resolved.id)}/infrastructure-scans/plan`,
    context,
    undefined,
    INFRA_REFUSAL,
  );
  if (!answer.ok) return answer.answer;
  const plan = answer.data.plan;
  if (!plan || typeof plan !== "object" || typeof plan.planId !== "string") return UNREACHABLE;
  return {
    ok: true as const,
    scansNothingYet: true as const,
    plan,
    mustShowThePerson:
      "Show the person this WHOLE plan before anything else: every target (host, address, port, protocol, why, connections), the hosts left out (skipped) and why, the totals and the estimated duration, the doesNot text and the warning, and the attestation sentence the person must agree to. Do not summarise it away.",
    attestation: attestationOf(plan),
    next: `Ask the person whether to run exactly this plan, and show them the attestation sentence (answer.attestation.text, in their language) (the IP addresses are theirs, or they are authorised by their owner to test them). Only after a clear, explicit yes to the plan AND the person's own agreement to that sentence, call start_infrastructure_scan with plan_id "${plan.planId}" and domain_id "${String(plan.domainId ?? resolved.id)}" (confirm is true; authorized is the person's own statement, which you pass on only after they agreed to the sentence, never on your own), before the plan expires at ${String(plan.expiresAt ?? "its expiry")}. If they decline or do not answer, do nothing: nothing was scanned and the plan simply expires.`,
  };
}

export async function startInfrastructureScan(
  args: { plan_id: string; confirm: true; authorized: true; domain_id?: string; domain?: string },
  context: ToolContext,
) {
  if (args.confirm !== true) {
    return {
      ok: false as const,
      status: 400,
      code: "confirmation_required",
      error: "confirm must be true, and only after the person explicitly said yes to the whole plan.",
    };
  }
  if (args.authorized !== true) {
    return {
      ok: false as const,
      status: 400,
      code: "authorization_required",
      error: "authorized must be true, and only after the person explicitly agreed to the attestation sentence of the plan.",
    };
  }
  const resolved = await infraDomainId(args, context);
  if ("answer" in resolved) return resolved.answer;
  const answer = await accountCall<{ scan?: Record<string, unknown> }>(
    "POST",
    `/domains/${encodeURIComponent(resolved.id)}/infrastructure-scans`,
    context,
    { planId: args.plan_id, confirm: true, authorized: true },
    INFRA_REFUSAL,
  );
  if (!answer.ok) return answer.answer;
  const scan = answer.data.scan;
  if (!scan || typeof scan !== "object" || typeof scan.id !== "string") return UNREACHABLE;
  return {
    ok: true as const,
    scan,
    next: `The scan is queued and runs on our servers. Read it with get_infrastructure_scan (scan_id "${scan.id}", domain_id "${resolved.id}"): it usually takes a few minutes, so check again after about a minute rather than in a loop. Results are for the owner only and are not part of any score.`,
  };
}

/**
 * VPN portal identifications of a scan, compact: the vendor, how sure it is (strong, weak or insufficient, owner
 * decision 2026-12-04) and every marker that matched with its strength. A lone weak marker has no vendor, only `possibleVendor`.
 */
export function vpnDetections(results: unknown): { target: string; vendor: string | null; possibleVendor: string | null; confidence: string; evidence: string[] }[] {
  if (!Array.isArray(results)) return [];
  return results.flatMap((r) => {
    const x = r as { protocol?: unknown; host?: unknown; ip?: unknown; port?: unknown; facts?: Record<string, unknown> };
    const f = x?.facts;
    if (x?.protocol !== "https_vpn" || !f || typeof f.confidence !== "string") return [];
    const evidence = (Array.isArray(f.evidence) ? f.evidence : []).flatMap((e) => {
      const m = e as { marker?: unknown; strength?: unknown; path?: unknown };
      return typeof m?.marker === "string" ? [`${m.marker} (${String(m.strength)}, ${String(m.path ?? "")})`] : [];
    });
    return [
      {
        target: `${String(x.host)} ${String(x.ip)}:${String(x.port)}`,
        vendor: typeof f.vendor === "string" ? f.vendor : null,
        possibleVendor: typeof f.possibleVendor === "string" ? f.possibleVendor : null,
        confidence: f.confidence,
        evidence,
      },
    ];
  });
}

export async function getInfrastructureScan(args: { domain_id?: string; domain?: string; scan_id?: string }, context: ToolContext) {
  const resolved = await infraDomainId(args, context);
  if ("answer" in resolved) return resolved.answer;
  const scanId = args.scan_id?.trim();
  if (scanId) {
    const one = await accountCall<{ scan?: Record<string, unknown> }>(
      "GET",
      `/domains/${encodeURIComponent(resolved.id)}/infrastructure-scans/${encodeURIComponent(scanId)}`,
      context,
      undefined,
      INFRA_REFUSAL,
    );
    if (!one.ok) return one.answer;
    const scan = one.data.scan;
    if (!scan || typeof scan !== "object" || typeof scan.status !== "string") return UNREACHABLE;
    const running = scan.status === "queued" || scan.status === "running";
    return {
      ok: true as const,
      scan,
      vpnDetections: vpnDetections(scan.results),
      next: running
        ? "The scan has not finished: ask again in about a minute (progress shows how far it is)."
        : scan.status === "failed"
          ? "The scan failed (see error). A new scan needs a new plan and the person's yes."
          : "Report the findings by severity (fail, then warn), each with its todo line, in the person's language. These results are for the owner only and are not part of any score.",
    };
  }
  const list = await accountCall<{ scans?: Record<string, unknown>[] }>(
    "GET",
    `/domains/${encodeURIComponent(resolved.id)}/infrastructure-scans`,
    context,
    undefined,
    INFRA_REFUSAL,
  );
  if (!list.ok) return list.answer;
  const scans = list.data.scans ?? [];
  return {
    ok: true as const,
    scans,
    count: scans.length,
    next: scans.length === 0 ? "No infrastructure scan yet: plan_infrastructure_scan builds a plan to show the person." : "Give scan_id to read one scan with its results.",
  };
}

/* ---------- notifications and weekly scheduled audits ---------- */

const NOTIFY_SIGN_IN_REQUIRED: AccountRefusal = {
  ...SIGN_IN_REQUIRED,
  error: "Sign in to an NFW account to manage notifications and scheduled audits.",
  hint: `Connect this server by signing in to your NFW account (OAuth), or use an API key made in your account: ${MCP_KEYS_URL}. An anonymous API key or no account cannot hold notification settings.`,
};

const NOTIFICATION_HINTS: Record<string, string> = {
  channel_not_connected: "Telegram is not linked to this account: connect it with connect_telegram (the person opens the link in Telegram and presses Start), then send the test again. This answer is Telegram only: an email test needs no setup.",
  schedule_limit: "The account already has as many ENABLED weekly schedules as its priority allows (the limit field; paused schedules never count): remove one with unschedule_audit, or pause one (schedule_audit with enabled: false), before adding or enabling another. Raising the account's priority raises the limit.",
  telegram_unavailable: "The Telegram bot is not configured, or could not be reached just now (retryAfterSeconds is given when it is a temporary failure: try again after it). Email still works: send_test_notification with channel email, or update_notifications with email: true.",
  email_unavailable: "This service cannot send email right now (no mailer is set up), so an email test cannot be sent. Telegram still works if it is connected. Do not retry in a loop.",
  send_failed: "The test could not be delivered to that channel. It did not use up the hourly allowance of tests. Check the channel with get_notifications and try again in a while.",
  schedule_not_found: "The account has no schedule with that id. get_notifications lists the account's schedules.",
  invalid_input: "The input was refused: check the rule names, the timezone (an IANA name such as Europe/Rome or UTC; an offset such as +03:00 is not accepted), the weekday (1 to 7), the time (HH:MM) and the url.",
  content_policy: "That site is a kind we do not audit (the content policy refuses it), so it cannot be scheduled. Do not retry.",
  unresolvable: "The site's domain does not resolve, so a weekly audit of it would only fail. Check the spelling of the address, then try again.",
  private_address: "The site's domain resolves to a private address, which is never audited. Give a public website.",
  payload_too_large: "The request body was too large (over 16 KiB). Send less.",
};

const NOTIFICATION_REFUSAL: RefusalFor = {
  again: "get_notifications",
  hint: "Notification settings belong to the signed in account.",
  rateHint: "A limit was reached (an account can send 5 test notifications, request 10 Telegram links and make 60 settings or schedule changes an hour). Wait for retryAfterSeconds, then try again.",
  codeHints: NOTIFICATION_HINTS,
};

/** One call of the notification routes: like the domain routes, relayed for the caller, with the notification refusals worded. */
async function notifyCall(method: "GET" | "POST", path: string, context: ToolContext, body?: unknown) {
  const answer = await accountCall<NotificationsResponse>(method, path, context, body, NOTIFICATION_REFUSAL);
  if (!answer.ok && answer.answer === SIGN_IN_REQUIRED) return { ok: false as const, answer: NOTIFY_SIGN_IN_REQUIRED };
  return answer;
}

const BLANK_TIMEZONE = {
  ok: false as const,
  status: 400,
  code: "invalid_input",
  error: "timezone must not be blank: give an IANA name such as Europe/Rome, or leave it out.",
  hint: NOTIFICATION_HINTS.invalid_input,
};

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const RULE_ORDER = ["auditFinished", "scoreDrop", "certificateExpiring", "blacklisted", "classificationChanged", "rankChanged"] as const;

function scheduleLine(schedule: NotificationSchedule): string {
  const day = WEEKDAYS[schedule.weekday - 1] ?? `day ${schedule.weekday}`;
  const state = !schedule.enabled
    ? "paused (enabled: false, no audit runs)"
    : schedule.overLimit
      ? "enabled but will not run: over your limit"
      : `enabled, next run ${schedule.nextRunAt ?? "not planned yet"}`;
  return `${schedule.website}: every ${day} at ${schedule.time} (${schedule.timezone}), ${state}${schedule.lastError ? `, last error: ${schedule.lastError}` : ""}`;
}

/** The settings in words an assistant can repeat without inventing the rest. */
function notificationsSummary(view: NotificationsView): string {
  const rules = view.rules ?? ({} as NotificationsView["rules"]);
  const telegram = view.telegram?.connected ? "connected" : "not connected";
  const email = view.email?.enabled ? `on (${view.email.address})` : `off (${view.email?.address ?? "no address"})`;
  const ruleText = RULE_ORDER.map((id) => `${id} ${rules[id] ? "on" : "off"}`).join(", ");
  const schedules = view.schedules ?? [];
  const used = view.limits?.used ?? schedules.filter((entry) => entry.enabled).length;
  const max = view.limits?.maxSchedules;
  const over = schedules.filter((entry) => entry.enabled && entry.overLimit).length;
  const lines = [
    `Channels: Telegram ${telegram}; email ${email}.`,
    `Rules: ${ruleText}.`,
    `Timezone: ${view.timezone} (the account's timezone is every schedule's: changing it moves all of them).`,
    "Notifications are triggered only by audits: the person's own audits and their weekly scheduled audits. Nothing is checked between audits.",
    view.ownsDomains
      ? "certificateExpiring can fire for sites covered by the account's verified domains."
      : "certificateExpiring needs a verified domain covering the site (verify_domain, check_domain): the account has none, so it cannot fire yet.",
    schedules.length === 0 ? "Weekly scheduled audits: none." : `Weekly scheduled audits: ${schedules.map(scheduleLine).join("; ")}.`,
    `Enabled schedules used: ${used} of ${max ?? "?"} (paused ones do not count; the maximum grows with the account's priority).`,
  ];
  const beyond = over || (typeof max === "number" && used > max ? used - max : 0);
  if (beyond > 0) {
    lines.push(
      `${beyond} enabled schedule${beyond === 1 ? " is" : "s are"} over the limit and will not run (only the oldest ${max ?? "?"} enabled ones run): pause or remove one with schedule_audit (enabled: false) or unschedule_audit, or raise the account's priority.`,
    );
  }
  return lines.join(" ");
}

/** The settings as an answer: the view's fields beside `ok` and the summary. A body without the view is not the backend's. */
function viewAnswer(data: NotificationsResponse, extra: Record<string, unknown> = {}) {
  const view = data.notifications;
  if (!view || typeof view !== "object" || typeof view.rules !== "object" || !Array.isArray(view.schedules)) return UNREACHABLE;
  return { ok: true as const, ...view, summary: notificationsSummary(view), ...extra };
}

export async function getNotifications(_args: Record<string, never>, context: ToolContext) {
  const answer = await notifyCall("GET", "/notifications", context);
  if (!answer.ok) return answer.answer;
  const view = answer.data.notifications;
  // A null botUsername is a bot that is not configured or not reachable just now: connecting Telegram cannot work.
  const botUnavailable = view?.telegram?.botUsername === null;
  const noChannel = !view?.telegram?.connected && !view?.email?.enabled;
  return viewAnswer(answer.data, {
    next: noChannel
      ? botUnavailable
        ? "No channel is on and the Telegram bot is unavailable right now (not configured, or unreachable): update_notifications (email: true) turns email on; Telegram can be tried again later."
        : "No channel is on: connect_telegram or update_notifications (email: true) turns one on."
      : "update_notifications changes rules, email and timezone (changing the timezone moves every schedule); schedule_audit adds a weekly audit.",
  });
}

export async function updateNotifications(
  { rules, email, timezone }: { rules?: Partial<Record<(typeof RULE_ORDER)[number], boolean>>; email?: boolean; timezone?: string },
  context: ToolContext,
) {
  if (timezone !== undefined && !timezone.trim()) return BLANK_TIMEZONE;
  const named = rules ? Object.keys(rules).filter((key) => (rules as Record<string, unknown>)[key] !== undefined) : [];
  if (named.length === 0 && email === undefined && timezone === undefined) {
    return { ok: false as const, status: 400, error: "Nothing to change: give rules, email or timezone.", hint: "get_notifications shows the current settings." };
  }
  const body = {
    ...(named.length ? { rules } : {}),
    ...(email !== undefined ? { emailEnabled: email } : {}),
    ...(timezone !== undefined ? { timezone: timezone.trim() } : {}),
  };
  const answer = await notifyCall("POST", "/notifications/settings", context, body);
  if (!answer.ok) return answer.answer;
  return viewAnswer(
    answer.data,
    timezone !== undefined ? { next: "The timezone is now the account's and every schedule's: the schedules were planned again on the new wall clock." } : {},
  );
}

export async function connectTelegram(_args: Record<string, never>, context: ToolContext) {
  const answer = await notifyCall("POST", "/notifications/telegram/link", context, {});
  if (!answer.ok) return answer.answer;
  const link = answer.data.telegram;
  if (!link || typeof link.deepLink !== "string" || !link.deepLink || typeof link.expiresAt !== "string") return UNREACHABLE;
  return {
    ok: true as const,
    deepLink: link.deepLink,
    expiresAt: link.expiresAt,
    message: `Open this link in Telegram and press Start to connect the account: ${link.deepLink} It works once and expires at ${link.expiresAt} (15 minutes); asking again gives a new link and cancels this one.`,
    next: "After the person has opened it, call get_notifications: telegram.connected is true once the link is used.",
  };
}

export async function disconnectTelegram(_args: Record<string, never>, context: ToolContext) {
  const answer = await notifyCall("POST", "/notifications/telegram/unlink", context, {});
  if (!answer.ok) return answer.answer;
  return viewAnswer(answer.data, { next: "Telegram is disconnected. connect_telegram connects it again." });
}

export async function sendTestNotification({ channel }: { channel: "telegram" | "email" }, context: ToolContext) {
  const answer = await notifyCall("POST", "/notifications/test", context, { channel });
  if (!answer.ok) return answer.answer;
  const sent = answer.data.sent;
  if (!sent || typeof sent !== "object" || typeof sent.channel !== "string") return UNREACHABLE;
  return {
    ok: true as const,
    sent,
    message: `A test notification was sent to ${sent.channel}${sent.channel === "email" ? " (to the account's own address; it works even while email notifications are off)" : ""}.`,
    next: "Ask the person to confirm it arrived.",
  };
}

export async function scheduleAudit(
  { url, weekday, time, timezone, enabled }: { url: string; weekday?: number; time?: string; timezone?: string; enabled?: boolean },
  context: ToolContext,
) {
  if (timezone !== undefined && !timezone.trim()) return BLANK_TIMEZONE;
  const homepage = homepageUrl(url);
  if (await isOptedOut(homepage)) return OPTED_OUT;
  const body = {
    url: homepage,
    ...(weekday !== undefined ? { weekday } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(timezone !== undefined ? { timezone: timezone.trim() } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
  const answer = await notifyCall("POST", "/notifications/schedules", context, body);
  // The backend enforces the opt out itself: its refusal is the same answer our own check gives.
  if (!answer.ok) return answer.answer.status === 403 && answer.answer.code === "opted_out" ? OPTED_OUT : answer.answer;
  const schedule = answer.data.schedule;
  if (!schedule || typeof schedule !== "object" || typeof schedule.id !== "string") return UNREACHABLE;
  const created = answer.data.created ?? answer.status === 201;
  const state = !schedule.enabled
    ? "It is paused: no audit runs until it is enabled (schedule_audit with enabled: true)."
    : schedule.overLimit
      ? "It is enabled but will not run: over your limit (the account's priority allows fewer enabled schedules). Pause or remove another schedule, or raise the priority."
      : "It is enabled.";
  return {
    ok: true as const,
    schedule,
    /** `false` when the site already had a schedule: it was updated, not duplicated. */
    created,
    summary: `${created ? "Scheduled" : "This site was already scheduled, so its existing schedule was updated (only what was sent changed; the same values again change nothing)"}: ${scheduleLine(schedule)}. ${state}`,
    next: "Audit results trigger the account's notifications: get_notifications shows the rules and channels, unschedule_audit removes a schedule.",
  };
}

/** A site's key as the backend stores it: the host in lower case without "www.", then the path without trailing slashes, then the query. */
function scheduleKey(website: string): string | null {
  try {
    const text = website.trim();
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return host ? host + url.pathname.replace(/\/+$/, "") + url.search : null;
  } catch {
    return null;
  }
}

const hostOfKey = (key: string) => key.split(/[/?]/, 1)[0];

export async function unscheduleAudit({ schedule_id, url }: { schedule_id?: string; url?: string }, context: ToolContext) {
  const id = schedule_id?.trim();
  const site = url?.trim();
  if ((id ? 1 : 0) + (site ? 1 : 0) !== 1) {
    return { ok: false as const, status: 400, error: "Give exactly one of schedule_id or url.", hint: "get_notifications lists the schedules with their ids." };
  }
  let target = id;
  if (!target) {
    const listed = await notifyCall("GET", "/notifications", context);
    if (!listed.ok) return listed.answer;
    const wanted = scheduleKey(site!);
    const schedules = listed.data.notifications?.schedules ?? [];
    const keyOf = (entry: NotificationSchedule) => scheduleKey(entry.website) ?? scheduleKey(entry.websiteKey);
    // The exact site first (host, path and query); the host alone only when it leaves no doubt.
    const exact = wanted === null ? undefined : schedules.find((entry) => entry.websiteKey === wanted || keyOf(entry) === wanted);
    if (exact) {
      target = exact.id;
    } else {
      const sameHost = wanted === null ? [] : schedules.filter((entry) => {
        const key = keyOf(entry);
        return key !== null && hostOfKey(key) === hostOfKey(wanted);
      });
      if (sameHost.length > 1) {
        return {
          ok: false as const,
          status: 409,
          code: "ambiguous_schedule",
          error: `"${wanted}" matches ${sameHost.length} schedules of this account, and none is that exact site: ${sameHost.map((entry) => `${entry.id} (${entry.website})`).join(", ")}.`,
          hint: "Nothing was removed. Call unschedule_audit again with the schedule_id of the one to remove, or the full address of its page.",
          candidates: sameHost.map((entry) => ({ id: entry.id, website: entry.website })),
        };
      }
      target = sameHost[0]?.id;
    }
    if (!target) {
      return {
        ok: false as const,
        status: 404,
        code: "schedule_not_found",
        error: `No scheduled audit for "${wanted ?? site}" in this account.`,
        hint: NOTIFICATION_HINTS.schedule_not_found,
      };
    }
  }
  const answer = await notifyCall("POST", `/notifications/schedules/${encodeURIComponent(target)}/remove`, context, {});
  if (!answer.ok) return answer.answer;
  if (answer.data.removed !== true) return UNREACHABLE;
  return { ok: true as const, removed: true as const, scheduleId: target, next: "The schedule is removed; no more weekly audits run for it. get_notifications shows what is left." };
}

/** The audit id (or slug) and hidden token of what the person gave: an id, a slug, or the address of the report. */
function auditReference(input: string): { id: string; token?: string } {
  const text = input.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
      return { id: decodeURIComponent(last), token: url.searchParams.get("token") ?? undefined };
    } catch {
      // Not an address after all: used as it is.
    }
  }
  return { id: text };
}

const VULNERABILITIES_CAVEAT =
  "Matches rest on the technology versions detected on the audited homepage and may be incomplete or wrong; they are not a penetration test. \"affected\" (the findings): the detected version is inside a vulnerable range. \"possible\": the version could not be confirmed (too coarse to place, or a range that cannot be compared). For a technology with no detected version (versionDetected false) the list is the 20 newest known CVEs of the product, not findings for this site; summary.unversioned counts them as context. The summary counts every match before any list is cut.";

export async function getVulnerabilities(
  { audit, token, summary_only }: { audit: string; token?: string; summary_only?: boolean },
  context: ToolContext,
) {
  const reference = auditReference(audit);
  if (!reference.id) return { ok: false as const, status: 400, error: "audit is required" };
  const hidden = token ?? reference.token;
  const query: string[] = [];
  if (hidden) query.push(`token=${encodeURIComponent(hidden)}`);
  if (summary_only) query.push("summary=1");
  const answer = await accountCall<VulnerabilitiesResponse>(
    "GET",
    `/public-scans/${encodeURIComponent(reference.id)}/vulnerabilities${query.length ? `?${query.join("&")}` : ""}`,
    context,
  );
  if (!answer.ok) return answer.answer;
  return {
    ok: true as const,
    audit: answer.data.audit,
    summary: answer.data.summary,
    ...(summary_only ? {} : { technologies: answer.data.technologies ?? [] }),
    dataAsOf: answer.data.dataAsOf,
    attribution: answer.data.attribution,
    caveat: VULNERABILITIES_CAVEAT,
  };
}

/* ---------- get_security_report (owner only) ---------- */

/** Cut a list to `max` entries. */
const firstOf = <T>(list: readonly T[] | null | undefined, max: number): T[] => (list ?? []).slice(0, max);

const SECURITY_REPORT_CAVEAT =
  "The Security score is our own measure (rules in get_security_score_rules), not an industry standard. It rests on what the scanner saw on the homepage: the certificate and TLS handshake of the host, the headers and cookies of the page, the domain's SPF, DMARC, DKIM, MTA-STS and TLS-RPT records, its CAA and DNSSEC, the post-quantum key exchange a modern client negotiates and the technology versions detected (matched against known CVEs, which may be incomplete). A group the audit could not measure is left out and the others are rescaled (coverage below 1); a missing figure is never a failure. Present findings as a starting point, never as a penetration test.";

/** The owner's security report in a compact, readable shape: the score and what moved it first, then the facts behind each group. */
export function securityReportOf(data: SecurityReportResponse) {
  const score = data.securityScore;
  const ssl = data.ssl ?? null;
  const cert = ssl?.certificate ?? null;
  const mixed = ssl?.mixedContent ?? null;
  const presence = data.headers?.presence ?? null;
  const headerValues = data.headers?.values ?? null;
  const present: string[] = [];
  const missing: string[] = [];
  if (presence) {
    for (const [name, on] of Object.entries(presence)) (on ? present : missing).push(name);
  }
  return {
    ok: true as const,
    audit: data.audit,
    securityScore: {
      score: score.score,
      rulesVersion: score.rulesVersion,
      /** 1 when every group could be measured; below 1 the score is rescaled over the groups that could. */
      coverage: score.coverage,
      /** The ceilings that applied to the score (no-https, invalid-certificate, compromised-ca, legacy-protocol-only). */
      caps: score.caps,
    },
    groups: score.groups.map((group) => ({
      id: group.id,
      points: group.points,
      max: group.max,
      findings: group.findings.map((finding) => `${finding.code}: ${finding.detail}`),
    })),
    vulnerabilities: score.vulnerabilities,
    distrustedCa: score.distrustedCa,
    certificate: cert
      ? {
          subject: cert.subject,
          issuer: cert.issuer,
          validFrom: cert.validFrom,
          validTo: cert.validTo,
          daysToExpiry: cert.daysToExpiry,
          expired: cert.expired,
          notYetValid: cert.notYetValid,
          verifyOk: cert.verifyOk,
          verifyError: cert.verifyError ?? null,
          hostnameCovered: cert.hostnameCovered,
          key: cert.key ?? null,
          signatureAlgorithm: cert.signatureAlgorithm ?? null,
          chainComplete: cert.chainComplete ?? null,
          trustAnchor: cert.trustAnchor ?? null,
          chain: (cert.chain ?? []).map(
            (entry) => `${entry.depth}: ${entry.subject ?? "?"} (issuer ${entry.issuer ?? "?"}; ${entry.key ?? "?"}; ${entry.signatureAlgorithm ?? "?"})`,
          ),
          distrust: cert.distrust ? { id: cert.distrust.id, status: cert.distrust.status, reason: cert.distrust.reason, since: cert.distrust.since } : null,
        }
      : null,
    transport: ssl
      ? {
          https: ssl.httpsEnabled,
          httpToHttps: { verdict: ssl.httpToHttpsVerdict, status: ssl.httpToHttpsStatus },
          httpVersion: ssl.httpVersion,
          protocol: ssl.connection?.protocol ?? null,
          cipher: ssl.connection?.cipher ?? null,
          keyExchangeGroup: ssl.connection?.keyExchangeGroup ?? null,
          legacyProtocols: ssl.legacyProtocols ?? null,
        }
      : null,
    mixedContent: mixed
      ? {
          total: mixed.total,
          source: mixed.source,
          blockable: firstOf(mixed.blockable, 10).map((item) => `${item.kind}: ${item.url}`),
          upgradable: firstOf(mixed.upgradable, 10).map((item) => `${item.kind}: ${item.url}`),
          insecureForms: firstOf(mixed.insecureForms, 10),
        }
      : null,
    headers: { present, missing, values: headerValues ? Object.fromEntries(Object.entries(headerValues).filter(([, value]) => value !== null)) : null },
    cookies: data.cookies === null || data.cookies === undefined ? null : firstOf(data.cookies, 50),
    emailAuth: data.emailAuth ?? null,
    postQuantum: postQuantumOf(data),
    pqReadiness: pqReadinessOf(data),
    pqSurface: pqSurfaceOf(data),
    pqCertificate: pqCertificateOf(data),
    ech: echOf(data),
    dns: data.dns ?? null,
    acnChecklist: data.acn ?? null,
    whoFixes: (data.whoFixes ?? []).map((item) => `${item.finding}: ${fixerLabel(item.fixer)}`),
    upgradeHints: (data.hints ?? []).map((hint) => ({ code: hint.code, text: hint.text.en })),
    caveat: SECURITY_REPORT_CAVEAT,
  };
}

const FIXER_LABELS: Record<string, string> = {
  you: "you (the site's owner)",
  host: "your host",
  cdn: "your CDN",
  platform: "your platform",
  mailProvider: "your mail provider",
  nobodyYet: "nobody yet (not available in public hierarchies)",
};

function fixerLabel(fixer: { kind: string; name: string | null }): string {
  const base = FIXER_LABELS[fixer.kind] ?? fixer.kind;
  return fixer.name ? `${base} (${fixer.name})` : base;
}

const POST_QUANTUM_MEANING =
  "Harvest now, decrypt later: traffic recorded today can be decrypted once a large quantum computer exists, so what matters is whether the key exchange of a visit to this site is post-quantum (a hybrid group such as X25519MLKEM768, which every current browser offers) or classical. hybrid null means no client of ours able to offer a hybrid group could ask (OpenSSL older than 3.5): that is unknown, never a finding. splitHello checks the site still opens when the post-quantum ClientHello arrives in two pieces (tldr.fail): fail means Chrome 124+ cannot open it. Nothing here moves the score except a failing split hello and a classical group in TLS 1.3 (rules 1.1.0).";

/** The post-quantum part of the owner's report; null for an audit from before the fields. */
function postQuantumOf(data: SecurityReportResponse) {
  const pq = data.pq;
  if (!pq) return null;
  return {
    status: pq.frontDoor.status,
    group: pq.frontDoor.group,
    hybrid: pq.frontDoor.hybrid,
    protocol: pq.frontDoor.protocol,
    splitHello: pq.splitHello,
    clients: pq.client,
    meaning: POST_QUANTUM_MEANING,
  };
}

const PQ_READINESS_MEANING =
  "Level 0 broken (the site fails a post-quantum client), 1 classical key exchange, 2 the front door is hybrid, 3 every probed host is hybrid, 4 also crypto-agile (CAA, DNSSEC, MTA-STS, modern DKIM). It is our own reading, never part of the Security score; cappedAt says what the audit could not prove (SSH and JWKS are never assessed). A host that could not be reached or probed is unknown, never classical.";

/** The post-quantum readiness level and why; null for an audit from before it. */
function pqReadinessOf(data: SecurityReportResponse) {
  const r = data.pqReadiness;
  if (!r) return null;
  return {
    level: r.level,
    label: r.label,
    reason: r.reason,
    cappedAt: r.cappedAt,
    capReason: r.capReason,
    // What the level's definition asks for and we do not measure (SSH, JWKS rotation): a 3 or 4 is "of what we measured".
    notAssessed: r.notAssessed ?? [],
    lagging: firstOf(r.lagging, 10),
    basis: r.basis,
    meaning: PQ_READINESS_MEANING,
  };
}

/** Post-quantum signatures in the served chain; "none" only means none was served to a scanner that asks for them. */
function pqCertificateOf(data: SecurityReportResponse) {
  const c = data.pqCertificate;
  if (!c) return null;
  return {
    status: c.status,
    clientOffersPqSignatures: c.clientOffersPqSignatures ?? null,
    leaf: c.leaf,
    chain: firstOf(c.chain, 10),
    merkleTreeCertificates: c.merkleTreeCertificates,
    text: c.text.en,
    prepare: c.prepare.en,
  };
}

/** The audited host's HTTPS record and ECH: its own, the apex apart (an HTTPS record belongs to one name). */
function echOf(data: SecurityReportResponse) {
  const e = data.ech;
  if (!e) return null;
  return {
    httpsRecord: e.httpsRecord,
    echPresent: e.echPresent,
    echPq: e.echPq,
    apex: e.apex,
    names: firstOf(e.names, 3).map((n) => ({
      name: n.name,
      lookup: n.lookup,
      records: firstOf(n.https, 8).map((r) => ({
        priority: r.priority,
        target: r.target,
        via: r.via,
        alpn: r.alpn,
        port: r.port,
        echPresent: r.ech.present,
        echKems: r.ech.configs.map((c) => `${c.kem ?? "unknown"}${c.pq === true ? " (post-quantum)" : ""}`),
        echPublicName: r.ech.configs[0]?.publicName ?? null,
      })),
    })),
    informational: e.informational,
    text: e.text.en,
  };
}

const hostLine = (h: PqHostReading) =>
  `${h.host} (${h.role}): ${h.reachable === false ? `handshake refused${h.reason ? ` (${h.reason})` : ""}` : h.hybrid === true ? `hybrid ${h.group ?? ""}`.trim() : h.hybrid === false ? `classical ${h.group ?? ""}`.trim() : `unknown${h.reason ? ` (${h.reason})` : ""}`}`;

/** The active probes in a compact shape: the main host's matrix and preference, counts and the first hosts of each kind. */
function pqSurfaceOf(data: SecurityReportResponse) {
  const s = data.pqSurface;
  if (!s) return null;
  const hostsByState = (hybrid: boolean | null) => s.hosts.filter((h) => h.hybrid === hybrid);
  return {
    truncated: s.truncated,
    client: s.client,
    main: {
      ...s.main,
      // A TLS 1.2-only server cannot take a TLS 1.3 group: "not_applicable" is no finding, never "refused".
      ...(s.main.tls12Only ? { note: "TLS 1.2 only: the TLS 1.3 group probes are not applicable, which is not a finding." } : {}),
      // "takes_classical" only says no retry was needed (a one-list server config answers so): not a weakness.
      ...(s.main.preference?.verdict === "takes_classical"
        ? { preferenceNote: "Informational, not a weakness: the server completed X25519 without a retry; browsers send a hybrid key share first and are served the hybrid when it is enabled." }
        : {}),
    },
    hosts: {
      total: s.hosts.length,
      hybrid: hostsByState(true).length,
      classical: hostsByState(false).length,
      unknown: hostsByState(null).length,
      notHybrid: firstOf(s.hosts.filter((h) => h.hybrid !== true), 15).map(hostLine),
      thirdParties: firstOf(s.hosts.filter((h) => h.role === "third_party"), 10).map(hostLine),
    },
    mx: { status: s.mx.status, reason: s.mx.reason, hosts: firstOf(s.mx.hosts, 3).map(hostLine) },
    ct: { source: s.ct.source, total: s.ct.total, probed: s.ct.probed, sample: firstOf(s.ct.names, 10) },
    keyReuse: firstOf(s.keyReuse, 5).map((k) => ({ hosts: firstOf(k.hosts, 10) })),
    dropped: s.dropped,
  };
}

export async function getSecurityReport(
  { audit, token }: { audit: string; token?: string },
  context: ToolContext,
) {
  const reference = auditReference(audit);
  if (!reference.id) return { ok: false as const, status: 400, error: "audit is required" };
  const hidden = token ?? reference.token;
  const answer = await accountCall<SecurityReportResponse>(
    "GET",
    `/public-scans/${encodeURIComponent(reference.id)}/security${hidden ? `?token=${encodeURIComponent(hidden)}` : ""}`,
    context,
    undefined,
    SECURITY_REFUSAL,
  );
  if (!answer.ok) return answer.answer;
  // A report without its score is not one the backend sends: say the service cannot be reached rather than throw.
  if (!answer.data.securityScore || !Array.isArray(answer.data.securityScore.groups)) return UNREACHABLE;
  return securityReportOf(answer.data);
}

/* ---------- get_security_score_rules ---------- */

const SECURITY_SCORE_MEANING =
  "A 0 to 100 measure of how well a site's homepage is secured, our own and not an industry standard: the score is configuration points (100, in eight groups) minus a malus for known vulnerabilities of the detected technologies, capped when something fundamental is wrong. Only the score and its rules version are public; the breakdown, the certificate, TLS, headers, cookies and email records behind it are for the verified owner of the domain (get_security_report).";

/** The Security score's rules, version 1.1.0: the backend's `security-score/rules.ts`, written out. */
export const SECURITY_SCORE_RULES = {
  version: "1.1.0",
  scale: "0 to 100, one decimal",
  formula: "score = min(caps, max(0, configuration - vulnerability malus)); configuration = points kept over the groups that could be measured, rescaled to 100",
  groups: [
    {
      id: "certificate",
      max: 20,
      deductions: [
        "no HTTPS: all 20",
        "expired, not yet valid, not covering the host, chain that does not verify, or issued by a compromised authority: all 20 (and the certificate cap below)",
        "an authority a root program stopped trusting while others did not (distrusted by some): 10",
        "expires in under 7 days: 15; under 14 days: 8; under 30 days: 3",
        "incomplete chain (a needed intermediate is not sent): 8",
        "weak public key (RSA under 2048 bits, EC under 256): 20",
        "SHA-1 signature in the chain: 20",
      ],
    },
    {
      id: "tls",
      max: 15,
      deductions: [
        "no HTTPS: all 15",
        "best protocol below TLS 1.2: all 15 (and the legacy protocol cap below)",
        "TLS 1.3 not offered: 3",
        "no forward secrecy: 5",
        "non AEAD cipher (not GCM, CHACHA20 or CCM): 3",
        "TLS 1.0 accepted: 5; TLS 1.1 accepted: 3",
        "(1.1.0) the post-quantum ClientHello breaks when sent in two TCP writes while an X25519-only handshake completes (tldr.fail: Chrome 124+ cannot open the site): 10",
        "(1.1.0) TLS 1.3 negotiated a classical key exchange although our client offered a hybrid post-quantum group: 2. Only when the client could offer one; an unknown reading never deducts",
      ],
    },
    {
      id: "https",
      max: 15,
      deductions: [
        "http:// does not redirect to https:// (or the site is not on HTTPS): 15",
        "http:// reaches https:// through another hop or host: 3",
      ],
    },
    {
      id: "mixedContent",
      max: 10,
      deductions: [
        "blockable http:// resources (script, style, frame, font, object, track) on an https page: 10",
        "a form posting to http://: 10",
        "upgradable http:// resources (image, icon, audio, video): 2",
      ],
    },
    {
      id: "headers",
      max: 20,
      deductions: [
        "no Strict-Transport-Security: 6; max-age under 6 months: 3",
        "no Content-Security-Policy (a Report-Only one counts as missing): 6; one that is weak (no script-src or default-src, or unsafe-inline, unsafe-eval or a wildcard for scripts): 3",
        "no X-Frame-Options and no CSP frame-ancestors: 4",
        "no X-Content-Type-Options nosniff: 2",
        "no Referrer-Policy: 2; a weak or invalid one: 1",
        "judged on the header values, not their presence",
      ],
    },
    {
      id: "cookies",
      max: 5,
      deductions: [
        "first party cookies without Secure: 3",
        "session-like cookies without HttpOnly: 2",
        "SameSite=None without Secure: 1",
      ],
    },
    {
      id: "email",
      max: 10,
      deductions: [
        "no SPF record: 4; SPF ending in +all: 4; no all or ?all: 2",
        "no DMARC record: 6; DMARC policy none: 3",
        "(1.1.0) a DKIM key of RSA under 2048 bits at a common selector: 3 (selectors not found, or a lookup that timed out, never deduct)",
      ],
    },
    {
      id: "ipReputation",
      max: 5,
      deductions: ["the server IP is on a spam blocklist: 5"],
    },
  ],
  caps: [
    { id: "no-https", cap: 20, when: "the site does not serve HTTPS" },
    { id: "invalid-certificate", cap: 30, when: "the certificate is expired, not yet valid, does not cover the host or does not verify" },
    { id: "compromised-ca", cap: 30, when: "the certificate was issued by an authority our catalog lists as compromised" },
    { id: "legacy-protocol-only", cap: 50, when: "the best TLS protocol the server speaks is below TLS 1.2" },
  ],
  coverage:
    "A group with no input (an older audit has no header values, cookies, email records, legacy TLS probe or chain) is left out and the others are rescaled to 100. An audit from before rules 1.1.0 has no post-quantum or DKIM data: it is scored as before, nothing is deducted for what was never measured. coverage (0 to 1, in get_security_report) is the share of the 100 points that could be measured. A missing figure never counts as a failure.",
  vulnerabilities: {
    counted: "only affected CVE matches of technologies with a detected version; possible matches count 0",
    perCve: { critical: 8, high: 4, medium: 1.5, low: 0.5, unknown: 1 },
    multipliers: "x2 when the CVE is on CISA's Known Exploited Vulnerabilities list, else x1.5 when a public exploit is known, else x1",
    perTechnologyCap: 25,
    totalCap: 50,
    endOfLife: "5 points for each technology on an end-of-life version band, at most 10",
    severityBands: "NVD CVSS v3: critical 9.0 to 10, high 7.0 to 8.9, medium 4.0 to 6.9, low 0.1 to 3.9",
  },
  sources: [
    { name: "SSL Labs: SSL Server Rating Guide", url: "https://github.com/ssllabs/research/wiki/SSL-Server-Rating-Guide" },
    { name: "Mozilla: HTTP Observatory tests and scoring", url: "https://developer.mozilla.org/en-US/observatory/docs/tests-and-scoring" },
    { name: "NVD: CVSS severity ratings", url: "https://nvd.nist.gov/vuln-metrics/cvss" },
    { name: "CISA: Known Exploited Vulnerabilities catalog", url: "https://www.cisa.gov/known-exploited-vulnerabilities-catalog" },
  ],
  weightsNote:
    "The weights are scaled for small business homepages (almost none send a Content-Security-Policy, so Mozilla's -25 would flatten the pool); group sizes follow the SSL Labs guide (certificate 20, protocol, key exchange and cipher 15) and Mozilla's Observatory (headers 20). The version changes whenever a weight or a rule does.",
} as const;

export async function getSecurityScoreRules({ locale = "en" }: { locale?: Locale } = {}) {
  const { urls } = await siteInfo();
  return {
    ok: true as const,
    current: SECURITY_SCORE_RULES.version,
    meaning: SECURITY_SCORE_MEANING,
    rules: SECURITY_SCORE_RULES,
    visibility:
      "Public for every site: result.securityScore (score and rulesVersion, in get_audit) and the security figure of a benchmark or ranking. Owner only, with a verified domain: everything behind the score (get_security_report). Report pages and aggregate State of the Web figures never show a single site's certificate, headers or cookies.",
    methodUrl: `${urls.page("/state-of-the-web/method", locale)}${locale === "it" ? "#punteggio-sicurezza" : "#security-score"}`,
    // Optional: the changelog page may not be published yet, and the rules are still the answer without its link.
    changelogUrl: urls.pageIfListed("/state-of-the-web/security-score/changelog", locale),
    next: "get_audit shows a site's score; get_security_report (verified owner) shows what moved it.",
  };
}

const CVE_ID = /^CVE-\d{4}-\d{4,}$/i;

/** Public: no account, no relay, the same for everyone (so it may be kept for a while). */
export async function lookupCve({ id, tech, version, limit }: { id?: string; tech?: string; version?: string; limit?: number }, context?: ToolContext) {
  let path: string;
  if (id) {
    const cve = id.trim().toUpperCase();
    if (!CVE_ID.test(cve)) return { ok: false as const, status: 400, error: "id must look like CVE-2024-0001" };
    path = `/cves/${encodeURIComponent(cve)}`;
  } else if (tech?.trim()) {
    const query = new URLSearchParams({ tech: tech.trim() });
    if (version?.trim()) query.set("version", version.trim());
    if (limit) query.set("limit", String(limit));
    path = `/cves?${query.toString()}`;
  } else {
    return { ok: false as const, status: 400, error: "id or tech is required" };
  }
  let response: Response;
  try {
    response = await dashboardFetch(`${DASHBOARD_API_URL}${path}`, { ttl: 600 }, context);
  } catch {
    return UNREACHABLE;
  }
  if (!response.ok) return accountRefusal(response);
  const data = await jsonBody<CveResponse | CveListResponse>(response);
  if (!data) return UNREACHABLE;
  const rest: Record<string, unknown> = { ...data };
  delete rest.ok;
  return {
    ok: true as const,
    ...rest,
    caveat: "CVE matches by technology rest on versions a scan detected and may be incomplete; \"possible\" means the version could not be confirmed. Without a version the list is the 20 newest known CVEs of the technology (order published), not findings.",
  };
}
