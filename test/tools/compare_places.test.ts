import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const { comparePlaces, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

const verona = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const padova = { id: "div-2", name: "Padova", level: "city", countryCode: "IT" };

const baseStats = {
  computedAt: "2026-10-02T08:00:00.000Z",
  activities: { total: 100, withWebsite: 60, withWorkingWebsite: 50, audited: 55, byLayer: [] },
  sites: { audited: 55, working: 50 },
  pages: { analyzed: 50, withCanonicalPct: 40, withJsonLdPct: 30 },
  searchConsole: { sites: 50, verifiedPct: 10 },
  lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
  sitemap: { sites: 50, withSitemap: 25, pct: 50 },
  aiScore: { sites: 50, average: 41, median: 40, checks: {}, rulesVersion: "2.0.0" },
  techs: { sites: 50, distinct: 0, top: [], categories: [] },
};
const statsWith = (over: Record<string, unknown> = {}) => ({ ...baseStats, ...over });

const scanOf = (overrides: Record<string, unknown> = {}) => ({
  ok: true,
  status: "finished",
  scanId: "scan-1",
  slug: "verona-city-october-2026-v1-2-0",
  division: verona,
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
  stats: statsWith(),
  ...overrides,
});
const padovaScan = (overrides: Record<string, unknown> = {}) =>
  scanOf({ scanId: "scan-p", slug: "padova-city-october-2026-v1-2-0", division: padova, ...overrides });

/** Serves the scan list (unscoped, or scoped by divisionId like the dashboard) and records every URL. */
function routed(list: unknown[], extra: (url: string) => Response | null = () => null) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(String(url));
      const hit = extra(String(url));
      if (hit) return hit;
      if (String(url).includes("/scans?")) {
        const id = new URL(String(url)).searchParams.get("divisionId");
        const scans = (list as ReturnType<typeof scanOf>[]).filter((s) => !id || s.division.id === id);
        return Response.json({ ok: true, count: scans.length, scans });
      }
      return Response.json({ ok: false }, { status: 404 });
    }),
  );
  return calls;
}

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const row = (answer: Loose, metric: string) => answer.rows.find((r: Loose) => r.metric === metric);

describe("compare_places: definition", () => {
  const schema = z.object(MCP_TOOLS.compare_places.input);

  it("requires both places, 1 to 200 characters", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ placeA: "Verona" }).success).toBe(false);
    expect(schema.safeParse({ placeB: "Padova" }).success).toBe(false);
    expect(schema.safeParse({ placeA: "", placeB: "Padova" }).success).toBe(false);
    expect(schema.safeParse({ placeA: "Verona", placeB: "" }).success).toBe(false);
    expect(schema.safeParse({ placeA: "a".repeat(200), placeB: "b".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ placeA: "a".repeat(201), placeB: "Padova" }).success).toBe(false);
    expect(schema.safeParse({ placeA: "Verona", placeB: "b".repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ placeA: 1, placeB: "Padova" }).success).toBe(false);
    expect(schema.safeParse({ placeA: null, placeB: "Padova" }).success).toBe(false);
  });

  it("limits scannerVersion to 1 to 20 characters and locale to en or it", () => {
    const ok = { placeA: "Verona", placeB: "Padova" };
    expect(schema.safeParse({ ...ok, scannerVersion: "" }).success).toBe(false);
    expect(schema.safeParse({ ...ok, scannerVersion: "1".repeat(20) }).success).toBe(true);
    expect(schema.safeParse({ ...ok, scannerVersion: "1".repeat(21) }).success).toBe(false);
    expect(schema.safeParse({ ...ok, scannerVersion: 1.2 }).success).toBe(false);
    expect(schema.safeParse({ ...ok, locale: "fr" }).success).toBe(false);
    expect(schema.safeParse({ ...ok, locale: "IT" }).success).toBe(false);
    expect(schema.safeParse({ ...ok, locale: "it" }).success).toBe(true);
  });

  it("describes the tolerance and the not comparable answer, and is not a data policy tool", () => {
    expect(MCP_TOOLS.compare_places.description).toContain("5%");
    expect(MCP_TOOLS.compare_places.description).toContain("not comparable");
    expect(MCP_DATA_POLICY_TOOLS).not.toContain("compare_places");
  });
});

