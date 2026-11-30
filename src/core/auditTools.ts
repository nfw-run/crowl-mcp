import type { AuditChecksDocument } from "../content/schemas.js";
import type { AuditToolId } from "./dashboardApi.js";

/**
 * The single check tools `run_check` and `get_check` accept. On the website this
 * list is read from its tool catalog (`lib/auditTools.ts`, the tools whose status
 * is `available`); here it is written out, so the tool schema never depends on
 * a document being loaded. The `audit-checks` content document carries the same
 * list: `checkCatalogDrift` says when the two differ, and the server logs it at
 * startup, so a tool added on the website is noticed here.
 */
export const CHECK_TOOL_IDS = [
  "blacklist",
  "ssl",
  "schema",
  "llms-txt",
  "robots-sitemap",
  "redirect",
  "meta-tags",
  "speed",
  "techs",
  "broken-links",
] as const satisfies readonly AuditToolId[];

/** A sentence naming the difference between the ids written out above and the document's, or `null` when they agree. */
export function checkCatalogDrift(document: Pick<AuditChecksDocument, "availableToolIds">): string | null {
  const known = new Set<string>(CHECK_TOOL_IDS);
  const published = new Set(document.availableToolIds);
  const added = [...published].filter((id) => !known.has(id));
  const removed = [...known].filter((id) => !published.has(id));
  if (added.length === 0 && removed.length === 0) return null;
  return `the website's available check tools differ from this server's: ${added.length ? `new on the website: ${added.join(", ")}` : ""}${added.length && removed.length ? "; " : ""}${removed.length ? `no longer on the website: ${removed.join(", ")}` : ""}`;
}
