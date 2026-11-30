import { z } from "zod";
import { METHODOLOGY_TOPICS, type MethodologyTopic } from "../core/methodology.js";

const isKnownTopic = (topic: string): topic is MethodologyTopic => (METHODOLOGY_TOPICS as readonly string[]).includes(topic);

/**
 * The shapes of the content documents the website serves at
 * `/api/mcp-content/v1/<name>.json`. Copied from the website's
 * src/lib/mcpContent/*.ts (the schemas only: the website builds the documents
 * from the modules its pages render, this server only reads them). A breaking
 * change of a shape is a new `/v2/` path on the website, so a `schemaVersion`
 * other than this one is refused by the client (`client.ts`), never guessed at.
 */

/** The shape version of every document of `/api/mcp-content/v1/`. */
export const SCHEMA_VERSION = 1;

const localized = z.object({ it: z.string(), en: z.string() });

/* ---------- site ---------- */

export const siteSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  site: z.object({ url: z.string(), name: z.string(), auditsEmail: z.string(), calendlyUrl: z.string() }),
  mcp: z.object({
    path: z.string(),
    resource: z.string(),
    resourceMetadataUrl: z.string(),
    /** Where an API key is made (the keys section of the account). */
    keysUrl: z.string(),
    serverCardUrl: z.string(),
    skillUrl: z.string(),
  }),
  /** Internal path of a page, to its public address in each language. */
  pages: z.record(z.string(), localized),
  /** Addresses with a hole, `{slug}` or `{version}`, to fill in. */
  templates: z.object({
    /** One audit's report: `{slug}` is the audit's slug as the dashboard stores it. */
    auditReport: localized,
    /** One State of the Web report: `{slug}` is the scan's slug as the language spells it (`scanCodec.toPublic`). */
    scanReport: localized,
    /** One ruleset's entry on the AI Crawlability Score changelog: `{version}` is e.g. `2.0.0`. */
    aiCrawlabilityScoreChangelogVersion: localized,
  }),
});
export type SiteDocument = z.infer<typeof siteSchema>;

/* ---------- audit-checks ---------- */

const checkCopy = z.object({
  label: z.string(),
  ok: z.string(),
  fail: z.string(),
  fix: z.string(),
  /** For a file found but invalid: what the check says, and the fix with `{message}` for the validator's first error. */
  invalid: z.object({ fail: z.string(), fixTemplate: z.string() }).optional(),
});
const checksOf = z.record(z.string(), checkCopy);

export const auditChecksSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Every check key of `siteChecksOf`, with its words. */
  checks: z.object({ it: checksOf, en: checksOf }),
  /** The single check tools, in the catalog's order. */
  tools: z.array(
    z.object({
      id: z.string(),
      /** `available`: the dashboard runs it. `comingSoon`: it answers 501. */
      status: z.enum(["available", "comingSoon"]),
      slugs: localized,
      /** The tool's own page on the site, per language. */
      pageUrl: localized,
    }),
  ),
  /** The ids `run_check` and `get_check` accept: the tools with status `available`, in catalog order. */
  availableToolIds: z.array(z.string()),
});
export type AuditChecksDocument = z.infer<typeof auditChecksSchema>;

/* ---------- ai-crawlability-score ---------- */

const point = z.object({ name: z.string(), passes: z.string(), why: z.string() });
const pointsOf = z.record(z.string(), point);

export const aiCrawlabilityScoreSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Point key (`serverRendered`, `llmsTxt`, ...) to its name, what passes it and why it carries its weight. */
  points: z.object({ it: pointsOf, en: pointsOf }),
  /** The points scored on a sliding scale rather than pass or fail. */
  partial: z.array(z.string()),
  /** The AI crawlers the `robotsAllowsAi` point looks for in robots.txt. */
  crawlers: z.array(z.string()),
});
export type AiCrawlabilityScoreDocument = z.infer<typeof aiCrawlabilityScoreSchema>;

/* ---------- prices ---------- */

const priceRow = z.object({
  service: z.string(),
  /** The figure as the pricing page prints it, in the language of the answer. */
  price: z.string(),
  /** The starting price in euros, `null` for a row quoted on its scope. */
  startingPriceEur: z.number().nullable(),
  perMonth: z.boolean(),
  note: z.string(),
  /** The service's own page, `null` when the row has none. */
  url: z.string().nullable(),
});