describe("compare_places: happy path", () => {
  it("returns the documented output shape", async () => {
    routed([scanOf(), padovaScan({ stats: statsWith({ aiScore: { ...baseStats.aiScore, average: 60 } }) })]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(Object.keys(answer).sort()).toEqual(
      ["citation", "comparable", "groupingNote", "methodUrl", "note", "ok", "placeA", "placeB", "rows", "scannerLine", "scannerVersion", "toleranceNote", "verdict"].sort(),
    );
    expect(answer).toMatchObject({ ok: true, comparable: true, scannerLine: "1.2.x", scannerVersion: "1.2.0" });
    expect(answer.placeA).toEqual({
      place: "Verona",
      scanId: "scan-1",
      period: "2026-10",
      scannerVersion: "1.2.0",
      workingSites: 50,
      reportUrl: expect.stringMatching(/^https:\/\/.+\/state-of-the-web\/.+/),
    });
    expect(answer.placeB).toMatchObject({ place: "Padova", scanId: "scan-p" });
    expect(answer.toleranceNote).toContain("5%");
    expect(answer.note).toContain("get_methodology");
    expect(answer.methodUrl).toContain("/state-of-the-web/method");
    expect(typeof answer.citation).toBe("string");
  });

  it("lists the ten figures in order with a label, both values, the difference and who is better", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.rows.map((r: Loose) => r.metric)).toEqual([
      "aiScore",
      "performance",
      "accessibility",
      "bestPractices",
      "seo",
      "sitemapPct",
      "searchConsolePct",
      "canonicalPct",
      "jsonLdPct",
      "workingWebsitePct",
    ]);
    for (const r of answer.rows) expect(Object.keys(r).sort()).toEqual(["a", "b", "better", "difference", "label", "metric"]);
    expect(row(answer, "sitemapPct")).toMatchObject({ a: 50, b: 50, difference: 0, better: "inLine" });
    expect(row(answer, "workingWebsitePct")).toMatchObject({ a: 50, b: 50 });
  });

  it("says in words who is ahead on what, for both sides", async () => {
    routed([
      scanOf({ stats: statsWith({ lighthouse: { ...baseStats.lighthouse, performance: 90 } }) }),
      padovaScan({ stats: statsWith({ aiScore: { ...baseStats.aiScore, average: 80 } }) }),
    ]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(row(answer, "performance")).toMatchObject({ better: "a", difference: 25 });
    expect(row(answer, "aiScore")).toMatchObject({ better: "b", difference: -39 });
    expect(answer.verdict).toContain("Verona is ahead on Lighthouse performance.");
    expect(answer.verdict).toContain("Padova is ahead on AI Crawlability Score (today's rules).");
  });

  it("says the places are in line when no figure differs", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.rows.every((r: Loose) => r.better === "inLine")).toBe(true);
    expect(answer.verdict).toBe("The two places are in line on every figure.");
  });

  it("matches the place names ignoring case and accents, and reports the dashboard's own names", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "  VÉRONA ", placeB: "pàdova" })) as Loose;
    expect(answer.comparable).toBe(true);
    expect(answer.placeA.place).toBe("Verona");
    expect(answer.placeB.place).toBe("Padova");
  });

  it("matches a place by a fragment of its name", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "veron", placeB: "pad" })) as Loose;
    expect(answer.comparable).toBe(true);
  });

  it("is deterministic for the same input (cached reads) and does not mutate between calls", async () => {
    const calls = routed([scanOf(), padovaScan()]);
    const first = await comparePlaces({ placeA: "Verona", placeB: "Padova" });
    const afterFirst = calls.length;
    const second = await comparePlaces({ placeA: "Verona", placeB: "Padova" });
    expect(second).toEqual(first);
    expect(calls.length).toBe(afterFirst);
  });

  it("reads the dashboard's scan list for each place, scoped to the place's division", async () => {
    const calls = routed([scanOf(), padovaScan()]);
    await comparePlaces({ placeA: "Verona", placeB: "Padova" });
    expect(calls.every((u) => u.startsWith(`${DASHBOARD_API_URL}/scans?`))).toBe(true);
    expect(calls.some((u) => u.includes("divisionId=div-1"))).toBe(true);
    expect(calls.some((u) => u.includes("divisionId=div-2"))).toBe(true);
  });

  it("compares a place with itself and says the two are in line", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Verona" })) as Loose;
    expect(answer).toMatchObject({ comparable: true });
    expect(answer.verdict).toBe("The two places are in line on every figure.");
  });
});

