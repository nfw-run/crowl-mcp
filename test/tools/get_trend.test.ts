import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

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

const { getTrend, scannerLine, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, PLACE_METRICS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

const division = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const stats = (ai = 41, over: Record<string, unknown> = {}) => ({
  computedAt: "2026-10-02T08:00:00.000Z",
  activities: { total: 100, withWebsite: 60, withWorkingWebsite: 50, audited: 55, byLayer: [] },
  sites: { audited: 55, working: 50 },
  pages: { analyzed: 50, withCanonicalPct: 40.04, withJsonLdPct: 30 },
  searchConsole: { sites: 50, verifiedPct: 10 },
  lighthouse: { sites: 50, performance: 65.26, accessibility: 80, bestPractices: 85, seo: 90 },
  sitemap: { sites: 50, withSitemap: 25, pct: 50 },
  aiScore: { sites: 50, average: ai, median: ai - 1, checks: {}, rulesVersion: "2.0.0" },
  ...over,
});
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
  stats: stats(),
  ...overrides,
});
const at = (id: string, version: string | null, month: string, ai: number, over: Record<string, unknown> = {}) =>
  scanOf({ scanId: id, period: `2026-${month}`, startedAt: `2026-${month}-01T08:00:00.000Z`, scannerVersion: version, stats: stats(ai), ...over });

/** Stubs fetch with the scan list; records every url. */
function listing(list: unknown[] | ((url: string) => Response)) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(String(url));
      if (typeof list === "function") return list(String(url));
      const all = list as { division: { id: string } }[];
      const divisionId = new URL(String(url)).searchParams.get("divisionId");
      const scans = divisionId ? all.filter((s) => s.division.id === divisionId) : all;
      return Response.json({ ok: true, count: scans.length, scans });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("get_trend: definition", () => {
  const schema = z.object(MCP_TOOLS.get_trend.input);

  it("takes optional place, divisionId, metric and locale only", () => {
    expect(Object.keys(MCP_TOOLS.get_trend.input).sort()).toEqual(["divisionId", "locale", "metric", "place"]);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ place: "Verona" }).success).toBe(true);
  });

  it("bounds place to 1..200 and divisionId to 1..100 characters", () => {
    expect(schema.safeParse({ place: "" }).success).toBe(false);
    expect(schema.safeParse({ place: "a".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ place: "a".repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ divisionId: "" }).success).toBe(false);
    expect(schema.safeParse({ divisionId: "d".repeat(100) }).success).toBe(true);
    expect(schema.safeParse({ divisionId: "d".repeat(101) }).success).toBe(false);
    expect(schema.safeParse({ place: 5 }).success).toBe(false);
    expect(schema.safeParse({ place: null }).success).toBe(false);
  });

  it("accepts unicode place names and rejects unknown metrics and locales", () => {
    expect(schema.safeParse({ place: "Forlì-Cesena 東京 🏙️" }).success).toBe(true);
    for (const metric of PLACE_METRICS) expect(schema.safeParse({ metric }).success).toBe(true);
    expect(schema.safeParse({ metric: "speed" }).success).toBe(false);
    expect(schema.safeParse({ metric: "AISCORE" }).success).toBe(false);
    expect(schema.safeParse({ locale: "fr" }).success).toBe(false);
    expect(schema.safeParse({ locale: "IT" }).success).toBe(false);
    expect(schema.safeParse({ locale: "it" }).success).toBe(true);
  });
});

describe("scannerLine", () => {
  it("maps a version to its major.minor line, and an unrecorded or malformed one to null", () => {
    expect(scannerLine("1.2.1")).toBe("1.2");
    expect(scannerLine("1.2.0")).toBe("1.2");
    expect(scannerLine("1.2")).toBe("1.2");
    expect(scannerLine("10.20.30")).toBe("10.20");
    expect(scannerLine(null)).toBeNull();
    expect(scannerLine(undefined)).toBeNull();
    expect(scannerLine("")).toBeNull();
    expect(scannerLine("beta")).toBeNull();
    expect(scannerLine("v1.2.0")).toBeNull();
  });
});

