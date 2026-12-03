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

const { getCheck, CHECK_LIST_CAP, CHECK_TECHNOLOGIES_CAP } = await import("../../src/mcp/tools.js");
const { GET_CHECK_INPUT, MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { CHECK_TOOL_IDS } = await import("../../src/core/auditTools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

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

const check = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  check: {
    id: "chk-1",
    tool: "meta-tags",
    website: "https://example.com",
    status: "succeeded",
    queue: null,
    estimatedResultSeconds: null,
    report: { title: "Hello" },
    error: null,
    requestedAt: "2026-11-19T10:00:00.000Z",
    finishedAt: "2026-11-19T10:02:00.000Z",
    scanner: "1.2.1",
    pollAfterMs: 2000,
    ...overrides,
  },
});

const rpc = (name: string, args: unknown) =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("get_check: request", () => {
  it("reads /tools/<check>/<id> without a long poll, with the relay headers", async () => {
    const calls = dashboard(() => Response.json(check()));
    await getCheck({ check: "meta-tags", checkId: "chk-1" }, { relayAs: "key:abc" } as never);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/tools/meta-tags/chk-1`);
    expect(calls[0].url).not.toContain("waitMs");
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer backend-token");
    expect(headers.get("X-NFW-Client-IP")).toBe("key:abc");
  });

  it("sends no credential headers without a context or without the server token", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json(check()));
    await getCheck({ check: "meta-tags", checkId: "chk-1" }, { relayAs: "key:abc" } as never);
    await getCheck({ check: "meta-tags", checkId: "chk-2" });
    expect(new Headers(calls[0].init?.headers).get("Authorization")).toBeNull();
    expect(new Headers(calls[1].init?.headers).get("X-NFW-Client-IP")).toBeNull();
  });

  it("percent-encodes the id so it cannot change the path or query", async () => {
    const calls = dashboard(() => Response.json(check()));
    await getCheck({ check: "ssl", checkId: "../x?waitMs=1#a/b" });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/tools/ssl/${encodeURIComponent("../x?waitMs=1#a/b")}`);
    expect(new URL(calls[0].url).search).toBe("");
  });

  it("encodes unicode and spaces in the id", async () => {
    const calls = dashboard(() => Response.json(check()));
    await getCheck({ check: "ssl", checkId: "è ü 日本" });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/tools/ssl/${encodeURIComponent("è ü 日本")}`);
  });

  it("prefers checkId over the deprecated id, and falls back to id", async () => {
    const calls = dashboard(() => Response.json(check()));
    await getCheck({ check: "ssl", checkId: "new", id: "old" });
    await getCheck({ check: "ssl", id: "old" });
    expect(calls[0].url).toMatch(/\/new$/);
    expect(calls[1].url).toMatch(/\/old$/);
  });

  it("answers 400 without calling the dashboard when no id is given", async () => {
    const calls = dashboard(() => Response.json(check()));
    expect(await getCheck({ check: "ssl" })).toEqual({ ok: false, status: 400, error: "checkId is required" });
    expect(await getCheck({ check: "ssl", checkId: "" })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe("get_check: input schema", () => {
  const parse = (value: unknown) => GET_CHECK_INPUT.safeParse(value).success;

  it("accepts every advertised check id", () => {
    for (const id of CHECK_TOOL_IDS) expect(parse({ check: id, checkId: "x" })).toBe(true);
  });

  it("rejects unknown, empty, miscased and missing check values", () => {
    for (const bad of ["", "SSL", "ssl ", "llms-txt-generator", "all", "../ssl", undefined, null, 1]) {
      expect(parse({ check: bad, checkId: "x" })).toBe(false);
    }
  });

  it("requires checkId or id, not empty", () => {
    expect(parse({ check: "ssl" })).toBe(false);
    expect(parse({ check: "ssl", checkId: "" })).toBe(false);
    expect(parse({ check: "ssl", id: "" })).toBe(false);
    expect(parse({ check: "ssl", checkId: "", id: "ok" })).toBe(false);
    expect(parse({ check: "ssl", id: "ok" })).toBe(true);
  });

  it("limits ids to 100 characters", () => {
    expect(parse({ check: "ssl", checkId: "a".repeat(100) })).toBe(true);
    expect(parse({ check: "ssl", checkId: "a".repeat(101) })).toBe(false);
    expect(parse({ check: "ssl", id: "a".repeat(101) })).toBe(false);
  });

  it("rejects non-string ids", () => {
    expect(parse({ check: "ssl", checkId: 123 })).toBe(false);
    expect(parse({ check: "ssl", checkId: { a: 1 } })).toBe(false);
    expect(parse({ check: "ssl", checkId: null })).toBe(false);
  });

  it("is described as a read of a run_check", () => {
    expect(MCP_TOOLS.get_check.description).toMatch(/run_check/);
  });
});

describe("get_check: answer shape", () => {
  it("shapes a succeeded check and passes the report through", async () => {
    dashboard(() => Response.json(check({ report: { title: "Hello", nested: { a: [1, 2] } } })));
    const answer = (await getCheck({ check: "meta-tags", checkId: "chk-1" })) as Loose;
    expect(answer).toEqual({
      ok: true,
      checkId: "chk-1",
      tool: "meta-tags",
      website: "https://example.com",
      status: "succeeded",
      report: { title: "Hello", nested: { a: [1, 2] } },
      error: null,
      finishedAt: "2026-11-19T10:02:00.000Z",
      auditStillRunning: false,
      next: expect.stringContaining("get_audit"),
    });
  });

  it("falls back to the requested check when the dashboard omits tool", async () => {
    dashboard(() => Response.json(check({ tool: undefined })));
    expect(await getCheck({ check: "schema", checkId: "chk-1" })).toMatchObject({ tool: "schema" });
  });

  it("gives queuePosition, estimate and pollAfterMs while queued, null position without queue", async () => {
    dashboard(() => Response.json(check({ status: "queued", report: null, queue: { position: 3, estimatedStartSeconds: 9 }, estimatedResultSeconds: 40, finishedAt: null })));
    expect(await getCheck({ check: "meta-tags", checkId: "chk-1" })).toMatchObject({ status: "queued", queuePosition: 3, estimatedResultSeconds: 40, pollAfterMs: 2000, report: null, auditStillRunning: false });
    dashboard(() => Response.json(check({ status: "queued", report: null, queue: null, finishedAt: null })));
    const answer = (await getCheck({ check: "meta-tags", checkId: "chk-1" })) as Loose;
    expect(answer.queuePosition).toBeNull();
    expect(answer).not.toHaveProperty("estimatedResultSeconds");
  });

  it("running has pollAfterMs and no queuePosition", async () => {
    dashboard(() => Response.json(check({ status: "running", report: null, estimatedResultSeconds: 0, finishedAt: null })));
    const answer = (await getCheck({ check: "speed", checkId: "chk-1" })) as Loose;
    expect(answer).toMatchObject({ status: "running", pollAfterMs: 2000, estimatedResultSeconds: 0, auditStillRunning: false });
    expect(answer).not.toHaveProperty("queuePosition");
  });

  it("a failed check has no pollAfterMs, keeps its error, and is not auditStillRunning", async () => {
    dashboard(() => Response.json(check({ status: "failed", report: null, error: "timeout", finishedAt: null })));
    const answer = (await getCheck({ check: "speed", checkId: "chk-1" })) as Loose;
    expect(answer).toMatchObject({ ok: true, status: "failed", error: "timeout", report: null, auditStillRunning: false });
    expect(answer).not.toHaveProperty("pollAfterMs");
  });

  it("succeeded with finishedAt null is auditStillRunning with the matching hint", async () => {
    dashboard(() => Response.json(check({ finishedAt: null })));
    const answer = (await getCheck({ check: "meta-tags", checkId: "chk-1" })) as Loose;
    expect(answer.auditStillRunning).toBe(true);
    expect(answer.next).toMatch(/still running/);
  });

  it("adds the meaning only for the checks that have one", async () => {
    for (const [id, has] of [["blacklist", true], ["ssl", true], ["speed", true], ["techs", true], ["schema", false], ["broken-links", false]] as const) {
      dashboard(() => Response.json(check({ tool: id, report: null })));
      const answer = (await getCheck({ check: id, checkId: "chk-1" })) as Loose;
      expect("meaning" in answer).toBe(has);
    }
  });

  it("treats a missing or falsy report as null", async () => {
    dashboard(() => Response.json(check({ report: undefined })));
    expect(await getCheck({ check: "schema", checkId: "chk-1" })).toMatchObject({ report: null });
  });
});

describe("get_check: public report shaping", () => {
  it("ssl never shows the certificate detail, only a valid Security score", async () => {
    dashboard(() => Response.json(check({ tool: "ssl", report: { securityScore: { score: 87, rulesVersion: "1.0", extra: "x" }, issuer: "LE", httpsEnabled: true, daysToExpiry: 3 } })));
    const answer = (await getCheck({ check: "ssl", checkId: "chk-1" })) as Loose;
    expect(answer.report).toEqual({ securityScore: { score: 87, rulesVersion: "1.0" }, ownerOnly: true, detail: expect.any(String) });
    expect(JSON.stringify(answer)).not.toMatch(/issuer|httpsEnabled|daysToExpiry/);
  });

  it("ssl with a malformed score gives null, and a score of 0 is kept", async () => {
    for (const securityScore of [null, "90", { score: "1", rulesVersion: "1" }, { score: 1 }, { rulesVersion: "1" }]) {
      dashboard(() => Response.json(check({ tool: "ssl", report: { securityScore } })));
      expect(((await getCheck({ check: "ssl", checkId: "x" })) as Loose).report.securityScore).toBeNull();
    }
    dashboard(() => Response.json(check({ tool: "ssl", report: { securityScore: { score: 0, rulesVersion: "1" } } })));
    expect(((await getCheck({ check: "ssl", checkId: "x" })) as Loose).report.securityScore).toEqual({ score: 0, rulesVersion: "1" });
  });

  it("ssl with a non-object report still answers the owner-only shape", async () => {
    dashboard(() => Response.json(check({ tool: "ssl", report: "weird" })));
    expect(((await getCheck({ check: "ssl", checkId: "x" })) as Loose).report).toMatchObject({ securityScore: null, ownerOnly: true });
  });

  it("redirect hides the HTTP to HTTPS status and verdict", async () => {
    dashboard(() => Response.json(check({ tool: "redirect", report: { chain: [], httpToHttpsStatus: 301, httpToHttpsVerdict: "ok", finalUrl: "https://example.com" } })));
    const report = ((await getCheck({ check: "redirect", checkId: "x" })) as Loose).report;
    expect(report).toEqual({ chain: [], finalUrl: "https://example.com" });
  });

  it("the shaping is by the requested check, not by the dashboard's tool field", async () => {
    dashboard(() => Response.json(check({ tool: "meta-tags", report: { securityScore: { score: 1, rulesVersion: "1" }, issuer: "LE" } })));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(JSON.stringify(answer.report)).not.toContain("issuer");
  });
});

describe("get_check: list caps", () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => ({ i }));

  it("keeps exactly the cap and reports nothing truncated at the boundary", async () => {
    dashboard(() => Response.json(check({ report: { list: items(CHECK_LIST_CAP) } })));
    const answer = (await getCheck({ check: "schema", checkId: "x" })) as Loose;
    expect(answer.report.list).toHaveLength(CHECK_LIST_CAP);
    expect(answer).not.toHaveProperty("truncated");
  });

  it("cuts one past the cap and records the full count by path", async () => {
    dashboard(() => Response.json(check({ report: { list: items(CHECK_LIST_CAP + 1), deep: { more: items(100) } } })));
    const answer = (await getCheck({ check: "schema", checkId: "x" })) as Loose;
    expect(answer.report.list).toHaveLength(CHECK_LIST_CAP);
    expect(answer.report.deep.more).toHaveLength(CHECK_LIST_CAP);
    expect(answer.truncated).toEqual({ "schema.list": CHECK_LIST_CAP + 1, "schema.deep.more": 100 });
  });

  it("cuts technologies at their own, larger cap", async () => {
    dashboard(() => Response.json(check({ tool: "techs", report: { technologies: items(CHECK_TECHNOLOGIES_CAP + 10) } })));
    const answer = (await getCheck({ check: "techs", checkId: "x" })) as Loose;
    expect(answer.report.technologies).toHaveLength(CHECK_TECHNOLOGIES_CAP);
    expect(answer.truncated).toEqual({ "techs.technologies": CHECK_TECHNOLOGIES_CAP + 10 });
  });

  it("drops null or missing versions but keeps real ones, including empty string", async () => {
    dashboard(() => Response.json(check({ tool: "techs", report: { technologies: [{ name: "a", version: null }, { name: "b", version: "1.2" }, { name: "c", version: "" }] } })));
    const list = ((await getCheck({ check: "techs", checkId: "x" })) as Loose).report.technologies;
    expect(list[0]).toEqual({ name: "a" });
    expect(list[1]).toEqual({ name: "b", version: "1.2" });
    expect(list[2]).toEqual({ name: "c", version: "" });
  });

  it("handles a top-level array report and nested arrays", async () => {
    dashboard(() => Response.json(check({ report: [items(30)] })));
    const answer = (await getCheck({ check: "schema", checkId: "x" })) as Loose;
    expect(answer.report[0]).toHaveLength(CHECK_LIST_CAP);
    expect(answer.truncated).toEqual({ schema: 30 });
  });

  it("copes with a large unicode payload", async () => {
    dashboard(() => Response.json(check({ report: { title: "日本語🚀".repeat(10_000) } })));
    const answer = (await getCheck({ check: "meta-tags", checkId: "x" })) as Loose;
    expect(answer.report.title).toHaveLength(50_000);
  });
});

describe("get_check: upstream failures", () => {
  it("passes a 404 through with the dashboard's message and no hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "check not found" }, { status: 404 }));
    expect(await getCheck({ check: "ssl", checkId: "nope" })).toEqual({ ok: false, status: 404, error: "check not found" });
  });

  it("a 400 for a malformed id is passed through", async () => {
    dashboard(() => Response.json({ ok: false, error: "invalid id" }, { status: 400 }));
    expect(await getCheck({ check: "ssl", checkId: "zz" })).toMatchObject({ ok: false, status: 400, error: "invalid id" });
  });

  it("401 carries the key hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 401 });
    expect(answer.hint).toMatch(/API key/);
  });

  it("429 passes retryAfterSeconds from the body, and from the Retry-After header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }));
    expect(await getCheck({ check: "ssl", checkId: "x" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 42, hint: expect.stringMatching(/retryAfterSeconds/) });
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "Retry-After": "120", "Content-Type": "application/json" } }));
    expect(await getCheck({ check: "ssl", checkId: "x" })).toMatchObject({ status: 429, retryAfterSeconds: 120 });
  });

  it("body retryAfterSeconds wins over the header; garbage or non-positive headers are ignored", async () => {
    dashboard(() => new Response(JSON.stringify({ error: "x", retryAfterSeconds: 5 }), { status: 429, headers: { "Retry-After": "99" } }));
    expect(await getCheck({ check: "ssl", checkId: "x" })).toMatchObject({ retryAfterSeconds: 5 });
    for (const value of ["abc", "0", "-3"]) {
      dashboard(() => new Response("{}", { status: 429, headers: { "Retry-After": value } }));
      expect(await getCheck({ check: "ssl", checkId: "x" })).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("503 carries retryAfterSeconds and a hint; get_check never says 'maintenance' (it starts no work)", async () => {
    dashboard(() => Response.json({ ok: false, error: "busy", code: "maintenance", retryAfterSeconds: 600 }, { status: 503 }));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 503, error: "busy", retryAfterSeconds: 600 });
    expect(answer.error).not.toMatch(/maintenance/);
  });

  it("a 500 with an HTML body says what the status was", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await getCheck({ check: "ssl", checkId: "x" })).toEqual({ ok: false, status: 502, error: "The audit service answered 502." });
  });

  it("403 opted_out maps to the opt-out answer, whatever the shape of the signal", async () => {
    for (const body of [{ reason: "opted_out" }, { code: "opted_out" }, { error: "The owner asked not to be audited" }]) {
      dashboard(() => Response.json(body, { status: 403 }));
      const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
      expect(answer.ok).toBe(false);
      expect(answer.error).toMatch(/asked not to appear/);
      expect(answer).not.toHaveProperty("status");
    }
  });

  it("other 403 says do not retry", async () => {
    dashboard(() => Response.json({ error: "adult site" }, { status: 403 }));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403 });
    expect(answer.hint).toMatch(/Do not retry/);
  });

  it("a network error is UNREACHABLE (503)", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    expect(await getCheck({ check: "ssl", checkId: "x" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("an aborted or timed out request is UNREACHABLE", async () => {
    dashboard(() => {
      throw new DOMException("The operation was aborted", "TimeoutError");
    });
    expect(await getCheck({ check: "ssl", checkId: "x" })).toMatchObject({ ok: false, status: 503 });
  });

  // A 200 whose body is not JSON, or has no `check`, is an upstream fault: the tool should answer an error, not throw.
  it("a 200 with malformed JSON answers an error instead of throwing", async () => {
    dashboard(() => new Response("<html>not json", { status: 200 }));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(answer.ok).toBe(false);
  });

  it("a 200 without a check object answers an error instead of throwing", async () => {
    dashboard(() => Response.json({ ok: true }));
    const answer = (await getCheck({ check: "ssl", checkId: "x" })) as Loose;
    expect(answer.ok).toBe(false);
  });

  it("the malformed-JSON 200 reaches the model as a protocol error through the route, not a hang", async () => {
    dashboard(() => new Response("<html>not json", { status: 200 }));
    const res = await mcpHandler(rpc("get_check", { check: "ssl", checkId: "x" }));
    const body = await res.json();
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
  });
});

describe("get_check: opt out", () => {
  it("refuses a check of an opted out site and shows nothing of its report", async () => {
    dashboard(() => Response.json(check({ website: "https://optout.example/page", report: { secret: "x" } })));
    const answer = (await getCheck({ check: "meta-tags", checkId: "x" })) as Loose;
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("secret");
    expect(optOut.calls.flat()).toContain("optout.example");
  });

  it("matches www., uppercase, paths and queries of the opted out host", async () => {
    for (const website of ["https://www.optout.example", "HTTPS://OPTOUT.EXAMPLE/a/b?x=1", "http://optout.example/"]) {
      dashboard(() => Response.json(check({ website })));
      expect(((await getCheck({ check: "meta-tags", checkId: "x" })) as Loose).ok).toBe(false);
    }
  });

  it("does not refuse a different site that merely contains the opted out name", async () => {
    dashboard(() => Response.json(check({ website: "https://notoptout.example" })));
    expect(((await getCheck({ check: "meta-tags", checkId: "x" })) as Loose).ok).toBe(true);
  });

  it("fails open when the opt out backend is down, errors, or answers short", async () => {
    for (const mode of ["down", "error", "short"] as const) {
      optOut.mode = mode;
      dashboard(() => Response.json(check()));
      expect(((await getCheck({ check: "meta-tags", checkId: "x" })) as Loose).ok).toBe(true);
    }
  });

  it("is checked after the dashboard answers, so a 404 never asks the opt out list", async () => {
    dashboard(() => Response.json({ error: "nf" }, { status: 404 }));
    await getCheck({ check: "ssl", checkId: "x" });
    expect(optOut.calls).toHaveLength(0);
  });
});

describe("get_check: through the route", () => {
  it("returns structured content for a ready check", async () => {
    dashboard(() => Response.json(check()));
    const res = await mcpHandler(rpc("get_check", { check: "meta-tags", checkId: "chk-1" }));
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, checkId: "chk-1", status: "succeeded" });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("accepts the deprecated id through the route", async () => {
    const calls = dashboard(() => Response.json(check()));
    const res = await mcpHandler(rpc("get_check", { check: "meta-tags", id: "chk-9" }));
    expect((await res.json()).result.isError).toBe(false);
    expect(calls[0].url).toMatch(/\/chk-9$/);
  });

  it("rejects missing id, unknown check and oversized id before calling the dashboard", async () => {
    const calls = dashboard(() => Response.json(check()));
    for (const args of [{ check: "ssl" }, { check: "nope", checkId: "x" }, { check: "ssl", checkId: "a".repeat(101) }, { checkId: "x" }, {}]) {
      const body = await (await mcpHandler(rpc("get_check", args))).json();
      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("marks an upstream refusal as an error result with the retry delay", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const body = await (await mcpHandler(rpc("get_check", { check: "ssl", checkId: "x" }))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("requires a credential", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_check", arguments: { check: "ssl", checkId: "x" } } }),
      }),
    );
    expect(res.status).toBe(401);
  });
});
