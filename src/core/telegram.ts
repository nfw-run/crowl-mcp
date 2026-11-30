import { warn } from "./diagnostics.js";
import { boundedSignal } from "./requestContext.js";

/** Ported from src/lib/telegram.ts of the website: `sendTelegramMessage` and `escapeHtml` (the delete helper of the website's build checks is left out). */
/**
 * Helper for sending notifications to a Telegram channel via the Bot API. It
 * reads its secrets from the environment.
 *
 * Required environment variables:
 *   TELEGRAM_BOT_TOKEN  : token from @BotFather (e.g. "123456:ABC-DEF...")
 *   TELEGRAM_CHANNEL_ID : target channel id (e.g. "-1001234567890") or "@handle"
 */

const API_BASE = "https://api.telegram.org";

/** The longest the ping may take: it is an extra, never worth holding an answer for (and never past the request's deadline). */
const TIMEOUT_MS = 5_000;

/** Escape the characters Telegram requires when using parse_mode "HTML". */
export function escapeHtml(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The Bot API base, exported so tests can assert what was actually called. */
export const TELEGRAM_API_BASE = API_BASE;

/**
 * Send a message to the configured channel.
 *
 * Returns the new message's id, or `null` if the API rejected the send.
 * Throws only if the bot is misconfigured (missing env vars).
 *
 * The id rather than a bare `true`, because it is the only handle on a message
 * once it is posted.
 */
export async function sendTelegramMessage(html: string): Promise<number | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHANNEL_ID;

  if (!token || !chatId) {
    throw new Error("Telegram is not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID.");
  }

  const res = await fetch(`${API_BASE}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: boundedSignal(TIMEOUT_MS),
    body: JSON.stringify({
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    warn("telegram_failed", { status: res.status }, detail);
    return null;
  }

  // A 200 from the Bot API still carries `ok: false` for some failures, so the
  // status alone is not proof the message landed.
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    result?: { message_id?: number };
  } | null;

  if (!body?.ok || typeof body.result?.message_id !== "number") {
    warn("telegram_failed", {}, body);
    return null;
  }
  return body.result.message_id;
}
