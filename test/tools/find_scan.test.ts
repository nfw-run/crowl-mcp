import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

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

const { findScan, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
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

const division = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const scanOf = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  status: "finished",
  scanId: "scan-1",
  slug: "verona-city-october-2026-v1-2-0",
  division,
  period: "2026-10",
  scanType: "quick",
  total: 10,
  done: 10,
  failed: 1,
  remaining: 0,
  startedAt: "2026-10-01T08:00:00.000Z",
  finishedAt: "2026-10-02T08:00:00.000Z",
  interruptedAt: null,
  reason: null,
  scannerVersion: "1.2.0",
  ...overrides,
});
const list = (scans: unknown[]) => () => Response.json({ ok: true, count: scans.length, scans });

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const UNREACHABLE = { ok: false, status: 503, error: "The audit service cannot be reached right now." };

describe("find_scan: definition", () => {
  const def = MCP_TOOLS.find_scan;
  const schema = z.object(def.input);

  it("takes optional place, divisionId and locale only", () => {
    expect(Object.keys(def.input).sort()).toEqual(["divisionId", "locale", "place"]);
    expect(schema.safeParse({}).success).toBe(true);
  });

  it("bounds the strings and the locale", () => {
    expect(schema.safeParse({ place: "" }).success).toBe(false);
    expect(schema.safeParse({ place: "a".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ place: "a".repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ divisionId: "" }).success).toBe(false);
    expect(schema.safeParse({ divisionId: "d".repeat(100) }).success).toBe(true);
    expect(schema.safeParse({ divisionId: "d".repeat(101) }).success).toBe(false);
    expect(schema.safeParse({ place: "Verona", locale: "it" }).success).toBe(true);
    expect(schema.safeParse({ place: "Verona", locale: "de" }).success).toBe(false);
    expect(schema.safeParse({ place: 5 }).success).toBe(false);
  });
});

