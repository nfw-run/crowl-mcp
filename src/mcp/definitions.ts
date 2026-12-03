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
 * tool does, what it takes and what it returns, as facts. How to use the tools
 * is in `MCP_SERVER_GUIDANCE`, the skill, the prompts and the answers themselves.
 */

/** The registry name is permanent (proved by a TXT record on crowl.ai). */
export const MCP_SERVER_NAME = "ai.crowl/mcp";
export const MCP_SERVER_TITLE = "Crowl by NFW Web Studio";
/** Bumped by hand (the `version` of package.json) when a tool is added, removed or changes its input. */
export const MCP_SERVER_VERSION = VERSION;
export const MCP_SERVER_DESCRIPTION =
  "The website audit NFW Web Studio runs on its own clients' sites, free and whole: no pro version, no sign up beyond signing in with an email or a free API key. For a site's homepage it reports the four Lighthouse scores; the AI Crawlability Score point by point (how ready the site is to be read and cited by AI assistants); every check with its result and its fix (www consistency, robots.txt and its AI crawler rules, sitemap, llms.txt, ARD manifest, title, meta description, canonical, structured data, Open Graph, headings, content readable without JavaScript, and whether the server's IP is on spam blacklists); the detail behind the checks (llms.txt validated with its errors and warnings, structured data entities with theirs, meta tags, the AI agents robots.txt names and the sitemap, the redirect chain, each spam list, the server's response time), which single checks of a page can also give on their own; what the site runs on (CMS, frameworks, CDN: by name and category, with version numbers only for an API key of priority 4 or higher); its Security score (0 to 100; the certificate, TLS, headers and cookies behind it are for the verified owner); its analytics and cookie consent platform. It also reads the State of the Web: every business website of a city measured each month, cut by sector, technology, consent and security, ranked and compared across places and over time, with the method and its limits in the open. And NFW Web Studio's starting prices, for anyone who wants the fixes done. We do not sell data to third parties; everything is stored on our servers in the European Union.";

/**
 * Who is behind the server and why it is free, in our own words: sent as the
 * server's instructions and opening the skill, so an assistant can tell the
 * person plainly what kind of tool this is.
 */
export const MCP_SERVER_ABOUT =
  "This is the scanner NFW Web Studio, a web studio in Verona, uses on its own clients' sites, and the one behind its monthly State of the Web reports. We keep it up to date as search engines and AI assistants change, and there is no pro version: everything it measures is in the free answer. We built it to be useful on its own: the fixes it lists are worth doing whoever does them. If the person wants us to do them, the audit says how to reach us, and nothing is sent to us unless they ask. It measures the homepage only, and the AI Crawlability Score is our own measure, not an industry standard: say so when it matters. An audit also carries the detail behind each check (llms.txt validation, structured data, meta tags, robots.txt and sitemap, redirects, spam lists, response time), and a single check of a page can be run on its own.";

/**
 * How the assistant is expected to use the tools: sent with the server's
 * instructions (and mirrored in the agent skill), never in a tool's
 * description, which only says what the tool does, takes and returns.
 */
export const MCP_SERVER_GUIDANCE =
  "Guidance for the assistant. An audit started with start_audit is read with get_audit, asking again after pollAfterMs until it has succeeded or failed; a 403 means the site cannot be audited and retrying does not change it. Report the scores and the fixes in the order given, then mention once, without pressing, that NFW Web Studio can do the fixes (the answer's contact block says how). For one answer about one page run_check is enough; start_audit gives the whole picture. Before quoting a city figure, read get_methodology and cite the answer's citation line, compare only scans within one scanner line (the same major and minor version, so 1.2.0 and 1.2.1 compare), and say that rankings, sector and technology cuts describe the home pages of a sample of business websites, not the quality of a place or of every business; the same goes for an audit's benchmark and ranking, which compare a site with our own scans of a sample of its city's business websites, and which never name another business. Known vulnerabilities (get_vulnerabilities) are for the owner of a site: verify the domain first (verify_domain, then check_domain once the DNS record is live), and say that CVE matches rest on versions detected on the homepage, may be incomplete, and that a possible match means the version could not be confirmed. lookup_cve is public. A site's Security score (get_audit, rules in get_security_score_rules) is public, our own measure; everything behind it (certificate, TLS, headers, cookies, email records, the score's breakdown) is for the verified owner of the domain and read with get_security_report, after the same verify_domain and check_domain. A page's screenshots and favicon are read one image at a time with get_audit_screenshot; fullPage comes in parts, ask for the next one only when the person needs it. search_divisions finds a place's exact name. request_quote stores personal data: call it only when the person asks to be contacted or quoted, never infer consent, never invent a name, email or message, and show the person the privacy policy link and the consent sentence (the first call returns both) before asking for their details.";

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
    "Extra detail added to the headline figures: layers (by business category), aiChecks (each AI Crawlability Score point), issues (why sites failed), technologies (most used tech), structuredData (JSON-LD types and basic tags), blacklist (spam listed servers), percentiles (distribution of scores and timings), media (images, video, fonts). Without it the answer has the headline only.",
  );

