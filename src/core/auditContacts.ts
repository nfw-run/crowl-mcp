/** Ported from src/lib/auditContacts.ts of the website; only the import paths changed (the page's channel labels are left out). */
import type { PublicScanCompletion, PublicScanPage } from "./dashboardApi.js";
import {
  contactCategories,
  deriveCompletionContact,
  derivePageContacts,
  derivePageForms,
  formEndpointBroken,
  renderIssueOf,
  type ChannelGroup,
  type PageForm,
} from "./contactsChannels.js";

/**
 * The contacts and forms section of a public audit, as a view model: what to
 * say, not how. `contacts` and `forms` each have three states (`absent`: an
 * audit from before 21 October 2026; `unmeasured`: the page was not measured;
 * `measured`, possibly with nothing found). Nothing here carries a phone
 * number, an address or a handle: the API never returns them.
 */

export type RenderIssueView = { kind: string; issue: "desktop_only" | "mobile_only" };

export type ContactsPart =
  | { state: "absent" }
  | { state: "unmeasured" }
  | {
      state: "measured";
      /** Categories of the phones shown (empty with no phone). */
      phones: string[];
      emails: string[];
      /** Non empty groups only, each kind once. */
      channels: { group: ChannelGroup; kinds: string[] }[];
      /** Each channel the page links to, with its link and account when the audit carries them (audits from 3 December 2026 on; `null` before). Never a phone or an email. */
      channelLinks: { group: ChannelGroup; kind: string; url: string | null; handle: string | null }[];
      /** Nothing at all shown: no phone, no email, no channel. */
      nothing: boolean;
      renderIssues: RenderIssueView[];
      phoneNotAboveFoldOnMobile: boolean;
      invalidPhones: number;
    };

export type FormFactKey =
  | "captcha"
  | "noCaptcha"
  | "consent"
  | "noConsent"
  | "thirdParty"
  | "mailto"
  | "plainHttp"
  | "wrongInputTypes"
  | "unlabeledInputs"
  | "desktopOnly"
  | "mobileOnly"
  | "endpointBroken"
  | "endpointBrokenCf7"
  | "endpointAnswered";

export type FormFact = { key: FormFactKey; tone: "ok" | "warn" | "info"; n?: number };

export type FormView = { provider: string | null; facts: FormFact[] };

export type FormsPart =
  | { state: "absent" }
  | { state: "unmeasured" }
  | {
      state: "measured";
      total: number;
      contactForms: FormView[];
      /** The other forms by purpose, each purpose once with its count. */
      others: { purpose: string; count: number }[];
    };

export type ContactPagePart =
  | { state: "notMeasured" }
  | { state: "none" }
  | { state: "audited"; url: string }
  | { state: "linked"; url: string };

export type ContactsSection = {
  contacts: ContactsPart;
  forms: FormsPart;
  contactPage: ContactPagePart;
  /** `null` when there was no email domain to look up (or the audit predates it). */
  emailMx: { checked: number; withoutMx: number } | null;
};

/** The facts a contact form shows, in reading order. A `null` field says nothing; it is skipped, never turned into a problem. */
export function formFacts(form: PageForm): FormFact[] {
  const facts: FormFact[] = [];
  if (form.captcha === true) facts.push({ key: "captcha", tone: "ok" });
  else if (form.captcha === false) facts.push({ key: "noCaptcha", tone: "info" });
  if (form.hasConsent === true) facts.push({ key: "consent", tone: "ok" });
  else if (form.hasConsent === false) facts.push({ key: "noConsent", tone: "warn" });
  if (form.thirdPartyAction === true) facts.push({ key: "thirdParty", tone: "info" });
  if (form.mailtoAction === true) facts.push({ key: "mailto", tone: "warn" });
  if (form.httpsAction === false) facts.push({ key: "plainHttp", tone: "warn" });
  if (form.wrongInputTypes != null && form.wrongInputTypes > 0) {
    facts.push({ key: "wrongInputTypes", tone: "warn", n: form.wrongInputTypes });
  }
  if (form.unlabeledInputs != null && form.unlabeledInputs > 0) {
    facts.push({ key: "unlabeledInputs", tone: "warn", n: form.unlabeledInputs });
  }
  const issue = renderIssueOf(form);
  if (issue === "desktop_only") facts.push({ key: "desktopOnly", tone: "warn" });
  if (issue === "mobile_only") facts.push({ key: "mobileOnly", tone: "warn" });
  if (formEndpointBroken(form)) {
    facts.push({ key: form.provider === "cf7" ? "endpointBrokenCf7" : "endpointBroken", tone: "warn" });
  } else if (form.endpointStatus != null) {
    facts.push({ key: "endpointAnswered", tone: "info", n: form.endpointStatus });
  }
  return facts;
}

