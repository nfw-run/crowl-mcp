// Ported from src/app/mcp/route.ts of the website. What differs: the Next route
// exports (`dynamic`, `maxDuration`, `POST`, `DELETE`, `GET`) are one `mcpHandler`
// that `http.ts` calls with a web standard `Request`, and the public addresses
// come from `keysUrl.ts` instead of the website's route table.
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "./server.js";
import { warn } from "../core/diagnostics.js";
import { MCP_SERVER_DESCRIPTION, MCP_SERVER_TITLE } from "./definitions.js";
import { TOKEN_NEEDS_BEARER, introspect, presentedCredential, type Introspection, type McpCaller } from "./auth.js";
import { DEADLINE_MS, raceAbort } from "../core/requestContext.js";
import { MCP_KEYS_URL, MCP_RESOURCE_METADATA_URL, MCP_SERVER_CARD_URL, SKILL_URL } from "./keysUrl.js";

/**
 * The endpoint (the host root): our MCP server, Crowl, the free website audit, as tools an AI assistant can
 * call (`definitions.ts`). Streamable HTTP, stateless: no session id (never sent either, see `withoutSessionHeader`), a new
 * server and transport per request, JSON answers rather than a stream. It is a
 * public resource, listed in the website's ARD manifest and its server card
 * (`/.well-known/mcp/server-card.json`).
 *
 * GET asking for the server to client stream answers 405 `Allow: POST` (no
 * standalone stream is offered, as the specification allows), and DELETE (ending
 * a session) is answered by the transport itself, which in stateless mode has no
 * session to end. A plain GET, a person or a crawler opening the link
 * in `llms.txt`, gets a short JSON note on what this endpoint is instead.
 *
 * Every answer carries `Cache-Control: no-store` (`http.ts` sets it on all of them):
 * nginx honours the origin's caching headers.
 */

/**
 * Every call to the server needs a credential: an OAuth access token
 * (`Authorization: Bearer nfw_at_...`, from the sign in the backend offers, see
 * the website's protected resource metadata) or an API key (`X-API-Key: <key>`,
 * `Authorization: Bearer <key>`, or `?key=` for clients that only take an
 * address), made in the account (`/account#keys`). Both are checked by the backend's
 * introspection (`auth.ts`); the answer says who is asking, and that is
 * what the audit service limits. No IP address is read.
 *
 * No credential is a 401 with a `Bearer` challenge that points to the protected
 * resource metadata, which is how an OAuth client finds the sign in. A bad or
 * revoked one is a 401 with `error="invalid_token"` and, when the admin revoked
 * it, the notes. A backend that cannot answer is a 503, never a 401: a 401 makes
 * a client throw away a good token.
 */
export async function authenticate(request: Request): Promise<McpCaller | Response> {
  const keysUrl = MCP_KEYS_URL;
  const presented = presentedCredential(request);
  if (!presented) {
    return Response.json(
      {
        error: "unauthorized",
        error_description: `This server needs a sign in or an API key, free of charge. Sign in with OAuth (the protected resource metadata is ${MCP_RESOURCE_METADATA_URL}), or make an API key in your account (sign in, then the keys section: ${keysUrl}) and send it as "X-API-Key: <key>" or "Authorization: Bearer <key>", or add ?key=<key> to the server address.`,
      },
      { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}", scope="mcp"` } },
    );
  }
  let result: Introspection;
  try {
    // The wait ends if the caller leaves; the question itself is shared with other callers of the same bearer and goes on.
    result = await raceAbort(introspect(presented.value, presented.source), request.signal);
  } catch (err) {
    warn("credential_check_failed", {}, err instanceof Error ? err.message : err);
    return Response.json(
      { error: "Sign in and API keys cannot be checked right now. Try again shortly." },
      { status: 503, headers: { "Retry-After": "5" } },
    );
  }
  if (result.active) return result.caller;
  const { reason, revoked } = result;
  return Response.json(
    {
      error: "invalid_token",
      error_description:
        reason === TOKEN_NEEDS_BEARER
        ? "An OAuth access token must be sent as \"Authorization: Bearer <token>\", never in X-API-Key or in the address. Only an API key may go there."
        : revoked
        ? `This credential was revoked${revoked.from === "admin" ? " by NFW Web Studio" : " by its owner"}. Sign in again, or make a new API key in your account: ${keysUrl}.`
        : `This credential is not valid, or has expired (an API key unused for a year is deleted). Sign in again, or make a new API key in your account: ${keysUrl}. Keys made before 26 November 2026 still work until they are revoked or unused for a year.`,
      reason,
      ...(revoked
        ? {
            revoked: {
              from: revoked.from,
              ...(revoked.at ? { at: revoked.at } : {}),
              ...(revoked.from === "admin" && revoked.revokeNotes ? { revokeNotes: revoked.revokeNotes } : {}),
            },
          }
        : {}),
    },
    {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${MCP_RESOURCE_METADATA_URL}"` },
    },
  );
}

export { DEADLINE_MS };

