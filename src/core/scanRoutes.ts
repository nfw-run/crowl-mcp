import type { Locale } from "./locale.js";

/**
 * Ported from src/i18n/routes.ts of the website: how a scan's slug is spelled
 * in Italian (the report's public address). Only the scan codec and its tables
 * are kept; the website's table of every page is the `site` content document.
 */

const LEVELS_IT: Record<string, string> = {
  city: "citta",
  county: "provincia",
  region: "regione",
  country: "nazione",
};

const MONTHS_EN = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const MONTHS_IT = [
  "gennaio",
  "febbraio",
  "marzo",
  "aprile",
  "maggio",
  "giugno",
  "luglio",
  "agosto",
  "settembre",
  "ottobre",
  "novembre",
  "dicembre",
];

const invert = (map: Record<string, string>) =>
  Object.fromEntries(Object.entries(map).map(([k, v]) => [v, k]));

/**
 * The scanner version that ends a scan slug, "-v1-0-0"; optional, see below.
 * Two parts also match: the website's own numbering ("-v1-2") ended the slugs
 * until 2 October 2026, and those URLs must still reach the page that
 * redirects them (`currentSlugOf` in `lib/scans.ts`). A "-2", "-3" may follow:
 * the dashboard adds it to a scan whose slug another scan already holds.
 */
const SCAN_VERSION = "((?:-v\\d+-\\d+(?:-\\d+)?)?(?:-\\d+)?)";

const SCAN_EN = new RegExp(
  `^(.+)-(${Object.keys(LEVELS_IT).join("|")})-(${MONTHS_EN.join("|")})-(\\d{4})${SCAN_VERSION}$`,
);

const SCAN_IT = new RegExp(
  `^(.+)-(${Object.values(LEVELS_IT).join("|")})-(${MONTHS_IT.join("|")})-(\\d{4})${SCAN_VERSION}$`,
);

const CITY_EN = new RegExp(`^(.+)-(${Object.keys(LEVELS_IT).join("|")})$`);

const CITY_IT = new RegExp(`^(.+)-(${Object.values(LEVELS_IT).join("|")})$`);

/**
 * Translates a dynamic segment between its internal value (what the page's
 * `params` receive, and what data lookups key on) and its public spelling in
 * a locale. Omitted when the segment is spelled the same in every locale.
 */
type ParamCodec = {
  toPublic(value: string, locale: Locale): string;
  /** `null` when the value is not a valid slug in that locale. */
  toInternal(value: string, locale: Locale): string | null;
};

/**
 * A scan slug is `<division>-<level>-<month>-<year>-v<major>-<minor>-<patch>`
 * (`scanSlug()` in `lib/scans.ts`), with the level and month in English
 * internally. The Italian URL spells both in Italian:
 * "verona-city-september-2026-v1-0-0" is "verona-citta-settembre-2026-v1-0-0".
 * The division name is the place's own name and stays as it is, and so does
 * the scanner version. A city slug (`isCitySlug`) respells its level the same
 * way: "verona-city" is "verona-citta".
 *
 * The version is optional here because a scan from before the dashboard
 * recorded versions has none in its slug; a slug without one that no such
 * scan owns redirects to the newest scan it can mean.
 */
export const scanCodec: ParamCodec = {
  toPublic(value, locale) {
    if (locale === "en") return value;
    const match = SCAN_EN.exec(value);
    if (!match) {
      const city = CITY_EN.exec(value);
      return city ? `${city[1]}-${LEVELS_IT[city[2]]}` : value;
    }
    const [, division, level, month, year, version = ""] = match;
    return `${division}-${LEVELS_IT[level]}-${MONTHS_IT[MONTHS_EN.indexOf(month)]}-${year}${version}`;
  },
  toInternal(value, locale) {
    if (locale === "en") return value;
    const match = SCAN_IT.exec(value);
    if (!match) {
      const city = CITY_IT.exec(value);
      return city ? `${city[1]}-${invert(LEVELS_IT)[city[2]]}` : null;
    }
    const [, division, level, month, year, version = ""] = match;
    return `${division}-${invert(LEVELS_IT)[level]}-${MONTHS_EN[MONTHS_IT.indexOf(month)]}-${year}${version}`;
  },
};