const priceAnswer = z.object({
  currency: z.literal("EUR"),
  vatNote: z.string(),
  pricingUrl: z.string(),
  tables: z.array(z.object({ heading: z.string(), rows: z.array(priceRow) })),
});

export const pricesSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  prices: z.object({ it: priceAnswer, en: priceAnswer }),
});
export type PricesDocument = z.infer<typeof pricesSchema>;

/* ---------- methodology ---------- */

const section = z.object({
  id: z.string(),
  h2: z.string(),
  paragraphs: z.array(z.string()),
  list: z.array(z.string()).optional(),
  table: z.object({ caption: z.string(), head: z.array(z.string()), rows: z.array(z.array(z.string())) }).optional(),
});

const doc = z.object({
  topic: z.string(),
  title: z.string(),
  /** The public page the topic is written on, and its markdown mirror. */
  pageUrl: z.string(),
  markdownUrl: z.string(),
  sections: z.array(section),
});

const attribution = z.object({
  attribution: z.string(),
  overtureAttributionPage: z.string(),
  licences: z.string(),
  layersRelease: z.string(),
});

const layers = z.object({
  caption: z.string(),
  release: z.string(),
  rows: z.array(z.object({ layer: z.string(), label: z.string(), overtureCategories: z.array(z.string()) })),
});

/**
 * The topics of one language. A topic this server does not know is accepted and
 * dropped (the website may add one before a release of this server), so it never
 * fails the document; a known topic that is missing does.
 */
const topicsOf = z.record(z.string(), doc).transform((docs, ctx): Record<MethodologyTopic, z.infer<typeof doc>> => {
  const known = {} as Record<MethodologyTopic, z.infer<typeof doc>>;
  for (const topic of METHODOLOGY_TOPICS) {
    if (!(topic in docs)) ctx.addIssue({ code: "custom", message: `the topic "${topic}" is missing` });
    else known[topic] = docs[topic];
  }
  return known;
});
const perLocale = <T extends z.ZodType>(value: T) => z.object({ it: value, en: value });

export const methodologySchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** Every topic `get_methodology` accepts, in the order the overview lists them. */
  topics: z.array(z.string()).transform((topics) => topics.filter(isKnownTopic)),
  docs: perLocale(topicsOf),
  /** The facts every answer states regardless of topic: the Overture attribution and the licences. */
  attribution: perLocale(attribution),
  /** The `layers` topic's table as rows of data, for the answer's `layers` field. */
  layers: perLocale(layers),
  /** What `methodologyCitation` needs besides the scan: the method page's address and the Overture citation. */
  citation: perLocale(z.object({ methodUrl: z.string(), overtureCitation: z.string() })),
});
export type MethodologyDocument = z.infer<typeof methodologySchema>;

/* ---------- contact ---------- */

export const contactSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  /** The sentence the first `request_quote` call answers with and `consentText` must repeat unchanged. */
  consentSentence: localized,
  privacyPolicyUrl: localized,
  /** Longest value of each lead field; a longer one is cut. */
  limits: z.object({ name: z.number(), email: z.number(), service: z.number(), priority: z.number(), message: z.number() }),
});
export type ContactDocument = z.infer<typeof contactSchema>;

/* ---------- the set ---------- */

/** Every document the server reads, by name. */
export const DOCUMENT_SCHEMAS = {
  site: siteSchema,
  "audit-checks": auditChecksSchema,
  "ai-crawlability-score": aiCrawlabilityScoreSchema,
  prices: pricesSchema,
  methodology: methodologySchema,
  contact: contactSchema,
} as const;

export type DocumentName = keyof typeof DOCUMENT_SCHEMAS;
export const DOCUMENT_NAMES = Object.keys(DOCUMENT_SCHEMAS) as DocumentName[];

export type Documents = {
  site: SiteDocument;
  "audit-checks": AuditChecksDocument;
  "ai-crawlability-score": AiCrawlabilityScoreDocument;
  prices: PricesDocument;
  methodology: MethodologyDocument;
  contact: ContactDocument;
};
