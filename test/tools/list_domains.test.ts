import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * list_domains: the domains of the signed in account, read from the dashboard
 * (GET /domains) and relayed for the caller. The dashboard is stubbed with
 * `fetch`; nothing touches the network. Adds to the domains block of mcp-tools.test.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

const USER_A = "user:11111111-2222-4333-8444-555555555555";
const USER_B = "user:66666666-7777-4888-8999-000000000000";
const KEY_ANON = "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

vi.mock("../../src/core/backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/backend.js")>()),
  backend: async (method: string, path: string) => {
    throw new Error(`unexpected backend call: ${method} ${path}`);
  },
}));

vi.mock("../../src/mcp/auth.js", async (importOriginal) => {
  const callers: Record<string, { relayAs: string; kind: "oauth" | "apiKey" }> = {
    nfw_mcp_a: { relayAs: USER_A, kind: "apiKey" },
    nfw_mcp_b: { relayAs: USER_B, kind: "apiKey" },
    nfw_mcp_anon: { relayAs: KEY_ANON, kind: "apiKey" },
  };
  return {
    ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
    introspect: async (key: string) =>
      callers[key]
        ? { active: true, caller: { relayAs: callers[key].relayAs, subject: callers[key].relayAs, kind: callers[key].kind } }
        : { active: false, reason: "unknown", revoked: null },
  };
});

const { listDomains } = await import("../../src/mcp/tools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { MCP_TOOLS, toolInputSchema } = await import("../../src/mcp/definitions.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");

type Call = { url: string; init?: RequestInit };

function dashboard(answer: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init);
    }),
  );
  return calls;
}

const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

const domain = (overrides: Loose = {}) => ({
  id: "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff",
  domain: "example.com",
  status: "pending",
  record: { type: "TXT", name: "_nfw-verification.example.com", value: `nfw-domain-verification=${"a".repeat(64)}` },
  createdAt: "2026-12-02T10:00:00.000Z",
  verifiedAt: null,
  lastCheckedAt: null,
  lastError: null,
  ...overrides,
});

const withDomains = (domains: unknown) => dashboard(() => Response.json({ ok: true, domains }));

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("list_domains: output shape", () => {
  it("returns ok, the domains untouched, their count and the next step", async () => {
    const rows = [domain(), domain({ id: "2", domain: "b.example", status: "verified", verifiedAt: "2026-12-02T11:00:00.000Z", lastCheckedAt: "2026-12-02T11:00:00.000Z" })];
    withDomains(rows);
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(Object.keys(answer).sort()).toEqual(["count", "domains", "next", "ok"]);
    expect(answer.ok).toBe(true);
    expect(answer.domains).toEqual(rows);
    expect(answer.count).toBe(2);
    expect(answer.next).toContain("check_domain");
  });

  it("keeps every documented field of a domain: status, record, dates and last error", async () => {
    withDomains([domain({ status: "lost", lastError: "record_not_found", lastCheckedAt: "2026-12-03T00:00:00.000Z" })]);
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer.domains[0]).toMatchObject({
      status: "lost",
      record: { type: "TXT", name: "_nfw-verification.example.com", value: expect.stringMatching(/^nfw-domain-verification=/) },
      verifiedAt: null,
      lastCheckedAt: "2026-12-03T00:00:00.000Z",
      lastError: "record_not_found",
    });
  });

  it("answers an empty list with count 0 and the way to add a domain", async () => {
    withDomains([]);
    expect(await listDomains({}, { relayAs: USER_A })).toEqual({
      ok: true,
      domains: [],
      count: 0,
      next: "No domains yet: call verify_domain with a domain you own.",
    });
  });

  it("treats a missing or null domains field as an empty list", async () => {
    dashboard(() => Response.json({ ok: true }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: true, domains: [], count: 0 });
    dashboard(() => Response.json({ ok: true, domains: null }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: true, domains: [], count: 0 });
  });

  it("returns many domains in the backend's order, without cutting them (the account holds at most 20)", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => domain({ id: `id-${i}`, domain: `site${i}.example`, status: i % 2 ? "verified" : "pending" }));
    withDomains(rows);
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer.count).toBe(20);
    expect(answer.domains.map((d: Loose) => d.id)).toEqual(rows.map((r) => r.id));
  });

  it("does not drop a larger list either: count always equals the length", async () => {
    withDomains(Array.from({ length: 150 }, (_, i) => domain({ id: `id-${i}`, domain: `s${i}.example` })));
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer.count).toBe(150);
    expect(answer.domains).toHaveLength(150);
  });

  it("is not a verbatim copy of the whole body: extra top level fields of the backend are not leaked", async () => {
    dashboard(() => Response.json({ ok: true, domains: [], internalNote: "secret", user: { email: "a@b.c" } }));
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer).not.toHaveProperty("internalNote");
    expect(answer).not.toHaveProperty("user");
  });

  it("does not cache: a second call reads the dashboard again and sees the new list", async () => {
    const calls = withDomains([domain()]);
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ count: 1 });
    dashboard(() => Response.json({ ok: true, domains: [domain(), domain({ id: "2", domain: "new.example" })] }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ count: 2 });
    expect(calls).toHaveLength(1);
  });

  it("does not tell the caller to publish a TXT record when all domains are verified", async () => {
    withDomains([domain({ status: "verified", verifiedAt: "2026-12-02T11:00:00.000Z" })]);
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer.next).not.toMatch(/pending domain needs its TXT record/);
  });
});