describe("find_scan: happy path", () => {
  it("returns the documented shape for each scan, with an absolute report link", async () => {
    dashboard(list([scanOf()]));
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.found).toBe(true);
    expect(answer.next).toContain("get_scan");
    expect(answer.scans).toHaveLength(1);
    expect(answer.scans[0]).toEqual({
      scanId: "scan-1",
      slug: "verona-city-october-2026-v1-2-0",
      division,
      period: "2026-10",
      scannerVersion: "1.2.0",
      startedAt: "2026-10-01T08:00:00.000Z",
      finishedAt: "2026-10-02T08:00:00.000Z",
      latest: true,
      reportUrl: expect.stringMatching(/^https:\/\/.+verona-city/),
    });
  });

  it("asks the dashboard for the scan list with a limit and the dashboard token context", async () => {
    const calls = dashboard(list([]));
    await findScan({ place: "Verona" });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(`${url.origin}${url.pathname}`).toBe(`${DASHBOARD_API_URL}/scans`);
    expect(url.searchParams.get("limit")).toBe("2000");
    expect(url.searchParams.has("divisionId")).toBe(false);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends divisionId to the dashboard and does not need a place", async () => {
    const calls = dashboard(list([scanOf()]));
    const answer = (await findScan({ divisionId: "div-1" })) as Loose;
    expect(new URL(calls[0].url).searchParams.get("divisionId")).toBe("div-1");
    expect(answer.found).toBe(true);
  });

  it("encodes a divisionId with odd characters in the query", async () => {
    const calls = dashboard(list([]));
    await findScan({ divisionId: "a&b=c d/é" });
    expect(new URL(calls[0].url).searchParams.get("divisionId")).toBe("a&b=c d/é");
  });

  it("keeps only finished scans (not running, preparing or interrupted)", async () => {
    dashboard(
      list([
        scanOf({ scanId: "r", status: "running" }),
        scanOf({ scanId: "p", status: "preparing" }),
        scanOf({ scanId: "i", status: "interrupted" }),
        scanOf({ scanId: "f" }),
      ]),
    );
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer.scans.map((s: Loose) => s.scanId)).toEqual(["f"]);
  });

  it("answers found: false when only unfinished scans exist", async () => {
    dashboard(list([scanOf({ status: "running" })]));
    expect(await findScan({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("answers found: false, with a pointer to search_divisions, for an empty list", async () => {
    dashboard(list([]));
    const answer = (await findScan({ place: "Atlantis" })) as Loose;
    expect(answer).toMatchObject({ ok: true, found: false });
    expect(answer.next).toContain("search_divisions");
    expect(answer.scans).toBeUndefined();
  });

  it("keeps the dashboard's order (newest first) and flags only the newest scan of a place as latest", async () => {
    dashboard(
      list([
        scanOf({ scanId: "new", slug: "verona-city-november-2026-v1-2-0", period: "2026-11", startedAt: "2026-11-01T08:00:00.000Z" }),
        scanOf({ scanId: "mid" }),
        scanOf({ scanId: "old", slug: "verona-city-september-2026", period: "2026-09", startedAt: "2026-09-01T08:00:00.000Z", scannerVersion: null }),
      ]),
    );
    const answer = (await findScan({ place: "verona" })) as Loose;
    expect(answer.scans.map((s: Loose) => s.scanId)).toEqual(["new", "mid", "old"]);
    expect(answer.scans.map((s: Loose) => s.latest)).toEqual([true, false, false]);
    expect(answer.scans[0].reportUrl).toMatch(/verona-city$/);
    expect(answer.scans[1].reportUrl).toContain("verona-city-october-2026-v1-2-0");
    expect(answer.scans[2].scannerVersion).toBeNull();
  });

  it("does not let an unfinished newer scan take the latest flag", async () => {
    dashboard(
      list([
        scanOf({ scanId: "run", status: "running", startedAt: "2026-11-01T08:00:00.000Z" }),
        scanOf({ scanId: "done" }),
      ]),
    );
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer.scans).toHaveLength(1);
    expect(answer.scans[0].latest).toBe(true);
  });

  it("flags the newest scan per place when several places match", async () => {
    dashboard(
      list([
        scanOf(),
        scanOf({ scanId: "v2", slug: "veronella-city-october-2026-v1-2-0", division: { id: "div-9", name: "Veronella", level: "city", countryCode: "IT" } }),
      ]),
    );
    const answer = (await findScan({ place: "veron" })) as Loose;
    expect(answer.scans.map((s: Loose) => [s.scanId, s.latest])).toEqual([
      ["scan-1", true],
      ["v2", true],
    ]);
  });

  it("falls back to a derived slug when the dashboard gives none", async () => {
    dashboard(list([scanOf({ slug: null })]));
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer.scans[0].slug).toBe("verona-city-october-2026-v1-2-0");
  });

  it("links the Italian report when locale is it, and the English one by default", async () => {
    dashboard(list([scanOf()]));
    const it_ = (await findScan({ place: "Verona", locale: "it" })) as Loose;
    const en = (await findScan({ place: "Verona" })) as Loose;
    expect(it_.scans[0].reportUrl).toMatch(/citta/);
    expect(it_.scans[0].reportUrl).not.toBe(en.scans[0].reportUrl);
    expect(en.scans[0].reportUrl).not.toMatch(/citta/);
  });
});

describe("find_scan: matching the place", () => {
  it("ignores case and accents on both sides", async () => {
    dashboard(
      list([
        scanOf({ scanId: "m", division: { id: "d-m", name: "München", level: "city", countryCode: "DE" }, slug: "munchen-city-october-2026-v1-2-0" }),
      ]),
    );
    for (const place of ["munchen", "MÜNCHEN", "Münch", "  münchen  ", "münchen"]) {
      const answer = (await findScan({ place })) as Loose;
      expect(answer.found, place).toBe(true);
    }
  });

  it("matches a part of a name", async () => {
    dashboard(list([scanOf({ division: { id: "d-r", name: "Reggio nell'Emilia", level: "city", countryCode: "IT" }, slug: "reggio-city-october-2026-v1-2-0" })]));
    expect(((await findScan({ place: "emilia" })) as Loose).found).toBe(true);
    expect(((await findScan({ place: "napoli" })) as Loose).found).toBe(false);
  });

  it("does not treat regex or SQL-like characters specially", async () => {
    dashboard(list([scanOf()]));
    for (const place of [".*", "(", "ver[", "' OR 1=1 --", "%", "\\"]) {
      expect(await findScan({ place }), place).toMatchObject({ ok: true, found: false });
    }
  });

  it("handles unicode places outside the Latin script", async () => {
    dashboard(list([scanOf({ division: { id: "d-t", name: "東京都", level: "region", countryCode: "JP" }, slug: "tokyo-region-october-2026-v1-2-0" })]));
    expect(((await findScan({ place: "東京" })) as Loose).found).toBe(true);
    expect(((await findScan({ place: "😀" })) as Loose).found).toBe(false);
  });

  it("narrows by place only locally, so a place and a divisionId together still match by name", async () => {
    dashboard(list([scanOf()]));
    expect(((await findScan({ place: "Padova", divisionId: "div-1" })) as Loose).found).toBe(false);
    expect(((await findScan({ place: "Verona", divisionId: "div-1" })) as Loose).found).toBe(true);
  });

  it("treats a blank place next to a divisionId as no name filter", async () => {
    dashboard(list([scanOf()]));
    expect(((await findScan({ place: "   ", divisionId: "div-1" })) as Loose).found).toBe(true);
  });
});

describe("find_scan: scans whose division was removed (division: null)", () => {
  it("leaves them out of a place's scans instead of crashing", async () => {
    const gone = scanOf({ scanId: "gone", division: null, slug: null, startedAt: "2026-11-01T08:00:00.000Z" });
    dashboard(list([gone, scanOf()]));
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer.found).toBe(true);
    expect(answer.scans.map((s: Loose) => s.scanId)).toEqual(["scan-1"]);
  });

  it("finds nothing when every scan has lost its division", async () => {
    dashboard(list([scanOf({ division: null }), scanOf({ scanId: "s2", division: null })]));
    expect(await findScan({ divisionId: "div-1" })).toMatchObject({ ok: true, found: false });
  });
});

