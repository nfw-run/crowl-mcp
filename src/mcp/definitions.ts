import { z } from "zod";
import { METHODOLOGY_TOPICS } from "../core/methodology.js";
import { CHECK_TOOL_IDS } from "../core/auditTools.js";
import { VERSION } from "../version.js";

// Ported from src/lib/mcp/definitions.ts of the website. Two sources differ:
// `CHECK_TOOL_IDS` is written out in `core/auditTools.ts`, and the server
// version is read from package.json (`version.ts`).
export { CHECK_TOOL_IDS };

/** The cuts of a scan `get_scan_breakdown` can read, as the dashboard names them. */
export const BREAKDOWN_KINDS = ["layers", "technologies", "consent", "content", "security", "channels", "contacts", "forms"] as const;
export type BreakdownKind = (typeof BREAKDOWN_KINDS)[number];

/** The figures places can be ranked, compared and followed over time on. */
export const PLACE_METRICS = [
  "aiScore",
  "aiScoreMedian",
  "performance",
  "accessibility",
  "bestPractices",
  "seo",
  "sitemapPct",
  "searchConsolePct",
  "canonicalPct",
  "jsonLdPct",
  "workingWebsitePct",
] as const;
export type PlaceMetric = (typeof PLACE_METRICS)[number];

/**
 * The tools our MCP server (the host root) offers, as plain data: the server registers
 * them (`server.ts`) and the website's server card (`/.well-known/mcp/server-card.json`)
 * lists them, both from here, so the two cannot disagree. The functions behind
 * them are in `tools.ts`.
 *
 * Written for the model on the other side: each description says what the
 * tool does, what it costs the caller in time, and what to call next.
 */

/** The registry name is permanent (proved by a TXT record on crowl.ai). */
export const MCP_SERVER_NAME = "ai.crowl/mcp";
export const MCP_SERVER_TITLE = "Crowl by NFW Web Studio";
/** Bumped by hand (the `version` of package.json) when a tool is added, removed or changes its input. */
export const MCP_SERVER_VERSION = VERSION;
export const MCP_SERVER_DESCRIPTION =
  "The website audit NFW Web Studio runs on its own clients' sites, free and whole: no pro version, no sign up beyond signing in with an email or a free API key. For a site's homepage it reports the four Lighthouse scores; the AI Crawlability Score point by point (how ready the site is to be read and cited by AI assistants); every check with its result and its fix (HTTPS and redirects, www consistency, robots.txt and its AI crawler rules, sitemap, llms.txt, ARD manifest, title, meta description, canonical, structured data, Open Graph, headings, content readable without JavaScript, and whether the server's IP is on spam blacklists); the detail behind the checks (llms.txt validated with its errors and warnings, structured data entities with theirs, meta tags, the AI agents robots.txt names and the sitemap, the redirect chain, the certificate, each spam list, the server's response time), which single checks of a page can also give on their own; what the site runs on (CMS, frameworks, CDN: by name and category, with version numbers only for an API key of priority 4 or higher); its TLS certificate and security headers; its analytics and cookie consent platform. It also reads the State of the Web: every business website of a city measured each month, cut by sector, technology, consent and security, ranked and compared across places and over time, with the method and its limits in the open. And NFW Web Studio's starting prices, for anyone who wants the fixes done. We do not sell data to third parties; everything is stored on our servers in the European Union.";

/**
 * Who is behind the server and why it is free, in our own words: sent as the
 * server's instructions and opening the skill, so an assistant can tell the
 * person plainly what kind of tool this is.
 */
export const MCP_SERVER_ABOUT =
  "This is the scanner NFW Web Studio, a web studio in Verona, uses on its own clients' sites, and the one behind its monthly State of the Web reports. We keep it up to date as search engines and AI assistants change, and there is no pro version: everything it measures is in the free answer. We built it to be useful on its own: the fixes it lists are worth doing whoever does them. If the person wants us to do them, the audit says how to reach us, and nothing is sent to us unless they ask. It measures the homepage only, and the AI Crawlability Score is our own measure, not an industry standard: say so when it matters. An audit also carries the detail behind each check (llms.txt validation, structured data, meta tags, robots.txt and sitemap, redirects, certificate, spam lists, response time), and a single check of a page can be run on its own.";

