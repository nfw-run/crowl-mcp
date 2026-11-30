/**
 * Ported from src/lib/mcp/keysUrl.ts of the website. The website builds the
 * address with its route table; here the public addresses are written out,
 * because a 401, and a refusal of the audit service, must be answerable when the website's content cannot be had:
 * they are the ones the OAuth clients have cached (ChatGPT keeps the metadata),
 * so they never change. The `site` document carries the same values, and
 * `addressDrift` (below) says when it does not, which the server logs at startup.
 */

/** The mailbox the refusals point to when a site was refused by mistake. */
export const AUDITS_EMAIL = "audits@nfw.run";

/** The website's public origin: its pages (keys, support, pricing) stay there. */
export const SITE_URL = "https://www.nfw.run";

/**
 * This server's own public origin (`PUBLIC_ORIGIN`, no trailing slash): nginx on the VPS serves it straight to this
 * process, with no rewrite in front. The protected resource, the metadata and the server card are all addresses on it.
 */
export const DEFAULT_PUBLIC_ORIGIN = "https://mcp.crowl.ai";
export const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN?.trim() || DEFAULT_PUBLIC_ORIGIN).replace(/\/+$/, "");

/** The endpoint is the host root: the canonical server URI is the origin, with no path and no trailing slash. */
export const MCP_PATH = "";

/** The authorization server: the backend's account service, on its own host. */
export const DEFAULT_OAUTH_ISSUER = "https://auth.nfw.run/account";
export const OAUTH_ISSUER = (process.env.NFW_OAUTH_ISSUER?.trim() || DEFAULT_OAUTH_ISSUER).replace(/\/+$/, "");

/**
 * Where an API key is made: the keys section of the account (since 26 November
 * 2026; `/api-keys` only shows an old anonymous key). A key made before that day
 * keeps working until it is revoked or goes a year unused.
 */
export const MCP_KEYS_URL = `${SITE_URL}/account#keys`;

/** The protected resource, exactly this string: this server's origin and no trailing slash. Tokens are bound to it. */
export const MCP_RESOURCE = `${PUBLIC_ORIGIN}${MCP_PATH}`;

/** Where a 401 points a client (`WWW-Authenticate: Bearer resource_metadata`), served by this server (`discovery.ts`). */
export const MCP_RESOURCE_METADATA_URL = `${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource`;

/** This server's card, and the website's agent skill (Crowl): both linked by the plain GET note. */
export const MCP_SERVER_CARD_URL = `${PUBLIC_ORIGIN}/.well-known/mcp/server-card.json`;
export const SKILL_URL = `${SITE_URL}/skills/crowl.md`;

/**
 * A sentence naming each address the `site` document gives differently from the ones written out here, or `null` when they agree.
 * The resource, its metadata and the card are this server's own now (`PUBLIC_ORIGIN`), so the website's document is not compared on them.
 */
export function addressDrift(site: { site: { auditsEmail: string }; mcp: { keysUrl: string; skillUrl: string } }): string | null {
  const pairs: [string, string, string][] = [
    ["auditsEmail", site.site.auditsEmail, AUDITS_EMAIL],
    ["keysUrl", site.mcp.keysUrl, MCP_KEYS_URL],
    ["skillUrl", site.mcp.skillUrl, SKILL_URL],
  ];
  const differing = pairs.filter(([, published, written]) => published !== written).map(([name]) => name);
  return differing.length ? `the site document's ${differing.join(", ")} differ from the addresses written in keysUrl.ts` : null;
}