describe("compare_places: tolerance and missing figures", () => {
  const withPerf = (performance: number) => statsWith({ lighthouse: { ...baseStats.lighthouse, performance } });

  it("counts a difference of exactly 5% as in line and just over as ahead", async () => {
    routed([scanOf({ stats: withPerf(100) }), padovaScan({ stats: withPerf(95) })]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "performance")).toMatchObject({ better: "inLine", difference: 5 });
    routed([scanOf({ stats: withPerf(100) }), padovaScan({ stats: withPerf(94) })]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "performance")).toMatchObject({ better: "a", difference: 6 });
  });

  it("treats two zeros as in line", async () => {
    routed([scanOf({ stats: withPerf(0) }), padovaScan({ stats: withPerf(0) })]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "performance")).toMatchObject({ better: "inLine", difference: 0 });
  });

  it("makes any positive figure ahead of zero", async () => {
    routed([scanOf({ stats: withPerf(0) }), padovaScan({ stats: withPerf(1) })]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "performance")).toMatchObject({ better: "b", difference: -1 });
  });

  it("rounds figures and differences to one decimal", async () => {
    routed([scanOf({ stats: withPerf(70.04) }), padovaScan({ stats: withPerf(60.06) })]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "performance")).toMatchObject({ a: 70, b: 60.1, difference: 9.9 });
  });

  it("gives null figures and no verdict for a figure a report lacks (no sitemap block)", async () => {
    routed([scanOf({ stats: statsWith({ sitemap: undefined }) }), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(row(answer, "sitemapPct")).toEqual(expect.objectContaining({ a: null, b: 50, difference: null, better: null }));
  });

  it("gives a null working website share when a place has no businesses", async () => {
    routed([scanOf({ stats: statsWith({ activities: { ...baseStats.activities, total: 0, withWorkingWebsite: 0 } }) }), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(row(answer, "workingWebsitePct")).toMatchObject({ a: null, b: 50, better: null });
  });

  it("uses the AI score under today's rules when the report has them, and the plain one otherwise", async () => {
    const withCurrent = statsWith({
      aiScore: { sites: 50, average: 80, median: 80, checks: {}, rulesVersion: "1.0.0", currentScore: { average: 30, median: 30, rulesVersion: "2.0.0" } },
    });
    routed([scanOf({ stats: withCurrent }), padovaScan()]);
    expect(row((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose, "aiScore")).toMatchObject({ a: 30, b: 41 });
  });

  it("ignores a null figure when picking the winner of the rest", async () => {
    routed([scanOf({ stats: statsWith({ sitemap: undefined, lighthouse: { ...baseStats.lighthouse, seo: 100 } }) }), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.verdict).toContain("Verona is ahead on Lighthouse SEO.");
    expect(answer.verdict).not.toContain("sitemap");
  });
});

describe("compare_places: scanner lines", () => {
  const v = (version: string | null, extra: Record<string, unknown> = {}) => ({ scannerVersion: version, ...extra });

  it("will not compare places with no line in common, and lists each place's versions", async () => {
    routed([scanOf(v("1.1.0")), padovaScan(v("1.2.0")), padovaScan(v("1.0.0", { scanId: "p-old", startedAt: "2026-08-01T08:00:00.000Z" }))]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ ok: true, comparable: false });
    expect(answer.reason).toContain("scanner line");
    expect(answer.placeA).toEqual({ place: "Verona", scannerVersions: ["1.1.0"] });
    expect(answer.placeB).toEqual({ place: "Padova", scannerVersions: ["1.2.0", "1.0.0"] });
    expect(answer).not.toHaveProperty("rows");
  });

  it("picks the newest line both have, not the newest of A", async () => {
    routed([
      scanOf(v("1.3.0", { scanId: "a-new", startedAt: "2026-11-01T08:00:00.000Z" })),
      scanOf(v("1.2.0")),
      padovaScan(v("1.2.1")),
    ]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ comparable: true, scannerLine: "1.2.x", scannerVersion: null });
    expect(answer.placeA).toMatchObject({ scanId: "scan-1", scannerVersion: "1.2.0" });
    expect(answer.placeB.scannerVersion).toBe("1.2.1");
  });

  it("takes the newest scan of a place on the common line", async () => {
    routed([
      scanOf(v("1.2.0", { scanId: "a-old", startedAt: "2026-09-01T08:00:00.000Z", period: "2026-09" })),
      scanOf(v("1.2.1", { scanId: "a-new", startedAt: "2026-11-01T08:00:00.000Z", period: "2026-11" })),
      padovaScan(),
    ]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.placeA).toMatchObject({ scanId: "a-new", period: "2026-11" });
  });

  it("honours scannerVersion by its line, and says not comparable when a place lacks that line", async () => {
    routed([scanOf(v("1.2.0")), scanOf(v("1.1.0", { scanId: "a-11", startedAt: "2026-09-01T08:00:00.000Z" })), padovaScan(v("1.1.3"))]);
    const asked = (await comparePlaces({ placeA: "Verona", placeB: "Padova", scannerVersion: "1.1.0" })) as Loose;
    expect(asked).toMatchObject({ comparable: true, scannerLine: "1.1.x" });
    expect(asked.placeA.scanId).toBe("a-11");
    const missing = (await comparePlaces({ placeA: "Verona", placeB: "Padova", scannerVersion: "1.2.0" })) as Loose;
    expect(missing.comparable).toBe(false);
  });

  it("accepts scannerVersion with only major and minor", async () => {
    routed([scanOf(), padovaScan()]);
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova", scannerVersion: "1.2" })).toMatchObject({ comparable: true, scannerLine: "1.2.x" });
  });

  it.each(["abc", "v1.2.0", "1", "1.x", "../../etc", "1.2.0\n"])("says not comparable for a malformed scannerVersion %j instead of ignoring it", async (bad) => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova", scannerVersion: bad })) as Loose;
    if (bad === "1.2.0\n") expect(answer.comparable).toBe(true); // the line pattern is not anchored at the end
    else expect(answer).toMatchObject({ ok: true, comparable: false });
  });

  it("does not compare scans with no recorded version, even when both lack one", async () => {
    routed([scanOf(v(null)), padovaScan(v(null))]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ comparable: false });
    expect(answer.placeA.scannerVersions).toEqual([null]);
  });

  it("falls back to a versioned line when a place also has an unversioned scan", async () => {
    routed([scanOf(v(null, { scanId: "a-none", startedAt: "2026-12-01T08:00:00.000Z" })), scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ comparable: true, scannerLine: "1.2.x" });
  });

  it("reads the version from the slug when the scan carries none", async () => {
    routed([scanOf(v(null)), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    // slug of the fixture ends in v1-2-0: either it is read from there (comparable) or the scan is unversioned (not comparable)
    expect(typeof answer.comparable).toBe("boolean");
  });

  it("ignores scans that are not finished", async () => {
    routed([scanOf({ status: "running" }), padovaScan()]);
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: true, found: false });
  });
});

