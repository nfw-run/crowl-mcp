import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The OAuth discovery documents and the server card (`src/mcp/discovery.ts`), over a real socket: the protected resource
 * metadata at both paths with the exact body and headers, the JSON 404 on every path the authorization server owns, the
 * preflight, the server card built from this repository's definitions, and `PUBLIC_ORIGIN` read from the environment.
 */

vi.mock("../src/core/backend.js", async (importOriginal) => (await import("./helpers/fakeBackend.js")).mockBackendModule(await importOriginal()));
const { createHttpServer, listen } = await import("../src/http.js");
const { MCP_TOOL_NAMES, MCP_SERVER_VERSION } = await import("../src/mcp/definitions.js");

let server: Server;
let base: string;
beforeAll(async () => {
  server = createHttpServer();
  await listen(server, 0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const METADATA = {
  resource: "https://mcp.crowl.ai",
  authorization_servers: ["https://auth.nfw.run/account"],
  scopes_supported: ["mcp"],
  bearer_methods_supported: ["header"],
  resource_name: "Crowl",
  resource_documentation: "https://www.nfw.run/account#keys",
};

describe("the protected resource metadata", () => {
  it.each(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/"])("is served at %s, public and cacheable", async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await res.json()).toEqual(METADATA);
  });

  it("answers HEAD without a body, and the preflight with a 204", async () => {
    const head = await fetch(`${base}/.well-known/oauth-protected-resource`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const options = await fetch(`${base}/.well-known/oauth-protected-resource`, { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");
    expect((await fetch(`${base}/.well-known/oauth-protected-resource`, { method: "POST" })).status).toBe(405);
  });

  it.each(["/.well-known/oauth-protected-resource/other", "/.well-known/oauth-protected-resource/mcp"])("is a JSON 404 for a resource this server does not have (%s)", async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found" });
  });
});

describe("the paths of the authorization server", () => {
  it.each([
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/mcp",
    "/.well-known/openid-configuration",
    "/.well-known/openid-configuration/mcp",
    "/mcp/.well-known/openid-configuration",
    "/register",
  ])("is a JSON 404 that names the metadata, the issuer and the keys page at %s", async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = await res.json();
    expect(body.error).toBe("not_found");
    expect(body.error_description).toContain("https://mcp.crowl.ai/.well-known/oauth-protected-resource");
    expect(body.error_description).toContain("https://auth.nfw.run/account");
    expect(body.error_description).toContain("https://www.nfw.run/account#keys");
  });

  it("answers a POST to /register the same, without reading its body", async () => {
    const res = await fetch(`${base}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "x" }) });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found" });
  });
});

describe("the server card", () => {
  it("is built from this server's definitions, with this server's address", async () => {
    const res = await fetch(`${base}/.well-known/mcp/server-card.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const card = await res.json();
    expect(card.version).toBe(MCP_SERVER_VERSION);
    expect(card.remotes).toEqual([{ type: "streamable-http", url: "https://mcp.crowl.ai" }]);
    expect(card.transport).toEqual({ type: "streamable-http", endpoint: "https://mcp.crowl.ai" });
    expect(card.authentication.schemes[0]).toMatchObject({
      type: "oauth2",
      authorizationServer: "https://auth.nfw.run/account",
      resourceMetadata: "https://mcp.crowl.ai/.well-known/oauth-protected-resource",
    });
    expect(card.tools.map((tool: { name: string }) => tool.name)).toEqual(MCP_TOOL_NAMES);
  });
});

describe("PUBLIC_ORIGIN", () => {
  it("moves the resource, the metadata and the card, and loses a trailing slash", async () => {
    vi.stubEnv("PUBLIC_ORIGIN", "https://mcp.example.test/");
    vi.resetModules();
    const urls = await import("../src/mcp/keysUrl.js");
    expect(urls.PUBLIC_ORIGIN).toBe("https://mcp.example.test");
    expect(urls.MCP_RESOURCE).toBe("https://mcp.example.test");
    expect(urls.MCP_RESOURCE_METADATA_URL).toBe("https://mcp.example.test/.well-known/oauth-protected-resource");
    const { protectedResourceMetadata } = await import("../src/mcp/discovery.js");
    expect(protectedResourceMetadata().resource).toBe("https://mcp.example.test");
    const { mcpServerCard } = await import("../src/mcp/serverCard.js");
    expect(mcpServerCard().remotes).toEqual([{ type: "streamable-http", url: "https://mcp.example.test" }]);
    const { authenticate } = await import("../src/mcp/route.js");
    const refused = await authenticate(new Request("https://mcp.example.test/", { method: "POST" }));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).headers.get("www-authenticate")).toContain('resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"');
    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

describe("the OpenAI apps challenge", () => {
  const url = () => `${base}/.well-known/openai-apps-challenge`;

  it("is a JSON 404 while OPENAI_APPS_CHALLENGE is unset", async () => {
    vi.stubEnv("OPENAI_APPS_CHALLENGE", "");
    const res = await fetch(url());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "not_found" });
    vi.unstubAllEnvs();
  });

  it("serves the value as plain text, and only for GET and HEAD", async () => {
    vi.stubEnv("OPENAI_APPS_CHALLENGE", "  challenge-value-123 ");
    const res = await fetch(url());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("challenge-value-123");
    expect((await fetch(url(), { method: "HEAD" })).status).toBe(200);
    expect((await fetch(url(), { method: "POST" })).status).toBe(405);
    vi.unstubAllEnvs();
  });
});
