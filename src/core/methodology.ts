import type { Locale } from "./locale.js";
import type { MethodologyDocument } from "../content/schemas.js";

/**
 * Ported from src/lib/methodology.ts of the website: the topics and the types
 * of a methodology document, and the citation line. The documents themselves
 * (the text of every topic) are the website's `methodology` content document,
 * read at runtime (`src/content/`); the three accessors below only pick from it.
 */

export const METHODOLOGY_TOPICS = [
  "overview",
  "source",
  "layers",
  "websites",
  "scan",
  "ai_crawlability_score",
  "limits",
  "versions",
] as const;

export type MethodologyTopic = (typeof METHODOLOGY_TOPICS)[number];

export type MethodologyTable = { caption: string; head: string[]; rows: string[][] };

export type MethodologySection = {
  id: string;
  h2: string;
  paragraphs: string[];
  list?: string[];
  table?: MethodologyTable;
};

export type MethodologyDoc = {
  /** The website's own name for it, as the document says it (a topic this server knows is among `METHODOLOGY_TOPICS`). */
  topic: string;
  title: string;
  /** The public page the topic is written on, and its markdown mirror. */
  pageUrl: string;
  markdownUrl: string;
  sections: MethodologySection[];
};

/** The document of a topic, in a language. */
export const methodologyDoc = (content: MethodologyDocument, topic: MethodologyTopic, locale: Locale): MethodologyDoc =>
  content.docs[locale][topic];

/** The Overture attribution and the licences every answer states. */
export const methodologyAttribution = (content: MethodologyDocument, locale: Locale) => content.attribution[locale];

/** The layer table as plain rows, for callers that want data rather than prose. */
export const methodologyLayers = (content: MethodologyDocument, locale: Locale) => content.layers[locale];

/**
 * How to cite a figure from a scan: ours, then the data's source, with the
 * dates a reader needs. The method page's address and the Overture citation
 * are the document's (`citation`).
 */
export function methodologyCitation(
  content: MethodologyDocument,
  locale: Locale,
  scan?: {
    place: string;
    period: string;
    scannerVersion: string | null;
    datasetDate: string | null;
    /** The dated edition's address, never the city's permanent one. */
    reportUrl: string | null;
    /** The version DOI of the scan's Zenodo deposit, when it has one. */
    doi?: string | null;
  },
): string {
  const { methodUrl, overtureCitation } = content.citation[locale];
  const en = locale === "en";
  const base = en
    ? "NFW Web Studio, State of the Web"
    : "NFW Web Studio, Stato del web";
  if (!scan) return `${base}, ${methodUrl}. ${en ? "Business data" : "Dati sulle attività"}: ${overtureCitation}.`;
  const version = scan.scannerVersion ? `scanner v${scan.scannerVersion}` : en ? "scanner before v1.0.0" : "scanner precedente alla v1.0.0";
  const dataset = scan.datasetDate
    ? `${en ? "Overture dataset of" : "archivio Overture del"} ${scan.datasetDate.slice(0, 10)}`
    : en
      ? "Overture dataset date not recorded"
      : "data dell'archivio Overture non registrata";
  return `${base}: ${scan.place}, ${scan.period}, ${version}${scan.reportUrl ? `, ${scan.reportUrl}` : ""}${scan.doi ? `, doi:${scan.doi}` : ""}. ${en ? "Business data" : "Dati sulle attività"}: ${overtureCitation}, ${dataset}.`;
}
