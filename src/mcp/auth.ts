import { createHash } from "node:crypto";
// Ported from src/lib/mcp/auth.ts of the website; only the import paths changed.
import { backend } from "../core/backend.js";
import { KEY_PREFIX } from "./apiKeys.js";
import { MCP_RESOURCE } from "./keysUrl.js";

/**
 * Who is calling `/mcp` (`http.ts`): an OAuth access token
 * (`nfw_at_...`, issued by the backend's authorization server, whose address the
 * website's protected resource metadata names) or an API key (`nfw_mcp_...`, made in the account, `/account#keys`). Both
 * are checked by one question to the backend, its introspection
 * (`POST /website/v1/mcp-auth/introspect`), which says whether the bearer is good, who it is and what to put
 * in `X-NFW-Client-IP` for the audit service (`relayAs`). The site stores
 * nothing and reads no IP address.
 *
 * An answer of `active: true` is remembered for a minute, by the hash of the
 * bearer, so a busy assistant is not a round trip per call and a revocation
 * still takes effect within a minute. A refusal is remembered for 5 seconds
 * only (so a flood of one bad token is one question to the backend, while a key
 * that was just made works at once), and concurrent questions about the same
 * bearer are one call (single flight). Both caches are bounded. A backend
 * that cannot answer is not a refusal: it throws `CredentialsUnavailable`, which
 * the HTTP handler turns into a 503, because a 401 makes a client throw away a good
 * token; that is never remembered.
 */

/** The prefix of an OAuth access token. A refresh token (`nfw_rt_`) is never a bearer. */
export const TOKEN_PREFIX = "nfw_at_";

/** The `reason` of an access token sent in `X-API-Key` or `?key=`. */
export const TOKEN_NEEDS_BEARER = "bearer_required";

/** How long an active answer is trusted without asking again (the backend allows 60 seconds at most). */
const CACHE_MS = 60_000;

/** How long the backend has to answer an introspection: a caller waiting at the door, so far less than the default 30 seconds. A timeout is a 503. */
const INTROSPECT_TIMEOUT_MS = 5_000;
/** How long a refusal is remembered: short, so a key just made is not refused for long. */
const REFUSAL_CACHE_MS = 5_000;
/** Most answers of each kind kept at once. */
const MAX_CACHED = 500;
const MAX_LENGTH = 200;
/** What the backend puts in `relayAs`: nothing else is ever forwarded to the audit service as an identity. */
const RELAY_AS = /^(?:key|user):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type McpCaller = {
  /** Exactly the value of `X-NFW-Client-IP` for the audit service: `key:<uuid>` or `user:<uuid>`. */
  relayAs: string;
  /** Who it is: `user:<uuid>` or `key:<uuid>`. */
  subject: string;
  kind: "oauth" | "apiKey";
};

export type Revoked = { from: "user" | "admin"; at: string | null; revokeNotes: string | null };

export type Introspection =
  | { active: true; caller: McpCaller }
  | { active: false; reason: string; revoked: Revoked | null };

/** The backend could not say: no answer, an error status, or an answer that is not the contract's. */
export class CredentialsUnavailable extends Error {}

/** Where the bearer came from: an access token is accepted from a header only. */
export type CredentialSource = "x-api-key" | "authorization" | "query";

/**
 * What a request presents: `X-API-Key: <value>`, else `Authorization: Bearer
 * <value>`, else `?key=<value>` (for clients that only take an address); null
 * when none. `X-API-Key` exists for connectors that reserve `Authorization` for
 * their own OAuth sign in.
 */
export function presentedCredential(request: Request): { value: string; source: CredentialSource } | null {
  const header = request.headers.get("x-api-key")?.trim();
  if (header) return { value: header, source: "x-api-key" };
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  if (bearer) return { value: bearer, source: "authorization" };
  const param = new URL(request.url).searchParams.get("key")?.trim();
  return param ? { value: param, source: "query" } : null;
}

const recognised = new Map<string, { caller: McpCaller; until: number }>();
const refused = new Map<string, { answer: Introspection; until: number }>();
const asking = new Map<string, Promise<Introspection>>();

/** Forgets every remembered answer (for the tests: a server instance keeps them a minute). */
export function clearCredentialCache(): void {
  recognised.clear();
  refused.clear();
  asking.clear();
}

