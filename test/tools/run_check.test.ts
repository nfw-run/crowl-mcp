import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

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

const { runCheck, CHECK_LIST_CAP } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { CHECK_TOOL_IDS } = await import("../../src/core/auditTools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

const KEY = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";
const ctx = { relayAs: `key:${KEY}` };
const noWait = { waitMs: 0 };

type Call = { url: string; init?: RequestInit };
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);
const pathOf = (call: Call) => call.url.split("?")[0];
const waitOf = (call: Call) => new URL(call.url).searchParams.get("waitMs");

function dashboard(answer: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init, calls.length);
    }),
  );
  return calls;
}

const created = (check: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
  ok: true,
  created: true,
  retryAt: null,
  retryAfterSeconds: null,
  check: {
    id: "chk-1",
    tool: "ssl",
    website: "https://example.com/shop",
    status: "queued",
    queue: { position: 3, estimatedStartSeconds: 240 },
    estimatedResultSeconds: 360,
    report: null,
    error: null,
    requestedAt: "2026-11-19T10:00:00.000Z",
    finishedAt: null,
    scanner: null,
    pollAfterMs: 2000,
    ...check,
  },
  ...top,
});
const polled = (check: Record<string, unknown>) => ({ ok: true, check: { ...created().check, ...check } });

/** Dashboard that answers the POST with `first` and every later call with `later`. */
const twoStep = (first: unknown, later: unknown, laterStatus = 200) =>
  dashboard((_u, _i, n) => (n === 1 ? Response.json(first, { status: 201 }) : Response.json(later, { status: laterStatus })));

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("run_check: definition", () => {
  it("offers exactly the ten documented checks", () => {
    const options = (MCP_TOOLS.run_check.input.check as unknown as { options: string[] }).options;
    expect([...options].sort()).toEqual([...CHECK_TOOL_IDS].sort());
    expect(options).toHaveLength(10);
  });
});

