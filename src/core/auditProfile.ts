/** Ported from src/lib/auditProfile.ts of the website; only the import paths changed. */
import type { PublicScanResult } from "./dashboardApi.js";
import { mainPageOf } from "./auditScore.js";
import { technologiesOf, type SiteTechnology } from "./auditTechnologies.js";

/**
 * What an audit says about the site beyond its scores, for `get_audit`: what
 * it runs on, how it is served, how it tracks visitors, and its Security score (never the detail behind it).
 * Read from the audit's stored result. A field the result lacks (an audit
 * from before it was recorded, or a step that did not run) is `null`, never a
 * guess, and each group says so rather than staying silent. Personal data in
 * the result (business identity) is never read here.
 */

export type AuditProfile = {
  /** Without version numbers unless asked (`keepVersions`): a version tells anyone looking for holes which flaw a site still has. */
  technologies: SiteTechnology[] | null;
  cdn: string | null;
  /** How the page is served: the HTTP version only. The certificate, the TLS protocol, the HTTPS redirect and the security headers are owner only (`get_security_report`). */
  transport: { httpVersion: string | null };
  /** The Security score (0-100) and its rules version: the only public security figure of a site. Its breakdown is owner only. */
  securityScore: { score: number; rulesVersion: string } | null;
  /** Whether the server's IP is on a spam blacklist, which can hurt email delivery and trust. */
  reputation: { ipOnSpamBlacklist: boolean | null };
  tracking: { analyticsProviders: string[] | null; consentPlatform: string | null };
  content: { keywordStuffingOnMainPage: boolean | null };
  /** What this answer could not say, so a missing group is not read as a failure. */
  notRecorded: string[];
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export function auditProfileOf(
  result: PublicScanResult,
  _now = Date.now(),
  options: { keepVersions?: boolean } = {},
): AuditProfile {
  const header = result.header;
  const main = mainPageOf(result);
  const notRecorded: string[] = [];

  const technologies = technologiesOf(main, options);
  if (technologies === null) notRecorded.push("technologies");
  const score = result.securityScore;
  const securityScore = score && typeof score.score === "number" ? { score: score.score, rulesVersion: score.rulesVersion } : null;
  if (securityScore === null) notRecorded.push("securityScore");
  const ipOnSpamBlacklist = header?.ipSharedWithSpam ?? null;
  if (ipOnSpamBlacklist === null) notRecorded.push("reputation");

  const providers = result.completion?.analyticsProviders;
  const analyticsProviders = Array.isArray(providers) ? providers.filter((p): p is string => typeof p === "string") : null;
  if (analyticsProviders === null) notRecorded.push("analyticsProviders");

  return {
    technologies,
    cdn: header?.cdnProvider ?? null,
    transport: { httpVersion: header?.httpVersion ?? null },
    securityScore,
    reputation: { ipOnSpamBlacklist },
    tracking: { analyticsProviders, consentPlatform: text(result.completion?.consentPlatform) },
    content: {
      keywordStuffingOnMainPage:
        main?.keywordDensityIssueCount === null || main?.keywordDensityIssueCount === undefined ? null : main.keywordDensityIssueCount > 0,
    },
    notRecorded,
  };
}
