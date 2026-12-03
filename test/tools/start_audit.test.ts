import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import type { PublicScanResponse } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";

vi.mock("../../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string, options: { body?: unknown } = {}) => {
      if (method === "POST" && path === "/website/v1/opt-outs/check") return answerOptOutCheck(options.body, () => new actual.BackendUnavailable("down"));
      throw new Error(`unexpected backend call: ${method} ${path}`);
    },
  };
});

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) =>
    key === "nfw_mcp_test"
      ? { active: true, caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" } }
      : { active: false, reason: "unknown", revoked: null },
}));

const { startAudit } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
type Call = { url: string; init?: RequestInit };

const KEY = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";
const ctx = { relayAs: `key:${KEY}` };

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
const sent = (call: Call) => JSON.parse(String(call.init?.body));
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

const scan = (overrides: Partial<PublicScanResponse> = {}): PublicScanResponse => ({
  ok: true,
  created: true,
  requestId: "req-1",
  slug: "example.com-27-09-2026-14-05-32",
  status: "queued",
  website: "https://example.com",
  scanType: "public",
  requestedAt: "2026-10-02T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
  scannerVersion: null,
  queue: { position: 2, estimatedStartSeconds: 40 },
  estimatedResultSeconds: 120,
  estimatedResultAt: null,
  result: null,
  error: null,
  pollAfterMs: 5000,
  history: [],
  ...overrides,
});

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("start_audit: definition", () => {
  const schema = z.object(MCP_TOOLS.start_audit.input);

  it("requires a url of 1 to 2048 characters and an en or it locale", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ url: "" }).success).toBe(false);
    expect(schema.safeParse({ url: "a".repeat(2048) }).success).toBe(true);
    expect(schema.safeParse({ url: "a".repeat(2049) }).success).toBe(false);
    expect(schema.safeParse({ url: 5 }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", locale: "fr" }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", locale: "EN" }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", locale: "it" }).success).toBe(true);
    expect(schema.safeParse({ url: "example.com" }).success).toBe(true);
  });

  it("is a data policy tool", () => {
    expect(MCP_DATA_POLICY_TOOLS).toContain("start_audit");
  });
});

describe("start_audit: happy path", () => {
  it("returns the documented output shape", async () => {
    dashboard(() => Response.json(scan(), { status: 201 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({
      ok: true,
      requestId: "req-1",
      website: "https://example.com",
      status: "queued",
      created: true,
      queuePosition: 2,
      estimatedResultSeconds: 120,
      pollAfterMs: 5000,
      next: "Call get_audit with this requestId to follow the audit.",
    });
  });

  it("defaults the language to en", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, ctx);
    expect(sent(calls[0])).toEqual({ url: "https://example.com", language: "en" });
    expect(headerOf(calls[0], "Content-Type")).toBe("application/json");
  });

  it("returns the earlier request when the dashboard says created: false", async () => {
    dashboard(() => Response.json(scan({ created: false, status: "running" }), { status: 200 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({ ok: true, created: false, status: "running" });
  });

  it("treats a missing created flag as created, and a missing queue as null position", async () => {
    dashboard(() => Response.json({ ...scan(), created: undefined, queue: undefined }, { status: 201 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({ created: true, queuePosition: null });
  });

  it("does not leak the slug, history or result of the dashboard's answer", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0" }), { status: 201 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    for (const field of ["slug", "history", "result", "error", "scannerVersion", "requestedAt"]) expect(answer).not.toHaveProperty(field);
  });
});

describe("start_audit: url reduction", () => {
  const cases: [string, string][] = [
    ["example.com", "https://example.com"],
    ["  example.com  ", "https://example.com"],
    ["EXAMPLE.com/Shop?x=1#frag", "https://example.com"],
    ["http://example.com/a/b", "http://example.com"],
    ["HTTPS://Example.com", "https://example.com"],
    ["https://www.example.com:8443/path", "https://www.example.com:8443"],
    ["example.com:8080/x", "https://example.com:8080"],
    ["https://user:pass@example.com/x", "https://example.com"],
    ["https://example.com:443/x", "https://example.com"],
    ["//example.com", "https://example.com"],
    ["https://bücher.example/straße", "https://xn--bcher-kva.example"],
    ["https://例え.jp/ページ", "https://xn--r8jz45g.jp"],
    ["https://sub.domain.example.co.uk/", "https://sub.domain.example.co.uk"],
    ["https://192.168.1.10/admin", "https://192.168.1.10"],
    ["https://[::1]:3000/x", "https://[::1]:3000"],
  ];
  for (const [input, expected] of cases) {
    it(`sends ${JSON.stringify(input)} as ${expected}`, async () => {
      const calls = dashboard(() => Response.json(scan(), { status: 201 }));
      await startAudit({ url: input }, ctx);
      expect(sent(calls[0]).url).toBe(expected);
    });
  }

  it("strips the credentials of a url so they never reach the dashboard", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "https://admin:s3cret@example.com/" }, ctx);
    expect(String(calls[0].init?.body)).not.toContain("s3cret");
  });

  it("passes input that is not an http(s) site on trimmed, for the dashboard to refuse", async () => {
    for (const input of ["ftp://example.com/file", "javascript:alert(1)", "not a url", "file:///etc/passwd", "   ", "https://"]) {
      const calls = dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
      const answer = await startAudit({ url: input }, ctx);
      expect(answer, input).toEqual({ ok: false, status: 400, error: "Not a URL" });
      expect(sent(calls[0]).url, input).toBe(input.trim());
    }
  });

  it("does not stop a url full of unicode or an oversized one from being relayed", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: `https://example.com/${"é".repeat(1000)}` }, ctx);
    expect(sent(calls[0]).url).toBe("https://example.com");
  });
});

