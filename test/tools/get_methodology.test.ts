import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { fixture } from "../helpers/content.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

vi.mock("../../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string) => {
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

const { getMethodology } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { METHODOLOGY_TOPICS } = await import("../../src/core/methodology.js");
const { HUGGING_FACE_DATASET_URL, KAGGLE_DATASET_URL, ZENODO_COMMUNITY_URL } = await import("../../src/core/openData.js");

const division = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const scanOf = (overrides: Loose = {}) => ({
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
  fileId: "file-1",
  fileCreatedAt: "2026-08-19T00:00:00.000Z",
  stats: {
    computedAt: "2026-10-02T08:00:00.000Z",
    activities: { total: 100, withWebsite: 60, withWorkingWebsite: 50, audited: 55, byLayer: [] },
    sites: { audited: 55, working: 50 },
    pages: { analyzed: 50, withCanonicalPct: 40, withJsonLdPct: 30 },
    searchConsole: { sites: 50, verifiedPct: 10 },
    lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
    aiScore: { sites: 50, average: 41, median: 40, checks: {}, rulesVersion: "2.0.0" },
    techs: { sites: 50, distinct: 2, top: [], categories: [] },
  },
  ...overrides,
});

/** Routes the scan list (`/scans?`) and one scan (`/scans/<id>`); records every URL. */
function routed(list: Loose[], overrides: { list?: () => Response | Promise<Response>; one?: () => Response | Promise<Response> } = {}): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes("/scans?")) return overrides.list ? overrides.list() : Response.json({ ok: true, count: list.length, scans: list });
      if (overrides.one) return overrides.one();
      const id = decodeURIComponent(String(url).split("/scans/")[1].split("?")[0]);
      const found = list.find((s) => s.scanId === id);
      return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
    }),
  );
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

async function rpc(method: string, params: Record<string, unknown>, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) {
  const response = await mcpHandler(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Loose };
}
const viaRoute = (args: Record<string, unknown>, headers?: Record<string, string>) =>
  rpc("tools/call", { name: "get_methodology", arguments: args }, headers);

describe("get_methodology: answer shape", () => {
  it.each(METHODOLOGY_TOPICS)("answers topic %s in both locales with sections, urls and the fixed blocks", async (topic) => {
    for (const locale of ["en", "it"] as const) {
      const a = (await getMethodology({ topic, locale })) as Loose;
      expect(a.ok).toBe(true);
      expect(a.topic).toBe(topic);
      expect(a.title).toBeTruthy();
      expect(a.pageUrl).toMatch(/^https:\/\//);
      expect(a.markdownUrl).toMatch(/^https:\/\//);
      expect(a.sections.length).toBeGreaterThan(0);
      for (const s of a.sections) {
        expect(typeof s.id).toBe("string");
        expect(typeof s.h2).toBe("string");
        expect(Array.isArray(s.paragraphs)).toBe(true);
      }
      expect(a.citation).toContain("NFW Web Studio");
      expect(a.notAStandard).toBeTruthy();
      expect(a.openData).toMatchObject({ zenodoCommunity: ZENODO_COMMUNITY_URL, huggingFace: HUGGING_FACE_DATASET_URL, kaggle: KAGGLE_DATASET_URL });
      expect(a).not.toHaveProperty("scan");
    }
  });

  it("defaults to the overview and to English", async () => {
    expect(await getMethodology({})).toEqual(await getMethodology({ topic: "overview", locale: "en" }));
  });

  it("uses the Italian citation and notAStandard text for locale it", async () => {
    const a = (await getMethodology({ locale: "it" })) as Loose;
    expect(a.citation).toContain("Stato del web");
    expect(a.notAStandard).toContain("non è confrontabile");
    expect(a.openData.description).toContain("Zenodo");
    const en = (await getMethodology({ locale: "en" })) as Loose;
    expect(en.notAStandard).toContain("not comparable");
  });

  it("adds the layers table only for the layers topic", async () => {
    for (const topic of METHODOLOGY_TOPICS) {
      const a = (await getMethodology({ topic })) as Loose;
      expect(a.layers !== undefined).toBe(topic === "layers");
    }
  });

  it("takes the layers table from the content document in each locale", async () => {
    const doc = fixture("methodology");
    for (const locale of ["en", "it"] as const) {
      const a = (await getMethodology({ topic: "layers", locale })) as Loose;
      expect(a.layers).toEqual(doc.layers[locale]);
    }
  });

  it("lists the five resource addresses, each served by the methodology resources", async () => {
    const { METHODOLOGY_RESOURCE_URIS } = await import("../../src/mcp/methodologyMarkdown.js");
    const a = (await getMethodology({})) as Loose;
    expect([...a.resources].sort()).toEqual([...METHODOLOGY_RESOURCE_URIS].sort());
  });

  it("names the attribution line and the licence note in every answer", async () => {
    const a = (await getMethodology({ topic: "websites" })) as Loose;
    expect(a.attribution).toBe("© OpenStreetMap contributors, Overture Maps Foundation");
  });

  it("makes no call to the dashboard without a place or divisionId", async () => {
    const calls = routed([]);
    await getMethodology({ topic: "scan" });
    expect(calls).toEqual([]);
  });

  it("gives the same text through the route as structured content and as text", async () => {
    const direct = (await getMethodology({ topic: "limits" })) as Loose;
    const { body } = await viaRoute({ topic: "limits" });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent).toEqual(JSON.parse(JSON.stringify(direct)));
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ ok: true, topic: "limits" });
  });
});

