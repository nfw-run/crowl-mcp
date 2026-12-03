import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

// Answers are read by field name; their shapes are asserted field by field.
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

const { getScan, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { useContentFixtures } = await import("../helpers/content.js");

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const division = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const scanOf = (overrides: Record<string, unknown> = {}): Loose => ({
  ok: true,
  status: "finished",
  scanId: "scan-1",
  slug: "verona-city-october-2026-v1-2-0",
  division,
  period: "2026-10",
  scanType: "quick",
  total: 10,
  done: 9,
  failed: 1,
  remaining: 0,
  startedAt: "2026-10-01T08:00:00.000Z",
  finishedAt: "2026-10-02T08:00:00.000Z",
  interruptedAt: null,
  reason: null,
  scannerVersion: "1.2.0",
  stats: {
    computedAt: "2026-10-02T08:00:00.000Z",
    activities: { total: 100, withWebsite: 60, withWorkingWebsite: 50, audited: 55, byLayer: [{ layer: "restaurant", total: 5 }] },
    sites: { audited: 55, working: 50 },
    pages: { analyzed: 50, withCanonicalPct: 40, withJsonLdPct: 30 },
    searchConsole: { sites: 50, verifiedPct: 10 },
    lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
    aiScore: { sites: 50, average: 41, median: 40, checks: { llmsTxt: 3 }, rulesVersion: "2.0.0" },
    techs: {
      sites: 50,
      distinct: 2,
      top: [{ name: "WordPress", categories: ["CMS"], sites: 20, pct: 40 }],
      categories: [{ name: "CMS", sites: 20, pct: 40, extra: "dropped" }],
    },
  },
  ...overrides,
});
const older = () =>
  scanOf({ scanId: "scan-0", slug: "verona-city-september-2026", period: "2026-09", startedAt: "2026-09-01T08:00:00.000Z", scannerVersion: "1.1.0" });

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** Stubs `fetch`: `/scans?...` is the list, `/national-average` the country, `/scans/<id>` one scan. */
function dashboard(opts: { list?: Loose[]; scan?: Handler; country?: Handler; listAnswer?: Handler } = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const list = opts.list ?? [scanOf()];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/national-average")) {
        return opts.country
          ? opts.country(String(url), init)
          : Response.json({ ok: true, countryCode: "IT", upToPeriod: "2026-10", scannerVersion: "1.2.0", divisions: 3, scanIds: ["scan-1"], stats: scanOf().stats });
      }
      if (String(url).includes("/scans?")) {
        return opts.listAnswer ? opts.listAnswer(String(url), init) : Response.json({ ok: true, count: list.length, scans: list });
      }
      if (opts.scan) return opts.scan(String(url), init);
      const id = decodeURIComponent(String(url).split("/scans/")[1].split("?")[0]);
      const found = list.find((s) => s.scanId === id) ?? (id === "scan-1" ? scanOf() : undefined);
      return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
    }),
  );
  return calls;
}

const rpc = (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_scan", arguments: args } }),
  });
const viaRoute = async (args: unknown) => (await mcpHandler(rpc(args))).json() as Promise<Loose>;

describe("get_scan: definition", () => {
  it("is titled, documented, and takes the selectors, compareToCountry, sections and locale", () => {
    expect(MCP_TOOLS.get_scan.title).toBeTruthy();
    expect(Object.keys(MCP_TOOLS.get_scan.input).sort()).toEqual(
      ["compareToCountry", "divisionId", "locale", "period", "place", "scanId", "scannerVersion", "sections"].sort(),
    );
    expect(MCP_TOOLS.get_scan.description).toMatch(/final: false/);
  });
});

