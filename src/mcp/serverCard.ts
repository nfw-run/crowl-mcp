// Ported from src/lib/mcp/serverCard.ts of the website. What differs: the endpoint is this server's own origin, and the
// website address and logo are written out (this repository holds no route table).
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_DATA_POLICY,
  MCP_SERVER_DESCRIPTION,
  MCP_SERVER_NAME,
  MCP_SERVER_TITLE,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
  MCP_TOOL_NAMES,
  toolAnnotations,
  toolInputSchema,
} from "./definitions.js";
import { METHODOLOGY_RESOURCES } from "./methodologyMarkdown.js";
import { MCP_PROMPTS, MCP_PROMPT_NAMES } from "./prompts.js";
import { MCP_KEYS_URL, MCP_RESOURCE, MCP_RESOURCE_METADATA_URL, OAUTH_ISSUER, SITE_URL } from "./keysUrl.js";

/**
 * Our MCP server card, served at `/.well-known/mcp/server-card.json` and built
 * from the tool definitions so it always lists what the endpoint serves.
 *
 * Server cards are still a proposal (SEP-2127 as of September 2026, after
 * SEP-1649), and the two drafts disagree on the shape, so the card carries
 * both: the fields aligned with the registry's `server.json` (`name`,
 * `title`, `description`, `version`, `websiteUrl`, `remotes`,
 * `supportedProtocolVersions`, `icons`), and the earlier ones checkers still
 * read (`serverInfo`, `transport`, `capabilities`, `tools`).
 */
export function mcpServerCard() {
  const endpoint = MCP_RESOURCE;
  return {
    name: MCP_SERVER_NAME,
    title: MCP_SERVER_TITLE,
    description: MCP_SERVER_DESCRIPTION,
    version: MCP_SERVER_VERSION,
    websiteUrl: `${SITE_URL}/crowl-ai`,
    remotes: [{ type: "streamable-http", url: endpoint }],
    supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    icons: [{ src: `${SITE_URL}/images/crowl-icon.png`, mimeType: "image/png" }],
    serverInfo: { name: MCP_SERVER_NAME, title: MCP_SERVER_TITLE, version: MCP_SERVER_VERSION },
    protocolVersion: LATEST_PROTOCOL_VERSION,
    transport: { type: "streamable-http", endpoint },
    // Every call needs a credential: an OAuth sign in first (the authorization server is the backend, found through the
    // protected resource metadata), a free API key second, made at `keysUrl`.
    authentication: {
      required: true,
      schemes: [
        {
          type: "oauth2",
          authorizationServer: OAUTH_ISSUER,
          resourceMetadata: MCP_RESOURCE_METADATA_URL,
          scopes: ["mcp"],
        },
        {
          type: "apiKey",
          header: "X-API-Key",
          alternativeHeader: "Authorization: Bearer",
          queryParameter: "key",
          keysUrl: MCP_KEYS_URL,
        },
      ],
    },
    // What we do with the data the server handles; the same sentence the tools answer with.
    dataPolicy: { en: MCP_DATA_POLICY.en, it: MCP_DATA_POLICY.it, sold: false, storage: "European Union" },
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
    prompts: MCP_PROMPT_NAMES.map((name) => ({
      name,
      title: MCP_PROMPTS[name].title,
      description: MCP_PROMPTS[name].description,
      arguments: Object.keys(MCP_PROMPTS[name].args),
    })),
    // The methodology as markdown (`methodologyMarkdown.ts`), the same text `get_methodology` answers with.
    resources: METHODOLOGY_RESOURCES.map(({ uri, name, title, description }) => ({
      uri,
      name,
      title,
      description,
      mimeType: "text/markdown",
    })),
    tools: MCP_TOOL_NAMES.map((name) => ({
      name,
      title: MCP_TOOLS[name].title,
      description: MCP_TOOLS[name].description,
      inputSchema: toolInputSchema(name),
      annotations: toolAnnotations(name),
    })),
  };
}