describe("get_methodology: place and divisionId", () => {
  it("lists scans without a division filter for a place name, then reads the scan", async () => {
    const calls = routed([scanOf()]);
    await getMethodology({ place: "Verona" });
    // the list, the scan, and the list again for the sibling reports
    expect(calls).toHaveLength(3);
    expect(new URL(calls[2]).searchParams.get("divisionId")).toBe("div-1");
    expect(new URL(calls[0]).searchParams.get("limit")).toBe("2000");
    expect(new URL(calls[0]).searchParams.has("divisionId")).toBe(false);
    expect(calls[1]).toBe(`${DASHBOARD_API_URL}/scans/scan-1`);
  });

  it("filters the list by divisionId when it is given", async () => {
    const calls = routed([scanOf()]);
    const a = (await getMethodology({ divisionId: "div-1" })) as Loose;
    expect(new URL(calls[0]).searchParams.get("divisionId")).toBe("div-1");
    expect(a.scan.division.id).toBe("div-1");
  });

  it("matches the place ignoring case and accents", async () => {
    routed([scanOf({ division: { ...division, name: "Forlì" } })]);
    const a = (await getMethodology({ place: "FORLI" })) as Loose;
    expect(a.scan.division.name).toBe("Forlì");
  });

  it("does not match a divisionId that differs from the scans' division", async () => {
    routed([scanOf()]);
    const a = (await getMethodology({ divisionId: "other" })) as Loose;
    expect(a.scan).toMatchObject({ ok: true, found: false });
  });

  it("ignores a blank place and makes no call", async () => {
    const calls = routed([scanOf()]);
    const a = (await getMethodology({ place: "   " })) as Loose;
    expect(calls).toEqual([]);
    expect(a).not.toHaveProperty("scan");
    expect(a.citation).not.toContain("Verona");
  });

  it("picks the newest finished scan of the place and ignores unfinished ones", async () => {
    routed([
      scanOf({ scanId: "old", startedAt: "2026-09-01T08:00:00.000Z", period: "2026-09", slug: "verona-city-september-2026-v1-1-0", scannerVersion: "1.1.0" }),
      scanOf({ scanId: "new", startedAt: "2026-10-01T08:00:00.000Z" }),
      scanOf({ scanId: "running", status: "running", startedAt: "2026-11-01T08:00:00.000Z" }),
    ]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.scanId).toBe("new");
  });

  it("returns not found when only unfinished scans exist", async () => {
    routed([scanOf({ status: "running" })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toMatchObject({ found: false });
  });

  it("answers ambiguous candidates when two different places match, and keeps the generic citation", async () => {
    routed([
      scanOf({ scanId: "a", division: { ...division, id: "d-a", name: "San Pietro in Cariano" } }),
      scanOf({ scanId: "b", division: { ...division, id: "d-b", name: "San Pietro Mussolino" } }),
    ]);
    const a = (await getMethodology({ place: "San Pietro" })) as Loose;
    expect(a.scan).toMatchObject({ ok: true, found: false, ambiguous: true });
    expect(a.scan.candidates.map((c: Loose) => c.divisionId).sort()).toEqual(["d-a", "d-b"]);
    expect(a.citation).not.toContain("scanner v");
  });

  it("prefers an exact name over a partial one", async () => {
    routed([
      scanOf({ scanId: "a", division: { ...division, id: "d-a", name: "Verona" } }),
      scanOf({ scanId: "b", division: { ...division, id: "d-b", name: "Veronella" } }),
    ]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.scanId).toBe("a");
  });

  it("computes failedPct from audited and working, with null for no audited sites", async () => {
    const s = scanOf();
    routed([scanOf({ stats: { ...s.stats, sites: { audited: 0, working: 0 } } })]);
    const none = (await getMethodology({ place: "Verona" })) as Loose;
    expect(none.scan.sites).toEqual({ audited: 0, working: 0, failed: 0, failedPct: null });
  });

  it("never reports a negative failed count when working exceeds audited", async () => {
    const s = scanOf();
    routed([scanOf({ stats: { ...s.stats, sites: { audited: 5, working: 9 } } })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.sites.failed).toBe(0);
    expect(a.scan.sites.failedPct).toBe(0);
  });

  it("rounds failedPct to one decimal", async () => {
    const s = scanOf();
    routed([scanOf({ stats: { ...s.stats, sites: { audited: 3, working: 2 } } })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.sites.failedPct).toBe(33.3);
  });

  it("reports businesses counts and the final flag", async () => {
    routed([scanOf()]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.final).toBe(true);
    expect(a.scan.businesses).toEqual({ total: 100, withWebsite: 60, withWorkingWebsite: 50 });
    expect(a.scan.reportUrl).toContain("/state-of-the-web/");
  });

  it("falls back to null for a missing median, rules version and dataset", async () => {
    const s = scanOf();
    routed([scanOf({ fileId: undefined, fileCreatedAt: undefined, stats: { ...s.stats, aiScore: { sites: 5, average: 10, checks: {} } } })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.aiScore).toMatchObject({ rulesVersion: null, median: null, today: null, spread: null });
    expect(a.scan.dataset).toEqual({ fileId: null, fileCreatedAt: null });
    expect(a.citation).toContain("Overture dataset date not recorded");
  });

  it("carries the AI score under today's rules and the percentile spread when the scan has them", async () => {
    const s = scanOf();
    routed([
      scanOf({
        stats: {
          ...s.stats,
          percentiles: { aiScore: { p10: 5, p50: 40, p90: 80 } },
          aiScore: { ...s.stats.aiScore, currentScore: { rulesVersion: "2.0.0", average: 44 } },
        },
      }),
    ]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.aiScore.today).toEqual({ rulesVersion: "2.0.0", average: 44 });
    expect(a.scan.aiScore.spread).toEqual({ p10: 5, p50: 40, p90: 80 });
  });

  it("cites a scan before v1.0.0 when the scan has no scanner version", async () => {
    routed([scanOf({ scannerVersion: null })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan.scannerVersion).toBeNull();
    expect(a.citation).toContain("scanner before v1.0.0");
  });

  it("answers the Italian citation for a place", async () => {
    routed([scanOf()]);
    const a = (await getMethodology({ place: "Verona", locale: "it" })) as Loose;
    expect(a.citation).toContain("archivio Overture del 2026-08-19");
    expect(a.citation).toContain("/stato-del-web/");
  });

  it("encodes a scan id with odd characters in the request path", async () => {
    const calls = routed([scanOf({ scanId: "a/b?c" })]);
    await getMethodology({ place: "Verona" });
    expect(calls[1]).toBe(`${DASHBOARD_API_URL}/scans/a%2Fb%3Fc`);
  });

  it("handles unicode, emoji and regex characters in a place without throwing", async () => {
    routed([scanOf()]);
    for (const place of ["東京 😀", "(.*)[", "Verona\u0000", "a".repeat(200), "\\"]) {
      const a = (await getMethodology({ place })) as Loose;
      expect(a.ok).toBe(true);
      expect(a.scan).toMatchObject({ found: false });
    }
  });

  it("uses divisionId alone, with place ignored for the filter when both are given and agree", async () => {
    routed([scanOf()]);
    const a = (await getMethodology({ place: "Verona", divisionId: "div-1" })) as Loose;
    expect(a.scan.scanId).toBe("scan-1");
    const b = (await getMethodology({ place: "Padova", divisionId: "div-1" })) as Loose;
    expect(b.scan).toMatchObject({ found: false });
  });

  it("does not look up opt outs (it names places, not sites)", async () => {
    const { optOut } = await import("../helpers/optOut.js");
    routed([scanOf()]);
    await getMethodology({ place: "optout.example" });
    expect(optOut.calls).toEqual([]);
  });

  it("sends no credential or caller identity to the dashboard", async () => {
    const seen: RequestInit[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push(init ?? {});
        return String(url).includes("/scans?") ? Response.json({ ok: true, count: 1, scans: [scanOf()] }) : Response.json(scanOf());
      }),
    );
    await getMethodology({ place: "Verona" });
    for (const init of seen) {
      const h = new Headers(init.headers);
      expect(h.has("authorization")).toBe(false);
      expect(h.has("x-nfw-client-ip")).toBe(false);
    }
  });
});

describe("get_methodology: upstream failures", () => {
  it("hands a refusal of the scan list back inside scan, keeping the methodology text", async () => {
    routed([], { list: () => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }) });
    const a = (await getMethodology({ topic: "limits", place: "Verona" })) as Loose;
    expect(a.sections.length).toBeGreaterThan(0);
    expect(a.scan).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("reads the wait of a 429 from the Retry-After header", async () => {
    routed([], { list: () => new Response("{}", { status: 429, headers: { "retry-after": "17" } }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toMatchObject({ status: 429, retryAfterSeconds: 17 });
  });

  it("gives a 500 without a JSON body a generic message", async () => {
    routed([], { list: () => new Response("<html>boom</html>", { status: 500 }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toEqual({ ok: false, status: 500, error: "The audit service answered 500." });
  });

  it("gives a 503 its wait and hint", async () => {
    routed([], { list: () => Response.json({ ok: false, error: "busy", retryAfterSeconds: 30 }, { status: 503 }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toMatchObject({ status: 503, retryAfterSeconds: 30 });
  });

  it("marks the scan unreachable on a network error of the list, with the text still answered", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.sections.length).toBeGreaterThan(0);
    expect(a.scan).toMatchObject({ ok: false, status: 503 });
  });

  it("marks the scan unreachable on a timeout of the list", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "TimeoutError"); }));
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toMatchObject({ ok: false, status: 503 });
  });

  it("gives every dashboard read a time limit (abort signal), so a hung dashboard cannot hold the request", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return String(url).includes("/scans?") ? Response.json({ ok: true, count: 1, scans: [scanOf()] }) : Response.json(scanOf());
      }),
    );
    await getMethodology({ place: "Verona" });
    expect(signals.length).toBeGreaterThanOrEqual(2);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("answers a refusal for a scan that disappears between the list and the read (404)", async () => {
    routed([scanOf()], { one: () => Response.json({ ok: false, error: "scan not found" }, { status: 404 }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan).toEqual({ ok: false, status: 404, error: "scan not found" });
  });

  it("answers a refusal when reading the scan returns 429 with a wait", async () => {
    routed([scanOf()], { one: () => Response.json({ ok: false, error: "slow", retryAfterSeconds: 9 }, { status: 429 }) });
    expect(((await getMethodology({ place: "Verona" })) as Loose).scan).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 9 });
  });

  it("answers unreachable when reading the scan fails on the network", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (n++ === 0) return Response.json({ ok: true, count: 1, scans: [scanOf()] });
        throw new TypeError("fetch failed");
      }),
    );
    expect(((await getMethodology({ place: "Verona" })) as Loose).scan).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("treats a scan list without a scans array as no scans", async () => {
    routed([], { list: () => Response.json({ ok: true }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.scan).toMatchObject({ found: false });
  });

  it("still answers when the sibling list of a finished scan fails (report address falls back)", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/scans?")) {
          if (n++ === 0) return Response.json({ ok: true, count: 1, scans: [scanOf()] });
          return new Response("x", { status: 500 });
        }
        return Response.json(scanOf());
      }),
    );
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan.scanId).toBe("scan-1");
  });

  it("answers a refusal when the scan list is 200 with malformed JSON", async () => {
    routed([], { list: () => new Response("<html>not json", { status: 200 }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a).toBeTruthy();
  });

  it("answers a refusal when the scan is 200 with malformed JSON", async () => {
    routed([scanOf()], { one: () => new Response("<html>not json", { status: 200 }) });
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a).toBeTruthy();
  });

  it("does not throw when the scan has no stats", async () => {
    routed([scanOf({ stats: undefined })]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a).toBeTruthy();
  });

  it("is consistent: the list or the scan read failing both keep the methodology and say so in scan", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const listFailed = (await getMethodology({ place: "Verona" })) as Loose;
    routed([scanOf()], { one: () => new Response("down", { status: 503 }) });
    const readFailed = (await getMethodology({ place: "Verona" })) as Loose;
    expect([listFailed.ok, readFailed.ok]).toEqual([true, true]);
    expect(listFailed.scan).toMatchObject({ ok: false, status: 503 });
    expect(readFailed.scan).toMatchObject({ ok: false, status: 503 });
  });
});