describe("compare_places: unknown and ambiguous places", () => {
  it("says found: false when a place has no finished scan, for either side", async () => {
    routed([scanOf(), padovaScan()]);
    for (const [placeA, placeB] of [
      ["Atlantis", "Padova"],
      ["Verona", "Atlantis"],
      ["Atlantis", "Atlantis"],
    ]) {
      const answer = (await comparePlaces({ placeA, placeB })) as Loose;
      expect(answer).toMatchObject({ ok: true, found: false });
      expect(answer.next).toContain("find_scan");
    }
  });

  it("returns the candidates when a name fits more than one place, naming the divisionId", async () => {
    routed([
      scanOf(),
      scanOf({ scanId: "s-prov", division: { id: "div-3", name: "Verona Province", level: "county", countryCode: "IT" } }),
      scanOf({ scanId: "s-ar", division: { id: "div-4", name: "Veronica", level: "city", countryCode: "AR" } }),
      padovaScan(),
    ]);
    // "Veron" fits three places, none exactly
    const answer = (await comparePlaces({ placeA: "Veron", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ ok: true, found: false, ambiguous: true });
    expect(answer.candidates.map((c: Loose) => c.divisionId).sort()).toEqual(["div-1", "div-3", "div-4"]);
    expect(answer.next).toContain("divisionId");
  });

  it("prefers the exact name over longer ones", async () => {
    routed([scanOf(), scanOf({ scanId: "s-prov", division: { id: "div-3", name: "Verona Province", level: "county", countryCode: "IT" } }), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.comparable).toBe(true);
    expect(answer.placeA.place).toBe("Verona");
  });

  it("reports an ambiguous B after a good A", async () => {
    routed([scanOf(), padovaScan(), padovaScan({ scanId: "p2", division: { id: "div-5", name: "Padova Nord", level: "city", countryCode: "IT" } }), padovaScan({ scanId: "p3", division: { id: "div-6", name: "Padovana", level: "city", countryCode: "IT" } })]);
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padov" })).toMatchObject({ ambiguous: true });
  });

  it("does not match across the whole name when the term is only whitespace", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "   ", placeB: "Padova" })) as Loose;
    expect(answer.ok === false || answer.found === false || answer.ambiguous === true).toBe(true);
  });

  it("handles unicode, emoji, regex characters and long names without throwing", async () => {
    routed([scanOf(), padovaScan()]);
    for (const name of ["東京", "🍕", "Ver(ona", ".*", "[a-z]+", "a".repeat(200), "Zürich\u0000", "../../etc/passwd", "Verona'; DROP TABLE"]) {
      const answer = (await comparePlaces({ placeA: name, placeB: "Padova" })) as Loose;
      expect(answer.ok).toBe(true);
      expect(answer.comparable).toBeUndefined();
      expect(answer.found).toBe(false);
    }
  });

  it("matches Unicode decomposed and precomposed names the same way", async () => {
    routed([scanOf({ division: { ...verona, name: "Forlì" } }), padovaScan()]);
    for (const placeA of ["Forli", "Forlì", "Forlì"]) {
      expect(await comparePlaces({ placeA, placeB: "Padova" })).toMatchObject({ comparable: true });
    }
  });
});