/**
 * What we do with the data this server handles, in one sentence per locale.
 * It is sent with the server's instructions, shown on the server card and the
 * skill, and added to the answers of the tools that take something from a
 * person (`start_audit`, `get_audit`, `request_quote`).
 */
export const MCP_DATA_POLICY = {
  en: "We do not sell data to third parties: not the audits you request, not quote requests, not accounts or API keys. Everything is stored on our servers in the European Union and stays there.",
  it: "Non vendiamo dati a terzi: né gli audit richiesti, né le richieste di preventivo, né gli account o le chiavi API. Tutto è conservato sui nostri server nell'Unione Europea e lì resta.",
} as const;

/** The tools whose answers carry `dataPolicy`: the ones where a person gives us an address, an email or a message. */
export const MCP_DATA_POLICY_TOOLS: readonly string[] = ["start_audit", "run_check", "get_audit", "request_quote"];

/** The extra blocks of a scan report `get_scan` can add to the headline figures. */
export const SCAN_SECTIONS = [
  "layers",
  "aiChecks",
  "issues",
  "technologies",
  "structuredData",
  "blacklist",
  "percentiles",
  "media",
] as const;
export type ScanSection = (typeof SCAN_SECTIONS)[number];

const sections = z
  .array(z.enum(SCAN_SECTIONS))
  .max(SCAN_SECTIONS.length)
  .describe(
    "Extra detail to add to the headline figures: layers (by business category), aiChecks (each AI Crawlability Score point), issues (why sites failed), technologies (most used tech), structuredData (JSON-LD types and basic tags), blacklist (spam listed servers), percentiles (distribution of scores and timings), media (images, video, fonts). Omit for the headline only.",
  );

/** How `get_scan` is told which scan to read: by id, or by place. */
const scanSelector = {
  scanId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The scanId or slug of one scan, from find_scan. Omit it to name a place instead."),
  place: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "A place's name, e.g. Verona (accents and case ignored): reads its newest finished scan. If the name fits more than one place, the answer lists them with their divisionId.",
    ),
  divisionId: z.string().min(1).max(100).optional().describe("A place's id from search_divisions, instead of its name"),
  period: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional()
    .describe("With a place: the scan of that month, YYYY-MM, instead of the newest"),
  scannerVersion: z
    .string()
    .min(1)
    .max(20)
    .optional()
    .describe("With a place: the scan made with that scanner version, e.g. 1.2.0"),
};

const locale = z.enum(["en", "it"]).describe("Language of the answer's words and links: en or it. Defaults to en.");

