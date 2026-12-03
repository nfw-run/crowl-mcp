/**
 * Ported from src/lib/auditSlug.ts of the website: reducing what a person typed
 * to a site's root or a page address, and naming a site. Whether a site opted
 * out is the backend's to say (`optOut.ts`).
 */

/** The internal path of the audit pages, the key of the `site` document's page addresses. */
export const AUDITS_PATH = "/audits";

const parseWebsite = (website: string): URL | null => {
  try {
    const url = new URL(website);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

/**
 * What the visitor typed, reduced to the site's root: "example.com/shop?x=1"
 * becomes "https://example.com". The scheme is kept when one was typed.
 * Input that is not a URL at all is returned trimmed, for the API to refuse
 * with its own message.
 */
export function homepageUrl(input: string): string {
  const trimmed = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = parseWebsite(withScheme);
  return url && url.hostname ? `${url.protocol}//${url.host}` : trimmed;
}

/**
 * What the visitor typed as a page address, kept whole for the single check
 * tools, which read one page and not only a site's root: "example.com/shop?x=1"
 * becomes "https://example.com/shop?x=1". The fragment is dropped (a server
 * never sees it). Input that is not a URL at all is returned trimmed, for the
 * API to refuse with its own message.
 */
export function pageUrl(input: string): string {
  const trimmed = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = parseWebsite(withScheme);
  return url && url.hostname ? `${url.protocol}//${url.host}${url.pathname}${url.search}` : trimmed;
}

/** The host of an audited URL, lower case, as the visitor reads it ("www.example.com"). */
export function auditHost(website: string): string | null {
  return parseWebsite(website)?.host.toLowerCase() ?? null;
}

/**
 * The site an audited URL belongs to, as the dashboard's `history` tells
 * sites apart: the host in lower case, without a leading "www."
 * ("https://www.Example.com" is "example.com").
 */
export function auditSiteKey(website: string): string | null {
  const host = auditHost(website);
  return host ? host.replace(/^www\./, "") : null;
}

/**
 * The site an opt out covers: the host name in lower case, without a leading
 * "www." and without the port. An owner opts a site out, not one of its ports,
 * so "https://example.com:8443/" is "example.com" here (unlike `auditSiteKey`,
 * which keeps the port as the dashboard's history does).
 */
export function optOutKey(website: string): string | null {
  const hostname = parseWebsite(website)?.hostname.toLowerCase();
  return hostname ? hostname.replace(/^www\./, "") : null;
}

/** The internal path of an audit's page ("/audits/www.example.com-27-09-2026-14-05-32"). */
export const auditPath = (slug: string): `/audits/${string}` => `${AUDITS_PATH}/${slug}`;
