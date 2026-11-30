// Replaces the website's hand made `mcp_tool_call` event (src/lib/mcp/analytics.ts): the server is now
// instrumented with PostHog's MCP analytics SDK, `@posthog/mcp`, and this file is what it is allowed to send.
import { instrument } from "@posthog/mcp";
import { PostHog } from "posthog-node";
import { debug, useAnalyticsClient } from "../core/diagnostics.js";
import { METHODOLOGY_RESOURCES } from "./methodologyMarkdown.js";

/**
 * MCP analytics, with PostHog's SDK (`instrument`, called on the McpServer of
 * every request, see `server.ts`). Anonymous
 * events only, to measure performance and feature use. No session, no person, no
 * caller input of any kind.
 *
 * What may leave this process is decided in `beforeSend` (`sanitizeEvent`), and
 * everything it does not know is refused:
 *
 * - only the events in `ALLOWED_PROPERTIES` are sent, each with only the property
 *   names listed for it; a field a future SDK version adds is dropped silently
 *   (and a test pins every captured event to the list);
 * - no session id of any kind (`$session_id`, `$mcp_session_source`, `$window_id`),
 *   and one constant `distinct_id` for every event, never per session, key, user or client;
 * - never a tool's arguments or its answer, an intent, a conversation id, a model
 *   name, a raw header (the user agent) or the audited site: `$mcp_input_keys`
 *   carries argument names only;
 * - no person (`process_person_profile: false`, no `identify`) and no IP address
 *   (`$ip: null`, GeoIP off);
 * - no token, key or email address in any string, and no error message at all: an
 *   exception keeps its type and its stack frames, and its message is replaced
 *   (`sanitizeException`), because a message can echo what the caller typed.
 *
 * Our own `outcome` and `status` are read from the call's answer in `beforeSend`.
 * A throw in `beforeSend` drops the event, never sends it. The SDK also mints an
 * `Mcp-Session-Id` at `initialize`; `route.ts` strips it from the response.
 */

let client: PostHog | null | undefined;

/**
 * The one PostHog client of the process, dedicated to the MCP analytics and to the
 * server's warnings (`core/diagnostics.ts`), or `null` when there is none: no token or
 * host, or local work (`NODE_ENV=development`). Created on first use. GeoIP is off: the
 * server reads no IP address and PostHog must not look one up from ours.
 */
export function analyticsClient(): PostHog | null {
  if (client !== undefined) return client;
  if (process.env.NODE_ENV === "development") return (client = null);
  const token = process.env.POSTHOG_PROJECT_TOKEN;
  const host = process.env.POSTHOG_HOST;
  client = token && host?.startsWith("http") ? new PostHog(token, { host, disableGeoip: true, flushAt: 20, flushInterval: 10_000 }) : null;
  client?.on("error", (err) => debug("posthog:", err instanceof Error ? err.message : err));
  return client;
}

useAnalyticsClient(analyticsClient);

/** Sends what is queued, then stops the client. Called once on SIGTERM and SIGINT; never throws. */
export async function shutdownAnalytics(): Promise<void> {
  try {
    await client?.shutdown(5_000);
  } catch {
    // Nothing is left to report to.
  }
}

