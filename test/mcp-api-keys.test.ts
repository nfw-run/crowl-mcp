import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ported from the "/mcp with an API key" part of tests/mcp-api-keys.test.ts of
 * the website. The rest of that suite is about making, listing and revoking keys
 * (the website's `/api-keys` page and the old anonymous keys), which this server
 * does not do: it only checks a key with the backend's introspection. Pinned
 * here: a call with a key reaches the audit service as `key:<id>`, a call with
 * none or a wrong one is a 401 that says where to make one, and no IP address is
 * read or sent anywhere. The bearer check itself is in `mcp-auth.test.ts`.
 */

vi.mock("../src/core/backend.js", async (importOriginal) => (await import("./helpers/fakeBackend.js")).mockBackendModule(await importOriginal()));
const { fake } = await import("./helpers/fakeBackend.js");

const posthog = vi.hoisted(() => ({ capture: vi.fn(async (...event: [Record<string, unknown>]) => void event) }));
vi.mock("posthog-node", async (original) => (await import("./helpers/posthog.js")).fakePostHog(posthog.capture, await original()));

const { mcpHandler } = await import("../src/mcp/route.js");
const { KEY_PREFIX } = await import("../src/mcp/apiKeys.js");

const DAY = 86_400_000;
const CALLER_IP = "203.0.113.7";

/** A key as the account makes one. */
async function makeKey() {
  const { keyId, key } = fake.seedKey();
  return { keyId, key };
}

beforeEach(() => fake.reset());

describe("/mcp with an API key", () => {
  const rpc = (init: { headers?: Record<string, string>; query?: string; tool?: string; args?: Record<string, unknown> } = {}) =>
    new Request(`https://mcp.crowl.ai/${init.query ?? ""}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-forwarded-for": CALLER_IP,
        ...init.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: init.tool ?? "start_audit", arguments: init.args ?? { url: "example.com" } },
      }),
    });

  /** Stubs the audit service, recording the calls. */
  function dashboard() {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return Response.json({ ok: true, created: true, requestId: "req-1", website: "https://example.com", status: "queued", pollAfterMs: 5000 });
      }),
    );
    return calls;
  }
  const sentAs = (call: { init?: RequestInit }) => new Headers(call.init?.headers).get("X-NFW-Client-IP");
  /** The audit requests among the calls: the tool also reads the opt out list and the like. */
  const audits = <T extends { url: string }>(calls: T[]) => calls.filter((call) => call.url.endsWith("/public-scans"));

  // Set before the first call: the analytics client reads its token once, when it is first used.
  beforeEach(() => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
    vi.stubEnv("POSTHOG_PROJECT_TOKEN", "phc_test");
    vi.stubEnv("POSTHOG_HOST", "https://eu.i.posthog.com");
  });

  it("relays a call to the audit service as its key", async () => {
    const POST = mcpHandler;
    const { keyId, key } = await makeKey();
    const viaHeader = dashboard();
    expect((await POST(rpc({ headers: { authorization: `Bearer ${key}` } }))).status).toBe(200);
    expect(sentAs(viaHeader[0])).toBe(`key:${keyId}`);
    const viaAddress = dashboard();
    expect((await POST(rpc({ query: `?key=${key}` }))).status).toBe(200);
    expect(sentAs(viaAddress[0])).toBe(`key:${keyId}`);
  });

  it("gives two holders calling from one address two identities", async () => {
    const POST = mcpHandler;
    const a = await makeKey();
    const b = await makeKey();
    const calls = dashboard();
    await POST(rpc({ headers: { authorization: `Bearer ${a.key}` } }));
    await POST(rpc({ headers: { authorization: `Bearer ${b.key}` } }));
    expect(audits(calls).map(sentAs)).toEqual([`key:${a.keyId}`, `key:${b.keyId}`]);
  });

  it("refuses a call with no key with a 401 that says where to make one, and runs nothing", async () => {
    const POST = mcpHandler;
    const calls = dashboard();
    for (const tool of ["start_audit", "get_prices"]) {
      const res = await POST(rpc({ tool, args: tool === "get_prices" ? {} : undefined }));
      expect(res.status, tool).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
      expect((await res.json()).error_description).toContain("https://www.nfw.run/account#keys");
    }
    expect(calls).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("refuses initialize and tools/list without a key too: the whole server is behind it", async () => {
    const POST = mcpHandler;
    for (const method of ["initialize", "tools/list"]) {
      const res = await POST(
        new Request("https://mcp.crowl.ai/", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
        }),
      );
      expect(res.status, method).toBe(401);
    }
  });

  it("keeps the plain GET public, so a client can find out what to do", async () => {
    const GET = mcpHandler;
    expect((await GET(new Request("https://mcp.crowl.ai/"))).status).toBe(200);
  });

  it("reads and sends no IP address: the audit service is told the key and nothing about the caller", async () => {
    const POST = mcpHandler;
    const { key } = await makeKey();
    const calls = dashboard();
    await POST(rpc({ headers: { authorization: `Bearer ${key}`, "x-forwarded-for": CALLER_IP, "x-real-ip": CALLER_IP } }));
    expect(JSON.stringify(calls)).not.toContain(CALLER_IP);
    expect(JSON.stringify(fake.keys)).not.toContain(CALLER_IP);
    expect(JSON.stringify(fake.calls)).not.toContain(CALLER_IP);
  });

  it("refuses an unknown key with a 401 and runs nothing", async () => {
    const POST = mcpHandler;
    const calls = dashboard();
    const res = await POST(rpc({ headers: { authorization: `Bearer ${KEY_PREFIX}made-up` } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect((await res.json()).error_description).toContain("https://www.nfw.run/account#keys");
    expect(calls).toEqual([]);
  });

  it("refuses an expired key the same way", async () => {
    const POST = mcpHandler;
    const { key } = await makeKey();
    fake.keys[0].lastUsedAt = new Date(Date.now() - 400 * DAY).toISOString();
    const calls = dashboard();
    expect((await POST(rpc({ query: `?key=${key}` }))).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("answers 503 when a key cannot be checked", async () => {
    const POST = mcpHandler;
    const { key } = await makeKey();
    fake.mode = "down";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await POST(rpc({ headers: { authorization: `Bearer ${key}` } }))).status).toBe(503);
    spy.mockRestore();
  });

  it("counts a call in PostHog without ever sending the key, who holds it or an address", async () => {
    const POST = mcpHandler;
    const { keyId, key } = await makeKey();
    posthog.capture.mockClear();
    dashboard();
    await POST(rpc({ headers: { authorization: `Bearer ${key}` } }));
    await vi.waitFor(() => expect(posthog.capture).toHaveBeenCalled());
    const sent = posthog.capture.mock.calls.map(([message]) => message as { event: string });
    expect(sent.filter((message) => message.event === "$mcp_tool_call")).toHaveLength(1);
    const everything = JSON.stringify(posthog.capture.mock.calls);
    for (const secret of [key, keyId, CALLER_IP]) expect(everything).not.toContain(secret);
  });
});
