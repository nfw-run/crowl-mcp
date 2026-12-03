import type { SiteDocument } from "../content/schemas.js";
import type { Locale } from "./locale.js";
import { scanCodec } from "./scanRoutes.js";

/**
 * Public addresses on the website, built from the `site` content document. The
 * website builds them with `localeUrl` (src/lib/site.ts), whose table of routes
 * cannot be fetched, so it publishes the finished addresses of the pages the
 * answers link and the templates of the two it builds from a slug.
 */

const fill = (template: string, hole: string, value: string) => template.replace(hole, () => value);

export type SiteUrls = {
  /** The public address of a page by its internal path ("/audits", "/contact-us", "/state-of-the-web/method"). Throws on a path the document does not list. */
  page(path: string, locale: Locale): string;
  /** Like `page`, for a link that is optional: `null` when the document does not list the path (a page the website has not published yet), never a throw. */
  pageIfListed(path: string, locale: Locale): string | null;
  /** One audit's report, from the audit's slug. */
  auditReport(slug: string, locale: Locale): string;
  /** One State of the Web report, from its internal path ("/state-of-the-web/verona-city-september-2026-v1-0-0", or a city's permanent "/state-of-the-web/verona-city"). */
  scanReport(path: string, locale: Locale): string;
  /** A ruleset's entry on the AI Crawlability Score changelog. */
  changelogVersion(version: string, locale: Locale): string;
};

const SCAN_REPORT_PREFIX = "/state-of-the-web/";

export function siteUrls(site: SiteDocument): SiteUrls {
  return {
    page(path, locale) {
      const page = site.pages[path];
      if (!page) throw new Error(`site content has no address for the page "${path}"`);
      return page[locale];
    },
    pageIfListed(path, locale) {
      return site.pages[path]?.[locale] ?? null;
    },
    auditReport(slug, locale) {
      return fill(site.templates.auditReport[locale], "{slug}", slug);
    },
    scanReport(path, locale) {
      const known = site.pages[path];
      if (known) return known[locale];
      if (!path.startsWith(SCAN_REPORT_PREFIX)) throw new Error(`"${path}" is not a State of the Web path`);
      const slug = scanCodec.toPublic(path.slice(SCAN_REPORT_PREFIX.length), locale);
      return fill(site.templates.scanReport[locale], "{slug}", slug);
    },
    changelogVersion(version, locale) {
      return fill(site.templates.aiCrawlabilityScoreChangelogVersion[locale], "{version}", version);
    },
  };
}
