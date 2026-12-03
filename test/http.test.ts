import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The HTTP server (`src/http.ts`) booted on an ephemeral port and called over
 * a real socket: `/healthz`, the JSON 404, the 1 MB limit, the 401 with its
 * challenge, the methods of the route, and a `tools/list` call (the credential
 * checked by the slim fake backend) that must list the tools, version and
 * descriptions the website's definitions have (test/fixtures/website-definitions.json,
 * written from the website's own `MCP_TOOLS`).
 */

vi.mock("../src/core/backend.js", async (importOriginal) => (await import("./helpers/fakeBackend.js")).mockBackendModule(await importOriginal()));
const { fake } = await import("./helpers/fakeBackend.js");
const { createHttpServer, listen, MAX_BODY_BYTES } = await import("../src/http.js");
const { createContentClient } = await import("../src/content/client.js");
const { setContentClient } = await import("../src/content/index.js");

type WebsiteDefinitions = {
  name: string;
  version: string;
  title: string;
  tools: { name: string; title: string; description: string; annotations: Record<string, boolean>; inputSchema: { required?: string[]; properties: Record<string, unknown> } }[];
  prompts: { name: string; title: string; description: string }[];
  resources: { uri: string; name: string; title: string; description: string }[];
};
const website = JSON.parse(readFileSync(new URL("./fixtures/website-definitions.json", import.meta.url), "utf8")) as WebsiteDefinitions;
const packageVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

let server: Server;
let base: string;

beforeAll(async () => {
  server = createHttpServer();
  await listen(server, 0, "127.0.0.1");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => fake.reset());

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const rpc = (method: string, params: object = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", id, method, params });

describe("/healthz", () => {
  it("answers ok and the version of package.json", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ ok: true, version: packageVersion });
  });

  it("answers HEAD with no body, and nothing else but GET and HEAD", async () => {
    const head = await fetch(`${base}/healthz`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await fetch(`${base}/healthz`, { method: "POST" })).status).toBe(404);
  });
});

