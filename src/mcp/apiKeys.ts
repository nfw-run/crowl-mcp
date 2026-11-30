/**
 * Ported from src/lib/mcp/apiKeys.ts of the website: only the prefix of an API
 * key. Keys are made in the account (the keys section of https://www.nfw.run/account)
 * and checked by the backend's introspection (`auth.ts`); this server stores
 * and creates none.
 */

export const KEY_PREFIX = "nfw_mcp_";