/** What a call came to: a small fixed vocabulary, never free text. */
export const OUTCOMES = ["ok", "stored", "consent_required", "rate_limited", "refused", "invalid_input", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * What a call came to, from its answer alone: `ok` (`stored` for a quote
 * request), `consent_required`, `rate_limited`, `refused` for any other
 * refusal. (`error` and `invalid_input` are for a call with no answer: see `outcomeOfEvent`.)
 */
export function outcomeOf(tool: string, answer: { ok: boolean; status?: unknown; consentRequired?: unknown }): Outcome {
  if (answer.ok) return tool === "request_quote" ? "stored" : "ok";
  if (answer.consentRequired === true) return "consent_required";
  if (answer.status === 429) return "rate_limited";
  return "refused";
}

/** Where a token, a key or an email address may sit in a string. */
const SECRETS = [/nfw_(?:mcp|at)_[A-Za-z0-9_\-.]*/g, /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g, /\bBearer\s+[A-Za-z0-9._~+/\-]+=*/gi];
const MAX_STRING = 300;

/** A string with every token, key and email address replaced, and cut to a short length. */
export function scrub(value: string): string {
  let out = value;
  for (const pattern of SECRETS) out = out.replace(pattern, "[redacted]");
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}...` : out;
}

function scrubDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrub(value);
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubDeep(item, depth + 1)]));
}

/** The one `distinct_id` of every event: no session, key, user or client can be told apart by it. */
export const DISTINCT_ID = "mcp-server";

/** Properties on every event: the software that answered, and the privacy flags. */
const COMMON = ["$mcp_server_name", "$mcp_server_version", "$ip", "$geoip_disable", "$process_person_profile"];

/**
 * The events that may be sent and, for each, the only property names it may carry. An event not
 * listed is dropped; a property not listed is deleted. Prompts, unknown tool names and feedback
 * are not listed: the first two carry a caller supplied name.
 */
export const ALLOWED_PROPERTIES: Record<string, readonly string[]> = {
  $mcp_tool_call: [...COMMON, "$mcp_tool_name", "$mcp_duration_ms", "$mcp_is_error", "$mcp_error_type", "$mcp_input_keys", "outcome", "status"],
  $mcp_initialize: [...COMMON, "$mcp_client_name", "$mcp_client_version", "$mcp_protocol_version", "$mcp_duration_ms"],
  $mcp_tools_list: [...COMMON, "$mcp_listed_tool_names", "$mcp_duration_ms", "$mcp_is_error"],
  $mcp_resources_list: [...COMMON, "$mcp_duration_ms", "$mcp_is_error"],
  $mcp_resource_read: [...COMMON, "$mcp_resource_name", "$mcp_duration_ms", "$mcp_is_error"],
  $exception: [...COMMON, "$exception_list", "$exception_level", "$mcp_tool_name"],
};

/** Anything that names a session, a window or a conversation, deleted before the allow list is applied. */
const SESSION_LIKE = /session|window_id|conversation/i;

type Capture = { event: string; distinct_id?: string; properties: Record<string, unknown>; options?: Record<string, unknown> };

/** The structured answer inside `$mcp_response`, when the SDK kept it. */
function answerOf(response: unknown): { ok: boolean; status?: unknown; consentRequired?: unknown } | null {
  const answer = (response as { structuredContent?: unknown } | null | undefined)?.structuredContent;
  return answer && typeof answer === "object" && typeof (answer as { ok?: unknown }).ok === "boolean" ? (answer as { ok: boolean; status?: unknown; consentRequired?: unknown }) : null;
}

/** A refusal our tools return as an error result: its `$exception` is not a fault, it is the answer, and its text is the whole answer. */
const REFUSAL = /^\s*\{[\s\S]{0,80}?"ok":\s*false/;

function isRefusalException(properties: Record<string, unknown>): boolean {
  const list = properties.$exception_list;
  if (!Array.isArray(list)) return false;
  return list.every((entry) => typeof (entry as { value?: unknown })?.value === "string" && REFUSAL.test((entry as { value: string }).value));
}

/** What the SDK reads as a caller's bad input (`@posthog/mcp`'s own test for it): an invalid params error, or a flattened input validation message. */
const VALIDATION = /^(MCP error -32602: |Input validation error|Invalid arguments for tool)/;

/** An exception that is a call with arguments the schema refused: counted as `invalid_input` on the tool call, not reported as a fault. */
function isValidationException(properties: Record<string, unknown>): boolean {
  const list = properties.$exception_list;
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.every((entry) => typeof (entry as { value?: unknown })?.value === "string" && VALIDATION.test((entry as { value: string }).value));
}

export const REMOVED_MESSAGE = "[message removed]";
const MAX_ERROR_TYPE = 100;
/**
 * The only fields of a stack frame that may leave: where the code is, never what it held (`context_line`,
 * `pre_context`, `post_context`, `vars`) and never where the app sits on the disk (`abs_path` is dropped).
 */
const FRAME_FIELDS = ["filename", "module", "function", "lineno", "colno", "in_app", "platform"];

/**
 * A frame's file as a path inside the app: `node_modules/<package>/...` or `src/...` (the build's `dist/`
 * is read as `src/`, which is where its code lives), and never an absolute path or a directory of the machine.
 */
export function relativeFilename(filename: unknown): string | undefined {
  if (typeof filename !== "string" || filename === "") return undefined;
  const path = filename.replace(/^file:\/\//, "").replace(/\\/g, "/");
  const modules = path.lastIndexOf("/node_modules/");
  if (modules >= 0) return path.slice(modules + 1);
  if (path.startsWith("node_modules/")) return path;
  const inApp = /(?:^|\/)(?:src|dist)\/(.+)$/.exec(path);
  if (inApp) return `src/${inApp[1]}`;
  // Node's own modules ("node:internal/...") name no directory of ours.
  if (path.startsWith("node:")) return path;
  // Anything else is cut to its last segment: the file, not the folders around it.
  return path.slice(path.lastIndexOf("/") + 1) || undefined;
}

function sanitizeFrame(frame: unknown): Record<string, unknown> {
  const source = frame && typeof frame === "object" ? (frame as Record<string, unknown>) : {};
  const kept = Object.fromEntries(FRAME_FIELDS.filter((name) => name in source).map((name) => [name, source[name]]));
  if ("filename" in kept) {
    const filename = relativeFilename(kept.filename);
    if (filename === undefined) delete kept.filename;
    else kept.filename = filename;
  }
  return kept;
}

/** What a client may call itself: letters, digits and a few separators, short. Anything else is `other`. */
const CLIENT_LABEL = /^[\w .\-/()+]{1,60}$/;

/** Each entry of `$exception_list` keeps its type, mechanism and frames; the message becomes a fixed string. */
function sanitizeException(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((raw) => {
    const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const out: Record<string, unknown> = { value: REMOVED_MESSAGE };
    for (const name of ["type", "module", "mechanism"]) if (name in entry) out[name] = entry[name];
    const trace = entry.stacktrace as { type?: unknown; frames?: unknown } | undefined;
    if (trace && typeof trace === "object") {
      out.stacktrace = { ...(trace.type !== undefined ? { type: trace.type } : {}), frames: Array.isArray(trace.frames) ? trace.frames.map(sanitizeFrame) : [] };
    }
    return out;
  });
}

/**
 * The SDK's `beforeSend`: the event to send, or `null` to drop it. Exported so
 * the tests can feed it what the SDK builds.
 */
export function sanitizeEvent(event: Capture): Capture | null {
  const allowed = ALLOWED_PROPERTIES[event.event];
  if (!allowed) return null;
  const properties = { ...event.properties };

  if (event.event === "$exception" && isRefusalException(properties)) return null;
  // A call with a bad argument is an answer too: it is counted as `invalid_input` on its tool call, not as an exception.
  if (event.event === "$exception" && isValidationException(properties)) return null;

  // A client's name and version are text the client chose: kept only when they look like a name.
  for (const name of ["$mcp_client_name", "$mcp_client_version"]) {
    if (name in properties) properties[name] = typeof properties[name] === "string" && CLIENT_LABEL.test(properties[name]) ? properties[name] : "other";
  }

  if (event.event === "$mcp_resource_read") {
    // Only our own methodology addresses: a read of anything else carries what the caller typed.
    const uri = properties.$mcp_resource_name;
    if (typeof uri !== "string" || !METHODOLOGY_RESOURCES.some((resource) => resource.uri === uri)) return null;
  }

  if (event.event === "$mcp_tool_call") {
    const tool = String(properties.$mcp_tool_name ?? "");
    const answer = answerOf(properties.$mcp_response);
    let outcome: Outcome;
    if (answer) outcome = outcomeOf(tool, answer);
    else if (properties.$mcp_is_error === true) outcome = properties.$mcp_error_type === "validation" ? "invalid_input" : "error";
    else outcome = outcomeOf(tool, { ok: true });
    properties.outcome = outcome;
    if (typeof answer?.status === "number") properties.status = answer.status;
  }

  if (event.event === "$exception") properties.$exception_list = sanitizeException(properties.$exception_list);
  if (typeof properties.$mcp_error_type === "string") properties.$mcp_error_type = properties.$mcp_error_type.slice(0, MAX_ERROR_TYPE);

  for (const name of Object.keys(properties)) if (SESSION_LIKE.test(name)) delete properties[name];
  // GeoIP is off on the client; the address is nulled as well, as the old event did.
  properties.$ip = null;
  properties.$geoip_disable = true;
  properties.$process_person_profile = false;
  const kept = Object.fromEntries(Object.entries(properties).filter(([name]) => allowed.includes(name)));
  const cleaned = scrubDeep(kept) as Record<string, unknown>;

  // Every event has the same identity and no `$set`: the options carry the only flag the SDK reads.
  return { event: event.event, distinct_id: DISTINCT_ID, properties: cleaned, options: { process_person_profile: false } };
}

/**
 * Instruments the MCP server of one request, or does nothing when there is no
 * PostHog client (no token, or local work). The three options that would add
 * an argument to every tool (`context`, `captureModel`, `enableConversationId`)
 * are off: the tool list stays the website's own.
 */
export function instrumentServer(server: unknown): void {
  const posthog = analyticsClient();
  if (!posthog) return;
  try {
    instrument(server, posthog, {
      context: false,
      captureModel: false,
      enableConversationId: false,
      enableExceptionAutocapture: true,
      beforeSend: (event) => {
        try {
          return sanitizeEvent(event as Capture) as never;
        } catch (err) {
          // Fail closed: an event that cannot be cleaned is not sent.
          debug("analytics: event dropped:", err instanceof Error ? err.message : err);
          return null;
        }
      },
      logger: (message) => debug("analytics:", message),
    });
  } catch (err) {
    // Analytics never break a call.
    debug("analytics could not start:", err instanceof Error ? err.message : err);
  }
}
