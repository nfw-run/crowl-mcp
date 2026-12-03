import type { ScanFields } from "./dashboardApi.js";

/**
 * Ported from src/lib/scans.ts of the website: the names of a scan and of a
 * place's report, and which report is the newest. The page data loaders of the
 * website are left out.
 */

/**
 * The data cache window of the handlers that read the scan list per request
 * (`/api/maps`, `/api/map-divisions`, the MCP server). Pages pass none: they
 * are static and the daily rebuild fetches fresh data.
 */
export const SCAN_REVALIDATE_SECONDS = 3_600;

/**
 * What the helpers below read of a scan: its address, its place, its month and
 * its version. A full scan (`ScanWithStats`) and an entry of the scan list
 * (`ScanSummary`) both fit it.
 */
export type ScanRef = Pick<ScanFields, "status" | "scanId" | "slug" | "period" | "scannerVersion" | "startedAt"> & {
  division: Pick<ScanFields["division"], "id" | "name" | "level" | "countryCode" | "regionCode">;
};

/** URL-safe form of a division name: "Reggio nell'Emilia" becomes "reggio-nell-emilia". */
export function slugifyName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The scanner version a scan ran on, as the dashboard recorded it
 * (`scannerVersion`, e.g. "1.1.0"), or `null` for a scan from before it
 * recorded one. Never derived from dates: the dashboard is the source.
 */
export const scanVersion = (scan: Pick<ScanRef, "scannerVersion">): string | null =>
  scan.scannerVersion ?? null;

/** `<city>-<level>-<month>-<year>`: the slug before the version was part of it. */
export function scanBaseSlug(scan: ScanRef): string {
  const [year, month] = scan.period.split("-").map(Number);
  const monthName = new Date(Date.UTC(year, month - 1, 1))
    .toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" })
    .toLowerCase();
  return `${slugifyName(scan.division.name)}-${scan.division.level}-${monthName}-${year}`;
}

/**
 * A scan's path segment: `<city>-<level>-<month>-<year>-v<major>-<minor>-<patch>`,
 * e.g. `verona-city-september-2026-v1-0-0`. The dashboard mints it when the scan
 * is claimed and stores it (`division_scans.slug`, unique and indexed, `slug` in
 * the scan fields), adding "-2" to a scan that would share one; the spelling
 * below is only for a scan that has none (its division was removed), and is
 * what the dashboard writes. The version tells apart two scans
 * of one city in one month, which the scanner's changes make worth running. A
 * scan without a version (from before 2026-09-30) keeps the bare
 * `<city>-<level>-<month>-<year>`, the URL the first Verona report was
 * published at. This is the internal slug, in English: the Italian URL
 * respells the level and the month ("verona-citta-settembre-2026-v1-0-0",
 * `scanCodec` in `src/i18n/routes.ts`). Two scans of a city in one month on
 * the same version would share a slug, and the newer would take it.
 */
export function scanSlug(scan: ScanRef): string {
  if (scan.slug) return scan.slug;
  const version = scanVersion(scan);
  return version === null
    ? scanBaseSlug(scan)
    : `${scanBaseSlug(scan)}-v${version.replaceAll(".", "-")}`;
}

export const scanPath = (scan: ScanRef): `/state-of-the-web/${string}` =>
  `/state-of-the-web/${scanSlug(scan)}`;

/**
 * A place's permanent report address segment, `<division>-<level>`
 * ("verona-city", Italian "verona-citta"): the URL the site links and the
 * press is given, which always shows the place's newest finished scan, so
 * what it earns is not lost to the next edition. Two places with the same
 * name and level would share it, and the newer scan would take it, as with
 * scan slugs.
 */
export const citySlug = (scan: ScanRef): string =>
  `${slugifyName(scan.division.name)}-${scan.division.level}`;

export const cityPath = (scan: ScanRef): `/state-of-the-web/${string}` =>
  `/state-of-the-web/${citySlug(scan)}`;

/**
 * Whether no finished scan of the same place started after this one: the
 * report its city's permanent address shows.
 */
export const isLatestOfCity = (
  scan: ScanRef,
  scans: readonly ScanRef[],
): boolean =>
  newerScanOf(
    scan,
    scans.filter((other) => other.status === "finished"),
  ) === null;

/**
 * The newest finished scan of the same division that started after `scan`,
 * the report an outdated one points to; `null` when there is none. `scans` is
 * `fetchScans()`'s list.
 */
export function newerScanOf<T extends ScanRef>(scan: ScanRef, scans: readonly T[]): T | null {
  const start = Date.parse(scan.startedAt);
  return (
    scans
      .filter(
        (other) =>
          other.division.id === scan.division.id && Date.parse(other.startedAt) > start,
      )
      .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0] ?? null
  );
}

/**
 * Where to link a report: its city's permanent address when it is the newest
 * finished report of its place, so every internal link lands on the canonical
 * URL, and its own dated address otherwise (a scan still running included).
 * `scans` holds every scan the caller knows; only finished ones count as newer.
 */
export const reportPath = (
  scan: ScanRef,
  scans: readonly ScanRef[],
): `/state-of-the-web/${string}` =>
  scan.status === "finished" && isLatestOfCity(scan, scans) ? cityPath(scan) : scanPath(scan);