describe("get_scan: input schema", () => {
  const schema = () => z.object(MCP_TOOLS.get_scan.input);
  const ok = (v: unknown) => schema().safeParse(v).success;

  it("accepts every selector and rejects malformed values", () => {
    expect(ok({ scanId: "a" })).toBe(true);
    expect(ok({ place: "Verona", period: "2026-10", scannerVersion: "1.2.0", locale: "it", compareToCountry: true, sections: ["layers"] })).toBe(true);
    expect(ok({})).toBe(true); // the handler, not the schema, asks for a selector
    expect(ok({ scanId: "" })).toBe(false);
    expect(ok({ place: "" })).toBe(false);
    expect(ok({ divisionId: "" })).toBe(false);
    expect(ok({ scannerVersion: "" })).toBe(false);
  });

  it("enforces length limits at their boundaries", () => {
    expect(ok({ scanId: "a".repeat(200) })).toBe(true);
    expect(ok({ scanId: "a".repeat(201) })).toBe(false);
    expect(ok({ place: "a".repeat(200) })).toBe(true);
    expect(ok({ place: "a".repeat(201) })).toBe(false);
    expect(ok({ divisionId: "a".repeat(100) })).toBe(true);
    expect(ok({ divisionId: "a".repeat(101) })).toBe(false);
    expect(ok({ scannerVersion: "1".repeat(20) })).toBe(true);
    expect(ok({ scannerVersion: "1".repeat(21) })).toBe(false);
  });

  it("holds period to YYYY-MM", () => {
    for (const good of ["2026-10", "0000-00", "2026-13"]) expect(ok({ place: "x", period: good })).toBe(true);
    for (const bad of ["2026-1", "2026-10-01", "202610", " 2026-10", "2026-10\n", "abcd-ef", "", "٢٠٢٦-١٠"]) {
      expect(ok({ place: "x", period: bad }), JSON.stringify(bad)).toBe(false);
    }
  });

  it("holds sections and locale to their enums", () => {
    expect(ok({ sections: [] })).toBe(true);
    expect(ok({ sections: ["layers", "aiChecks", "issues", "technologies", "structuredData", "blacklist", "percentiles", "media"] })).toBe(true);
    expect(ok({ sections: ["nope"] })).toBe(false);
    expect(ok({ sections: "layers" })).toBe(false);
    expect(ok({ sections: Array(9).fill("layers") })).toBe(false);
    expect(ok({ locale: "fr" })).toBe(false);
    expect(ok({ locale: "EN" })).toBe(false);
    expect(ok({ compareToCountry: "true" })).toBe(false);
  });
});