const dedupe = <T,>(items: T[], key: (item: T) => string): T[] => {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

export function contactsPart(page: Pick<PublicScanPage, "contacts"> | null | undefined): ContactsPart {
  if (!page) return { state: "absent" };
  const view = derivePageContacts(page);
  if (view.state !== "measured") return { state: view.state };
  const channels = (["messaging", "social", "reviews"] as const)
    .map((group) => ({ group, kinds: dedupe(view.channels[group], (c) => c.kind).map((c) => c.kind) }))
    .filter((g) => g.kinds.length > 0);
  const phones = contactCategories(page, "phone");
  const emails = contactCategories(page, "email");
  return {
    state: "measured",
    phones: view.hasPhone && phones.length === 0 ? ["unknown"] : phones,
    emails: view.hasEmail && emails.length === 0 ? ["unknown"] : emails,
    channels,
    channelLinks: (["messaging", "social", "reviews"] as const).flatMap((group) =>
      dedupe(view.channels[group], (c) => `${c.kind}|${c.url ?? ""}`).map((c) => ({ group, kind: c.kind, url: c.url ?? null, handle: c.handle ?? null })),
    ),
    nothing: !view.hasPhone && !view.hasEmail && channels.length === 0,
    renderIssues: dedupe(view.renderIssues, (i) => `${i.kind}:${i.issue}`),
    phoneNotAboveFoldOnMobile: view.phoneNotAboveFoldOnMobile,
    invalidPhones: view.invalidPhones,
  };
}

export function formsPart(page: Pick<PublicScanPage, "forms"> | null | undefined): FormsPart {
  if (!page) return { state: "absent" };
  const view = derivePageForms(page);
  if (view.state !== "measured") return { state: view.state };
  const counts = new Map<string, number>();
  for (const form of view.forms) {
    if (form.purpose === "contact") continue;
    counts.set(form.purpose, (counts.get(form.purpose) ?? 0) + 1);
  }
  return {
    state: "measured",
    total: view.forms.length,
    contactForms: view.contactForms.map((form) => ({ provider: form.provider, facts: formFacts(form) })),
    others: [...counts].map(([purpose, count]) => ({ purpose, count })),
  };
}

export function contactPagePart(
  completion: Pick<PublicScanCompletion, "contactPageUrl" | "contactPageChecked"> | null | undefined,
  contacts: ContactsPart,
): ContactPagePart {
  const { contactPageUrl, contactPageChecked } = deriveCompletionContact(completion);
  if (contactPageUrl) return { state: contactPageChecked === true ? "audited" : "linked", url: contactPageUrl };
  // No URL: "none linked" only when this audit measured contacts; an older audit simply did not record it.
  return contacts.state === "measured" ? { state: "none" } : { state: "notMeasured" };
}

export function contactsSection(
  page: PublicScanPage | null | undefined,
  completion: PublicScanCompletion | null | undefined,
): ContactsSection {
  const contacts = contactsPart(page);
  return {
    contacts,
    forms: formsPart(page),
    contactPage: contactPagePart(completion, contacts),
    emailMx: deriveCompletionContact(completion).emailMx,
  };
}