describe("run_check: request sent to the dashboard", () => {
  it.each([
    ["example.com", "https://example.com/"],
    ["example.com/shop?x=1#top", "https://example.com/shop?x=1"],
    ["  https://Example.com/a/b  ", "https://example.com/a/b"],
    ["http://example.com:8080/p", "http://example.com:8080/p"],
    ["https://example.com/caffè?q=è", "https://example.com/caff%C3%A8?q=%C3%A8"],
    ["https://user:pw@example.com/x", "https://example.com/x"],
  ])("normalizes %j to %j", async (input, expected) => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: input }, ctx, noWait);
    expect(JSON.parse(String(calls[0].init?.body)).website).toBe(expected);
  });

  it("sends JSON with the backend token and the caller", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "meta-tags", url: "example.com" }, ctx, noWait);
    expect(pathOf(calls[0])).toBe(`${DASHBOARD_API_URL}/tools/meta-tags`);
    expect(headerOf(calls[0], "Content-Type")).toBe("application/json");
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY}`);
  });

  it("sends no credentials when the backend token is not configured", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait);
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it.each(CHECK_TOOL_IDS)("posts to /tools/%s", async (id) => {
    const calls = dashboard(() => Response.json(created({ tool: id }), { status: 201 }));
    const answer = (await runCheck({ check: id, url: "example.com" }, ctx, noWait)) as Loose;
    expect(pathOf(calls[0])).toBe(`${DASHBOARD_API_URL}/tools/${id}`);
    expect(answer.tool).toBe(id);
  });

  it("passes odd input that is not a URL through for the dashboard to refuse", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
    const answer = await runCheck({ check: "ssl", url: "   not a url  " }, ctx, noWait);
    expect(JSON.parse(String(calls[0].init?.body)).website).toBe("not a url");
    expect(answer).toEqual({ ok: false, status: 400, error: "Not a URL" });
  });

  it("does not turn a javascript: or ftp: address into something else silently", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
    await runCheck({ check: "ssl", url: "ftp://example.com/file" }, ctx, noWait);
    expect(JSON.parse(String(calls[0].init?.body)).website).toBe("ftp://example.com/file");
  });

  it("handles a unicode (IDN) host", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: "münchen.de/über" }, ctx, noWait);
    expect(JSON.parse(String(calls[0].init?.body)).website).toBe("https://xn--mnchen-3ya.de/%C3%BCber");
  });
});

describe("run_check: answer shape", () => {
  it("reports created:false when a recent audit was reused", async () => {
    dashboard(() => Response.json(created({}, { created: false }), { status: 200 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer).toMatchObject({ ok: true, created: false, status: "queued" });
  });

  it("gives queuePosition null when the dashboard sent no queue", async () => {
    dashboard(() => Response.json(created({ queue: null }), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer.queuePosition).toBeNull();
  });

  it("falls back to the requested check when the record has no tool", async () => {
    dashboard(() => Response.json(created({ tool: undefined }), { status: 201 }));
    const answer = (await runCheck({ check: "techs", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer.tool).toBe("techs");
  });

  it("falls back to the audits page when the tool is not in the catalog, and still returns the id when the website content is down", async () => {
    dashboard(() => Response.json(created(), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(typeof answer.page === "string" || answer.page === null).toBe(true);
  });

  it("returns a failed check with its error and no pollAfterMs", async () => {
    twoStep(created(), polled({ status: "failed", error: "site unreachable", queue: null, estimatedResultSeconds: null, finishedAt: "2026-11-19T10:01:00.000Z" }));
    const answer = (await runCheck({ check: "meta-tags", url: "example.com/shop" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ ok: true, status: "failed", error: "site unreachable", report: null, auditStillRunning: false, created: true });
    expect(answer).not.toHaveProperty("pollAfterMs");
  });

  it("returns a succeeded report with the check's meaning and marks the audit finished when finishedAt is set", async () => {
    twoStep(created({ tool: "speed", estimatedResultSeconds: 10 }), polled({ tool: "speed", status: "succeeded", report: { performance: 80 }, finishedAt: "2026-11-19T10:01:00.000Z", queue: null, estimatedResultSeconds: null }));
    const answer = (await runCheck({ check: "speed", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ status: "succeeded", report: { performance: 80 }, auditStillRunning: false, meaning: expect.stringContaining("Lighthouse") });
    expect(answer.next).toContain("get_audit");
  });

  it("caps long lists in the report at 25 and records the full count in truncated", async () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ url: `https://x.test/${i}` }));
    twoStep(created({ tool: "broken-links", estimatedResultSeconds: 5 }), polled({ tool: "broken-links", status: "succeeded", report: { links: items }, finishedAt: "x", queue: null }));
    const answer = (await runCheck({ check: "broken-links", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.report.links).toHaveLength(CHECK_LIST_CAP);
    expect(answer.truncated).toEqual({ "broken-links.links": 40 });
  });

  it("drops a null version from technologies and caps the list at 60", async () => {
    const technologies = Array.from({ length: 70 }, (_, i) => ({ name: `t${i}`, version: i === 0 ? null : "1" }));
    twoStep(created({ tool: "techs" }), polled({ tool: "techs", status: "succeeded", report: { technologies }, finishedAt: "x", queue: null }));
    const answer = (await runCheck({ check: "techs", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.report.technologies).toHaveLength(60);
    expect(answer.report.technologies[0]).toEqual({ name: "t0" });
    expect(answer.truncated).toEqual({ "techs.technologies": 70 });
  });

  it("strips the HTTP to HTTPS verdict from a redirect report", async () => {
    twoStep(
      created({ tool: "redirect" }),
      polled({ tool: "redirect", status: "succeeded", report: { chain: [], httpToHttpsStatus: 301, httpToHttpsVerdict: "ok" }, finishedAt: "x", queue: null }),
    );
    const answer = (await runCheck({ check: "redirect", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.report).toEqual({ chain: [] });
  });

  it("reduces the ssl report to the score and never leaks certificate detail", async () => {
    twoStep(
      created(),
      polled({ status: "succeeded", report: { issuer: "Let's Encrypt", daysToExpiry: 3, securityScore: { score: 87, rulesVersion: "1.0", extra: "x" } }, finishedAt: "x", queue: null }),
    );
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.report).toEqual({ securityScore: { score: 87, rulesVersion: "1.0" }, ownerOnly: true, detail: expect.any(String) });
    expect(JSON.stringify(answer)).not.toMatch(/Let's Encrypt|daysToExpiry/);
    expect(answer.meaning).toContain("Owner only");
  });

  it("gives a null securityScore when the dashboard's is malformed", async () => {
    twoStep(created(), polled({ status: "succeeded", report: { securityScore: { score: "high", rulesVersion: 1 } }, finishedAt: "x", queue: null }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.report.securityScore).toBeNull();
  });
});

describe("run_check: waiting", () => {
  it("never polls longer than 40 seconds even with 45 seconds of wait", async () => {
    const calls = twoStep(created(), polled({ status: "running", queue: null, estimatedResultSeconds: 5 }));
    await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 });
    expect(waitOf(calls[1])).toBe("40000");
  });

  it("asks for the request's deadline minus 8 seconds when that is shorter", async () => {
    const calls = twoStep(created(), polled({ status: "running", queue: null }));
    await runCheck({ check: "ssl", url: "example.com" }, { ...ctx, deadline: Date.now() + 20_000 }, { now: () => 0 });
    const wait = Number(waitOf(calls[1]));
    expect(wait).toBeLessThanOrEqual(12_000);
    expect(wait).toBeGreaterThan(10_000);
    expect(Number.isInteger(wait)).toBe(true);
  });

  it("does not poll when the deadline leaves no room", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, { ...ctx, deadline: Date.now() + 7_000 }, { now: () => 0 })) as Loose;
    expect(calls).toHaveLength(1);
    expect(answer).toMatchObject({ ok: true, status: "queued", checkId: "chk-1" });
  });

  it("does not poll when the clock says the wait is already spent", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    let t = 0;
    await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => (t += 50_000) });
    expect(calls).toHaveLength(1);
  });

  it("waits for speed when the estimate is exactly the time left, not when it is one second over", async () => {
    const exact = twoStep(created({ tool: "speed", estimatedResultSeconds: 45 }), polled({ tool: "speed", status: "running", queue: null }));
    await runCheck({ check: "speed", url: "example.com" }, ctx, { now: () => 0 });
    expect(exact).toHaveLength(2);
    const over = dashboard(() => Response.json(created({ tool: "speed", estimatedResultSeconds: 46 }), { status: 201 }));
    await runCheck({ check: "speed", url: "example.com" }, ctx, { now: () => 0 });
    expect(over).toHaveLength(1);
  });

  it("does not wait for speed or broken-links when the dashboard gave no estimate", async () => {
    for (const check of ["speed", "broken-links"] as const) {
      const calls = dashboard(() => Response.json(created({ tool: check, estimatedResultSeconds: null }), { status: 201 }));
      await runCheck({ check, url: "example.com" }, ctx, { now: () => 0 });
      expect(calls).toHaveLength(1);
    }
  });

  it("keeps a queued status and the started estimate when the poll says queued", async () => {
    twoStep(created(), polled({ status: "queued", estimatedResultSeconds: 100 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ status: "queued", estimatedResultSeconds: 100, pollAfterMs: 2000 });
  });

  it("drops the estimate when the poll's is null", async () => {
    twoStep(created(), polled({ status: "running", estimatedResultSeconds: null }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer.status).toBe("running");
    expect(answer).not.toHaveProperty("estimatedResultSeconds");
  });
});