describe("icons", () => {
  const ICONS = [
    ["/favicon.ico", "image/x-icon"],
    ["/favicon.svg", "image/svg+xml"],
    ["/apple-touch-icon.png", "image/png"],
    ["/icon.png", "image/png"],
  ] as const;

  it.each(ICONS)("serves %s as %s on GET and HEAD", async (path, type) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(type);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBeGreaterThan(0);
    expect(Number(res.headers.get("content-length"))).toBe(body.length);
    if (type === "image/svg+xml") expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'");

    const head = await fetch(`${base}${path}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe(type);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves a 512 by 512 icon.png and a 180 by 180 apple touch icon", async () => {
    const sharp = (await import("sharp")).default;
    for (const [path, size] of [["/icon.png", 512], ["/apple-touch-icon.png", 180]] as const) {
      const meta = await sharp(Buffer.from(await (await fetch(`${base}${path}`)).arrayBuffer())).metadata();
      expect([meta.width, meta.height]).toEqual([size, size]);
    }
  });

  it("is a JSON 404 for other paths and for other methods", async () => {
    expect((await fetch(`${base}/favicon.gif`)).status).toBe(404);
    expect((await fetch(`${base}/favicon.ico`, { method: "POST" })).status).toBe(404);
  });
});

describe("everything else", () => {
  it.each(["/mcp/extra", "/extra", "/api/mcp-content/v1/site.json", "/.well-known/", "/.well-known/mcp/other.json", "/healthz/", "/robots.txt"])("is a JSON 404 at %s", async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ error: "not_found" });
  });
});

describe("the old /mcp path", () => {
  it.each(["/mcp", "/mcp/"])("is a JSON 404 naming the root endpoint at %s", async (path) => {
    for (const method of ["GET", "POST"]) {
      const res = await fetch(`${base}${path}`, { method, headers: MCP_HEADERS, body: method === "POST" ? rpc("tools/list") : undefined });
      expect(res.status).toBe(404);
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toMatchObject({ ok: false, endpoint: "https://mcp.crowl.ai" });
    }
  });
});

describe("the request body limit", () => {
  it("is 1 MB", () => {
    expect(MAX_BODY_BYTES).toBe(1024 * 1024);
  });

  it("refuses a body declared over the limit with a 413 (for a caller with a credential)", async () => {
    const { key } = fake.seedKey();
    const res = await fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": key }, body: "x".repeat(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: "payload_too_large" });
  });

  it("checks the credential before the body: a call with none is a 401 even when its body is over the limit, and its body is never read", async () => {
    const res = await fetch(`${base}/`, { method: "POST", headers: MCP_HEADERS, body: "x".repeat(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(401);
    expect(fake.calls).toEqual([]);
  });

  it("answers a bad credential without reading the body, and a refusal is asked about once for a burst", async () => {
    const headers = { ...MCP_HEADERS, "X-API-Key": "nfw_mcp_made-up-for-the-burst" };
    for (let i = 0; i < 5; i++) expect((await fetch(`${base}/`, { method: "POST", headers, body: "x".repeat(MAX_BODY_BYTES + 1) })).status).toBe(401);
    expect(fake.calls.filter((call) => call.path === "/website/v1/mcp-auth/introspect")).toHaveLength(1);
  });

  it("refuses a streamed body that grows past the limit, though no length was declared", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(120);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > MAX_BODY_BYTES + chunk.length) return controller.close();
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    const { key } = fake.seedKey();
    const res = await fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": key }, body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
  });

  it("accepts a body just under it (and answers it as any other call: 401 without a credential)", async () => {
    const res = await fetch(`${base}/`, { method: "POST", headers: MCP_HEADERS, body: "x".repeat(MAX_BODY_BYTES - 1) });
    expect(res.status).toBe(401);
  });
});

describe("the endpoint without a credential", () => {
  it("is a 401 whose WWW-Authenticate points to the protected resource metadata", async () => {
    const res = await fetch(`${base}/`, { method: "POST", headers: MCP_HEADERS, body: rpc("tools/list") });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.crowl.ai/.well-known/oauth-protected-resource", scope="mcp"',
    );
    expect(await res.json()).toMatchObject({ error: "unauthorized" });
    expect(fake.calls).toEqual([]);
  });

  it("is a 401 with invalid_token for a key the backend does not know, and the key is never echoed", async () => {
    const res = await fetch(`${base}/?key=nfw_mcp_made-up`, { method: "POST", headers: MCP_HEADERS, body: rpc("tools/list") });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(JSON.stringify(await res.json())).not.toContain("nfw_mcp_made-up");
  });

  it("is a 503, with no challenge, when the backend cannot answer", async () => {
    fake.mode = "down";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": "nfw_mcp_whatever" }, body: rpc("tools/list") });
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("retry-after")).toBe("5");
    // The server prints nothing in normal operation.
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("the methods of the endpoint", () => {
  it("answers a plain GET with the note on what the endpoint is, and HEAD the same without a body", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      name: website.title,
      serverCard: "https://mcp.crowl.ai/.well-known/mcp/server-card.json",
      skill: "https://www.nfw.run/skills/crowl.md",
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const head = await fetch(`${base}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("answers OPTIONS with 204 and the allowed methods, and any other method with an empty 405", async () => {
    const options = await fetch(`${base}/`, { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(options.headers.get("allow")).toBe("DELETE, GET, HEAD, OPTIONS, POST");
    const put = await fetch(`${base}/`, { method: "PUT", body: "{}" });
    expect(put.status).toBe(405);
    expect(await put.text()).toBe("");
  });

  it("hands DELETE with a key to the transport, which in stateless mode has no session to end and says 200; without a key it is a 401", async () => {
    const { key } = fake.seedKey();
    expect((await fetch(`${base}/`, { method: "DELETE", headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);
    expect((await fetch(`${base}/`, { method: "DELETE" })).status).toBe(401);
  });
});

describe("an event stream is not offered", () => {
  it.each(["GET", "HEAD"])("answers %s asking for text/event-stream with a 405 and Allow: POST, credential or not", async (method) => {
    const res = await fetch(`${base}/`, { method, headers: { Accept: "text/event-stream" } });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(fake.calls).toEqual([]);
  });
});

describe("Cache-Control: no-store", () => {
  it("is on every answer of the endpoint and /healthz, whatever the handler said", async () => {
    const { key } = fake.seedKey();
    const answers = await Promise.all([
      fetch(`${base}/healthz`),
      fetch(`${base}/healthz`, { method: "HEAD" }),
      fetch(`${base}/`),
      fetch(`${base}/`, { method: "HEAD" }),
      fetch(`${base}/`, { method: "OPTIONS" }),
      fetch(`${base}/`, { method: "PUT", body: "{}" }),
      fetch(`${base}/`, { method: "GET", headers: { Accept: "text/event-stream" } }),
      fetch(`${base}/`, { method: "POST", headers: MCP_HEADERS, body: rpc("tools/list") }),
      fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": key }, body: rpc("tools/list") }),
      fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": key }, body: rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }) }),
      fetch(`${base}/`, { method: "DELETE", headers: { "X-API-Key": key } }),
      fetch(`${base}/elsewhere`),
    ]);
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 204, 405, 405, 401, 200, 200, 200, 404]);
    for (const res of answers) expect(res.headers.get("cache-control"), `${res.url} ${res.status}`).toBe("no-store");
  });
});

describe("the server's limits", () => {
  it("bounds how long a request may take to arrive and how many connections are open", () => {
    expect(server.requestTimeout).toBe(140_000);
    expect(server.headersTimeout).toBe(20_000);
    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
    expect(server.keepAliveTimeout).toBeGreaterThan(60_000);
    expect(server.maxConnections).toBe(1024);
  });
});

describe("a tools/list call with a key", () => {
  const call = async (method: string, params: object = {}) => {
    const { key } = fake.seedKey();
    const res = await fetch(`${base}/`, { method: "POST", headers: { ...MCP_HEADERS, "X-API-Key": key }, body: rpc(method, params) });
    expect(res.status).toBe(200);
    return res.json();
  };

  it("initializes with the server's name and the version of package.json, which is the website's", async () => {
    const body = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(body.result.serverInfo).toMatchObject({ name: website.name, title: website.title, version: website.version });
    expect(body.result.serverInfo.version).toBe(packageVersion);
    expect(body.result.instructions).toMatch(/own clients' sites/);
    expect(body.result.instructions).toMatch(/We do not sell data/);
    expect(body.result.instructions).toContain("never infer consent");
  });

  it("lists the tools of the website's definitions: names, titles, descriptions, annotations and inputs", async () => {
    const body = await call("tools/list");
    const listed = body.result.tools as { name: string; title: string; description: string; annotations: Record<string, boolean>; inputSchema: { required?: string[]; properties: Record<string, unknown> } }[];
    expect(listed.map((tool) => tool.name)).toEqual(website.tools.map((tool) => tool.name));
    for (const expected of website.tools) {
      const tool = listed.find((entry) => entry.name === expected.name)!;
      expect(tool.title, expected.name).toBe(expected.title);
      expect(tool.description, expected.name).toBe(expected.description);
      expect(tool.annotations, expected.name).toEqual(expected.annotations);
      expect(Object.keys(tool.inputSchema.properties).sort(), expected.name).toEqual(Object.keys(expected.inputSchema.properties).sort());
      expect(tool.inputSchema.required ?? [], expected.name).toEqual(expected.inputSchema.required ?? []);
    }
  });

  it("lists the prompts and the methodology resources of the website's definitions", async () => {
    const prompts = (await call("prompts/list")).result.prompts as { name: string; title: string; description: string }[];
    expect(prompts.map((p) => [p.name, p.title, p.description])).toEqual(website.prompts.map((p) => [p.name, p.title, p.description]));
    const resources = (await call("resources/list")).result.resources as { uri: string; name: string; title: string; description: string }[];
    expect(resources.map((r) => [r.uri, r.name, r.title, r.description])).toEqual(website.resources.map((r) => [r.uri, r.name, r.title, r.description]));
  });

  it("reads a methodology resource as the website's own markdown", async () => {
    const expected = (JSON.parse(readFileSync(new URL("./fixtures/website-definitions.json", import.meta.url), "utf8")) as { resourceTexts: Record<string, { en: string }> }).resourceTexts;
    const body = await call("resources/read", { uri: "nfw://methodology/limits" });
    expect(body.result.contents[0].text).toBe(expected["nfw://methodology/limits"].en);
  });

  it("answers a tool whose content cannot be had with the unavailable answer, never with invented content", async () => {
    setContentClient(
      createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("down", { status: 503 })) as typeof fetch }),
    );
    const body = await call("tools/call", { name: "get_prices", arguments: {} });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("published content") });
  });
});
