/** Ported from src/lib/auditProfile.ts of the website; only the import paths changed. */
import type { PublicScanResult } from "./dashboardApi.js";
import { mainPageOf } from "./auditScore.js";
import { technologiesOf, type SiteTechnology } from "./auditTechnologies.js";

/**
 * What an audit says about the site beyond its scores, for `get_audit`: what
 * it runs on, how it is served, how it tracks visitors, and how it is secured.
 * Read from the audit's stored result. A field the result lacks (an audit
 * from before it was recorded, or a step that did not run) is `null`, never a
 * guess, and each group says so rather than staying silent. Personal data in
 * the result (business identity) is never read here.
 */

export type AuditProfile = {
  /** Without version numbers unless asked (`keepVersions`): a version tells anyone looking for holes which flaw a site still has. */
  technologies: SiteTechnology[] | null;
  cdn: string | null;
  transport: {
    https: boolean | null;
    httpRedirectsToHttps: boolean | null;
    httpVersion: string | null;
    certificate: { validNow: boolean | null; expiresOn: string | null; daysLeft: number | null } | null;
  };
  securityHeaders: Record<string, boolean> | null;
  /** Whether the server's IP is on a spam blacklist, which can hurt email delivery and trust. */
  reputation: { ipOnSpamBlacklist: boolean | null };
  tracking: { analyticsProviders: string[] | null; consentPlatform: string | null };
  content: { keywordStuffingOnMainPage: boolean | null };
  /** What this answer could not say, so a missing group is not read as a failure. */
  notRecorded: string[];
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** The certificate as the scanner stored it (`valid_to`, `verify_ok`), tolerant of a shape it did not see. */
function certificateOf(raw: unknown, now: number): NonNullable<AuditProfile["transport"]["certificate"]> | null {
  if (!raw || typeof raw !== "object") return null;
  const cert = raw as { valid_to?: unknown; verify_ok?: unknown };
  const validTo = text(cert.valid_to);
  const t = validTo ? Date.parse(validTo) : NaN;
  const daysLeft = Number.isFinite(t) ? Math.floor((t - now) / 86_400_000) : null;
  return {
    validNow: typeof cert.verify_ok === "boolean" ? cert.verify_ok && (daysLeft === null || daysLeft >= 0) : null,
    expiresOn: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null,
    daysLeft,
  };
}

export function auditProfileOf(
  result: PublicScanResult,
  now = Date.now(),
  options: { keepVersions?: boolean } = {},
): AuditProfile {
  const header = result.header;
  const main = mainPageOf(result);
  const notRecorded: string[] = [];

  const technologies = technologiesOf(main, options);
  if (technologies === null) notRecorded.push("technologies");
  const securityHeaders = main?.securityHeaders ?? null;
  if (securityHeaders === null) notRecorded.push("securityHeaders");
  const ipOnSpamBlacklist = header?.ipSharedWithSpam ?? null;
  if (ipOnSpamBlacklist === null) notRecorded.push("reputation");

  const providers = result.completion?.analyticsProviders;
  const analyticsProviders = Array.isArray(providers) ? providers.filter((p): p is string => typeof p === "string") : null;
  if (analyticsProviders === null) notRecorded.push("analyticsProviders");

  const redirect = header?.httpToHttpsStatus ?? null;
  return {
    technologies,
    cdn: header?.cdnProvider ?? null,
    transport: {
      https: header?.httpsEnabled ?? null,
      // A site not on HTTPS cannot redirect to it: the 3xx of its http:// address goes to another http:// URL
      // (www, a path). Before 2026-11-20 it read as true here, as it did in the dashboard's redirect share.
      httpRedirectsToHttps:
        redirect === null ? null : header?.httpsEnabled !== false && [301, 302, 307, 308].includes(redirect),
      httpVersion: header?.httpVersion ?? null,
      certificate: certificateOf(header?.tlsCertificate, now),
    },
    securityHeaders,
    reputation: { ipOnSpamBlacklist },
    tracking: { analyticsProviders, consentPlatform: text(result.completion?.consentPlatform) },
    content: {
      keywordStuffingOnMainPage:
        main?.keywordDensityIssueCount === null || main?.keywordDensityIssueCount === undefined ? null : main.keywordDensityIssueCount > 0,
    },
    notRecorded,
  };
}