describe("list_domains: what it sends", () => {
  it("makes one GET to /domains with the backend token and the caller relayed, and no body", async () => {
    const calls = withDomains([]);
    await listDomains({}, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains`);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.body).toBeUndefined();
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
    expect(headerOf(calls[0], "Content-Type")).toBeNull();
  });

  it("ignores extra arguments passed straight to the handler: they never reach the URL or the headers", async () => {
    const calls = withDomains([]);
    await listDomains({ domain: "evil.com", userId: USER_B, relayAs: USER_B } as never, { relayAs: USER_A });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains`);
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
  });

  it("sends the call without credentials headers when the backend token is not set (the dashboard then ignores it)", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = withDomains([]);
    await listDomains({}, { relayAs: USER_A });
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it("gives the request a signal so it can never stay open", async () => {
    const calls = withDomains([]);
    await listDomains({}, { relayAs: USER_A });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("list_domains: callers and isolation", () => {
  it("refuses a call with nobody to relay for, without calling the dashboard", async () => {
    const calls = withDomains([domain()]);
    const answer = (await listDomains({}, { relayAs: "" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, code: "sign_in_required", error: expect.stringMatching(/Sign in/), hint: expect.stringContaining("API key") });
    expect(answer).not.toHaveProperty("domains");
    expect(calls).toHaveLength(0);
  });

  it("answers sign_in_required in words when the backend refuses an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    expect(await listDomains({}, { relayAs: KEY_ANON })).toMatchObject({ ok: false, status: 403, code: "sign_in_required", hint: expect.stringContaining("anonymous API key") });
  });

  it("relays each caller as itself: two users on one server never share an identity header", async () => {
    // A backend that keeps one list per caller, as the real one does.
    const lists: Record<string, unknown[]> = { [USER_A]: [domain({ id: "a1", domain: "a.example" })], [USER_B]: [domain({ id: "b1", domain: "b.example" })] };
    dashboard((_url, init) => Response.json({ ok: true, domains: lists[new Headers(init?.headers).get("X-NFW-Client-IP") ?? ""] ?? [] }));
    const [a, b] = (await Promise.all([listDomains({}, { relayAs: USER_A }), listDomains({}, { relayAs: USER_B })])) as Loose[];
    expect(a.domains.map((d: Loose) => d.domain)).toEqual(["a.example"]);
    expect(b.domains.map((d: Loose) => d.domain)).toEqual(["b.example"]);
  });

  it("does not serve user A's list to user B from a cache, whatever the order", async () => {
    const lists: Record<string, unknown[]> = { [USER_A]: [domain({ id: "a1", domain: "a.example" })], [USER_B]: [] };
    dashboard((_url, init) => Response.json({ ok: true, domains: lists[new Headers(init?.headers).get("X-NFW-Client-IP") ?? ""] ?? [] }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ count: 1 });
    expect(await listDomains({}, { relayAs: USER_B })).toMatchObject({ count: 0, domains: [] });
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ count: 1 });
  });

  it("with concurrent calls, each caller's answer is the one its own request got", async () => {
    dashboard(async (_url, init) => {
      const who = new Headers(init?.headers).get("X-NFW-Client-IP");
      // The first caller answers last.
      await new Promise((resolve) => setTimeout(resolve, who === USER_A ? 20 : 0));
      return Response.json({ ok: true, domains: [domain({ domain: `${who}.example` })] });
    });
    const [a, b] = (await Promise.all([listDomains({}, { relayAs: USER_A }), listDomains({}, { relayAs: USER_B })])) as Loose[];
    expect(a.domains[0].domain).toBe(`${USER_A}.example`);
    expect(b.domains[0].domain).toBe(`${USER_B}.example`);
  });
});

describe("list_domains: upstream failures", () => {
  it.each([
    [400, "bad request"],
    [401, "unauthorized"],
    [404, "not found"],
    [500, "boom"],
    [502, "bad gateway"],
    [503, "unavailable"],
  ])("passes a %i refusal through as ok:false with its status and message, and no domains", async (status, error) => {
    dashboard(() => Response.json({ ok: false, error }, { status }));
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer).toMatchObject({ ok: false, status, error });
    expect(answer).not.toHaveProperty("domains");
    expect(answer).not.toHaveProperty("count");
  });

  it("says the service answered the status when the error body has no message", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 502, error: "The service answered 502." });
  });

  it("takes the 429 wait from retryAfterSeconds in the body, with a hint to wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", code: "rate_limited", retryAfterSeconds: 42 }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 429, code: "rate_limited", retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("takes the 429 wait from the Retry-After header when the body has none, even if the body is not JSON", async () => {
    dashboard(() => new Response("Too many requests", { status: 429, headers: { "Retry-After": "30" } }));
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 30 });
  });

  it("leaves retryAfterSeconds out when the Retry-After header is not a positive number", async () => {
    for (const value of ["abc", "0", "-5"]) {
      dashboard(() => new Response("{}", { status: 429, headers: { "Retry-After": value } }));
      const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
      expect(answer.status).toBe(429);
      expect(answer, value).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("answers 503 unreachable when the network fails", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503, error: expect.stringMatching(/cannot be reached/) });
  });

  it("answers 503 unreachable when the request is aborted", async () => {
    dashboard(() => {
      throw new DOMException("The operation was aborted", "AbortError");
    });
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
  });

  it("gives up on a dashboard that never answers (10 seconds) and answers 503", async () => {
    // AbortSignal.timeout is not driven by fake timers: stand in for it with a short real one, and check the limit asked for.
    const limits: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      limits.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
      return controller.signal;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      ),
    );
    expect(await listDomains({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
    expect(limits).toEqual([10_000]);
    vi.restoreAllMocks();
  });

  it("stops when the caller has left (the request's own signal aborts the read)", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    const pending = listDomains({}, { relayAs: USER_A, signal: controller.signal } as never);
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 503 });
  });

  it("does not turn an unknown refusal code into a sign in message", async () => {
    dashboard(() => Response.json({ ok: false, error: "nope", code: "something_else" }, { status: 403 }));
    const answer = (await listDomains({}, { relayAs: USER_A })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, error: "nope", code: "something_else" });
    expect(answer.error).not.toMatch(/Sign in/);
  });

  it("answers ok:false, not a thrown error, when a 200 body is not JSON", async () => {
    dashboard(() => new Response("<html>maintenance</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    const answer = (await listDomains({}, { relayAs: USER_A }).catch((err) => ({ threw: String(err) }))) as Loose;
    expect(answer.threw).toBeUndefined();
    expect(answer.ok).toBe(false);
  });

  it("never reports a truncated JSON 200 as a successful list", async () => {
    dashboard(() => new Response('{"ok":true,"domains":[{"id":"1"', { status: 200 }));
    const answer = (await listDomains({}, { relayAs: USER_A }).catch(() => ({ ok: false }))) as Loose;
    expect(answer.ok).toBe(false);
  });
});