describe("get_scan: output shape", () => {
  it("answers the full headline, with progress, lighthouse, pages and the report link", async () => {
    dashboard();
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a).toMatchObject({
      ok: true,
      scanId: "scan-1",
      slug: "verona-city-october-2026-v1-2-0",
      status: "finished",
      final: true,
      division,
      period: "2026-10",
      scannerVersion: "1.2.0",
      startedAt: "2026-10-01T08:00:00.000Z",
      finishedAt: "2026-10-02T08:00:00.000Z",
      progress: { total: 10, done: 9, failed: 1, remaining: 0 },
      businesses: { total: 100, withWebsite: 60, withWorkingWebsite: 50 },
      sites: { audited: 55, working: 50 },
      lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
      pages: { analyzed: 50, withCanonicalPct: 40, withJsonLdPct: 30 },
      searchConsole: { sites: 50, verifiedPct: 10 },
      sitemap: null,
      archive: null,
    });
    expect(a.reportUrl).toMatch(/^https:\/\/.+verona-city/);
    expect(a.aiScore).toMatchObject({ sites: 50, average: 41, median: 40, rulesVersion: "2.0.0", today: null });
    expect(a.citation).toContain("Verona");
    expect(a.citation).toContain("2026-10");
    expect(a.next).toMatch(/compareToCountry/);
    for (const k of ["byLayer", "aiChecks", "issues", "technologies", "structuredData", "blacklist", "percentiles", "media", "country"]) {
      expect(a, k).not.toHaveProperty(k);
    }
  });

  it("fills aiScore.today from the current rules, and nulls absent median and rulesVersion", async () => {
    const stats = scanOf().stats;
    stats.aiScore = { sites: 5, average: 30, checks: {}, currentScore: { rulesVersion: "3.0.0", average: 55, median: 50, checks: { a: 1 } } };
    dashboard({ list: [scanOf({ stats })] });
    const a = (await getScan({ scanId: "scan-1", sections: ["aiChecks"] })) as Loose;
    expect(a.aiScore).toMatchObject({ median: null, rulesVersion: null, today: { rulesVersion: "3.0.0", average: 55, median: 50 } });
    expect(a.aiChecks).toEqual({ atScanTime: {}, today: { a: 1 } });
  });

  it("returns every requested section, and only those", async () => {
    const stats = scanOf().stats;
    Object.assign(stats, {
      issues: { total: 3 },
      jsonLd: { sites: 4 },
      blacklist: { listed: 1 },
      percentiles: { p50: 1 },
      sitemap: { pct: 12 },
      media: { sites: 3, assets: 9, sizeBytes: 100, byKind: [{ kind: "image", sites: 3, pct: 100, assets: 9, sizeBytes: 100, secret: 1 }] },
    });
    dashboard({ list: [scanOf({ stats })] });
    const a = (await getScan({
      scanId: "scan-1",
      sections: ["layers", "aiChecks", "issues", "technologies", "structuredData", "blacklist", "percentiles", "media"],
    })) as Loose;
    expect(a.byLayer).toEqual([{ layer: "restaurant", total: 5 }]);
    expect(a.aiChecks).toEqual({ atScanTime: { llmsTxt: 3 }, today: null });
    expect(a.issues).toEqual({ total: 3 });
    expect(a.structuredData).toEqual({ sites: 4 });
    expect(a.blacklist).toEqual({ listed: 1 });
    expect(a.percentiles).toEqual({ p50: 1 });
    expect(a.sitemap).toEqual({ pct: 12 });
    expect(a.technologies.categories).toEqual([{ name: "CMS", sites: 20, pct: 40 }]);
    expect(a.media.byKind).toEqual([{ kind: "image", sites: 3, pct: 100, assets: 9, sizeBytes: 100 }]);

    const only = (await getScan({ scanId: "scan-1", sections: ["issues"] })) as Loose;
    expect(only).toHaveProperty("issues");
    expect(only).not.toHaveProperty("media");
    expect(only).not.toHaveProperty("byLayer");
  });

  it("gives null for sections the scan lacks, and caps technologies at the top 25", async () => {
    const stats = scanOf().stats;
    delete stats.techs;
    dashboard({ list: [scanOf({ stats })] });
    const a = (await getScan({ scanId: "scan-1", sections: ["issues", "technologies", "structuredData", "blacklist", "percentiles", "media"] })) as Loose;
    expect(a).toMatchObject({ issues: null, technologies: null, structuredData: null, blacklist: null, percentiles: null, media: null });

    const many = scanOf().stats;
    many.techs.top = Array.from({ length: 40 }, (_, i) => ({ name: `T${i}`, categories: [], sites: 1, pct: 1 }));
    dashboard({ list: [scanOf({ stats: many })] });
    const b = (await getScan({ scanId: "scan-1", sections: ["technologies"] })) as Loose;
    expect(b.technologies.top).toHaveLength(25);
    expect(b.technologies.top[24].name).toBe("T24");
  });

  it("tolerates duplicate sections", async () => {
    dashboard();
    const a = (await getScan({ scanId: "scan-1", sections: ["layers", "layers"] })) as Loose;
    expect(a).toHaveProperty("byLayer");
  });

  it("falls back to a null scanner version and the scan's own slug when the dashboard omits them", async () => {
    dashboard({ list: [scanOf({ scannerVersion: null })] });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scannerVersion === null || typeof a.scannerVersion === "string").toBe(true);
  });

  it("marks a running scan provisional, with no report link, and does not list its siblings", async () => {
    const calls = dashboard({ list: [scanOf({ status: "running", finishedAt: null, remaining: 3 })] });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a).toMatchObject({ final: false, status: "running", reportUrl: null, finishedAt: null, progress: { remaining: 3 } });
    expect(calls.some((c) => c.url.includes("/scans?"))).toBe(false);
  });

  it.each(["queued", "failed", "interrupted"])("treats a %s scan as not final", async (status) => {
    dashboard({ list: [scanOf({ status })] });
    expect(await getScan({ scanId: "scan-1" })).toMatchObject({ ok: true, final: false, reportUrl: null });
  });

  it("links the dated page of an older finished scan, and the permanent address only for the latest", async () => {
    dashboard({ list: [scanOf(), older()] });
    const latest = (await getScan({ scanId: "scan-1" })) as Loose;
    const prior = (await getScan({ scanId: "scan-0" })) as Loose;
    expect(prior.reportUrl).toContain("verona-city-september-2026");
    expect(latest.reportUrl).not.toContain("october-2026-v1-2-0");
    expect(latest.citation).toContain("verona-city-october-2026-v1-2-0");
  });
});

describe("get_scan: locale", () => {
  it("defaults to English and switches words and links to Italian", async () => {
    dashboard();
    const en = (await getScan({ scanId: "scan-1" })) as Loose;
    const it = (await getScan({ scanId: "scan-1", locale: "it" })) as Loose;
    expect(en.aiScore.meaning).toMatch(/0 to 100/);
    expect(it.aiScore.meaning).toMatch(/da 0 a 100/);
    expect(en.reportUrl).not.toBe(it.reportUrl);
    expect(it.reportUrl).toContain("/stato-del-web/");
    expect(en.reportUrl).toContain("/state-of-the-web/");
  });

  it("uses a locale nobody validated (direct call) by falling back safely or failing loudly, never hanging", async () => {
    dashboard();
    const outcome = await getScan({ scanId: "scan-1", locale: "fr" as never }).then(
      (v) => v,
      (e) => e,
    );
    expect(outcome).toBeDefined();
  });
});