/** Remembers an answer, keeping the map under its bound (the oldest go first). */
function remember<V>(map: Map<string, V>, id: string, value: V): void {
  map.delete(id);
  map.set(id, value);
  for (const oldest of map.keys()) {
    if (map.size <= MAX_CACHED) break;
    map.delete(oldest);
  }
}

function inactive(reason: string, revoked: Revoked | null = null): Introspection {
  return { active: false, reason, revoked };
}

type Answer = {
  active?: unknown;
  kind?: unknown;
  subject?: unknown;
  relayAs?: unknown;
  reason?: unknown;
  /** The resource an access token was issued for, when the backend says (it does not yet: it refuses a token of another resource itself, `wrong_resource`). */
  resource?: unknown;
  revoked?: { from?: unknown; at?: unknown; revokeNotes?: unknown } | null;
};

/**
 * Asks the backend about a bearer. Text that is not shaped like a key or a token,
 * and an access token anywhere but `Authorization: Bearer`, are refused without a
 * call and never remembered.
 */
export async function introspect(value: string, source: CredentialSource = "authorization"): Promise<Introspection> {
  if (value.length > MAX_LENGTH) return inactive("unknown");
  const isKey = value.startsWith(KEY_PREFIX);
  if (!isKey && !value.startsWith(TOKEN_PREFIX)) return inactive("unknown");
  // The MCP specification puts an access token in `Authorization: Bearer` only: never the query string, never `X-API-Key`.
  if (source !== "authorization" && !isKey) return inactive(TOKEN_NEEDS_BEARER);

  const id = createHash("sha256").update(value).digest("hex");
  const now = Date.now();
  const hit = recognised.get(id);
  if (hit && hit.until > now) return { active: true, caller: hit.caller };
  recognised.delete(id);
  const no = refused.get(id);
  if (no && no.until > now) return no.answer;
  refused.delete(id);

  // One question to the backend per bearer at a time: callers that arrive meanwhile share its answer.
  let pending = asking.get(id);
  if (!pending) {
    pending = ask(value, id).finally(() => asking.delete(id));
    asking.set(id, pending);
  }
  return pending;
}

/** The backend's answer about one bearer, remembered as above. */
async function ask(value: string, id: string): Promise<Introspection> {
  const now = Date.now();
  const response = await backend<Answer>("POST", "/website/v1/mcp-auth/introspect", { body: { token: value }, timeoutMs: INTROSPECT_TIMEOUT_MS });
  // The backend's own 401 or 503 (token missing or wrong, not configured) is ours to fix: never the caller's refusal.
  if (!response.ok) throw new CredentialsUnavailable(`introspection answered ${response.status}`);
  const answer = response.body;
  if (typeof answer.active !== "boolean") throw new CredentialsUnavailable("introspection answered without `active`");

  if (!answer.active) {
    const revoked = answer.revoked;
    const from = revoked?.from === "admin" ? "admin" : revoked?.from === "user" ? "user" : null;
    const no = inactive(
      typeof answer.reason === "string" ? answer.reason : "unknown",
      revoked && from
        ? {
            from,
            at: typeof revoked.at === "string" ? revoked.at : null,
            revokeNotes: from === "admin" && typeof revoked.revokeNotes === "string" ? revoked.revokeNotes : null,
          }
        : null,
    );
    remember(refused, id, { answer: no, until: now + REFUSAL_CACHE_MS });
    return no;
  }

  // A token is bound to this server's resource: one issued for another (the website's old address, say) is refused like an invalid one.
  // An API key has no resource, and an answer that names none leaves the check to the backend.
  if (answer.kind === "oauth" && typeof answer.resource === "string" && answer.resource.replace(/\/$/, "") !== MCP_RESOURCE) {
    const no = inactive("wrong_resource");
    remember(refused, id, { answer: no, until: now + REFUSAL_CACHE_MS });
    return no;
  }

  const { relayAs, subject, kind } = answer;
  if (typeof relayAs !== "string" || !RELAY_AS.test(relayAs)) {
    throw new CredentialsUnavailable("introspection answered with a relayAs that is not key:<id> or user:<id>");
  }
  if (typeof subject !== "string" || (kind !== "oauth" && kind !== "apiKey")) {
    throw new CredentialsUnavailable("introspection answered without subject or kind");
  }
  const caller: McpCaller = { relayAs, subject, kind };
  remember(recognised, id, { caller, until: now + CACHE_MS });
  return { active: true, caller };
}