describe("find_scan: input validation in the handler", () => {
  it("asks for a name or an id when neither is given, without calling the dashboard", async () => {
    const calls = dashboard(list([scanOf()]));
    for (const args of [{}, { place: "" }, { place: "   " }, { place: "\t\n" }, { divisionId: "" }, { locale: "it" as const }]) {
      const answer = (await findScan(args)) as Loose;
      expect(answer.ok, JSON.stringify(args)).toBe(false);
      expect(answer.error).toContain("divisionId");
    }
    expect(calls).toHaveLength(0);
  });

  it("copes with a very long place (the schema's maximum)", async () => {
    dashboard(list([scanOf()]));
    expect(await findScan({ place: "x".repeat(200) })).toMatchObject({ ok: true, found: false });
  });
});

describe("find_scan: upstream failures", () => {
  it("passes a 4xx refusal through with its message", async () => {
    dashboard(() => Response.json({ ok: false, error: "invalid divisionId" }, { status: 400 }));
    expect(await findScan({ divisionId: "bad" })).toEqual({ ok: false, status: 400, error: "invalid divisionId" });
  });

  it("answers 404 with a generic message when the body is not JSON", async () => {
    dashboard(() => new Response("<html>nope</html>", { status: 404 }));
    expect(await findScan({ place: "Verona" })).toEqual({ ok: false, status: 404, error: "The audit service answered 404." });
  });

  it("passes a 429 through with the wait from the body", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }));
    const answer = (await findScan({ place: "Verona" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 429, error: "slow down", retryAfterSeconds: 42 });
    expect(answer.hint).toMatch(/retryAfterSeconds/);
  });

  it("passes a 429 through with the wait from the Retry-After header", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "Retry-After": "17", "Content-Type": "application/json" } }));
    expect(await findScan({ place: "Verona" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 17 });
  });

  it("ignores a Retry-After that is not a positive number", async () => {
    for (const value of ["0", "-5", "soon"]) {
      dashboard(() => new Response("{}", { status: 429, headers: { "Retry-After": value } }));
      const answer = (await findScan({ place: "Verona" })) as Loose;
      expect(answer.retryAfterSeconds, value).toBeUndefined();
    }
  });

  it("passes a 500 and a 503 through", async () => {
    dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect(await findScan({ place: "Verona" })).toEqual({ ok: false, status: 500, error: "boom" });
    dashboard(() => Response.json({ ok: false, error: "paused", retryAfterSeconds: 30 }, { status: 503 }));
    expect(await findScan({ place: "Verona" })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 30 });
  });

  it("answers the unreachable message on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await findScan({ place: "Verona" })).toEqual(UNREACHABLE);
  });

  it("answers the unreachable message when the call is aborted by a timeout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
      ),
    );
    const context = { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", deadline: Date.now() + 200 };
    const begun = Date.now();
    const answer = await withToolContext(context, () => findScan({ place: "Verona" }));
    expect(answer).toEqual(UNREACHABLE);
    expect(Date.now() - begun).toBeLessThan(1500);
  });

  it("treats a missing scans array as no scans", async () => {
    dashboard(() => Response.json({ ok: true }));
    expect(await findScan({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("does not throw on a 200 with a body that is not JSON", async () => {
    dashboard(() => new Response("<html>gateway</html>", { status: 200 }));
    const answer = (await findScan({ place: "Verona" }).catch((e) => ({ threw: String(e) }))) as Loose;
    expect(answer.threw).toBeUndefined();
    expect(answer.ok).toBe(false);
  });

  it("does not cache a failure for the next call", async () => {
    dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    await findScan({ place: "Verona" });
    dashboard(list([scanOf()]));
    expect(((await findScan({ place: "Verona" })) as Loose).found).toBe(true);
  });

  it("reads the same list once for repeated calls (the dashboard read is cached)", async () => {
    const calls = dashboard(list([scanOf()]));
    await findScan({ place: "Verona" });
    await findScan({ place: "Padova" });
    expect(calls).toHaveLength(1);
  });
});

describe("find_scan: through /mcp", () => {
  const rpc = (body: object, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    });
  const call = (args: unknown, headers?: Record<string, string>) =>
    mcpHandler(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_scan", arguments: args } }, headers));

  it("returns the answer as structured content", async () => {
    dashboard(list([scanOf()]));
    const body = await (await call({ place: "Verona" })).json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, found: true });
    expect(body.result.structuredContent.scans[0].scanId).toBe("scan-1");
  });

  it("flags a missing place and id as an error result", async () => {
    dashboard(list([]));
    const body = await (await call({})).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.ok).toBe(false);
  });

  it("rejects schema violations before the handler runs", async () => {
    const calls = dashboard(list([]));
    for (const args of [{ place: "x".repeat(201) }, { place: "" }, { place: 5 }, { locale: "fr", place: "Verona" }, { divisionId: "d".repeat(101) }]) {
      const res = await call(args);
      const body = await res.json();
      const failed = res.status >= 400 || body.error || body.result?.isError;
      expect(failed, JSON.stringify(args)).toBeTruthy();
    }
    expect(calls).toHaveLength(0);
  });

  it("requires a credential", async () => {
    const calls = dashboard(list([scanOf()]));
    expect((await call({ place: "Verona" }, {})).status).toBe(401);
    expect((await call({ place: "Verona" }, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("returns an upstream failure as an error result, not a protocol error", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 9 }, { status: 429 }));
    const body = await (await call({ place: "Verona" })).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 9 });
  });

  it("returns an error result, not a protocol error, when the dashboard sends malformed JSON with a 200", async () => {
    dashboard(() => new Response("not json", { status: 200 }));
    const res = await call({ place: "Verona" });
    const body = await res.json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(true);
  });
});
