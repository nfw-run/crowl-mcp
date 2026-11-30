/** Ported from src/lib/auditTechnologies.ts of the website: `technologiesOf` and what it needs (the diff and city helpers of the pages are left out). */
import type { PublicScanPage } from "./dashboardApi.js";

export type SiteTechnology = { name: string; categories: string[]; version?: string };

/** What a group is called when Wappalyzer gave a technology no category. */
export const OTHER_CATEGORY = "Other";

const primaryCategory = (tech: SiteTechnology) => tech.categories[0] ?? OTHER_CATEGORY;

/**
 * A page's technologies without versions, deduplicated by name (categories
 * merged), sorted by category then name. `null` when the page has none
 * recorded: detection did not run, failed, or the audit is older than it.
 */
export function technologiesOf(
  page: Pick<PublicScanPage, "technologies"> | null | undefined,
  { keepVersions = false }: { keepVersions?: boolean } = {},
): SiteTechnology[] | null {
  const raw = page?.technologies;
  if (!Array.isArray(raw)) return null;
  const byName = new Map<string, SiteTechnology>();
  for (const item of raw) {
    const name = typeof item?.name === "string" ? item.name.trim() : "";
    if (!name) continue;
    const categories = Array.isArray(item.categories) ? item.categories.filter((c) => typeof c === "string" && c) : [];
    const version = keepVersions && typeof item.version === "string" && item.version.trim() ? item.version.trim() : undefined;
    const known = byName.get(name);
    if (known) {
      for (const category of categories) if (!known.categories.includes(category)) known.categories.push(category);
      if (version && !known.version) known.version = version;
    } else {
      byName.set(name, { name, categories: [...categories], ...(version ? { version } : {}) });
    }
  }
  return [...byName.values()].sort(
    (a, b) => primaryCategory(a).localeCompare(primaryCategory(b), "en") || a.name.localeCompare(b.name, "en"),
  );
}