describe("get_trend: happy path", () => {
  it("returns the documented shape for a place scanned once", async () => {
    listing([scanOf()]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer).toMatchObject({
      ok: true,
      place: "Verona",
      metric: "aiScore",
      series: [{ scannerLine: "1.2.x", scannerVersions: ["1.2.0"], points: [{ period: "2026-10", scanId: "scan-1", scannerVersion: "1.2.0", value: 41, workingSites: 50 }] }],
    });
    expect(answer.note).toContain("single scan");
    expect(answer.citation).toContain("Overture Maps Foundation, overturemaps.org");
    expect(answer.methodUrl).toBe("https://www.nfw.run/state-of-the-web/method");
  });

  it("orders points oldest first within a series whatever order the dashboard lists them", async () => {
    listing([at("c", "1.2.1", "12", 50), at("a", "1.2.0", "10", 40), at("b", "1.2.0", "11", 45)]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series).toHaveLength(1);
    expect(answer.series[0].points.map((p: Loose) => [p.scanId, p.value])).toEqual([["a", 40], ["b", 45], ["c", 50]]);
    expect(answer.series[0].scannerVersions).toEqual(["1.2.0", "1.2.1"]);
    expect(answer.note).toContain("Compare points only within one series");
  });

  it("orders by startedAt, not by period", async () => {
    listing([at("late", "1.2.0", "10", 1, { startedAt: "2026-10-20T00:00:00.000Z" }), at("early", "1.2.0", "10", 2, { startedAt: "2026-10-05T00:00:00.000Z" })]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series[0].points.map((p: Loose) => p.scanId)).toEqual(["early", "late"]);
  });

  it("keeps a new minor version as a separate series and says no trend when each line has one scan", async () => {
    listing([at("a", "1.1.0", "09", 35), at("b", "1.2.0", "10", 41)]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series.map((s: Loose) => s.scannerLine).sort()).toEqual(["1.1.x", "1.2.x"]);
    expect(answer.note).toContain("no trend to read yet");
  });

  it("keeps an unversioned scan as its own series with a null line", async () => {
    listing([at("a", null, "08", 20), at("b", "1.2.0", "10", 41), at("c", null, "09", 25)]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    const none = answer.series.find((s: Loose) => s.scannerLine === null);
    expect(none.points.map((p: Loose) => p.scanId)).toEqual(["a", "c"]);
    expect(none.scannerVersions).toEqual([null]);
    expect(answer.note).toContain("A series with no scannerLine");
  });

  it("treats a malformed version as the unversioned series but still reports it on the point", async () => {
    listing([at("a", "beta", "08", 20)]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series[0]).toMatchObject({ scannerLine: null, scannerVersions: ["beta"] });
    expect(answer.series[0].points[0].scannerVersion).toBe("beta");
  });

  it("excludes scans that are not finished, and scans of other places", async () => {
    listing([
      at("ok", "1.2.0", "10", 41),
      at("running", "1.2.0", "11", 99, { status: "running" }),
      at("failed", "1.2.0", "09", 98, { status: "interrupted" }),
      at("other", "1.2.0", "10", 97, { division: { ...division, id: "div-9", name: "Verona Nord" } }),
    ]);
    // "Verona" is an exact name of div-1 only, so the longer name does not make it ambiguous
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series).toHaveLength(1);
    expect(answer.series[0].points.map((p: Loose) => p.scanId)).toEqual(["ok"]);
  });

  it("is case, accent and whitespace insensitive on the place name", async () => {
    listing([scanOf({ division: { ...division, id: "d-f", name: "Forlì" } })]);
    const answer = (await getTrend({ place: "  FORLI " })) as Loose;
    expect(answer).toMatchObject({ ok: true, place: "Forlì" });
  });

  it("matches a partial name when it fits one place", async () => {
    listing([scanOf()]);
    expect(await getTrend({ place: "ver" })).toMatchObject({ ok: true, place: "Verona" });
  });

  it("reads a place by divisionId, scoped to it, without a name", async () => {
    const calls = listing([scanOf(), at("p", "1.2.0", "10", 60, { division: { ...division, id: "div-2", name: "Padova" } })]);
    const answer = (await getTrend({ divisionId: "div-2" })) as Loose;
    expect(answer.place).toBe("Padova");
    expect(calls.every((c) => c.startsWith(`${DASHBOARD_API_URL}/scans?`) && c.includes("divisionId=div-2") && c.includes("limit=2000"))).toBe(true);
  });

  it("reads the whole list to find a place by name, then the place's own scans", async () => {
    const calls = listing([scanOf()]);
    await getTrend({ place: "Verona" });
    expect(calls[0]).not.toContain("divisionId");
    expect(calls.some((c) => c.includes("divisionId=div-1"))).toBe(true);
  });

  it("with both place and divisionId, the id scopes the search and the name narrows it", async () => {
    listing([scanOf()]);
    expect(await getTrend({ place: "Verona", divisionId: "div-1" })).toMatchObject({ ok: true, place: "Verona" });
    expect(await getTrend({ place: "Padova", divisionId: "div-1" })).toMatchObject({ ok: true, found: false });
  });
});

