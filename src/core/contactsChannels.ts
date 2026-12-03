/** Ported from src/lib/contactsChannels.ts of the website: the channel kinds and the per page derivations the contacts section reads (the breakdown fetchers of the pages are left out). */
import type { PublicScanCompletion, PublicScanPage } from "./dashboardApi.js";

export const MESSAGING_CHANNEL_KINDS = ["whatsapp", "telegram", "messenger", "viber", "signal", "wechat", "line", "skype"] as const;

export const SOCIAL_CHANNEL_KINDS = ["instagram", "facebook", "tiktok", "linkedin", "youtube", "x", "threads", "pinterest", "snapchat", "bluesky", "vimeo"] as const;

export const REVIEW_CHANNEL_KINDS = ["tripadvisor", "google_business", "thefork", "yelp", "booking", "airbnb"] as const;

export const KNOWN_CHANNEL_KINDS = [...MESSAGING_CHANNEL_KINDS, ...SOCIAL_CHANNEL_KINDS, ...REVIEW_CHANNEL_KINDS] as const;

export type KnownChannelKind = (typeof KNOWN_CHANNEL_KINDS)[number];

/** A fixed kind, or any string a newer dashboard adds: render unknown kinds with a generic label. */
export type ChannelKind = KnownChannelKind | (string & {});

export type ChannelGroup = "messaging" | "social" | "reviews";

export type ContactKind = "phone" | "email" | ChannelKind;

export type ContactGroup = "contact" | ChannelGroup;

export type PhoneCategory = "mobile" | "landline" | "toll_free" | "premium" | "foreign" | "invalid";

export type EmailCategory = "own_domain" | "free_mailbox" | "pec" | "other_domain";

export type ContactSource = "text" | "tel_link" | "mailto" | "link" | "cf_obfuscated" | "jsonld" | (string & {});

/** One thing a page shows to be reached. A phone or an email never carries its value; a channel carries its link and handle (audits from 3 December 2026 on). */
export type PageContact = {
  kind: ContactKind;
  group: ContactGroup;
  /** A phone's or email's category; `null` for channels. */
  category: PhoneCategory | EmailCategory | (string & {}) | null;
  sources: ContactSource[];
  /** Shown in that render (on screen or in a collapsed menu). `null`: that render failed, or JSON-LD only. */
  desktopVisible: boolean | null;
  mobileVisible: boolean | null;
  mobileAboveFold: boolean | null;
  /** A channel's link as the page shows it, normalized. Absent on phones, emails and audits from before 3 December 2026. */
  url?: string;
  /** The channel's account or number when the link gives one; `null` for a post, a video or a map link. */
  handle?: string | null;
};

/** One field of a form: never a value. Absent on audits from before 3 December 2026. */
export type PageFormField = { type: string; name: string | null; label: string | null; required: boolean };

export type FormPurpose = "contact" | "newsletter" | "search" | "login" | "checkout" | "other";

/** One form of a page, looked at and never submitted. */
export type PageForm = {
  purpose: FormPurpose | (string & {});
  /** `custom` when none is recognised; `cf7`, `elementor`, `wpforms`, ... */
  provider: string | null;
  actionUrl: string | null;
  method: string | null;
  isAjax: boolean | null;
  inIframe: boolean | null;
  thirdPartyAction: boolean | null;
  mailtoAction: boolean | null;
  httpsAction: boolean | null;
  captcha: boolean | null;
  hasConsent: boolean | null;
  fieldCount: number | null;
  /** The form's fields (at most 40), absent on audits from before 3 December 2026. */
  fields?: PageFormField[];
  unlabeledInputs: number | null;
  wrongInputTypes: number | null;
  missingAutocomplete: number | null;
  desktopVisible: boolean | null;
  mobileVisible: boolean | null;
  /** The answer to one GET of where the form sends; `null` when not probed. */
  endpointStatus: number | null;
};

/** `absent`: result from before 2026-10-21. `unmeasured`: the page was not measured. */
export type MeasureState = "absent" | "unmeasured";

export type RenderIssue = { kind: ContactKind; issue: "desktop_only" | "mobile_only" };

export type PageContactsView =
  | { state: MeasureState }
  | {
      state: "measured";
      /** A phone (not `invalid`) shown by the page itself, not only declared in JSON-LD. */
      hasPhone: boolean;
      hasEmail: boolean;
      /** Counted channels by group. */
      channels: Record<ChannelGroup, PageContact[]>;
      /** Contacts one render shows and the other does not. A `null` side is never an issue. */
      renderIssues: RenderIssue[];
      /** A counted phone exists and none is above the fold on mobile. */
      phoneNotAboveFoldOnMobile: boolean;
      /** Phones whose `tel:` link is not a number. */
      invalidPhones: number;
    };