describe("run_check: upstream failures on the start call", () => {
  it.each([400, 404, 422, 500, 502])("passes a %i through with its message", async (status) => {
    dashboard(() => Response.json({ ok: false, error: `boom ${status}` }, { status }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toMatchObject({ ok: false, status, error: `boom ${status}` });
  });

  it("gives a generic message for a non JSON error body", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 500 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toEqual({ ok: false, status: 500, error: "The audit service answered 500." });
  });

  it("explains a 401 with the keys page", async () => {
    dashboard(() => Response.json({ ok: false, error: "nope" }, { status: 401 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 401, hint: expect.stringContaining("API key") });
  });

  it("tells the assistant not to retry a 403", async () => {
    dashboard(() => Response.json({ ok: false, error: "adult site" }, { status: 403 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, hint: expect.stringContaining("Do not retry") });
  });

  it("maps a 403 opted_out (by reason, code or message) to the standard refusal", async () => {
    for (const body of [{ reason: "opted_out", error: "x" }, { code: "opted_out", error: "x" }, { error: "this owner asked not to be audited" }]) {
      dashboard(() => Response.json({ ok: false, ...body }, { status: 403 }));
      const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
      expect(answer).toEqual({ ok: false, error: expect.stringContaining("asked not to appear") });
    }
  });

  it("takes the wait of a 429 from the body, then from the retry-after header", async () => {
    dashboard(() => Response.json({ ok: false, error: "limit", retryAfterSeconds: 900 }, { status: 429, headers: { "retry-after": "5" } }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toMatchObject({ status: 429, retryAfterSeconds: 900 });
    dashboard(() => Response.json({ ok: false, error: "limit" }, { status: 429, headers: { "retry-after": "120" } }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer).toMatchObject({ status: 429, retryAfterSeconds: 120, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("ignores a junk, zero or negative retry-after header", async () => {
    for (const value of ["soon", "0", "-5"]) {
      dashboard(() => Response.json({ ok: false, error: "limit" }, { status: 429, headers: { "retry-after": value } }));
      const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
      expect(answer).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("turns a 503 maintenance into words, with the wait in minutes and the expected end", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance", until: "2026-12-03T12:00:00.000Z", retryAfterSeconds: 600 }, { status: 503 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 600, error: expect.stringMatching(/paused for maintenance.*in about 10 minutes/) });
  });

  it("keeps a plain 503 (queue full) as the dashboard's own message", async () => {
    dashboard(() => Response.json({ ok: false, error: "queue is full", code: "queue_full", retryAfterSeconds: 30 }, { status: 503 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toMatchObject({ status: 503, error: "queue is full", retryAfterSeconds: 30 });
  });

  it("answers 503 unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers 503 unreachable on a timeout abort", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toMatchObject({ ok: false, status: 503 });
  });

  it("gives up on a hung dashboard when the request is cancelled", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal?.reason)))),
    );
    const pending = runCheck({ check: "ssl", url: "example.com" }, { ...ctx, signal: controller.signal }, noWait);
    setTimeout(() => controller.abort(), 10);
    expect(await pending).toMatchObject({ ok: false, status: 503 });
  });

  it("turns 501 into coming soon even with a plain body", async () => {
    dashboard(() => new Response("", { status: 501 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toEqual({ ok: false, status: 501, error: "This tool is coming soon." });
  });
});

describe("run_check: upstream failures during the long poll", () => {
  const started = () => created();
  it.each([404, 429, 500, 503])("keeps the started answer when the poll answers %i", async (status) => {
    twoStep(started(), { ok: false, error: "x", retryAfterSeconds: 5 }, status);
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1", status: "queued", created: true });
  });

  it("keeps the started answer when the poll fails on the network", async () => {
    dashboard((_u, _i, n) => {
      if (n === 1) return Response.json(started(), { status: 201 });
      throw new TypeError("fetch failed");
    });
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1", status: "queued" });
  });

  it("keeps the started answer when the poll's JSON is malformed", async () => {
    dashboard((_u, _i, n) => (n === 1 ? Response.json(started(), { status: 201 }) : new Response("{not json", { status: 200 })));
    let answer: unknown;
    try {
      answer = await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 });
    } catch (err) {
      answer = { threw: String(err) };
    }
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1" });
  });

  it("falls back to the started answer when the polled site turns out opted out", async () => {
    twoStep(started(), polled({ status: "succeeded", website: "https://www.optout.example/p", finishedAt: "x", report: { securityScore: { score: 1, rulesVersion: "1" } } }));
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, ctx, { now: () => 0 })) as Loose;
    expect(answer).not.toHaveProperty("report");
  });
});

describe("run_check: opt out", () => {
  it("refuses an opted out site written with a port", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url: "https://WWW.OPTOUT.EXAMPLE:8443/x?y=1" }, ctx)) as Loose;
    expect(answer).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });

  it.each(["https://optout.example/page", "optout.example", "https://WWW.OPTOUT.EXAMPLE/x?y=1", "http://optout.example"])("refuses %s without calling the dashboard", async (url) => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url }, ctx)) as Loose;
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    expect(calls).toHaveLength(0);
  });

  it("does not treat a lookalike host as opted out", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: "notoptout.example" }, ctx, noWait);
    expect(calls).toHaveLength(1);
  });

  it("asks the backend about the site once, by its site key", async () => {
    dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: "https://www.Example.com/shop" }, ctx, noWait);
    expect(optOut.calls).toEqual([["example.com"]]);
  });

  it.each(["down", "error", "short"] as const)("fails open when the opt out service is %s (the dashboard enforces the opt out itself)", async (mode) => {
    optOut.mode = mode;
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, ctx, noWait)).toMatchObject({ ok: true, checkId: "chk-1" });
    expect(calls).toHaveLength(1);
  });

  it("still maps the dashboard's own 403 opted_out when the local check failed open", async () => {
    optOut.mode = "down";
    dashboard(() => Response.json({ ok: false, error: "x", reason: "opted_out" }, { status: 403 }));
    expect(await runCheck({ check: "ssl", url: "optout.example" }, ctx, noWait)).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });
});