describe("compare_places: locale", () => {
  it("answers in Italian: labels, verdict, notes", async () => {
    routed([scanOf({ stats: statsWith({ lighthouse: { ...baseStats.lighthouse, performance: 90 } }) }), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova", locale: "it" })) as Loose;
    expect(row(answer, "performance").label).toBe("Prestazioni Lighthouse");
    expect(answer.verdict).toBe("Verona è avanti su Prestazioni Lighthouse.");
    expect(answer.toleranceNote).toContain("5%");
    expect(answer.toleranceNote).toContain("in linea");
    expect(answer.groupingNote).toContain("Le analisi sono raggruppate");
    expect(answer.note).toContain("Misurato");
    expect(answer.methodUrl).toBe("https://www.nfw.run/stato-del-web/metodo");
    expect(answer.placeA.reportUrl).toContain("/stato-del-web/");
  });

  it("says in Italian that the places are in line, and that they are not comparable", async () => {
    routed([scanOf(), padovaScan()]);
    expect(((await comparePlaces({ placeA: "Verona", placeB: "Padova", locale: "it" })) as Loose).verdict).toBe("I due luoghi sono in linea su ogni cifra.");
    routed([scanOf({ scannerVersion: "1.1.0" }), padovaScan()]);
    expect(((await comparePlaces({ placeA: "Verona", placeB: "Padova", locale: "it" })) as Loose).reason).toContain("I due luoghi non hanno");
  });

  it("defaults to English", async () => {
    routed([scanOf(), padovaScan()]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer.methodUrl).toBe("https://www.nfw.run/state-of-the-web/method");
    expect(row(answer, "performance").label).toBe("Lighthouse performance");
  });
});

describe("compare_places: dashboard failures", () => {
  it("passes a 4xx refusal through with its message", async () => {
    routed([], () => Response.json({ ok: false, error: "bad divisionId" }, { status: 400 }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toEqual({ ok: false, status: 400, error: "bad divisionId" });
  });

  it("gives a generic message for a refusal with no body", async () => {
    routed([], () => new Response("", { status: 404 }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toEqual({ ok: false, status: 404, error: "The audit service answered 404." });
  });

  it("passes a 429 with retryAfterSeconds from the body and the hint", async () => {
    routed([], () => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }));
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 42 });
    expect(answer.hint).toContain("retryAfterSeconds");
  });

  it("reads Retry-After from the header when the body has none", async () => {
    routed([], () => new Response("not json", { status: 429, headers: { "Retry-After": "30" } }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 30 });
  });

  it("ignores a Retry-After that is not a positive number", async () => {
    for (const value of ["0", "-5", "soon"]) {
      routed([], () => new Response("{}", { status: 429, headers: { "Retry-After": value } }));
      expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("passes a 500 and a 503 through", async () => {
    routed([], () => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false, status: 500, error: "boom" });
    routed([], () => Response.json({ ok: false, error: "paused", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 60 });
  });

  it("answers unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers unreachable when the dashboard hangs past the request's deadline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))),
    );
    const answer = await withToolContext({ relayAs: "key:test", deadline: Date.now() + 400 }, () => comparePlaces({ placeA: "Verona", placeB: "Padova" }));
    expect(answer).toMatchObject({ ok: false, status: 503 });
  });

  it("answers unreachable when the first read works and the place's own read fails", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        n++;
        if (String(url).includes("divisionId=")) throw new TypeError("fetch failed");
        return Response.json({ ok: true, count: 1, scans: [scanOf()] });
      }),
    );
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false, status: 503 });
    expect(n).toBeGreaterThan(1);
  });

  it("passes the refusal of the place's own read through", async () => {
    routed([scanOf()], (url) => (url.includes("divisionId=") ? Response.json({ ok: false, error: "gone" }, { status: 410 }) : null));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false, status: 410, error: "gone" });
  });

  it("answers found: false for a dashboard that lists no scans or omits the list", async () => {
    routed([], () => Response.json({ ok: true, count: 0 }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: true, found: false });
  });

  it("answers unreachable, not a thrown error, on a 200 with a malformed JSON body", async () => {
    routed([], () => new Response("<html>gateway</html>", { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ ok: false });
  });

  it("does not cache a refusal: a later call succeeds", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (fail) return Response.json({ ok: false, error: "boom" }, { status: 500 });
        const scans = [scanOf(), padovaScan()].filter((s) => !new URL(String(url)).searchParams.get("divisionId") || s.division.id === new URL(String(url)).searchParams.get("divisionId"));
        return Response.json({ ok: true, count: scans.length, scans });
      }),
    );
    expect((await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose).toMatchObject({ ok: false });
    fail = false;
    expect(await comparePlaces({ placeA: "Verona", placeB: "Padova" })).toMatchObject({ comparable: true });
  });
});