/** What a request that outlived its deadline is answered with, as JSON-RPC: one error per request that carried an id. */
function deadlineAnswer(ids: unknown[] | null): Response {
  const error = (id: unknown) => ({
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code: ErrorCode.RequestTimeout, message: "The request took too long and was stopped before it finished. Try again, or ask for less at a time." },
  });
  const body = ids === null ? error(null) : ids.length === 1 ? error(ids[0]) : ids.map(error);
  // With no id to answer (a notification, a body that is not JSON-RPC) there is no JSON-RPC answer to give: a gateway timeout.
  return Response.json(body, { status: ids === null ? 504 : 200 });
}

/** The ids of the requests in a JSON-RPC body (a batch has several); `null` when it has none to answer. */
function requestIds(body: unknown): unknown[] | null {
  const items = Array.isArray(body) ? body : [body];
  const ids = items.filter((item) => item && typeof item === "object" && "id" in item && "method" in item).map((item) => (item as { id: unknown }).id);
  return ids.length > 0 ? ids : null;
}

/**
 * The server keeps no session, so no response carries `Mcp-Session-Id`. The analytics SDK mints one
 * at `initialize` and attaches it to the answer (it cannot be switched off with an option), so every
 * answer of the transport goes through here. A request that sends the header is answered as before:
 * the stateless transport ignores it.
 */
export function withoutSessionHeader(response: Response): Response {
  if (!response.headers.has("mcp-session-id")) return response;
  const headers = new Headers(response.headers);
  headers.delete("mcp-session-id");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export type HandleOptions = {
  /** Who is calling, when `http.ts` already checked the credential (before reading the body). */
  caller?: McpCaller;
  /** When the request arrived (epoch milliseconds): the deadline counts from it. */
  arrivedAt?: number;
};

async function handle(request: Request, { caller, arrivedAt = Date.now() }: HandleOptions = {}): Promise<Response> {
  const deadline = arrivedAt + DEADLINE_MS;
  const auth = caller ?? (await authenticate(request));
  if (auth instanceof Response) return auth;

  // One signal for everything this request starts: the caller leaving or the deadline stops it all.
  const cancel = new AbortController();
  const onAbort = () => cancel.abort(request.signal.reason);
  if (request.signal.aborted) onAbort();
  else request.signal.addEventListener("abort", onAbort, { once: true });

  // The ids to answer, if the deadline fires: read from a copy of the body, which the transport reads itself.
  const ids = request.method === "POST" ? requestIds(await request.clone().json().catch(() => null)) : null;

  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => {
      cancel.abort(new DOMException("The request ran past its deadline.", "TimeoutError"));
      resolve("deadline");
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
  });

  const work = (async () => {
    const server = createMcpServer({ relayAs: auth.relayAs, subject: auth.subject, kind: auth.kind, deadline, signal: cancel.signal });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return withoutSessionHeader(await transport.handleRequest(request));
    } finally {
      // The answer is complete (JSON mode), so the server can go. A failure to close is of no interest to the caller.
      server.close().catch(() => {});
    }
  })();

  try {
    const outcome = await Promise.race([work, expired]);
    if (outcome === "deadline") {
      // What the work still does is cancelled; its result, or its failure, is no one's.
      work.catch(() => {});
      return deadlineAnswer(ids);
    }
    return outcome;
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener("abort", onAbort);
  }
}

/** The plain GET: a short JSON note on what this endpoint is, for a person or a crawler that opens the address. */
function note(): Response {
  return Response.json(
    {
      name: MCP_SERVER_TITLE,
      description: MCP_SERVER_DESCRIPTION,
      protocol: "Model Context Protocol, Streamable HTTP: send JSON-RPC requests with POST to this address.",
      serverCard: MCP_SERVER_CARD_URL,
      skill: SKILL_URL,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** What the website's route answered to `OPTIONS` (Next implements it from the exported methods): 204 and the sorted `Allow`. */
const ALLOW = "DELETE, GET, HEAD, OPTIONS, POST";

/** Whether a method is answered by the transport, so a credential is needed before anything is read. */
export const needsCredential = (method: string): boolean => method === "POST" || method === "DELETE";

/** No standalone event stream is offered: the answer to a GET that asks for one. */
const noStream = (): Response => new Response(null, { status: 405, headers: { Allow: "POST" } });

/**
 * The route's methods, as the website's route behaved: POST and DELETE go to the
 * transport, GET asking for the event stream is a 405 (`Allow: POST`) and any other GET is
 * the note, HEAD is GET, OPTIONS is a 204 with `Allow`, every other method is an
 * empty 405.
 */
export async function mcpHandler(request: Request, options: HandleOptions = {}): Promise<Response> {
  switch (request.method) {
    case "POST":
    case "DELETE":
      return handle(request, options);
    case "GET":
    case "HEAD":
      return (request.headers.get("accept") ?? "").includes("text/event-stream") ? noStream() : note();
    case "OPTIONS":
      return new Response(null, { status: 204, headers: { Allow: ALLOW } });
    default:
      return new Response(null, { status: 405 });
  }
}
