import type { SiteCheck, SiteCheckKey } from "./auditScore.js";
import type { AuditChecksDocument } from "../content/schemas.js";
import type { Locale } from "./locale.js";

/**
 * Ported from src/lib/auditCheckCopy.ts of the website: the words of every check
 * of an audit's checklist. The words are the `audit-checks` content document,
 * read at runtime; `checksOf` turns it into what the website's `CHECKS` is, with
 * `invalid.fix` a function again (the document carries it as a template with
 * `{message}`). `checkText` and `fixText` are the website's, unchanged.
 */

export type CheckCopy = {
  label: string;
  ok: string;
  fail: string;
  fix: string;
  /** For a file found but invalid: what the check says, naming the validator's first error. */
  invalid?: { fail: string; fix: (message: string) => string };
};

const MESSAGE_HOLE = "{message}";

/** The checks of one language, as the website's `CHECKS[locale]`. */
export function checksOf(document: AuditChecksDocument, locale: Locale): Record<SiteCheckKey, CheckCopy> {
  return Object.fromEntries(
    Object.entries(document.checks[locale]).map(([key, copy]) => [
      key,
      {
        label: copy.label,
        ok: copy.ok,
        fail: copy.fail,
        fix: copy.fix,
        ...(copy.invalid
          ? {
              invalid: {
                fail: copy.invalid.fail,
                fix: (message: string) => copy.invalid!.fixTemplate.split(MESSAGE_HOLE).join(message),
              },
            }
          : {}),
      },
    ]),
  ) as Record<SiteCheckKey, CheckCopy>;
}

/** What a check says about the site: its pass or fail line. */
export const checkText = (copy: CheckCopy, check: SiteCheck): string =>
  check.status === "ok" ? copy.ok : check.issue && copy.invalid ? copy.invalid.fail : copy.fail;

/** The fix a failing check suggests, naming the validator's error when there is one. */
export const fixText = (copy: CheckCopy, check: SiteCheck): string =>
  check.issue && copy.invalid ? copy.invalid.fix(check.issue.message) : copy.fix;