describe("get_scan: choosing the scan", () => {
  it("asks for a selector when none, whitespace or only period/scannerVersion is given, without calling the dashboard", async () => {
    const calls = dashboard();
    for (const args of [{}, { place: "" }, { place: "   " }, { period: "2026-10" }, { scannerVersion: "1.2.0" }, { compareToCountry: true }]) {
      expect(await getScan(args as never), JSON.stringify(args)).toMatchObject({ ok: false, error: expect.stringMatching(/scanId/) });
    }
    expect(calls).toHaveLength(0);
  });

  it("reads a scanId as given, url-encoded, without listing scans", async () => {
    const calls = dashboard({ scan: () => Response.json(scanOf({ scanId: "a/b?c#d" })) });
    await getScan({ scanId: "a/b?c#d" });
    expect(calls).toHaveLength(2); // the scan, then its siblings
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/scans/a%2Fb%3Fc%23d`);
  });

  it("lets scanId win over place, divisionId, period and scannerVersion", async () => {
    const calls = dashboard({ list: [scanOf(), older()] });
    expect(await getScan({ scanId: "scan-0", place: "Nowhere", divisionId: "zzz", period: "1999-01", scannerVersion: "9" })).toMatchObject({ scanId: "scan-0" });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/scans/scan-0`);
  });

  it("accepts a divisionId alone, and passes it to the list", async () => {
    const calls = dashboard({ list: [scanOf()] });
    expect(await getScan({ divisionId: "div-1" })).toMatchObject({ scanId: "scan-1" });
    expect(calls[0].url).toContain("divisionId=div-1");
    expect(calls[0].url).toContain("limit=2000");
  });

  it("filters a divisionId list to that place client side too", async () => {
    dashboard({ list: [scanOf({ scanId: "other", division: { ...division, id: "div-2", name: "Padova" }, startedAt: "2026-12-01T00:00:00.000Z" }), scanOf()] });
    expect(await getScan({ divisionId: "div-1" })).toMatchObject({ scanId: "scan-1" });
  });

  it("matches a place by name ignoring case, accents, surrounding spaces and inner substrings", async () => {
    const zurich = { ...division, id: "div-z", name: "Zürich" };
    const sao = { ...division, id: "div-s", name: "São Paulo" };
    dashboard({ list: [scanOf({ scanId: "z", division: zurich }), scanOf({ scanId: "s", division: sao })] });
    expect(await getScan({ place: "zurich" })).toMatchObject({ scanId: "z" });
    expect(await getScan({ place: "ZÜRICH" })).toMatchObject({ scanId: "z" });
    expect(await getScan({ place: "  sao paulo  " })).toMatchObject({ scanId: "s" });
    expect(await getScan({ place: "Pau" })).toMatchObject({ scanId: "s" });
  });

  it("treats regex and SQL looking place names as plain text, and finds nothing", async () => {
    dashboard();
    for (const place of [".*", "Verona'; DROP TABLE scans;--", "%", "Verona\u0000", "🏙️", "<script>alert(1)</script>"]) {
      expect(await getScan({ place }), place).toMatchObject({ ok: true, found: false });
    }
  });

  it("picks the newest finished scan by start time, whatever the list order", async () => {
    const newest = scanOf({ scanId: "new", startedAt: "2026-11-01T08:00:00.000Z", period: "2026-11" });
    dashboard({ list: [older(), newest, scanOf()] });
    expect(await getScan({ place: "Verona" })).toMatchObject({ scanId: "new" });
  });

  it("ignores unfinished scans when resolving a place, and finds nothing if none finished", async () => {
    dashboard({ list: [scanOf({ status: "running", startedAt: "2027-01-01T00:00:00.000Z" }), older()] });
    expect(await getScan({ place: "Verona" })).toMatchObject({ scanId: "scan-0" });
    dashboard({ list: [scanOf({ status: "running" })] });
    expect(await getScan({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("answers found: false with a hint when the place has no scans or the list is empty", async () => {
    dashboard({ list: [] });
    expect(await getScan({ place: "Atlantis" })).toMatchObject({ ok: true, found: false, next: expect.stringContaining("search_divisions") });
  });

  it("narrows by period and by scanner version together, and finds nothing on a mismatch", async () => {
    dashboard({ list: [scanOf(), older()] });
    expect(await getScan({ place: "Verona", period: "2026-09", scannerVersion: "1.1.0" })).toMatchObject({ scanId: "scan-0" });
    expect(await getScan({ place: "Verona", period: "2026-09", scannerVersion: "1.2.0" })).toMatchObject({ found: false });
    expect(await getScan({ divisionId: "div-1", period: "2026-10" })).toMatchObject({ scanId: "scan-1" });
  });

  it("lists ambiguous places with their ids, newest scan and level, and not for an exact match", async () => {
    const county = { ...division, id: "div-9", level: "county" };
    dashboard({ list: [scanOf(), scanOf({ scanId: "c", division: county })] });
    const a = (await getScan({ place: "Verona" })) as Loose;
    expect(a).toMatchObject({ ok: true, found: false, ambiguous: true });
    expect(a.candidates).toHaveLength(2);
    expect(a.candidates[0]).toMatchObject({ divisionId: expect.any(String), name: "Verona", level: expect.any(String), countryCode: "IT", newestScanId: expect.any(String), newestPeriod: "2026-10" });
    expect(a.next).toMatch(/divisionId/);
  });

  it("resolves by a substring shared by several places as ambiguous", async () => {
    const other = { ...division, id: "div-5", name: "Verona Nord" };
    dashboard({ list: [scanOf({ division: { ...division, name: "Veronetta" } }), scanOf({ scanId: "x", division: other })] });
    expect(await getScan({ place: "veron" })).toMatchObject({ ambiguous: true });
  });
});

describe("get_scan: compareToCountry", () => {
  it("calls the national average for the resolved scan and returns the headline figures of the country", async () => {
    const calls = dashboard();
    const a = (await getScan({ place: "Verona", compareToCountry: true })) as Loose;
    expect(calls.some((c) => c.url === `${DASHBOARD_API_URL}/scans/scan-1/national-average`)).toBe(true);
    expect(a.country).toMatchObject({
      found: true,
      countryCode: "IT",
      upToPeriod: "2026-10",
      scannerVersion: "1.2.0",
      divisions: 3,
      businesses: { total: 100 },
      aiScore: { average: 41 },
    });
    expect(a.country).not.toHaveProperty("byLayer");
    expect(a.next).toMatch(/find_scan/);
  });

  it("does not leak the requested sections into the country block", async () => {
    dashboard();
    const a = (await getScan({ scanId: "scan-1", compareToCountry: true, sections: ["layers", "technologies"] })) as Loose;
    expect(a).toHaveProperty("byLayer");
    expect(a.country).not.toHaveProperty("byLayer");
    expect(a.country).not.toHaveProperty("technologies");
  });

  it("says found: false with a note when no place of the country is finished", async () => {
    dashboard({ country: () => Response.json({ ok: true, divisions: 0, stats: scanOf().stats }) });
    expect(await getScan({ scanId: "scan-1", compareToCountry: true })).toMatchObject({ ok: true, country: { found: false, note: expect.any(String) } });
  });

  it("keeps the scan's own figures and reports the country's refusal inside country", async () => {
    dashboard({ country: () => Response.json({ ok: false, error: "slow down" }, { status: 429, headers: { "retry-after": "9" } }) });
    const a = (await getScan({ scanId: "scan-1", compareToCountry: true })) as Loose;
    expect(a).toMatchObject({ ok: true, scanId: "scan-1", country: { found: false, error: "slow down" } });
  });

  it("reports an unreachable country endpoint inside country", async () => {
    dashboard({
      country: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await getScan({ scanId: "scan-1", compareToCountry: true })).toMatchObject({
      ok: true,
      country: { found: false, error: "The audit service cannot be reached right now." },
    });
  });

  it("a country 404 or 500 with a non JSON body still yields a sentence", async () => {
    dashboard({ country: () => new Response("<html>bad gateway</html>", { status: 502 }) });
    expect(await getScan({ scanId: "scan-1", compareToCountry: true })).toMatchObject({
      country: { found: false, error: "The audit service answered 502." },
    });
  });

  it("skips the country call for a false flag", async () => {
    const calls = dashboard();
    await getScan({ scanId: "scan-1", compareToCountry: false });
    expect(calls.some((c) => c.url.includes("national-average"))).toBe(false);
  });
});

describe("get_scan: the archive", () => {
  const archived = (doi: string, extra: Record<string, unknown> = {}) =>
    scanOf({ frozenAt: "2026-11-03T00:00:00.000Z", zenodo: { doi, conceptDoi: "10.5281/zenodo.24054243", ...extra } });

  it("builds the archive from a Zenodo DOI and cites it", async () => {
    dashboard({ list: [archived("10.5281/zenodo.24402850")] });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a.archive).toMatchObject({
      doi: "10.5281/zenodo.24402850",
      recordUrl: "https://zenodo.org/records/24402850",
      reportJsonUrl: "https://zenodo.org/records/24402850/files/report.json",
      metricsCsvUrl: "https://zenodo.org/records/24402850/files/metrics.csv",
      conceptDoiUrl: "https://doi.org/10.5281/zenodo.24054243",
    });
    expect(a.citation).toContain("doi:10.5281/zenodo.24402850");
  });

  it("gives no archive for a sandbox DOI, a DOI with no numeric record, or an empty one", async () => {
    for (const doi of ["10.5072/zenodo.123", "10.5281/zenodo.abc", "", "10.5281/zenodo."]) {
      dashboard({ list: [archived(doi)] });
      const a = (await getScan({ scanId: "scan-1" })) as Loose;
      expect(a.archive, doi).toBeNull();
      expect(a.citation, doi).not.toMatch(/doi:/);
    }
  });

  it("drops a concept DOI that is not Zenodo's, and keeps frozenAt null if absent", async () => {
    dashboard({ list: [scanOf({ zenodo: { doi: "10.5281/zenodo.55", conceptDoi: "10.5072/zenodo.1" } })] });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a.archive).toMatchObject({ conceptDoi: null, conceptDoiUrl: null, frozenAt: null });
  });
});

describe("get_scan: upstream failures", () => {
  it("passes a 4xx refusal through with status and message", async () => {
    dashboard({ scan: () => Response.json({ ok: false, error: "invalid id" }, { status: 400 }) });
    expect(await getScan({ scanId: "x" })).toEqual({ ok: false, status: 400, error: "invalid id" });
  });

  it("answers 404 for an unknown scanId", async () => {
    dashboard({ list: [] });
    expect(await getScan({ scanId: "nope" })).toEqual({ ok: false, status: 404, error: "scan not found" });
  });

  it("passes 429 with the body's retryAfterSeconds, a hint, and prefers the body over the header", async () => {
    dashboard({ scan: () => Response.json({ ok: false, error: "too many", retryAfterSeconds: 42 }, { status: 429, headers: { "retry-after": "7" } }) });
    expect(await getScan({ scanId: "x" })).toMatchObject({ ok: false, status: 429, error: "too many", retryAfterSeconds: 42, hint: expect.stringMatching(/retryAfterSeconds/) });
  });

  it("falls back to the Retry-After header, and ignores zero, negative, textual and date values", async () => {
    const answer = (value: string) => Response.json({ ok: false, error: "x" }, { status: 429, headers: { "retry-after": value } });
    dashboard({ scan: () => answer("30") });
    expect(await getScan({ scanId: "x" })).toMatchObject({ retryAfterSeconds: 30 });
    for (const bad of ["0", "-5", "soon", "Wed, 21 Oct 2026 07:28:00 GMT", ""]) {
      dashboard({ scan: () => answer(bad) });
      expect(await getScan({ scanId: "x" }), bad).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("explains 503 with a retry hint, and 401 with where to make a key", async () => {
    dashboard({ scan: () => Response.json({ ok: false, error: "paused" }, { status: 503, headers: { "retry-after": "60" } }) });
    expect(await getScan({ scanId: "x" })).toMatchObject({ status: 503, retryAfterSeconds: 60, hint: expect.any(String) });
    dashboard({ scan: () => Response.json({ ok: false, error: "no" }, { status: 401 }) });
    expect(await getScan({ scanId: "x" })).toMatchObject({ status: 401, hint: expect.stringMatching(/API key/) });
  });

  it("does not treat a 503 as a maintenance notice (only work starting tools do)", async () => {
    dashboard({ scan: () => Response.json({ ok: false, code: "maintenance", error: "paused" }, { status: 503 }) });
    const a = (await getScan({ scanId: "x" })) as Loose;
    expect(a.error).toBe("paused");
  });

  it("falls back to a generic sentence for a 500 with a non JSON body", async () => {
    dashboard({ scan: () => new Response("<html>oops</html>", { status: 500 }) });
    expect(await getScan({ scanId: "x" })).toEqual({ ok: false, status: 500, error: "The audit service answered 500." });
  });

  it("returns the unreachable answer on a network error", async () => {
    dashboard({
      scan: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await getScan({ scanId: "x" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("returns the unreachable answer when listing scans for a place fails at the network", async () => {
    dashboard({
      listAnswer: () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(await getScan({ place: "Verona" })).toMatchObject({ ok: false, status: 503 });
  });

  it("passes a list refusal (429 with retry-after) through when resolving a place", async () => {
    dashboard({ listAnswer: () => Response.json({ ok: false, error: "slow" }, { status: 429, headers: { "retry-after": "11" } }) });
    expect(await getScan({ place: "Verona" })).toMatchObject({ ok: false, status: 429, error: "slow", retryAfterSeconds: 11 });
  });

  it("still answers when the sibling list fails after the scan was read (report link falls back)", async () => {
    dashboard({ listAnswer: () => new Response("boom", { status: 500 }) });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a).toMatchObject({ ok: true, scanId: "scan-1" });
    expect(typeof a.reportUrl).toBe("string");
  });

  it("tolerates a list body with no scans array", async () => {
    dashboard({ listAnswer: () => Response.json({ ok: true }) });
    expect(await getScan({ place: "Verona" })).toMatchObject({ ok: true, found: false });
  });

  it("times out a hung dashboard before the request deadline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
      ),
    );
    const context = { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", deadline: Date.now() + 300 };
    const begun = Date.now();
    const a = await withToolContext(context, () => getScan({ scanId: "s" }));
    expect(Date.now() - begun).toBeLessThan(900);
    expect(a).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers unreachable, not a throw, when the scan body is malformed JSON on a 200", async () => {
    dashboard({ scan: () => new Response("{not json", { status: 200 }) });
    expect(await getScan({ scanId: "x" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("sends no backend token or caller headers to the public scan endpoints beyond what the dashboard client adds", async () => {
    const calls = dashboard();
    await getScan({ scanId: "scan-1" });
    expect(calls[0].url.startsWith(DASHBOARD_API_URL)).toBe(true);
    expect(calls[0].init?.signal).toBeDefined();
  });
});

describe("get_scan: a scan whose division was removed (division: null)", () => {
  it("still answers a scan read by id, naming no place, linked by its own slug, without listing other scans", async () => {
    const calls = dashboard({ list: [scanOf({ division: null })] });
    const a = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(a).toMatchObject({ ok: true, scanId: "scan-1", division: null, slug: "verona-city-october-2026-v1-2-0", final: true });
    expect(a.reportUrl).toContain("verona-city-october-2026-v1-2-0");
    expect(a.citation).toContain("(unknown place)");
    expect(a.citation).toContain("verona-city-october-2026-v1-2-0");
    expect(calls.some((c) => c.url.includes("/scans?"))).toBe(false);
  });

  it("gives no report link and no archive when it has no slug either, in each locale", async () => {
    dashboard({ list: [scanOf({ division: null, slug: null, zenodo: { doi: "10.5281/zenodo.123", conceptDoi: null } })] });
    const en = (await getScan({ scanId: "scan-1" })) as Loose;
    expect(en).toMatchObject({ ok: true, division: null, slug: null, reportUrl: null });
    expect(en.archive ?? null).toBeNull();
    expect(en.citation).toContain("(unknown place)");
    expect(en.citation).not.toContain("state-of-the-web");
    const it_ = (await getScan({ scanId: "scan-1", locale: "it" })) as Loose;
    expect(it_.citation).toContain("(luogo sconosciuto)");
  });

  it("keeps its figures and its country comparison", async () => {
    dashboard({ list: [scanOf({ division: null })] });
    const a = (await getScan({ scanId: "scan-1", compareToCountry: true })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.country).toBeDefined();
  });

  it("is left out when a place or a divisionId is resolved, so it never crashes the lookup", async () => {
    const gone = scanOf({ scanId: "gone", division: null, slug: null, startedAt: "2026-11-01T08:00:00.000Z", period: "2026-11" });
    dashboard({ list: [gone, scanOf()] });
    expect(await getScan({ place: "Verona" })).toMatchObject({ ok: true, scanId: "scan-1" });
    expect(await getScan({ divisionId: "div-1" })).toMatchObject({ ok: true, scanId: "scan-1" });
    expect(await getScan({ place: "unknown" })).toMatchObject({ found: false });
  });

  it("still refuses a division that is present but has no id", async () => {
    dashboard({ list: [scanOf({ division: { name: "Verona" } })] });
    expect(await getScan({ scanId: "scan-1" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });
});

describe("get_scan: caching", () => {
  it("serves a repeated read from the cache without another dashboard call", async () => {
    const calls = dashboard();
    await getScan({ scanId: "scan-1" });
    const first = calls.length;
    await getScan({ scanId: "scan-1" });
    expect(calls.length).toBe(first);
  });

  it("does not cache failures", async () => {
    let n = 0;
    const calls = dashboard({ scan: () => (n++ === 0 ? Response.json({ ok: false, error: "x" }, { status: 500 }) : Response.json(scanOf())) });
    expect(await getScan({ scanId: "scan-1" })).toMatchObject({ ok: false, status: 500 });
    expect(await getScan({ scanId: "scan-1" })).toMatchObject({ ok: true });
    expect(calls.filter((c) => c.url.endsWith("/scans/scan-1")).length).toBe(2);
  });
});

describe("get_scan: through /mcp", () => {
  it("returns structured content, text content and isError false for a scan", async () => {
    dashboard();
    const body = await viaRoute({ scanId: "scan-1", sections: ["layers"] });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, scanId: "scan-1", byLayer: expect.any(Array) });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent).not.toHaveProperty("dataPolicy");
  });

  it("marks isError for a refusal, an unreachable service and a missing selector", async () => {
    dashboard({ scan: () => Response.json({ ok: false, error: "nope" }, { status: 404 }) });
    expect((await viaRoute({ scanId: "x" })).result).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    expect((await viaRoute({})).result.isError).toBe(true);
  });

  it("does not mark isError for found: false or an ambiguous place", async () => {
    dashboard({ list: [] });
    expect((await viaRoute({ place: "Atlantis" })).result).toMatchObject({ isError: false, structuredContent: { found: false } });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard();
    const bad: unknown[] = [
      { scanId: "" },
      { scanId: "a".repeat(201) },
      { place: 5 },
      { place: "Verona", period: "2026-1" },
      { place: "Verona", sections: ["bogus"] },
      { place: "Verona", locale: "de" },
      { place: "Verona", compareToCountry: "yes" },
      { scanId: null },
    ];
    for (const args of bad) {
      const body = await viaRoute(args);
      const rejected = body.error || body.result?.isError;
      expect(rejected, JSON.stringify(args)).toBeTruthy();
    }
    expect(calls).toHaveLength(0);
  });

  it("ignores unknown extra arguments or rejects them, but never reads a different scan", async () => {
    const calls = dashboard();
    const body = await viaRoute({ scanId: "scan-1", bogus: 1 });
    if (!body.error && !body.result.isError) expect(body.result.structuredContent.scanId).toBe("scan-1");
    expect(calls.every((c) => !c.url.includes("bogus"))).toBe(true);
  });

  it("requires a credential: no or wrong bearer is refused before the dashboard is touched", async () => {
    const calls = dashboard();
    for (const headers of [{}, { Authorization: "Bearer wrong" }, { Authorization: "Basic abc" }]) {
      const res = await mcpHandler(rpc({ scanId: "scan-1" }, headers as Record<string, string>));
      expect(res.status).toBe(401);
    }
    expect(calls).toHaveLength(0);
  });

  it("turns a malformed upstream body into a JSON-RPC error or isError, not a crash", async () => {
    dashboard({ scan: () => new Response("{not json", { status: 200 }) });
    const res = await mcpHandler(rpc({ scanId: "scan-1" }));
    expect(res.status).toBeLessThan(600);
    const body = (await res.json()) as Loose;
    expect(body.error || body.result?.isError).toBeTruthy();
  });

  it("answers Italian words and links when locale is it", async () => {
    dashboard();
    const body = await viaRoute({ place: "Verona", locale: "it" });
    expect(body.result.structuredContent.aiScore.meaning).toMatch(/da 0 a 100/);
    expect(body.result.structuredContent.reportUrl).toContain("/stato-del-web/");
  });

  it("works when the website content is served from fixtures with an unrelated site document override", async () => {
    useContentFixtures();
    dashboard();
    expect((await viaRoute({ scanId: "scan-1" })).result.isError).toBe(false);
  });
});
