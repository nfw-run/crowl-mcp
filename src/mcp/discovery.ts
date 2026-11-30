// Ported from src/lib/mcp/oauthDiscovery.ts and the routes under src/app/.well-known, src/app/mcp/.well-known and src/app/register of the website.
import { MCP_KEYS_URL, MCP_RESOURCE, MCP_RESOURCE_METADATA_URL, OAUTH_ISSUER } from "./keysUrl.js";
import { mcpServerCard } from "./serverCard.js";

/**
 * What this server says to an MCP client that asks how to sign in to the endpoint (the host root).
 * The authorization server is
 * the backend, on its own host: the issuer, the metadata (RFC 8414), the
 * authorize, token, register and revoke endpoints are served at `auth.nfw.run`
 * and never copied here (a copy would carry the wrong issuer, and ChatGPT
 * compares it byte for byte). This server serves only the protected resource
 * metadata (RFC 9728), which points to it, its server card, and a JSON 404 on
 * every other discovery path a client probes, so that a client gets a document
 * it can parse instead of nothing.
 */

/** The protected resource metadata document. */
export function protectedResourceMetadata() {
  return {
    resource: MCP_RESOURCE,
    authorization_servers: [OAUTH_ISSUER],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
    resource_name: "Crowl",
    resource_documentation: MCP_KEYS_URL,
  };
}

/** Metadata is public: any client origin may read it, and it changes only with a deploy. */
const METADATA_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Cache-Control": "public, max-age=3600",
};

/** A discovery path this server does not serve: the authorization server's documents live on its own host, and `/register` is its endpoint, not ours. */
export function notHere(): Response {
  return Response.json(
    {
      error: "not_found",
      error_description: `This host is not the authorization server. Sign in with OAuth: the protected resource metadata is ${MCP_RESOURCE_METADATA_URL} and names the authorization server (${OAUTH_ISSUER}). Or send an API key in the X-API-Key header (or Authorization: Bearer, or ?key= on the address). Keys are made in your account: ${MCP_KEYS_URL}`,
    },
    { status: 404, headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" } },
  );
}

const PRM = "/.well-known/oauth-protected-resource";
const OPENAI_CHALLENGE = "/.well-known/openai-apps-challenge";
const SERVER_CARD = "/.well-known/mcp/server-card.json";

/** `/.well-known/<name>` with or without a path suffix (any suffix: the website's `[[...path]]` routes; only none or a bare slash is answered here). */
const under = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`);

/**
 * The answer for a discovery path, or `null` when the path is none of them (the
 * caller then answers the endpoint, `/healthz` or its own 404). These answers keep
 * their own `Cache-Control`.
 */
export function discoveryResponse(method: string, pathname: string): Response | null {
  if (under(pathname, PRM)) {
    if (method === "OPTIONS") return new Response(null, { status: 204, headers: METADATA_HEADERS });
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD, OPTIONS" } });
    const suffix = pathname.slice(PRM.length);
    return suffix === "" || suffix === "/" ? Response.json(protectedResourceMetadata(), { headers: METADATA_HEADERS }) : notHere();
  }
  if (pathname === OPENAI_CHALLENGE) {
    // OpenAI's domain verification for apps: the value it gives, served as plain text. Unset means not served.
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    const value = process.env.OPENAI_APPS_CHALLENGE?.trim();
    if (!value) return Response.json({ error: "not_found", error_description: "No OpenAI apps challenge is configured." }, { status: 404 });
    return new Response(value, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (pathname === SERVER_CARD) {
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    return Response.json(mcpServerCard(), { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600" } });
  }
  if (
    under(pathname, "/.well-known/oauth-authorization-server") ||
    under(pathname, "/.well-known/openid-configuration") ||
    pathname === "/mcp/.well-known/openid-configuration" ||
    pathname === "/register"
  ) {
    return notHere();
  }
  return null;
}