export const MCP_TOOLS = {
  start_audit: {
    title: "Start a free SEO audit",
    description:
      "Queues a free audit of a website's homepage (any path given is reduced to the site's root). Returns a requestId at once; the audit itself takes from about one to a few minutes, so call get_audit with that requestId to follow it. The same site asked for again within 30 minutes answers the earlier request instead of a new one. Each account or API key can start audits of 4 different pages an hour, one scan at a time (more with a key priority): a 429 or 503 carries retryAfterSeconds. A 403 means the site cannot be audited (its owner asked not to be, or it is an adult, gambling or similar site): do not retry.",
    input: {
      url: z.string().min(1).max(2048).describe("The website to audit, e.g. example.com or https://www.example.com"),
      locale: locale.optional(),
    },
  },
  get_audit: {
    title: "Read an audit",
    description:
      "Reads an audit started with start_audit, or found with find_audit. While it is queued or running, it says so with an estimate and when to ask again (pollAfterMs). Once it has succeeded: the four Lighthouse scores of the homepage; the AI Crawlability Score (a 0 to 100 measure of how ready the site is to be read and cited by AI assistants, defined in the answer) with the rules of its day and with today's rules, and today's result of each of its points; the three fixes that matter most; every check of the audit (HTTPS, HTTP to HTTPS redirect, www consistency, robots.txt and AI crawlers, sitemap, llms.txt, ARD manifest, Search Console, spam blacklist, title, meta description, canonical, structured data, Open Graph, headings, broken pages, soft 404, content without JavaScript), each with its status (ok, warn, bad or info), what it found and, when not ok, its fix; what the site runs on and how it is served, tracked and secured (technologies by name and category, with version numbers only for an API key of priority 4 or higher; CDN, HTTPS and certificate, whether the server's IP is on a spam blacklist, analytics and consent platform, security headers present; a group the audit did not record is null); checkDetails, the report of each single check as the check tools give it (llms.txt validation with its errors and warnings, structured data entities with errors and warnings, title, description, Open Graph and other meta tags, robots.txt rules for AI agents and the sitemap, the redirect chain, the TLS certificate, each spam list, the server's response time, technologies), with an audit from before 19 November 2026 carrying only some of them and saying so, and lists cut to 25 entries with their full count; the link to the full report on nfw.run; and how to contact NFW Web Studio or book a call to have the fixes done: offer it to the person after the fixes, without pressing.",
    input: {
      requestId: z.string().min(1).max(100).describe("The requestId returned by start_audit or find_audit"),
      locale: locale.optional(),
    },
  },
  run_check: {
    title: "Run one single check of a page",
    description:
      "Runs one check of one page: check picks the tool (blacklist, ssl, schema, llms-txt, robots-sitemap, redirect, meta-tags, speed, techs or broken-links) and url the page, which may be any page of a site, not only its homepage. It runs our full audit of that page in a queue, but most checks are saved as soon as their part of the audit ends, so the call waits for its own check (up to 45 seconds) and returns the report itself. speed and broken-links need the end of the audit: the call waits for them only when the dashboard's estimate fits in the 45 seconds, and otherwise returns a checkId at once, which get_check with that check and checkId follows. If the wait runs out, the answer is the checkId too. Once the check's report is in, the full audit of the page keeps running in the background at a lower priority and can take longer: get_audit follows it. One audit answers every check of a page, so a second tool on the same page reuses it (created: false). Each account or API key can check 8 different pages an hour per tool (more with a key priority); a 429 or 503 carries retryAfterSeconds, and a 403 means the site cannot be checked: do not retry. When the person wants the whole picture of a site rather than one answer, start_audit is the better call.",
    input: {
      check: z.enum(CHECK_TOOL_IDS).describe("The check to run: " + CHECK_TOOL_IDS.join(", ")),
      url: z.string().min(1).max(2048).describe("The page to check, e.g. example.com or https://www.example.com/shop"),
    },
  },
  get_check: {
    title: "Read a single check",
    description:
      "run_check already returns the report of most checks in its own answer, so get_check is for speed and broken-links when they did not fit the wait, for a run_check whose wait ran out, and for reading another tool of the same checkId. Reads a check started with run_check: its status (queued, running, succeeded or failed), and once it exists its report exactly as the dashboard gives it, with lists cut to 25 entries and the full count in truncated. While it is queued or running, pollAfterMs says when to ask again. A check is saved as soon as its part of the audit ends, so it can be succeeded while the audit of the page still runs (auditStillRunning): the audit goes on in the background at a lower priority once the check's report is in and can take longer, so other checks may land later, and get_audit follows it. One audit answers every check of a page: after run_check, call get_check with the same checkId and another check for any other tool, or get_audit with the checkId for everything. Each answer says in one line what the check does and does not mean.",
    input: {
      check: z.enum(CHECK_TOOL_IDS).describe("The check to read: " + CHECK_TOOL_IDS.join(", ")),
      checkId: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("The checkId returned by run_check (required: one of checkId or the deprecated id must be given)"),
      id: z.string().min(1).max(100).optional().describe("Deprecated alias of checkId, still accepted"),
    },
  },
  find_audit: {
    title: "Find a site's latest audit",
    description:
      "Finds the latest successful public audit of a site, by its host (e.g. example.com; www and the scheme are ignored). Returns its requestId, for get_audit, and the link to its report. Answers found: false when the site has no public audit yet: start_audit makes one.",
    input: {
      host: z.string().min(1).max(253).describe("The site's host, e.g. example.com"),
      locale: locale.optional(),
    },
  },
  search_divisions: {
    title: "Search places by name",
    description:
      "Finds places (country, region, county or city) by name, ignoring case and accents, largest population first. Use it to resolve a name such as Munchen or Reggio into the exact place and its id before find_scan, or to check how a place is spelled. A place appearing here does not mean it has been scanned: find_scan says that.",
    input: {
      term: z.string().min(1).max(200).describe("Part of the place's name, e.g. verona or münchen"),
      country: z
        .string()
        .length(2)
        .optional()
        .describe("ISO 3166 alpha-2 country code to narrow the search, e.g. IT or DE"),
      level: z.enum(["country", "region", "county", "city"]).optional().describe("Only places of this level"),
      limit: z.number().int().min(1).max(200).optional().describe("Most places to return, default 25"),
    },
  },
  find_scan: {
    title: "Find a place's State of the Web scans",
    description:
      "Finds the finished State of the Web scans (the monthly measurement of every business website in a city) of a place, by name or by id from search_divisions, newest first, each with its scanId, month, scanner version and the link to its report on nfw.run. Answers found: false when the place has not been scanned. Scans of different scanner versions are not directly comparable.",
    input: {
      place: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("The place's name, e.g. Verona; accents and case are ignored"),
      divisionId: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("The place's id from search_divisions, instead of its name"),
      locale: locale.optional(),
    },
  },
  get_scan: {
    title: "Read a State of the Web scan",
    description:
      "Reads a State of the Web scan: how many businesses and websites it covers, the average and median Lighthouse scores and AI Crawlability Score, pages and Search Console figures, and the link to the report. Name a place (place or divisionId) for its newest finished scan, with optional period or scannerVersion to pick another, or pass a scanId from find_scan. Set compareToCountry to add the same figures over the place's whole country, to say whether it is above or below. Check scannerVersion before comparing two scans: figures from different versions do not compare. Ask for sections to add detail. A scan that is not finished has provisional figures (final: false). The answer carries the scan's archive (version DOI, Zenodo, Hugging Face and Kaggle addresses, and when it was frozen; null for a scan never deposited) and a citation line that uses the dated report address and the DOI: cite that line. The AI Crawlability Score is a 0 to 100 measure of how ready a site is to be read and cited by AI assistants; the answer carries its definition.",
    input: {
      ...scanSelector,
      compareToCountry: z.boolean().optional().describe("Add the country's figures next to the scan's, for comparison"),
      sections: sections.optional(),
      locale: locale.optional(),
    },
  },
  get_ai_crawlability_score_rules: {
    title: "How the AI Crawlability Score is calculated",
    description:
      "Every ruleset of the AI Crawlability Score, newest first, with the weight of each of its points (they sum to 100) and the one new scans use. Use it to explain a score, or why two scans' AI Crawlability Scores differ. The answer carries a plain definition of the AI Crawlability Score.",
    input: { locale: locale.optional() },
  },
  get_scan_breakdown: {
    title: "Cut a scan by sector, technology, consent, content, security, channels, contacts or forms",
    description:
      "Reads a finished State of the Web scan cut one way the headline does not show, over its working sites (a site counts once). kind: layers (Lighthouse and AI Crawlability Score of each business sector, e.g. dentists against restaurants), technologies (each CMS, framework and CDN with its share and the mean performance and AI Crawlability Score of the sites that use it), consent (cookie consent platforms and analytics providers, and the sites that run analytics with no consent platform detected), content (keyword stuffing, title and meta description lengths, duplicate titles, hreflang) security (HTTPS, redirect to HTTPS, HTTP version, certificate, security headers present), channels (messaging apps, social profiles and review listings linked, share of sites per kind and group, click to call and mailto links, shown on desktop only or mobile only), contacts (phone and email categories, contact page linked, phone not in the first mobile screen, email domains with no mail records, listing data not shown on the page) or forms (contact forms, providers, captcha, consent, third party or mailto actions, plain http, unlabeled fields, endpoints that do not answer). Counts cover every audited page (up to 5); 'shown' means on screen or in a collapsed navigation menu; null means not measured, never zero, so read the base (sitesChecked or sitesMeasured). These are not a contact score, and never present them as a share of businesses without a website; forms are looked at, never submitted, and no phone number, email or handle is returned. Name a place (place or divisionId) for its newest finished scan, with optional period or scannerVersion, or pass a scanId from find_scan. minSites leaves out groups with fewer sites (default 5). Only the home page is measured; call get_methodology (topic limits) before presenting a figure as typical of a sector.",
    input: {
      kind: z.enum(BREAKDOWN_KINDS).describe("layers, technologies, consent, content, security, channels, contacts or forms"),
      ...scanSelector,
      minSites: z.number().int().min(1).max(1000).optional().describe("Leave out groups with fewer sites than this, default 5"),
      limit: z.number().int().min(1).max(100).optional().describe("Most groups per list, default 25"),
      locale: locale.optional(),
    },
  },
  rank_places: {
    title: "Rank places on a figure",
    description:
      "Orders the places with a finished State of the Web scan on one figure of their report, from their latest scan: metric aiScore (default), aiScoreMedian, performance, accessibility, bestPractices, seo, sitemapPct, searchConsolePct, canonicalPct, jsonLdPct or workingWebsitePct. Only scans of one scanner version are ranked (default the newest; two versions never compare), places with fewer than minSites working sites (default 30) are left out, and the answer says what was skipped. Narrow with country (ISO alpha-2, e.g. IT) and level (country, region, county, city). A ranking compares measured business websites in an Overture Maps sample, not the quality of a place or of its businesses: say so when presenting one.",
    input: {
      metric: z.enum(PLACE_METRICS).optional().describe("The figure to order on, default aiScore"),
      country: z.string().length(2).optional().describe("ISO 3166 alpha-2 country code, e.g. IT"),
      level: z.enum(["country", "region", "county", "city"]).optional().describe("Only places of this level"),
      scannerVersion: z.string().min(1).max(20).optional().describe("Rank the scans of this scanner version, e.g. 1.2.0; default the newest"),
      minSites: z.number().int().min(1).max(100000).optional().describe("Leave out places with fewer working sites, default 30"),
      limit: z.number().int().min(1).max(200).optional().describe("Most places to return, default 25"),
      order: z.enum(["desc", "asc"]).optional().describe("desc (best first, default) or asc"),
      locale: locale.optional(),
    },
  },
  compare_places: {
    title: "Compare two places",
    description:
      "Compares the latest State of the Web scans of two places on the same scanner version, figure by figure, and says in words who does better and by how much (differences under 5% count as in line). If the two places have no scan in common on one scanner version, it says they are not comparable rather than comparing anyway. The AI Crawlability Score is compared under today's rules for both. Use search_divisions to find the exact name of a place that is ambiguous.",
    input: {
      placeA: z.string().min(1).max(200).describe("The first place's name, e.g. Verona"),
      placeB: z.string().min(1).max(200).describe("The second place's name, e.g. Padova"),
      scannerVersion: z.string().min(1).max(20).optional().describe("Compare the scans of this scanner version; default the newest both places have"),
      locale: locale.optional(),
    },
  },
  get_trend: {
    title: "Follow a place over time",
    description:
      "One figure of a place's State of the Web scans month after month, newest scan last, grouped by scanner version because only scans of the same version compare (a change of version is a change of the instrument, not of the place). metric as in rank_places (default aiScore). A place scanned once has a single point: the answer says so instead of a trend.",
    input: {
      place: z.string().min(1).max(200).optional().describe("The place's name, e.g. Verona"),
      divisionId: z.string().min(1).max(100).optional().describe("The place's id from search_divisions, instead of its name"),
      metric: z.enum(PLACE_METRICS).optional().describe("The figure to follow, default aiScore"),
      locale: locale.optional(),
    },
  },
  get_methodology: {
    title: "How the State of the Web is measured",
    description:
      "The methodology behind every State of the Web figure, with its sources and limits: where the businesses and their websites come from (Overture Maps, with the licences and the attribution line), how a business gets its sector (the table from Overture categories to our 25 reported sectors), what counts as a working website, how a scan measures a site (Lighthouse, runs and median, calibration), how the AI Crawlability Score is calculated (every point, its weight under each rules version and why), what the figures do not measure, the scanner and rules versions, and the three repositories that archive the data (Zenodo, Hugging Face, Kaggle). Call it before quoting a city figure or explaining a score, and cite the answer's citation line. topic picks one subject (default overview, which lists them); place adds that city's latest scan: its Overture dataset date, scanner version, share of sites that failed and its AI Crawlability Score statistics. The same text is available as resources (nfw://methodology/...).",
    input: {
      topic: z
        .enum(METHODOLOGY_TOPICS)
        .optional()
        .describe(
          "overview (default, lists the topics), source (Overture Maps, licences, attribution), layers (Overture category to sector table), websites (what counts as a business and a working site), scan (how a site is measured), ai_crawlability_score (the points, weights and why), limits (what the figures do not measure), versions (scanner and rules changelog)",
        ),
      place: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("A place's name, e.g. Verona: adds that city's latest finished scan to the answer"),
      divisionId: z.string().min(1).max(100).optional().describe("A place's id from search_divisions, instead of its name"),
      locale: locale.optional(),
    },
  },
  get_prices: {
    title: "NFW Web Studio starting prices",
    description:
      "NFW Web Studio's starting prices, in euros, for websites, landing pages, redesigns, SEO and the monthly plans, each with the page that explains it. Only starting prices: a project is quoted on its scope.",
    input: { locale: locale.optional() },
  },
  request_quote: {
    title: "Pass a person's request for a quote to NFW Web Studio",
    description:
      "Sends NFW Web Studio a person's request to be contacted or quoted, for example after get_audit showed them what to fix. It stores personal data, so it needs the person's explicit consent: call it only when the person asked to be contacted or for a quote, never infer consent, never invent or guess the person's name, email or message, and always show them the privacy policy link first. The first call needs no details at all: call it with nothing but the locale (no name, email or message, no placeholders), and it stores nothing and answers consentRequired with the privacy policy URL and the exact consent sentence. Show both to the person, collect their name, email and message from them, and call again with those, consent: true and consentText set to that sentence only after the person has said yes. A stored request is answered by email within 24 hours and kept 12 months. Limits: one request per email an hour, and a cap on requests overall; a refusal carries retryAfterSeconds.",
    input: {
      name: z
        .string()
        .max(200)
        .optional()
        .describe(
          "The person's name, as they gave it. Required once the person has consented; leave it out on the consent call, never use a placeholder",
        ),
      email: z
        .string()
        .max(254)
        .optional()
        .describe(
          "The email address to answer, as the person gave it. Required once the person has consented; leave it out on the consent call, never use a placeholder",
        ),
      message: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "What the person wants, in their words: the project or the fixes to quote. Required once the person has consented; leave it out on the consent call, never use a placeholder",
        ),
      service: z
        .string()
        .max(120)
        .optional()
        .describe("Optional, free text: the service they are interested in, e.g. SEO Optimisation"),
      locale: locale.optional(),
      consent: z
        .boolean()
        .optional()
        .describe("true only after the person has read the privacy policy and agreed to the consent sentence"),
      consentText: z
        .string()
        .max(2000)
        .optional()
        .describe("The exact consent sentence the first call returned, unchanged, in the person's language"),
    },
  },
} as const;