describe("get_trend: metrics", () => {
  const full = stats(41, {
    aiScore: { sites: 50, average: 30, median: 29, checks: {}, rulesVersion: "1.0.0", currentScore: { rulesVersion: "2.0.0", average: 41.26, median: 40.04, checks: {} } },
  });
  const expected: Record<string, number> = {
    aiScore: 41.3,
    aiScoreMedian: 40,
    performance: 65.3,
    accessibility: 80,
    bestPractices: 85,
    seo: 90,
    sitemapPct: 50,
    searchConsolePct: 10,
    canonicalPct: 40,
    jsonLdPct: 30,
    workingWebsitePct: 50,
  };
  for (const metric of PLACE_METRICS) {
    it(`reads ${metric}, rounded to one decimal, under today's AI rules when the scan has them`, async () => {
      listing([scanOf({ stats: full })]);
      const answer = (await getTrend({ place: "Verona", metric })) as Loose;
      expect(answer.metric).toBe(metric);
      expect(answer.series[0].points[0].value).toBe(expected[metric]);
    });
  }

  it("falls back to the scan-time AI score when there is no currentScore", async () => {
    listing([scanOf()]);
    const answer = (await getTrend({ place: "Verona", metric: "aiScoreMedian" })) as Loose;
    expect(answer.series[0].points[0].value).toBe(40);
  });

  it("gives null, not zero or a crash, for a figure the scan lacks", async () => {
    const lacking = stats(41, { sitemap: undefined, lighthouse: { sites: 0, performance: null, accessibility: null, bestPractices: null, seo: null }, activities: { total: 0, withWebsite: 0, withWorkingWebsite: 0, audited: 0, byLayer: [] } });
    listing([scanOf({ stats: lacking })]);
    for (const metric of ["sitemapPct", "performance", "workingWebsitePct"] as const) {
      const answer = (await getTrend({ place: "Verona", metric })) as Loose;
      expect(answer.series[0].points[0].value).toBeNull();
    }
  });

  it("keeps a real 0 as 0", async () => {
    listing([scanOf({ stats: stats(0) })]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer.series[0].points[0].value).toBe(0);
  });
});

describe("get_trend: locale", () => {
  it("answers in Italian, for a trend and for no trend", async () => {
    listing([at("a", "1.2.0", "10", 40), at("b", "1.2.1", "11", 45)]);
    const trend = (await getTrend({ place: "Verona", locale: "it" })) as Loose;
    expect(trend.note).toContain("Le serie sono linee dello scanner");
    expect(trend.methodUrl).toBe("https://www.nfw.run/stato-del-web/metodo");
    listing([scanOf()]);
    const single = (await getTrend({ place: "Verona", locale: "it" })) as Loose;
    expect(single.note).toContain("non c'è ancora un andamento");
  });
});