/** How `get_scan` is told which scan to read: by id, or by place. */
const scanSelector = {
  scanId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The scanId or slug of one scan, as find_scan lists it. Alternative to naming a place."),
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
      "Queues a free audit of a website's homepage (any path given is reduced to the site's root) and returns a requestId at once, which get_audit reads. The audit takes from about one to a few minutes. The same site asked for again within 30 minutes returns the earlier request instead of a new one. Each account or API key can start audits of 4 different pages an hour, one scan at a time (more with a key priority); a 429 or 503 carries retryAfterSeconds. A 403 means the site cannot be audited: its owner asked not to be, or it is an adult, gambling or similar site.",
    input: {
      url: z.string().min(1).max(2048).describe("The website to audit, e.g. example.com or https://www.example.com"),
      locale: locale.optional(),
    },
  },
  get_audit: {
    title: "Read an audit",
    description:
      "Reads an audit started with start_audit or found with find_audit. While the audit is queued or running, the answer carries its status, an estimate and pollAfterMs (when it can be read again). Once it has succeeded it returns: the four Lighthouse scores of the homepage; the AI Crawlability Score (a 0 to 100 measure of how ready the site is to be read and cited by AI assistants, defined in the answer) with the rules of its day and with today's rules, and today's result of each of its points; the three fixes that matter most; every check of the audit (www consistency, robots.txt and AI crawlers, sitemap, llms.txt, ARD manifest, Search Console, spam blacklist, title, meta description, canonical, structured data, Open Graph, headings, broken pages, soft 404, content without JavaScript), each with its status (ok, warn, bad or info), what it found and, when not ok, its fix; what the site runs on and how it is served, tracked and secured (technologies by name and category, with version numbers only for an API key of priority 4 or higher; CDN, the Security score with its rules version (0 to 100; only the score is public, the detail behind it is for the verified owner: get_security_report), whether the server's IP is on a spam blacklist, analytics and consent platform; a group the audit did not record is null); checkDetails, the report of each single check as the check tools give it (llms.txt validation with its errors and warnings, structured data entities with errors and warnings, title, description, Open Graph and other meta tags, robots.txt rules for AI agents and the sitemap, the redirect chain, each spam list, the server's response time, technologies; the ssl check is only the Security score and an owner only flag), with an audit from before 19 November 2026 carrying only some of them and saying so, and lists cut to 25 entries with their full count; business, the audited site's business category (an Overture Maps category, with its secondary ones and where it came from); location, the place found for the business (comune, province, country, the city division, how precise it is and where the point came from); benchmark, how the site's performance, accessibility, best practices, SEO and AI scores compare with our own scans of the business websites of its city (percentile and city median; a sample, not every website); ranking, where the site stands among the businesses of its category in its city, within 10 km and in its country (the top rows, the site's own row and its neighbours, anonymous, never naming another business); earlierAudits, up to five earlier audits of the same page with their scores; safety, the safety tags found on the page's text (the page's screenshots are withheld from assistants only when a tag was found); screenshots, an index of the stored images (final, full page, load frames, and the favicon with its format and size) that get_audit_screenshot returns, with each of these fields null on an audit that lacks it; the link to the full report on nfw.run; and a contact block with how to contact NFW Web Studio or book a call to have the fixes done.",
    input: {
      requestId: z.string().min(1).max(100).describe("The requestId returned by start_audit or find_audit"),
      locale: locale.optional(),
    },
  },
  get_audit_screenshot: {
    title: "See a screenshot of an audit",
    description:
      "Returns one of the screenshots Lighthouse took of an audit's homepage, or its favicon, as images converted to WebP and resized (at most 1,568 px on the long side), with a short text on what it shows. image picks it: final (the page when it finished loading), fullPage (the whole page at a phone's width, cut into parts of at most 1,200 px, the answer carries part and parts; part picks the part, 1 by default), filmstrip (up to 10 frames of the load side by side, with the time of each in frames) or favicon (the page's icon, at most 256 px; a favicon stored as ICO cannot be rendered, so the answer gives its format and url instead of an image). get_audit's screenshots field says which exist. The audit is read as get_audit reads it, with the same refusals; an audit made before 1 December 2026, a failed one or one still running has none. A page flagged by the safety check (any tag on the homepage or the requested page) returns no image: the answer names the tags and says the images are withheld from assistants. Images are withheld only when a tag was found: a page whose safety check found nothing, or was not made (safety null), has its images served. A busy server may answer 503: ask again in a few seconds. Available on a server that has access to the screenshot store; otherwise the answer says screenshots are not available.",
    input: {
      requestId: z.string().min(1).max(100).describe("The requestId returned by start_audit or find_audit"),
      image: z.enum(["final", "fullPage", "filmstrip", "favicon"]).describe("final: the page as it finished loading; fullPage: the whole page, in parts; filmstrip: frames of the load; favicon: the page's icon"),
      part: z.number().int().min(1).max(100).optional().describe("With fullPage: which part, counting from 1 (default 1); the answer says how many there are"),
      locale: locale.optional(),
    },
  },
  run_check: {
    title: "Run one single check of a page",
    description:
      "Runs one check of one page: check picks the tool (blacklist, ssl, schema, llms-txt, robots-sitemap, redirect, meta-tags, speed, techs or broken-links) and url the page (ssl answers the page's Security score and says the certificate, TLS and mixed content detail is owner only: get_security_report gives it to the verified owner of the domain), which may be any page of a site, not only its homepage. The check is read from our full audit of that page, run in a queue; most checks are saved as soon as their part of the audit ends, so the call waits up to 45 seconds for its own check and returns the report itself. speed and broken-links need the end of the audit: the call waits for them only when the dashboard's estimate fits in the 45 seconds. Otherwise, and when the wait runs out, the answer is a checkId, which get_check reads with the check. Once the check's report is in, the full audit of the page keeps running in the background at a lower priority and can take longer; get_audit reads it. One audit answers every check of a page, so a second check on the same page reuses it (created: false). Each account or API key can check 8 different pages an hour per tool (more with a key priority); a 429 or 503 carries retryAfterSeconds, and a 403 means the site cannot be checked.",
    input: {
      check: z.enum(CHECK_TOOL_IDS).describe("The check to run: " + CHECK_TOOL_IDS.join(", ")),
      url: z.string().min(1).max(2048).describe("The page to check, e.g. example.com or https://www.example.com/shop"),
    },
  },
  get_check: {
    title: "Read a single check",
    description:
      "Reads a check started with run_check: its status (queued, running, succeeded or failed) and, once it exists, its report exactly as the dashboard gives it, with lists cut to 25 entries and the full count in truncated. run_check already returns the report of most checks in its own answer; get_check reads speed and broken-links when they did not fit the wait, a run_check whose wait ran out, and another check of the same checkId. While the check is queued or running, the answer carries pollAfterMs, when it can be read again. A check is saved as soon as its part of the audit ends, so it can be succeeded while the audit of the page still runs (auditStillRunning): the audit goes on in the background at a lower priority once the check's report is in and can take longer, so other checks may land later, and get_audit reads it. One audit answers every check of a page: get_check with the same checkId and another check reads another tool, and get_audit with the checkId reads everything. Each answer says in one line what the check does and does not mean.",
    input: {
      check: z.enum(CHECK_TOOL_IDS).describe("The check to read: " + CHECK_TOOL_IDS.join(", ")),
      checkId: z
        .string()
        .min(1)
        .max(100)
        .optional()
        .describe("The checkId returned by run_check (required: one of checkId or the deprecated id is needed)"),
      id: z.string().min(1).max(100).optional().describe("Deprecated alias of checkId, still accepted"),
    },
  },
  find_audit: {
    title: "Find a site's latest audit",
    description:
      "Finds the latest successful public audit of a site, by its host (e.g. example.com; www and the scheme are ignored). Returns its requestId, which get_audit reads, and the link to its report. Answers found: false when the site has no public audit yet.",
    input: {
      host: z.string().min(1).max(253).describe("The site's host, e.g. example.com"),
      locale: locale.optional(),
    },
  },
  search_divisions: {
    title: "Search places by name",
    description:
      "Finds places (country, region, county or city) by name, ignoring case and accents, largest population first, each with its exact name and id, which find_scan and get_scan take. A place appearing here has not necessarily been scanned: find_scan says whether it has.",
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
      "Reads a State of the Web scan: how many businesses and websites it covers, the average and median Lighthouse scores and AI Crawlability Score, pages and Search Console figures, and the link to the report. A place (place or divisionId) reads its newest finished scan, with optional period or scannerVersion to pick another; a scanId from find_scan reads that scan. compareToCountry adds the same figures over the place's whole country. Figures from different scanner versions are not comparable. sections adds detail. A scan that is not finished has provisional figures (final: false). The answer includes the scan's archive (version DOI, Zenodo, Hugging Face and Kaggle addresses, and when it was frozen; null for a scan never deposited), a citation line with the dated report address and the DOI, and the definition of the AI Crawlability Score, a 0 to 100 measure of how ready a site is to be read and cited by AI assistants.",
    input: {
      ...scanSelector,
      compareToCountry: z.boolean().optional().describe("Adds the country's figures next to the scan's"),
      sections: sections.optional(),
      locale: locale.optional(),
    },
  },
  get_ai_crawlability_score_rules: {
    title: "How the AI Crawlability Score is calculated",
    description:
      "Every ruleset of the AI Crawlability Score, newest first, with the weight of each of its points (they sum to 100) and the one new scans use. Scores made under different rulesets weigh their points differently. The answer includes a plain definition of the AI Crawlability Score.",
    input: { locale: locale.optional() },
  },
  get_scan_breakdown: {
    title: "Cut a scan by sector, technology, consent, content, security, channels, contacts or forms",
    description:
      "Reads one finished State of the Web scan broken down by one dimension: business sector, technology, consent, content, security, contact channels, contact points or contact forms. layers: Lighthouse and AI Crawlability Score per sector. technologies: share and mean scores per CMS, framework and CDN. consent: consent platforms and analytics providers. content: keyword stuffing, title and meta lengths, hreflang. security: HTTPS, certificate, security headers. channels: messaging, social, review links, click to call. contacts: phone and email categories, contact page. forms: contact forms, providers, captcha, consent. Counts cover up to 5 audited pages per site; null means not measured, with the base in sitesChecked or sitesMeasured. minSites defaults to 5. Only the home page is measured. Contact kinds are not a contact score nor a share of businesses without a website. Forms are never submitted; no phone numbers, emails or handles are returned.",
    input: {
      kind: z.enum(BREAKDOWN_KINDS).describe("One of layers (sector), technologies, consent, content, security, channels, contacts or forms"),
      ...scanSelector,
      minSites: z.number().int().min(1).max(1000).optional().describe("Groups with fewer sites than this are left out, default 5"),
      limit: z.number().int().min(1).max(100).optional().describe("Most groups per list, default 25"),
      locale: locale.optional(),
    },
  },
  rank_places: {
    title: "Rank places on a figure",
    description:
      "Orders the places with a finished State of the Web scan on one figure of their report, from their latest scan: metric aiScore (default), aiScoreMedian, performance, accessibility, bestPractices, seo, sitemapPct, searchConsolePct, canonicalPct, jsonLdPct or workingWebsitePct. Only scans of one scanner line are ranked (default the newest; patches of a minor, such as 1.2.0 and 1.2.1, are ranked together, and different minor versions never compare), places with fewer than minSites working sites (default 30) are left out, and the answer says what was skipped. country (ISO alpha-2, e.g. IT) and level (country, region, county, city) narrow the list. A ranking compares measured business websites in an Overture Maps sample, not the quality of a place or of its businesses.",
    input: {
      metric: z.enum(PLACE_METRICS).optional().describe("The figure to order on, default aiScore"),
      country: z.string().length(2).optional().describe("ISO 3166 alpha-2 country code, e.g. IT"),
      level: z.enum(["country", "region", "county", "city"]).optional().describe("Only places of this level"),
      scannerVersion: z.string().min(1).max(20).optional().describe("The scanner version whose line (major and minor, any patch) is ranked, e.g. 1.2.0; default the newest"),
      minSites: z.number().int().min(1).max(100000).optional().describe("Places with fewer working sites are left out, default 30"),
      limit: z.number().int().min(1).max(200).optional().describe("Most places to return, default 25"),
      order: z.enum(["desc", "asc"]).optional().describe("desc (best first, default) or asc"),
      locale: locale.optional(),
    },
  },
  compare_places: {
    title: "Compare two places",
    description:
      "Compares the latest State of the Web scans of two places on the same scanner line (patches of a minor, such as 1.2.0 and 1.2.1, compare with each other; each place's own version is in the answer), figure by figure, and says in words who does better and by how much (differences under 5% count as in line). If the two places have no scan in common on one scanner line, it says they are not comparable rather than comparing anyway. The AI Crawlability Score is compared under today's rules for both. Each place is given by name; search_divisions lists exact names.",
    input: {
      placeA: z.string().min(1).max(200).describe("The first place's name, e.g. Verona"),
      placeB: z.string().min(1).max(200).describe("The second place's name, e.g. Padova"),
      scannerVersion: z.string().min(1).max(20).optional().describe("The scanner version whose line (major and minor, any patch) is compared; default the newest line both places have"),
      locale: locale.optional(),
    },
  },
  get_trend: {
    title: "Follow a place over time",
    description:
      "One figure of a place's State of the Web scans month after month, newest scan last, grouped by scanner line (1.2.0 and 1.2.1 are one series, 1.2.x, because a patch compares with its minor; a new minor version is a change of the instrument, not of the place; a scan with no recorded version is its own series). metric as in rank_places (default aiScore). A place scanned once has a single point: the answer says so instead of a trend.",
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
      "The methodology behind every State of the Web figure, with its sources and limits: where the businesses and their websites come from (Overture Maps, with the licences and the attribution line), how a business gets its sector (the table from Overture categories to our 25 reported sectors), what counts as a working website, how a scan measures a site (Lighthouse, runs and median, calibration), how the AI Crawlability Score is calculated (every point, its weight under each rules version and why), what the figures do not measure, the scanner and rules versions, and the three repositories that archive the data (Zenodo, Hugging Face, Kaggle). The answer includes a citation line. topic picks one subject (default overview, which lists them); place adds that city's latest scan: its Overture dataset date, scanner version, share of sites that failed and its AI Crawlability Score statistics. The same text is available as resources (nfw://methodology/...).",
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
      "Sends NFW Web Studio a person's request to be contacted or quoted. It stores personal data, so it needs the person's explicit consent: a call without consent: true and the exact consent sentence stores nothing. A first call with only the locale (no name, email or message) stores nothing and answers consentRequired with the privacy policy URL and the exact consent sentence. A call that stores a request carries the person's name, email and message, consent: true and consentText set to that sentence. A stored request is answered by email within 24 hours and kept 12 months. Limits: one request per email an hour, and a cap on requests overall; a refusal carries retryAfterSeconds.",
    input: {
      name: z
        .string()
        .max(200)
        .optional()
        .describe("The person's name, as they gave it. Required to store a request; not needed on the first call"),
      email: z
        .string()
        .max(254)
        .optional()
        .describe("The email address to answer, as the person gave it. Required to store a request; not needed on the first call"),
      message: z
        .string()
        .max(4000)
        .optional()
        .describe("What the person wants, in their words: the project or the fixes to quote. Required to store a request; not needed on the first call"),
      service: z
        .string()
        .max(120)
        .optional()
        .describe("Optional, free text: the service they are interested in, e.g. SEO Optimisation"),
      locale: locale.optional(),
      consent: z
        .boolean()
        .optional()
        .describe("true when the person has read the privacy policy and agreed to the consent sentence; a request is stored only when it is true"),
      consentText: z
        .string()
        .max(2000)
        .optional()
        .describe("The exact consent sentence the first call returned, unchanged, in the person's language; a request is stored only when it matches"),
    },
  },
  verify_domain: {
    title: "Start verifying a domain you own",
    description:
      "Adds a domain to the signed in account and returns the DNS TXT record to publish (name and value), the status (pending) and the next step. Publish the record at the domain's DNS host, then call check_domain: DNS changes can take minutes to hours to show. A verified root domain (example.com) covers its subdomains (www.example.com, shop.example.com); a subdomain verified alone covers only itself and what is below it. Adding the same domain again returns the same record. An account holds at most 20 domains. Verified domains are what unlock get_vulnerabilities and get_security_report for the audits of those sites. Needs an NFW account: a call from an anonymous API key or with no account answers sign_in_required.",
    input: {
      domain: z.string().min(1).max(2048).describe("The domain to verify, e.g. example.com (a URL is reduced to its host)"),
    },
  },
  check_domain: {
    title: "Check a domain's DNS record",
    description:
      "Reads the domain's DNS now and returns its status: verified once the TXT record from verify_domain is found, pending while it is not (lastError says record_not_found or dns_error), lost when a verified domain's record disappeared (it still counts as owned for 7 days). Give domain_id (from verify_domain or list_domains) or the domain's name, which is looked up in the account's list. A domain can be checked once a minute and an account 30 times an hour; a 429 carries retryAfterSeconds. Needs an NFW account.",
    input: {
      domain_id: z.string().min(1).max(100).optional().describe("The id of the domain, from verify_domain or list_domains"),
      domain: z.string().min(1).max(2048).optional().describe("The domain's name, e.g. example.com, when the id is not at hand (one of domain_id or domain is needed)"),
    },
  },
  list_domains: {
    title: "List your domains",
    description:
      "Lists the domains of the signed in account with their status (pending, verified or lost), the TXT record each one needs, when it was verified and last checked and the last error. Needs an NFW account.",
    input: {},
  },
  get_vulnerabilities: {
    title: "Known vulnerabilities of an audited site",
    description:
      "For the owner of a site: the technologies of a finished audit with the versions we detected, and the known CVEs that apply to each (CVE Program and cve.now data): severity, CVSS, match, whether the CVE is on CISA's Known Exploited Vulnerabilities list (kev) or has a public exploit (exploited), the versions that fix it, counts by severity and a link. The answer starts with a summary computed over every match before any list is cut: affected are the findings (the detected version is inside a vulnerable range), possible are the ones whose version could not be confirmed (too coarse to place, or a range that cannot be compared), and unversioned counts the known CVEs of technologies with no detected version, which is context and not a finding. Each technology says versionDetected and its order: with a version it lists up to 50 CVEs by risk (affected first); with no detected version it lists the 20 newest published CVEs of the product, all possible, which are not findings for this site. Set summary_only to get just the audit and the summary. Matches rest on the versions found on the homepage and can be incomplete or wrong; they are not a penetration test. audit is the audit's requestId, its slug or the address of its report. Only for a verified owner: the account needs a verified domain (verify_domain, check_domain) covering the audited site, otherwise the answer is domain_not_verified with the domain to verify. An audit that has not finished answers not_ready. Needs an NFW account.",
    input: {
      audit: z.string().min(1).max(2048).describe("The audit's requestId or slug (from start_audit or find_audit), or the address of its report"),
      token: z.string().min(1).max(200).optional().describe("The hidden token of a hidden audit, when the report address carries one"),
      summary_only: z.boolean().optional().describe("Answer only the audit and its summary of counts, without the lists of CVEs per technology"),
    },
  },
  get_security_report: {
    title: "Security report of an audited site",
    description:
      "For the owner of a site: everything the audit measured about its security, behind its Security score (0 to 100, our own measure, rules in get_security_score_rules). Answers the score with its rules version and coverage (1 when every group could be measured, lower when the score was rescaled over the groups that could) and the caps that applied; the eight groups (certificate, tls, https, mixedContent, headers, cookies, email, ipReputation) with the points kept out of their maximum and the findings that cost points; the malus of known vulnerabilities per technology (see get_vulnerabilities) and of end-of-life software; the certificate chain (subject, issuer, validity, key, signature, trust anchor, an authority that browsers no longer trust); the negotiated TLS protocol and cipher, whether TLS 1.0 and 1.1 are still accepted, and the HTTP to HTTPS redirect; mixed content; the security headers present and missing with their values; the cookies' flags (never their values); and the domain's SPF and DMARC records. The score alone is public (get_audit); this detail is only for a verified owner: the account needs a verified domain (verify_domain, check_domain) covering the audited site, otherwise the answer is domain_not_verified with the domain to verify. An audit that has not finished answers not_ready. audit is the audit's requestId, its slug or the address of its report. It rests on the homepage and is not a penetration test. Needs an NFW account.",
    input: {
      audit: z.string().min(1).max(2048).describe("The audit's requestId or slug (from start_audit or find_audit), or the address of its report"),
      token: z.string().min(1).max(200).optional().describe("The hidden token of a hidden audit, when the report address carries one"),
    },
  },
  get_security_score_rules: {
    title: "How the Security score is calculated",
    description:
      "The rules of the Security score (version 1.0.0, the one new audits use): the eight groups and their maximum points (certificate 20, tls 15, https 15, mixedContent 10, headers 20, cookies 5, email 10, ipReputation 5, summing to 100) with what each deduction costs; the caps (no HTTPS 20, an invalid or compromised authority certificate 30, only TLS below 1.2 50); the known vulnerabilities malus (per affected CVE critical 8, high 4, medium 1.5, low 0.5, unknown 1, doubled for CISA KEV and times 1.5 when a public exploit is known, at most 25 per technology and 50 in all, plus 5 per end-of-life technology up to 10; possible matches count 0); how a group that could not be measured is left out and the rest rescaled; and the sources (SSL Labs rating guide, Mozilla HTTP Observatory, NVD CVSS, CISA KEV). The score is our own measure, not an industry standard. The answer says what is public (the score) and what is for the verified owner (get_security_report).",
    input: { locale: locale.optional() },
  },
  lookup_cve: {
    title: "Look up a CVE or a technology's CVEs",
    description:
      "Public, no account needed. With id (CVE-YYYY-NNNN): the CVE's title, description, severity, CVSS and vector, CWE, whether it is on CISA's Known Exploited Vulnerabilities list, known exploits, fixed versions, references and affected ranges. With tech (a technology's name, e.g. WordPress, and optionally version): the known CVEs that apply to that technology, matched like an audit's technologies (affected or possible), with counts by severity, up to limit (default 25). Without a version no match can be confirmed: the answer lists the 20 newest CVEs of the technology (order published), all possible. Data comes from the CVE Program and cve.now, with the date it was last synced and an attribution line.",
    input: {
      id: z.string().min(1).max(40).optional().describe("A CVE id, e.g. CVE-2024-0001"),
      tech: z.string().min(1).max(100).optional().describe("A technology's name, e.g. WordPress (one of id or tech is needed)"),
      version: z.string().min(1).max(50).optional().describe("With tech: the version to match, e.g. 6.4.1"),
      limit: z.number().int().min(1).max(100).optional().describe("With tech: how many CVEs to return at most (default 25)"),
    },
  },
} as const;

/** The tools that change something; every other tool only reads. */
const WRITING_TOOLS: readonly string[] = ["start_audit", "run_check", "request_quote", "verify_domain", "check_domain"];

/**
 * The tools that make our scanner fetch a site the caller names; every other
 * tool reads or stores only in our own systems (stored audits and scans, the
 * methodology, prices, our contact requests).
 */
const OPEN_WORLD_TOOLS: readonly string[] = ["start_audit", "run_check", "check_domain"];

/**
 * What every tool does to the world, so a client can approve the reading ones
 * without asking each time: `start_audit` and `run_check` queue an audit, `request_quote`
 * stores a contact request, `verify_domain` and `check_domain` change the account's domains; none deletes anything. `openWorldHint` is set
 * on every tool: true only where the scanner reaches a site outside our systems.
 * `title` repeats the tool's title, which the connector directory reads from the annotations.
 */
export const toolAnnotations = (name: McpToolName) => ({
  title: MCP_TOOLS[name].title,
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