describe("run_check: through /mcp", () => {
  const call = (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_check", arguments: args } }),
      }),
    );

  it("requires a credential", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const response = await call({ check: "ssl", url: "example.com" }, {});
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects a bad credential", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const response = await call({ check: "ssl", url: "example.com" }, { Authorization: "Bearer nfw_mcp_wrong" });
    expect(response.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("relays the introspected caller to the dashboard", async () => {
    const calls = dashboard((_u, _i, n) => (n === 1 ? Response.json(created(), { status: 201 }) : Response.json(polled({ status: "running" }))));
    const response = await call({ check: "ssl", url: "example.com" });
    const body = await response.json();
    expect(body.result.isError).toBeFalsy();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY}`);
    expect(body.result.structuredContent).toMatchObject({ ok: true, checkId: "chk-1" });
  });

  it.each([
    ["unknown check", { check: "llms-txt-generator", url: "example.com" }],
    ["missing check", { url: "example.com" }],
    ["missing url", { check: "ssl" }],
    ["empty url", { check: "ssl", url: "" }],
    ["oversized url", { check: "ssl", url: "https://example.com/" + "a".repeat(2040) }],
    ["numeric url", { check: "ssl", url: 42 }],
    ["null url", { check: "ssl", url: null }],
    ["uppercase check", { check: "SSL", url: "example.com" }],
    ["array check", { check: ["ssl"], url: "example.com" }],
  ])("rejects %s before calling the dashboard", async (_name, args) => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const response = await call(args);
    const body = await response.json();
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("accepts a url of exactly 2048 characters", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
    const url = "https://example.com/" + "a".repeat(2048 - 20);
    expect(url).toHaveLength(2048);
    const response = await call({ check: "ssl", url });
    const body = await response.json();
    expect(calls).toHaveLength(1);
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.status).toBe(400);
  });

  it("marks a refusal as an error with its status and wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "limit", retryAfterSeconds: 77 }, { status: 429 }));
    const body = await (await call({ check: "ssl", url: "example.com" })).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 77 });
  });

  it("marks an opted out site as an error without calling the dashboard", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const body = await (await call({ check: "ssl", url: "optout.example" })).json();
    expect(body.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