describe("start_audit: relay headers", () => {
  it("posts to /public-scans with the token and the caller's identity", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, { relayAs: "user:42" });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans`);
    expect(calls[0].init?.method).toBe("POST");
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe("user:42");
  });

  it("sends neither header when the backend token is unset", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, ctx);
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it("does not cache: asking twice reaches the dashboard twice", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, ctx);
    await startAudit({ url: "example.com" }, ctx);
    expect(calls).toHaveLength(2);
  });
});

describe("start_audit: dashboard refusals", () => {
  it.each([400, 404, 409, 413, 418, 422, 500])("passes a %i through with its message and no hint", async (status) => {
    dashboard(() => Response.json({ ok: false, error: `boom ${status}` }, { status }));
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({ ok: false, status, error: `boom ${status}` });
  });

  it("falls back to a generic message when the refusal has no JSON body", async () => {
    dashboard(() => new Response("oops", { status: 500 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({
      ok: false,
      status: 500,
      error: "The audit service answered 500.",
    });
  });

  it("falls back to a generic message for an empty-body 429, using the Retry-After header", async () => {
    dashboard(() => new Response(null, { status: 429, headers: { "Retry-After": "120" } }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({
      ok: false,
      status: 429,
      error: "The audit service answered 429.",
      retryAfterSeconds: 120,
      hint: expect.stringContaining("retryAfterSeconds"),
    });
  });

  it("prefers the body's retryAfterSeconds over the Retry-After header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429, headers: { "Retry-After": "999" } }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({ retryAfterSeconds: 30 });
  });

  it.each(["abc", "0", "-5", ""])("ignores an unusable Retry-After of %j", async (value) => {
    dashboard(() => Response.json({ ok: false, error: "slow" }, { status: 429, headers: { "Retry-After": value } }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.status).toBe(429);
    expect(answer).not.toHaveProperty("retryAfterSeconds");
  });

  it("gives the 429 hint without a wait when none was given", async () => {
    dashboard(() => Response.json({ ok: false, error: "limit" }, { status: 429 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.hint).toMatch(/Wait/);
    expect(answer).not.toHaveProperty("retryAfterSeconds");
  });

  it("keeps a 401 pointing at the key page", async () => {
    dashboard(() => Response.json({ ok: false, error: "unknown or expired API key" }, { status: 401 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({ status: 401, hint: expect.stringContaining("/account#keys") });
  });

  it("says do not retry on a 403 and names the audits mailbox", async () => {
    dashboard(() => Response.json({ ok: false, error: "adult site", reason: "content_policy" }, { status: 403 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({
      ok: false,
      status: 403,
      error: "adult site",
      hint: expect.stringMatching(/Do not retry.*audits@nfw\.run/),
    });
  });

  it("answers a 403 with a non-JSON body as a plain refusal", async () => {
    dashboard(() => new Response("Forbidden", { status: 403 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toMatchObject({ ok: false, status: 403, error: "The audit service answered 403." });
  });

  it("maps a dashboard 403 opted_out to the opt-out refusal, without a status", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", reason: "opted_out" }, { status: 403 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.ok).toBe(false);
    expect(answer).not.toHaveProperty("status");
    expect(answer.error).toMatch(/asked not to appear/);
  });

  it("does not take an opted_out reason on a non-403 for an opt out", async () => {
    dashboard(() => Response.json({ ok: false, error: "weird", reason: "opted_out" }, { status: 400 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({ ok: false, status: 400, error: "weird" });
  });

  it("passes a plain queue-full 503 with its wait (JSON body, not maintenance)", async () => {
    dashboard(() => Response.json({ ok: false, error: "scan queue is full", code: "queue_full", retryAfterSeconds: 90 }, { status: 503 }));
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({
      ok: false,
      status: 503,
      error: "scan queue is full",
      hint: expect.stringContaining("retryAfterSeconds"),
      retryAfterSeconds: 90,
    });
  });

  it.each([502, 503, 504])("tells a non-JSON %i gateway page as maintenance", async (status) => {
    dashboard(() => new Response("<html>gateway</html>", { status }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer).toMatchObject({ ok: false, status });
    expect(answer.error).toContain("paused for maintenance");
    expect(answer.hint).toMatch(/Do not retry in a loop/);
  });

  it("maintenance without an end or a wait says only to try again later", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance" }, { status: 503 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.error).toBe("Audits and checks are paused for maintenance. Try again later.");
    expect(answer).not.toHaveProperty("retryAfterSeconds");
  });

  it("rounds the maintenance wait up to whole minutes, at least one", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance", retryAfterSeconds: 5 }, { status: 503 }));
    expect(((await startAudit({ url: "example.com" }, ctx)) as Loose).error).toMatch(/in about 1 minutes/);
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance", retryAfterSeconds: 61 }, { status: 503 }));
    expect(((await startAudit({ url: "example.com" }, ctx)) as Loose).error).toMatch(/in about 2 minutes/);
  });

  it("ignores an unparseable maintenance end date", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance", until: "soon" }, { status: 503 }));
    expect(((await startAudit({ url: "example.com" }, ctx)) as Loose).error).not.toContain("expected back");
  });

  it("does not treat a 500 non-JSON page as maintenance", async () => {
    dashboard(() => new Response("<html>boom</html>", { status: 500 }));
    expect(((await startAudit({ url: "example.com" }, ctx)) as Loose).error).toBe("The audit service answered 500.");
  });
});

describe("start_audit: upstream failures", () => {
  it("answers UNREACHABLE on a network error", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    expect(await startAudit({ url: "example.com" }, ctx)).toEqual({
      ok: false,
      status: 503,
      error: "The audit service cannot be reached right now.",
    });
  });

  it("answers UNREACHABLE when a hung dashboard call is aborted (the caller left)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
          }),
      ),
    );
    const controller = new AbortController();
    const pending = startAudit({ url: "example.com" }, { ...ctx, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    expect(await pending).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("cannot be reached") });
  });

  it("passes an abort signal to the dashboard call", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, ctx);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("answers a clean error when a 2xx dashboard answer is not JSON", async () => {
    dashboard(() => new Response("<html>ok</html>", { status: 200 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.ok).toBe(false);
  });

  it("does not report success when the 2xx answer carries no requestId", async () => {
    dashboard(() => Response.json({ ok: true }, { status: 201 }));
    const answer = (await startAudit({ url: "example.com" }, ctx)) as Loose;
    expect(answer.ok).toBe(false);
  });
});

describe("start_audit: opt out", () => {
  it("refuses an opted out site without calling the dashboard, whatever its form", async () => {
    for (const url of [
      "optout.example",
      "https://www.optout.example",
      "HTTP://OPTOUT.EXAMPLE/page?x=1",
      "https://user@www.optout.example/x",
    ]) {
      const calls = dashboard(() => Response.json(scan(), { status: 201 }));
      expect(await startAudit({ url }, ctx), url).toEqual({
        ok: false,
        error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here.",
      });
      expect(calls, url).toHaveLength(0);
    }
  });

  it("refuses an opted out site given with a port", async () => {
    dashboard(() => Response.json(scan(), { status: 201 }));
    expect(await startAudit({ url: "https://optout.example:8443/" }, ctx)).toMatchObject({ ok: false });
  });

  it("asks the backend about the site key (no www, no path)", async () => {
    dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "https://www.example.com/x" }, ctx);
    expect(optOut.calls).toEqual([["example.com"]]);
  });

  it("does not refuse a sibling host of an opted out domain", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    expect(await startAudit({ url: "notoptout.example" }, ctx)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it.each(["down", "error", "short"] as const)("goes ahead when the opt out check fails (%s), leaving it to the dashboard", async (mode) => {
    optOut.mode = mode;
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    expect(await startAudit({ url: "optout.example" }, ctx)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it("skips the opt out check for input that is not a site, and lets the dashboard refuse it", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
    await startAudit({ url: "not a url" }, ctx);
    expect(optOut.calls).toHaveLength(0);
    expect(calls).toHaveLength(1);
  });
});

describe("start_audit: through /mcp", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_audit", arguments: args } }),
      }),
    );
    return { res, body: (await res.json()) as Loose };
  };

  /** The route's own fetches (none expected beyond the dashboard) go to the stub. */
  it("returns the answer as text and structured content, with the data policy, isError false", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    const { body } = await call({ url: "example.com", locale: "it" });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, requestId: "req-1", dataPolicy: expect.anything() });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(calls.filter((c) => c.url.endsWith("/public-scans"))).toHaveLength(1);
    expect(headerOf(calls.find((c) => c.url.endsWith("/public-scans"))!, "X-NFW-Client-IP")).toBe(`key:${KEY}`);
    expect(sent(calls.find((c) => c.url.endsWith("/public-scans"))!).language).toBe("it");
  });

  it("gives the English data policy by default and the Italian one for it", async () => {
    dashboard(() => Response.json(scan(), { status: 201 }));
    const en = (await call({ url: "example.com" })).body.result.structuredContent.dataPolicy;
    const it_ = (await call({ url: "example.com", locale: "it" })).body.result.structuredContent.dataPolicy;
    expect(en).not.toEqual(it_);
  });

  it("marks a refusal as isError and keeps the data policy", async () => {
    dashboard(() => Response.json({ ok: false, error: "limit", retryAfterSeconds: 10 }, { status: 429 }));
    const { body } = await call({ url: "example.com" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 10, dataPolicy: expect.anything() });
  });

  it("rejects invalid arguments before reaching the dashboard", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    for (const args of [{}, { url: "" }, { url: "x".repeat(2049) }, { url: 123 }, { url: "example.com", locale: "de" }]) {
      const { body } = await call(args);
      const failed = body.error !== undefined || body.result?.isError === true;
      expect(failed, JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls.filter((c) => c.url.endsWith("/public-scans"))).toHaveLength(0);
  });

  it("requires a credential", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    const { res } = await call({ url: "example.com" }, {});
    expect(res.status).toBe(401);
    const bad = await call({ url: "example.com" }, { Authorization: "Bearer nope" });
    expect(bad.res.status).toBe(401);
    expect(calls.filter((c) => c.url.endsWith("/public-scans"))).toHaveLength(0);
  });

  it("turns a network failure into a 503 answer, not a protocol error", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    const { body } = await call({ url: "example.com" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 503 });
  });
});