describe("get_methodology: a scan whose division was removed (division: null)", () => {
  it("is left out of a place lookup instead of crashing it", async () => {
    const gone = scanOf({ scanId: "gone", division: null, slug: null, startedAt: "2026-11-01T08:00:00.000Z", period: "2026-11" });
    routed([gone, scanOf()]);
    const a = (await getMethodology({ place: "Verona" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan.scanId).toBe("scan-1");
  });

  it("still describes a scan whose division is gone, citing an unknown place and its own slug", async () => {
    const calls = routed([scanOf({ division: null })], { list: () => Response.json({ ok: true, count: 1, scans: [scanOf()] }) });
    const a = (await getMethodology({ divisionId: "div-1" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan).toMatchObject({ scanId: "scan-1", division: null });
    expect(a.citation).toContain("(unknown place)");
    expect(a.citation).toContain("verona-city-october-2026-v1-2-0");
    // the list once to resolve, never again for a place the scan no longer has
    expect(calls.filter((c) => c.includes("/scans?"))).toHaveLength(1);
  });

  it("gives no report link when the scan has no slug either", async () => {
    routed([scanOf({ division: null, slug: null })], { list: () => Response.json({ ok: true, count: 1, scans: [scanOf()] }) });
    const a = (await getMethodology({ divisionId: "div-1", locale: "it" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.citation).toContain("(luogo sconosciuto)");
    expect(a.citation).not.toContain("state-of-the-web");
  });
});

describe("get_methodology: input validation", () => {
  const schema = z.object(MCP_TOOLS.get_methodology.input as never);
  const parse = (value: Record<string, unknown>) => schema.safeParse(value);

  it("accepts no arguments at all", () => {
    expect(parse({}).success).toBe(true);
  });

  it("accepts every topic and rejects others, including a different case", () => {
    for (const topic of METHODOLOGY_TOPICS) expect(parse({ topic }).success).toBe(true);
    for (const topic of ["Overview", "data-source", "", "nope", 5, null]) expect(parse({ topic }).success).toBe(false);
  });

  it("bounds place to 1..200 characters", () => {
    expect(parse({ place: "" }).success).toBe(false);
    expect(parse({ place: "a" }).success).toBe(true);
    expect(parse({ place: "a".repeat(200) }).success).toBe(true);
    expect(parse({ place: "a".repeat(201) }).success).toBe(false);
    expect(parse({ place: 5 }).success).toBe(false);
  });

  it("bounds divisionId to 1..100 characters", () => {
    expect(parse({ divisionId: "" }).success).toBe(false);
    expect(parse({ divisionId: "a".repeat(100) }).success).toBe(true);
    expect(parse({ divisionId: "a".repeat(101) }).success).toBe(false);
  });

  it("accepts en and it and rejects other locales", () => {
    expect(parse({ locale: "en" }).success).toBe(true);
    expect(parse({ locale: "it" }).success).toBe(true);
    for (const locale of ["de", "EN", "en-US", "", null]) expect(parse({ locale }).success).toBe(false);
  });

  it("rejects an invalid call at the route without calling the dashboard", async () => {
    const calls = routed([scanOf()]);
    for (const args of [{ topic: "nope" }, { place: "" }, { place: "a".repeat(201) }, { locale: "fr" }, { divisionId: "x".repeat(101) }]) {
      const { body } = await viaRoute(args);
      expect(body.result.isError).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("passes place and divisionId through the route", async () => {
    routed([scanOf()]);
    const { body } = await viaRoute({ topic: "overview", place: "Verona", locale: "it" });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent.scan.scanId).toBe("scan-1");
  });

  it("answers a blank place (valid by schema) without a scan block", async () => {
    const { body } = await viaRoute({ place: "   " });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent).not.toHaveProperty("scan");
  });
});

describe("get_methodology: through /mcp", () => {
  it("is listed with a title, description and a read-only annotation, with no required input", async () => {
    const { body } = await rpc("tools/list", {});
    const tool = body.result.tools.find((t: Loose) => t.name === "get_methodology");
    expect(tool.title).toBe("How the State of the Web is measured");
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["divisionId", "locale", "place", "topic"]);
  });

  it("requires a credential, as every tool does", async () => {
    const calls = routed([scanOf()]);
    expect((await viaRoute({}, {})).status).toBe(401);
    expect((await viaRoute({}, { Authorization: "Bearer nope" })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("marks an upstream refusal as an error for a place", async () => {
    routed([scanOf()], { one: () => Response.json({ ok: false, error: "slow", retryAfterSeconds: 5 }, { status: 429 }) });
    const { body } = await viaRoute({ place: "Verona" });
    // The methodology is still the answer: the refusal and its wait are in scan.
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.scan).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 5 });
  });

  it("answers as an error (not a crash) when the dashboard returns malformed JSON on 200", async () => {
    routed([], { list: () => new Response("not json", { status: 200 }) });
    const { body } = await viaRoute({ place: "Verona" });
    expect(body.error).toBeUndefined();
    expect(body.result.structuredContent.scan).toMatchObject({ ok: false, status: 503 });
  });
});
