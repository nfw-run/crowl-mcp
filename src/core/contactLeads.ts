import { backend, BackendUnavailable } from "./backend.js";
import { escapeHtml, sendTelegramMessage } from "./telegram.js";
import { warn } from "./diagnostics.js";

/**
 * Ported from src/lib/contactLeads.ts of the website: how a contact request
 * becomes a lead (validation, clamping, the insert through the backend and the
 * anonymous Telegram ping). The website's contact form action and its
 * `consentSentence` are left out: the sentence is the `contact` content document's.
 */

export const LEAD_MAX = { name: 120, email: 254, service: 120, priority: 40, message: 4000 };

/** Where a lead came in: the site's form, or an AI assistant through the MCP endpoint. */
export type LeadSource = "form" | "mcp";

export type LeadFields = {
  name: unknown;
  email: unknown;
  service?: unknown;
  priority?: unknown;
  message: unknown;
};

export type CleanLead = { name: string; email: string; service: string; priority: string; message: string };

export type LeadError = "missing_fields" | "invalid_email" | "db_error";

export function clamp(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max).trim() : "";
}

function nowRome(): string {
  return new Intl.DateTimeFormat("it-IT", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "Europe/Rome",
  }).format(new Date());
}

/** Clamps every field to its limit (the `contact` document's, `LEAD_MAX` by default) and checks the required ones and the email. */
export function cleanLead(
  fields: LeadFields,
  limits: typeof LEAD_MAX = LEAD_MAX,
): { ok: true; lead: CleanLead } | { ok: false; error: LeadError } {
  const lead: CleanLead = {
    name: clamp(fields.name, limits.name),
    email: clamp(fields.email, limits.email),
    service: clamp(fields.service, limits.service),
    priority: clamp(fields.priority, limits.priority),
    message: clamp(fields.message, limits.message),
  };
  if (!lead.name || !lead.email || !lead.message) return { ok: false, error: "missing_fields" };
  // An address cut to the limit is another address, and the reply would go nowhere: refused, never clamped.
  if (typeof fields.email === "string" && fields.email.trim().length > limits.email) return { ok: false, error: "invalid_email" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) return { ok: false, error: "invalid_email" };
  return { ok: true, lead };
}

/** Why a lead was not stored: the hourly cap of the MCP door (429), or the backend could not store it. */
export type InsertResult =
  | { ok: true }
  | { ok: false; rateLimited: false }
  | { ok: false; rateLimited: true; scope: "email" | "overall"; retryAfterSeconds: number };

/**
 * Stores the lead through the backend (`POST /website/v1/contact-leads`), the
 * only thing that writes `contact_submissions`. Both doors have the person's
 * consent by the time they get here (the form's checkbox, the tool's
 * `consentText`), so it is always sent, and the backend records when. For an
 * `mcp` lead the backend also enforces the hourly caps (one per email, 20 in
 * all) in the same transaction as the insert; a 429 comes back as
 * `rateLimited` with the seconds to wait.
 */
export async function insertLead(lead: CleanLead, source: LeadSource): Promise<InsertResult> {
  try {
    const response = await backend("POST", "/website/v1/contact-leads", {
      body: { ...lead, source, consent: true },
    });
    if (response.ok) return { ok: true };
    if (response.status === 429) {
      return {
        ok: false,
        rateLimited: true,
        scope: response.body.error?.startsWith("a request from this email") ? "email" : "overall",
        retryAfterSeconds: Math.max(1, response.retryAfterSeconds ?? 3600),
      };
    }
    warn("quote_store_failed", { status: response.status });
    return { ok: false, rateLimited: false };
  } catch (err) {
    warn("quote_store_failed", {}, err instanceof BackendUnavailable ? err.message : err);
    return { ok: false, rateLimited: false };
  }
}

/**
 * The ping's wording per door. Each one names its source on a line of its own,
 * so the channel shows at a glance where a lead came from.
 */
const PING: Record<LeadSource, string> = {
  form:
    `📨 <b>Form di contatto inviato</b>\n` +
    `Un utente ha compilato e inviato il modulo di contatto.\n` +
    `📍 Fonte: modulo di contatto del sito (form)`,
  mcp:
    `🤖 <b>Richiesta di contatto da un assistente AI</b>\n` +
    `Un assistente AI ha inviato una richiesta di contatto per conto di un utente, dopo il suo consenso alla privacy policy.\n` +
    `📍 Fonte: server MCP (strumento request_quote)`,
};

/**
 * Best-effort anonymous notification: never carries personal data, and a
 * failure must not undo the stored lead. Returns whether Telegram accepted the
 * message, so callers and tests can tell a delivered ping from a lost one; a
 * lost one is also logged.
 */
export async function pingLead(source: LeadSource): Promise<boolean> {
  try {
    const id = await sendTelegramMessage(`${PING[source]}\n🕒 ${escapeHtml(nowRome())}`);
    if (id === null) warn("telegram_failed", {}, `${source} lead notification not accepted (the lead was stored)`);
    return id !== null;
  } catch (err) {
    warn("telegram_failed", {}, err);
    return false;
  }
}