const jsonLdOnly = (c: PageContact) => c.sources.length === 1 && c.sources[0] === "jsonld";

/** A contact the page really shows: not an invalid phone, not declared in JSON-LD alone. */
export const isCountedContact = (c: PageContact) => c.category !== "invalid" && !jsonLdOnly(c);

export function renderIssueOf(visibility: { desktopVisible: boolean | null; mobileVisible: boolean | null }): "desktop_only" | "mobile_only" | null {
  if (visibility.desktopVisible === true && visibility.mobileVisible === false) return "desktop_only";
  if (visibility.desktopVisible === false && visibility.mobileVisible === true) return "mobile_only";
  return null;
}

export function derivePageContacts(page: Pick<PublicScanPage, "contacts">): PageContactsView {
  const list = page.contacts;
  if (list === undefined) return { state: "absent" };
  if (list === null) return { state: "unmeasured" };
  const counted = list.filter(isCountedContact);
  const phones = counted.filter((c) => c.kind === "phone");
  const channels: Record<ChannelGroup, PageContact[]> = { messaging: [], social: [], reviews: [] };
  for (const c of counted) if (c.group === "messaging" || c.group === "social" || c.group === "reviews") channels[c.group].push(c);
  const renderIssues: RenderIssue[] = [];
  for (const c of counted) {
    const issue = renderIssueOf(c);
    if (issue) renderIssues.push({ kind: c.kind, issue });
  }
  return {
    state: "measured",
    hasPhone: phones.length > 0,
    hasEmail: counted.some((c) => c.kind === "email"),
    channels,
    renderIssues,
    phoneNotAboveFoldOnMobile: phones.some((c) => c.mobileAboveFold === false) && !phones.some((c) => c.mobileAboveFold === true),
    invalidPhones: list.filter((c) => c.kind === "phone" && c.category === "invalid").length,
  };
}

/** The categories of the counted phones or emails of a page, in page order, without repeats. Empty when not measured. */
export function contactCategories(page: Pick<PublicScanPage, "contacts">, kind: "phone" | "email"): string[] {
  const out: string[] = [];
  for (const c of page.contacts ?? []) {
    if (c.kind !== kind || !isCountedContact(c) || !c.category) continue;
    if (!out.includes(c.category)) out.push(c.category);
  }
  return out;
}

/** Contact Form 7 is probed on its REST route (anything but 200 fails); other providers are broken only on 404 or 410; `null` is not probed. */
export function formEndpointBroken(form: Pick<PageForm, "provider" | "endpointStatus">): boolean {
  const status = form.endpointStatus;
  if (status === null || status === undefined) return false;
  if (form.provider === "cf7") return status !== 200;
  return status === 404 || status === 410;
}

export type PageFormsView =
  | { state: MeasureState }
  | {
      state: "measured";
      forms: PageForm[];
      contactForms: PageForm[];
      hasContactForm: boolean;
      /** Contact forms whose endpoint is broken (see `formEndpointBroken`). */
      brokenContactForms: PageForm[];
      /** Forms one render shows and the other does not. */
      renderIssues: { purpose: string; issue: "desktop_only" | "mobile_only" }[];
    };

export function derivePageForms(page: Pick<PublicScanPage, "forms">): PageFormsView {
  const forms = page.forms;
  if (forms === undefined) return { state: "absent" };
  if (forms === null) return { state: "unmeasured" };
  const contactForms = forms.filter((f) => f.purpose === "contact");
  const renderIssues: { purpose: string; issue: "desktop_only" | "mobile_only" }[] = [];
  for (const f of forms) {
    const issue = renderIssueOf(f);
    if (issue) renderIssues.push({ purpose: f.purpose, issue });
  }
  return {
    state: "measured",
    forms,
    contactForms,
    hasContactForm: contactForms.length > 0,
    brokenContactForms: contactForms.filter(formEndpointBroken),
    renderIssues,
  };
}

export type CompletionContactView = {
  contactPageUrl: string | null;
  /** `true`: the contact page was the audited page; `false`: linked, not audited; `null`: none linked or unknown. */
  contactPageChecked: boolean | null;
  /** `null` when absent (old result) or when no email domain was looked up. */
  emailMx: { checked: number; withoutMx: number } | null;
};

export function deriveCompletionContact(
  completion: Pick<PublicScanCompletion, "contactPageUrl" | "contactPageChecked" | "emailMx"> | null | undefined,
): CompletionContactView {
  return {
    contactPageUrl: completion?.contactPageUrl ?? null,
    contactPageChecked: completion?.contactPageChecked ?? null,
    emailMx: completion?.emailMx ?? null,
  };
}