describe("get_trend: place resolution", () => {
  it("says what to give when neither place nor divisionId is given, or the place is blank", async () => {
    const calls = listing([scanOf()]);
    for (const args of [{}, { place: "" }, { place: "   " }, { place: "\t\n" }]) {
      expect(await getTrend(args)).toMatchObject({ ok: false, error: expect.stringContaining("Give a scanId, or a place name") });
    }
    expect(calls).toHaveLength(0);
  });

  it("answers found:false when no scan matches", async () => {
    listing([scanOf()]);
    const answer = (await getTrend({ place: "Atlantis" })) as Loose;
    expect(answer).toMatchObject({ ok: true, found: false });
    expect(answer.next).toContain("No finished scan matches");
  });

  it("answers found:false for an unknown divisionId and for a place with only unfinished scans", async () => {
    listing([scanOf(), at("r", "1.2.0", "11", 1, { status: "running", division: { ...division, id: "d-2", name: "Padova" } })]);
    expect(await getTrend({ divisionId: "nope" })).toMatchObject({ ok: true, found: false });
    expect(await getTrend({ place: "Padova" })).toMatchObject({ ok: true, found: false });
  });

  it("handles an empty scan list", async () => {
    listing([]);
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("does not guess between places that fit a partial name, and lists the candidates", async () => {
    listing([
      scanOf({ division: { ...division, id: "d-a", name: "San Pietro" }, scanId: "a" }),
      scanOf({ division: { ...division, id: "d-b", name: "San Paolo" }, scanId: "b" }),
    ]);
    const answer = (await getTrend({ place: "san" })) as Loose;
    expect(answer).toMatchObject({ ok: true, found: false, ambiguous: true });
    expect(answer.candidates.map((c: Loose) => c.divisionId).sort()).toEqual(["d-a", "d-b"]);
    expect(answer.series).toBeUndefined();
  });

  it("prefers an exact name over a partial one", async () => {
    listing([
      scanOf({ division: { ...division, id: "d-a", name: "Verona" }, scanId: "a" }),
      scanOf({ division: { ...division, id: "d-b", name: "Verona Nord" }, scanId: "b" }),
    ]);
    expect(await getTrend({ place: "verona" })).toMatchObject({ ok: true, place: "Verona" });
  });

  it("does not treat regex or SQL metacharacters in the name specially", async () => {
    listing([scanOf()]);
    for (const place of [".*", "Verona'; DROP TABLE scans;--", "(", "%", "\\"]) {
      expect(await getTrend({ place })).toMatchObject({ ok: true, found: false });
    }
  });

  it("URL-encodes the divisionId sent upstream", async () => {
    const calls = listing([scanOf()]);
    await getTrend({ divisionId: "a b&c=d/é" });
    expect(calls[0]).toContain("divisionId=a+b%26c%3Dd%2F%C3%A9");
    expect(new URL(calls[0]).searchParams.get("divisionId")).toBe("a b&c=d/é");
  });

  it("copes with an oversized place name passed straight to the function", async () => {
    listing([scanOf()]);
    expect(await getTrend({ place: "x".repeat(10_000) })).toMatchObject({ ok: true, found: false });
  });
});

describe("get_trend: upstream failures", () => {
  it("passes a 429 with its retry-after header through", async () => {
    listing(() => new Response(JSON.stringify({ ok: false, error: "slow down" }), { status: 429, headers: { "Retry-After": "42", "Content-Type": "application/json" } }));
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 429, error: "slow down", retryAfterSeconds: 42 });
    expect(answer.hint).toContain("retryAfterSeconds");
  });

  it("prefers the body's retryAfterSeconds over the header", async () => {
    listing(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 7 }, { status: 429, headers: { "Retry-After": "99" } }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ status: 429, retryAfterSeconds: 7 });
  });

  it("passes a 503 and a 500 through, with a hint only for the 503", async () => {
    listing(() => Response.json({ ok: false, error: "paused" }, { status: 503, headers: { "Retry-After": "30" } }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 30, hint: expect.any(String) });
    listing(() => new Response("<html>boom</html>", { status: 500 }));
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 500, error: "The audit service answered 500." });
    expect(answer.hint).toBeUndefined();
    expect(answer.retryAfterSeconds).toBeUndefined();
  });

  it("passes 401 and 404 through", async () => {
    listing(() => Response.json({ ok: false, error: "no" }, { status: 401 }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false, status: 401 });
    listing(() => Response.json({ ok: false, error: "gone" }, { status: 404 }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false, status: 404, error: "gone" });
  });

  it("ignores a garbage or negative retry-after header", async () => {
    listing(() => new Response("{}", { status: 429, headers: { "Retry-After": "soon" } }));
    expect((await getTrend({ place: "Verona" })) as Loose).not.toHaveProperty("retryAfterSeconds");
    listing(() => new Response("{}", { status: 429, headers: { "Retry-After": "-5" } }));
    expect((await getTrend({ place: "Verona" })) as Loose).not.toHaveProperty("retryAfterSeconds");
  });

  it("answers 503 unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await getTrend({ place: "Verona" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers unreachable when the second (place scoped) read fails after the first succeeded", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (n++ === 0) return Response.json({ ok: true, count: 1, scans: [scanOf()] });
        throw new Error("reset");
      }),
    );
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false, status: 503 });
  });

  it("passes on a refusal of the second read", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => (n++ === 0 ? Response.json({ ok: true, count: 1, scans: [scanOf()] }) : Response.json({ ok: false, error: "limit" }, { status: 429, headers: { "Retry-After": "3" } }))),
    );
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 3 });
  });

  it("answers ok:false instead of throwing on malformed JSON from the dashboard", async () => {
    listing(() => new Response("not json", { status: 200 }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: false });
  });

  it("treats a list answer without a scans array as no scans", async () => {
    listing(() => Response.json({ ok: true }));
    expect(await getTrend({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("answers before the deadline when the dashboard hangs, and carries an abort signal", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            signals.push(init?.signal ?? undefined);
            if (!init?.signal) return;
            init.signal.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
    const ctx = { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", deadline: Date.now() + 300 };
    const begun = Date.now();
    const answer = await withToolContext(ctx, () => getTrend({ divisionId: "d-1" }));
    expect(Date.now() - begun).toBeLessThan(1500);
    expect(answer).toMatchObject({ ok: false, status: 503 });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("carries a non empty methodology citation", async () => {
    listing([scanOf()]);
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(typeof answer.citation).toBe("string");
    expect(answer.citation.length).toBeGreaterThan(10);
  });
});

describe("get_trend: through the route", () => {
  const call = (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_trend", arguments: args } }),
      }),
    );

  it("returns the answer as structured content", async () => {
    listing([at("a", "1.2.0", "10", 40), at("b", "1.2.1", "11", 45)]);
    const res = await call({ place: "Verona", metric: "seo" });
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, metric: "seo" });
    expect(body.result.structuredContent.series[0].points).toHaveLength(2);
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ ok: true, place: "Verona" });
  });

  it("rejects an invalid metric, an empty place and a wrong type before running", async () => {
    const calls = listing([scanOf()]);
    for (const args of [{ metric: "nope" }, { place: "" }, { place: 3 }, { divisionId: "x".repeat(101) }, { locale: "de" }]) {
      const res = await call(args);
      const body = await res.json();
      expect(body.result?.isError ?? true).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("marks a refusal or a missing place as an error or an answer consistently", async () => {
    listing(() => Response.json({ ok: false, error: "paused" }, { status: 503 }));
    const body = await (await call({ place: "Verona" })).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 503 });
  });

  it("turns malformed upstream JSON into an error result through the route, not a crash", async () => {
    listing(() => new Response("not json", { status: 200 }));
    const res = await call({ place: "Verona" });
    const body = await res.json();
    expect(body.result?.isError ?? true).toBe(true);
  });

  it("needs a credential", async () => {
    const calls = listing([scanOf()]);
    const res = await call({ place: "Verona" }, {});
    expect(res.status).toBe(401);
    const bad = await call({ place: "Verona" }, { Authorization: "Bearer wrong" });
    expect(bad.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