describe("list_domains: through the MCP route", () => {
  const call = async (args: Record<string, unknown>, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_a" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_domains", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };
  const rejected = (body: Loose) => body.error !== undefined || body.result?.isError === true;

  it("returns the list as JSON text and structured content, not an error", async () => {
    withDomains([domain()]);
    const { status, body } = await call({});
    expect(status).toBe(200);
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, count: 1 });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("relays the signed in caller from the credential, and no other", async () => {
    const calls = withDomains([]);
    await call({}, { Authorization: "Bearer nfw_mcp_a" });
    await call({}, { Authorization: "Bearer nfw_mcp_b" });
    expect(calls.map((c) => headerOf(c, "X-NFW-Client-IP"))).toEqual([USER_A, USER_B]);
  });

  it("answers each user their own domains through the route", async () => {
    dashboard((_url, init) => {
      const who = new Headers(init?.headers).get("X-NFW-Client-IP");
      return Response.json({ ok: true, domains: who === USER_A ? [domain({ domain: "a.example" })] : [] });
    });
    expect((await call({}, { Authorization: "Bearer nfw_mcp_a" })).body.result.structuredContent.count).toBe(1);
    expect((await call({}, { Authorization: "Bearer nfw_mcp_b" })).body.result.structuredContent.count).toBe(0);
  });

  it("flags the backend's sign_in_required for an anonymous key as an error with the code", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({}, { Authorization: "Bearer nfw_mcp_anon" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("flags a 429 as an error carrying retryAfterSeconds", async () => {
    dashboard(() => new Response("{}", { status: 429, headers: { "Retry-After": "12" } }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 12 });
  });

  it("flags an empty list as a normal answer, not an error", async () => {
    withDomains([]);
    const { body } = await call({});
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.count).toBe(0);
  });

  it("requires a credential: none or a wrong one is a 401 and never reads the dashboard", async () => {
    const calls = withDomains([domain()]);
    expect((await call({}, {})).status).toBe(401);
    expect((await call({}, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("accepts no arguments or an empty object", async () => {
    withDomains([]);
    for (const args of [{}, undefined]) {
      const { body } = await call(args as never);
      expect(rejected(body), JSON.stringify(args)).toBe(false);
    }
  });

  it("never lets an extra argument change whose domains are read", async () => {
    const calls = withDomains([]);
    for (const args of [{ relayAs: USER_B }, { user: USER_B }, { domain: "x.com" }, { userId: "other" }]) {
      await call(args);
    }
    for (const c of calls) {
      expect(c.url).toBe(`${DASHBOARD_API_URL}/domains`);
      expect(headerOf(c, "X-NFW-Client-IP")).toBe(USER_A);
    }
  });

  it("does not choke on non-object arguments: it answers or rejects, never a 5xx", async () => {
    withDomains([]);
    for (const args of ["x", 5, null, ["a"]]) {
      const { status } = await call(args as never);
      expect(status, JSON.stringify(args)).toBeLessThan(500);
    }
  });
});

describe("list_domains: definition", () => {
  it("takes no input and says it needs an account", () => {
    expect(Object.keys(MCP_TOOLS.list_domains.input)).toEqual([]);
    expect(MCP_TOOLS.list_domains.description).toMatch(/Needs an NFW account/);
    expect(MCP_TOOLS.list_domains.description).toMatch(/pending, verified or lost/);
  });

  it("builds an input schema that accepts an empty object", () => {
    const schema = toolInputSchema("list_domains") as Loose;
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
    expect(schema.required ?? []).toEqual([]);
  });

  it("is advertised by tools/list with an empty object schema", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_a" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const body = (await res.json()) as Loose;
    const tool = body.result.tools.find((t: Loose) => t.name === "list_domains");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.type).toBe("object");
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual([]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
  });
});