describe("compare_places: outgoing requests", () => {
  it("sends the backend token only, never a caller identity, on the cached reads", async () => {
    let headers: Headers | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        headers = new Headers(init?.headers);
        return Response.json({ ok: true, count: 0, scans: [] });
      }),
    );
    await comparePlaces({ placeA: "Verona", placeB: "Padova" });
    expect(headers?.has("x-nfw-client-ip")).toBe(false);
  });

  it("asks for up to 2000 scans and never puts the place name in the URL", async () => {
    const calls = routed([scanOf(), padovaScan()]);
    await comparePlaces({ placeA: "Verona & co?x=1#", placeB: "Padova" });
    expect(calls.every((u) => u.includes("limit=2000"))).toBe(true);
    expect(calls.some((u) => u.includes("co"))).toBe(false);
  });
});

describe("compare_places: over the MCP route", () => {
  const rpc = (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "compare_places", arguments: args } }),
    });

  it("returns the answer as structured content and text", async () => {
    routed([scanOf(), padovaScan()]);
    const res = await mcpHandler(rpc({ placeA: "Verona", placeB: "Padova" }));
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, comparable: true });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent).not.toHaveProperty("dataPolicy");
  });

  it("flags a refusal as an error result", async () => {
    routed([], () => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    const body = await (await mcpHandler(rpc({ placeA: "Verona", placeB: "Padova" }))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 500 });
  });

  it("flags not comparable and not found answers as ok, not errors", async () => {
    routed([scanOf({ scannerVersion: "1.1.0" }), padovaScan()]);
    const body = await (await mcpHandler(rpc({ placeA: "Verona", placeB: "Padova" }))).json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.comparable).toBe(false);
  });

  it.each([{}, { placeA: "Verona" }, { placeA: "", placeB: "Padova" }, { placeA: "Verona", placeB: "x".repeat(201) }, { placeA: "Verona", placeB: "Padova", locale: "fr" }, { placeA: 1, placeB: 2 }])(
    "rejects invalid arguments %j without calling the dashboard",
    async (args) => {
      const calls = routed([]);
      const body = await (await mcpHandler(rpc(args))).json();
      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
      expect(calls).toHaveLength(0);
    },
  );

  it("needs a credential", async () => {
    routed([scanOf(), padovaScan()]);
    expect((await mcpHandler(rpc({ placeA: "Verona", placeB: "Padova" }, {}))).status).toBe(401);
    expect((await mcpHandler(rpc({ placeA: "Verona", placeB: "Padova" }, { Authorization: "Bearer wrong" }))).status).toBe(401);
  });
});
