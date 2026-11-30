// Ported from src/lib/mcp/methodologyMarkdown.ts of the website. The documents
// come from the `methodology` content document, so the serializers take it as
// an argument.
import type { MethodologyDocument } from "../content/schemas.js";
import type { Locale } from "../core/locale.js";
import {
  METHODOLOGY_TOPICS,
  methodologyAttribution,
  methodologyDoc,
  type MethodologyDoc,
  type MethodologySection,
  type MethodologyTable,
  type MethodologyTopic,
} from "../core/methodology.js";

/**
 * The methodology as markdown, for the MCP resources (`nfw://methodology/...`).
 * A serializer over the same documents the tool returns: sections become
 * `##` headings with their paragraphs, lists and tables, nothing else is
 * added, so a resource reads as the page does.
 */

const cell = (value: string) => value.replace(/\|/g, "/").replace(/\n/g, " ");

function tableMarkdown(table: MethodologyTable): string {
  const head = `| ${table.head.map(cell).join(" | ")} |`;
  const rule = `| ${table.head.map(() => "---").join(" | ")} |`;
  const rows = table.rows.map((row) => `| ${row.map(cell).join(" | ")} |`);
  return [`*${table.caption}*`, "", head, rule, ...rows].join("\n");
}

function sectionMarkdown(section: MethodologySection): string {
  const parts = [`## ${section.h2}`, ...section.paragraphs];
  if (section.list) parts.push(section.list.map((item) => `- ${item}`).join("\n"));
  if (section.table) parts.push(tableMarkdown(section.table));
  return parts.join("\n\n");
}

export function methodologyMarkdown(content: MethodologyDocument, doc: MethodologyDoc, locale: Locale): string {
  const a = methodologyAttribution(content, locale);
  const lines = [`# ${doc.title}`, `Page: ${doc.pageUrl}`, `Markdown: ${doc.markdownUrl}`, ...doc.sections.map(sectionMarkdown)];
  lines.push(`Attribution: ${a.attribution}`);
  return lines.join("\n\n");
}

/** The resources: a URI, a name, and what it holds. One per topic that is a page of its own. */
export const METHODOLOGY_RESOURCES: { uri: string; name: string; title: string; topic: MethodologyTopic; description: string }[] = [
  { uri: "nfw://methodology", name: "methodology", title: "State of the Web methodology", topic: "overview", description: "Overview of how the State of the Web is measured, with links to every topic." },
  { uri: "nfw://methodology/data-source", name: "methodology-data-source", title: "Where the data comes from", topic: "source", description: "Where the businesses and their websites come from (Overture Maps), the licences and the attribution line." },
  { uri: "nfw://methodology/layers", name: "methodology-layers", title: "How a business gets its sector", topic: "layers", description: "The table from Overture basic_category to the report's sectors." },
  { uri: "nfw://methodology/ai-crawlability-score", name: "methodology-ai-crawlability-score", title: "How the AI Crawlability Score is calculated", topic: "ai_crawlability_score", description: "How the AI Crawlability Score is calculated: the points, their weights per rules version, and why." },
  { uri: "nfw://methodology/limits", name: "methodology-limits", title: "What the figures do not measure", topic: "limits", description: "What the figures do and do not measure." },
];

export const METHODOLOGY_RESOURCE_URIS = METHODOLOGY_RESOURCES.map((r) => r.uri);
export { METHODOLOGY_TOPICS };
export const resourceMarkdown = (content: MethodologyDocument, topic: MethodologyTopic, locale: Locale = "en") =>
  methodologyMarkdown(content, methodologyDoc(content, topic, locale), locale);