/** The tools that change something; every other tool only reads. */
const WRITING_TOOLS: readonly string[] = ["start_audit", "run_check", "request_quote"];

/**
 * The tools that make our scanner fetch a site the caller names; every other
 * tool reads or stores only in our own systems (stored audits and scans, the
 * methodology, prices, our contact requests).
 */
const OPEN_WORLD_TOOLS: readonly string[] = ["start_audit", "run_check"];

/**
 * What every tool does to the world, so a client can approve the reading ones
 * without asking each time: `start_audit` and `run_check` queue an audit and `request_quote`
 * stores a contact request; neither deletes anything. `openWorldHint` is set
 * on every tool: true only where the scanner reaches a site outside our systems.
 */
export const toolAnnotations = (name: McpToolName) => ({
  readOnlyHint: !WRITING_TOOLS.includes(name),
  destructiveHint: false,
  openWorldHint: OPEN_WORLD_TOOLS.includes(name),
});

/** get_check's input as the server validates it: checkId, or its deprecated alias id, must be present. */
export const GET_CHECK_INPUT = z
  .object(MCP_TOOLS.get_check.input)
  .refine((args) => Boolean(args.checkId ?? args.id), { message: "checkId is required", path: ["checkId"] });

export type McpToolName = keyof typeof MCP_TOOLS;

export const MCP_TOOL_NAMES = Object.keys(MCP_TOOLS) as McpToolName[];

/** A tool's input as JSON Schema, for the server card. */
export const toolInputSchema = (name: McpToolName) =>
  z.toJSONSchema(z.object(MCP_TOOLS[name].input), { target: "draft-2020-12" });
