import { afterEach, describe, expect, it, vi } from "vitest";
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
      ? { active: true, caller: { relayAs: "key:k1", subject: "key:k1", kind: "apiKey" } }
      : { active: false, reason: "unknown", revoked: null },
}));

const { getScanBreakdown, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, BREAKDOWN_KINDS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

const division = { id: "div-1", name: "Verona", level: "city", countryCode: "IT" };
const scanOf = (over: Record<string, unknown> = {}) => ({
  ok: true,
  status: "finished",
  scanId: "scan-1",
  slug: "verona-city-october-2026-v1-2-0",
  division,
  period: "2026-10",
  scanType: "quick",
  total: 10,
  done: 10,
  failed: 0,
  remaining: 0,
  startedAt: "2026-10-01T08:00:00.000Z",
  finishedAt: "2026-10-02T08:00:00.000Z",
  interruptedAt: null,
  reason: null,
  scannerVersion: "1.2.0",
  fileCreatedAt: "2026-09-15T00:00:00.000Z",
  stats: {},
  ...over,
});

type Handler = (url: string) => Response | Promise<Response>;
/** Stubs fetch: scan list, scan by id, and `breakdown` for /breakdown/ urls. */
function stub(opts: { scans?: Loose[]; breakdown?: Handler; scan?: Handler; list?: Handler } = {}) {
  const scans = opts.scans ?? [scanOf()];
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.includes("/breakdown/")) return (opts.breakdown ?? (() => Response.json({ ok: true, kind: "layers", sites: 5, layers: [] })))(u);
      if (u.includes("/scans?")) return opts.list ? opts.list(u) : Response.json({ ok: true, count: scans.length, scans });
      if (u.includes("/scans/")) {
        if (opts.scan) return opts.scan(u);
        const id = decodeURIComponent(u.split("/scans/")[1].split("?")[0]);
        const found = scans.find((s) => s.scanId === id);
        return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
      }
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  return calls;
}
const breakdownUrl = (calls: string[]) => calls.find((c) => c.includes("/breakdown/"));

afterEach(() => vi.unstubAllGlobals());

describe("get_scan_breakdown definition", () => {
  const schema = z.object(MCP_TOOLS.get_scan_breakdown.input);

  it("lists the eight kinds and rejects anything else", () => {
    expect([...BREAKDOWN_KINDS]).toEqual(["layers", "technologies", "consent", "content", "security", "channels", "contacts", "forms"]);
    for (const kind of BREAKDOWN_KINDS) expect(schema.safeParse({ kind, scanId: "s" }).success).toBe(true);
    for (const kind of ["", "Layers", "sector", "layers ", undefined, null, 3, ["layers"]]) {
      expect(schema.safeParse({ kind, scanId: "s" }).success).toBe(false);
    }
  });

  it("bounds minSites to 1..1000 and limit to 1..100, integers only", () => {
    const ok = (extra: Record<string, unknown>) => schema.safeParse({ kind: "layers", scanId: "s", ...extra }).success;
    expect(ok({ minSites: 1 })).toBe(true);
    expect(ok({ minSites: 1000 })).toBe(true);
    expect(ok({ minSites: 0 })).toBe(false);
    expect(ok({ minSites: 1001 })).toBe(false);
    expect(ok({ minSites: 2.5 })).toBe(false);
    expect(ok({ minSites: "5" })).toBe(false);
    expect(ok({ minSites: NaN })).toBe(false);
    expect(ok({ limit: 1 })).toBe(true);
    expect(ok({ limit: 100 })).toBe(true);
    expect(ok({ limit: 0 })).toBe(false);
    expect(ok({ limit: 101 })).toBe(false);
    expect(ok({ limit: -1 })).toBe(false);
  });

  it("bounds the selector strings", () => {
    const ok = (extra: Record<string, unknown>) => schema.safeParse({ kind: "layers", ...extra }).success;
    expect(ok({ scanId: "" })).toBe(false);
    expect(ok({ scanId: "a".repeat(200) })).toBe(true);
    expect(ok({ scanId: "a".repeat(201) })).toBe(false);
    expect(ok({ place: "a".repeat(201) })).toBe(false);
    expect(ok({ divisionId: "a".repeat(101) })).toBe(false);
    expect(ok({ place: "Verona", period: "2026-10" })).toBe(true);
    for (const period of ["2026-1", "2026/10", "202610", "2026-10-01", " 2026-10", "2026-10\n"]) expect(ok({ place: "Verona", period })).toBe(false);
    expect(ok({ place: "Verona", locale: "it" })).toBe(true);
    expect(ok({ place: "Verona", locale: "fr" })).toBe(false);
  });
});

describe("get_scan_breakdown happy path", () => {
  it("returns the dashboard's breakdown plus ok, scan meta, note, citation and methodUrl", async () => {
    stub({ breakdown: () => Response.json({ ok: true, scanId: "scan-1", kind: "technologies", sites: 50, technologies: [{ name: "WordPress", sites: 20 }] }) });
    const a = (await getScanBreakdown({ kind: "technologies", scanId: "scan-1" })) as Loose;
    expect(a).toMatchObject({
      ok: true,
      kind: "technologies",
      technologies: [{ name: "WordPress", sites: 20 }],
      scan: { place: "Verona", period: "2026-10", scannerVersion: "1.2.0", dataset: { fileCreatedAt: "2026-09-15T00:00:00.000Z" } },
    });
    expect(a.note).toContain("home page");
    expect(a.citation).toContain("Overture Maps Foundation");
    expect(a.methodUrl).toMatch(/^https?:\/\/.*\/state-of-the-web\/method/);
    // Not a contact kind: no measurement note.
    expect(a.measurement).toBeUndefined();
  });

  it("does not send minSites or limit for non-contact kinds when unset", async () => {
    for (const kind of ["layers", "technologies", "consent", "content", "security"] as const) {
      const calls = stub();
      await getScanBreakdown({ kind, scanId: `s-${kind}` });
      expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/s-${kind}/breakdown/${kind}`);
    }
  });

  it("defaults contact kinds to minSites=1 and limit=100, and adds the measurement note", async () => {
    for (const kind of ["channels", "contacts", "forms"] as const) {
      const calls = stub();
      const a = (await getScanBreakdown({ kind, scanId: "s-1" })) as Loose;
      expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/s-1/breakdown/${kind}?minSites=1&limit=100`);
      expect(a.measurement).toContain("Forms are looked at, never submitted");
    }
  });

  it("passes explicit boundary values through, for contact and non-contact kinds", async () => {
    let calls = stub();
    await getScanBreakdown({ kind: "layers", scanId: "s-1", minSites: 1000, limit: 100 });
    expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/s-1/breakdown/layers?minSites=1000&limit=100`);
    calls = stub();
    await getScanBreakdown({ kind: "layers", scanId: "s-2", limit: 1 });
    expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/s-2/breakdown/layers?limit=1`);
    calls = stub();
    await getScanBreakdown({ kind: "forms", scanId: "s-3", limit: 7 });
    expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/s-3/breakdown/forms?minSites=1&limit=7`);
  });

  it("speaks Italian for the notes and the measurement when asked", async () => {
    stub();
    const a = (await getScanBreakdown({ kind: "forms", scanId: "s-1", locale: "it" })) as Loose;
    expect(a.note).toContain("Misurato sulla home");
    expect(a.measurement).toContain("I conteggi coprono");
    expect(a.methodUrl).toContain("/stato-del-web/metodo");
    const en = (await getScanBreakdown({ kind: "forms", scanId: "s-1", locale: "en" })) as Loose;
    expect(en.methodUrl).not.toBe(a.methodUrl);
  });

  it("lets the tool's own ok, scan, note and citation win over fields of the dashboard body", async () => {
    stub({ breakdown: () => Response.json({ ok: true, note: "upstream note", scan: { place: "Fake" }, citation: "fake", methodUrl: "x" }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "scan-1" })) as Loose;
    expect(a.note).not.toBe("upstream note");
    expect(a.scan.place).toBe("Verona");
    expect(a.citation).not.toBe("fake");
    expect(a.methodUrl).not.toBe("x");
  });

  it("keeps null (not measured) values in the answer untouched", async () => {
    stub({ breakdown: () => Response.json({ ok: true, kind: "contacts", sitesMeasured: 0, contacts: null }) });
    const a = (await getScanBreakdown({ kind: "contacts", scanId: "scan-1" })) as Loose;
    expect(a.contacts).toBeNull();
    expect(a.sitesMeasured).toBe(0);
  });

  it("still answers, without scan meta, when the scan itself cannot be read after the breakdown worked", async () => {
    stub({ scan: () => Response.json({ ok: false, error: "boom" }, { status: 500 }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "scan-1" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan).toBeUndefined();
    expect(a.citation).toContain("Overture Maps Foundation");
  });

  it("still answers when the scan read is unreachable", async () => {
    stub({ scan: () => { throw new Error("network down"); } });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "scan-1" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan).toBeUndefined();
  });
});

describe("get_scan_breakdown scan selection", () => {
  it("asks which scan when neither scanId, place nor divisionId is given, without any call", async () => {
    const calls = stub();
    for (const args of [{}, { place: "" }, { place: "   " }, { period: "2026-10" }]) {
      expect(await getScanBreakdown({ kind: "layers", ...args })).toMatchObject({ ok: false, error: expect.stringContaining("Give a scanId") });
    }
    expect(calls).toEqual([]);
  });

  it("uses scanId directly, url-encoding it, without listing scans", async () => {
    const calls = stub();
    await getScanBreakdown({ kind: "layers", scanId: "a/b?c#d e", place: "Padova" });
    expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/a%2Fb%3Fc%23d%20e/breakdown/layers`);
    expect(calls.some((c) => c.includes("/scans?"))).toBe(false);
  });

  it("encodes path traversal and unicode scan ids", async () => {
    const calls = stub();
    await getScanBreakdown({ kind: "layers", scanId: "../../admin" });
    expect(breakdownUrl(calls)).toBe(`${DASHBOARD_API_URL}/scans/..%2F..%2Fadmin/breakdown/layers`);
    const calls2 = stub();
    await getScanBreakdown({ kind: "layers", scanId: "città-è-日本" });
    expect(breakdownUrl(calls2)).toContain(`/scans/${encodeURIComponent("città-è-日本")}/breakdown/layers`);
  });

  it("resolves a place, ignoring accents and case, to its newest finished scan", async () => {
    const older = scanOf({ scanId: "old", period: "2026-09", startedAt: "2026-09-01T00:00:00.000Z" });
    const unfinished = scanOf({ scanId: "running", status: "running", startedAt: "2026-11-01T00:00:00.000Z" });
    const calls = stub({ scans: [older, scanOf(), unfinished] });
    await getScanBreakdown({ kind: "layers", place: "  VÉRONA " });
    expect(breakdownUrl(calls)).toContain("/scans/scan-1/breakdown/layers");
  });

  it("resolves a period and a scanner version", async () => {
    const sep = scanOf({ scanId: "sep", period: "2026-09", startedAt: "2026-09-01T00:00:00.000Z", scannerVersion: "1.1.0" });
    let calls = stub({ scans: [scanOf(), sep] });
    await getScanBreakdown({ kind: "layers", place: "Verona", period: "2026-09" });
    expect(breakdownUrl(calls)).toContain("/scans/sep/");
    calls = stub({ scans: [scanOf(), sep] });
    await getScanBreakdown({ kind: "layers", place: "Verona", scannerVersion: "1.1.0" });
    expect(breakdownUrl(calls)).toContain("/scans/sep/");
  });

  it("resolves by divisionId and passes it to the scan list", async () => {
    const calls = stub();
    await getScanBreakdown({ kind: "layers", divisionId: "div-1" });
    expect(calls[0]).toContain("divisionId=div-1");
    expect(breakdownUrl(calls)).toContain("/scans/scan-1/");
  });

  it("says nothing was found (ok true, found false) for an unknown place, period or version, and never reads a breakdown", async () => {
    const calls = stub();
    for (const args of [{ place: "Atlantis" }, { place: "Verona", period: "1999-01" }, { place: "Verona", scannerVersion: "9.9.9" }, { divisionId: "nope" }]) {
      expect(await getScanBreakdown({ kind: "layers", ...args })).toMatchObject({ ok: true, found: false });
    }
    expect(breakdownUrl(calls)).toBeUndefined();
  });

  it("lists candidates when a name fits several places", async () => {
    const other = scanOf({ scanId: "vi", division: { id: "div-2", name: "Verona di Sotto", level: "city", countryCode: "IT" } });
    const third = scanOf({ scanId: "v3", division: { id: "div-3", name: "San Verona", level: "city", countryCode: "IT" } });
    stub({ scans: [scanOf(), other, third] });
    // "Verona" is an exact name of div-1, so the exact match wins.
    const exact = (await getScanBreakdown({ kind: "layers", place: "verona" })) as Loose;
    expect(exact.ambiguous).toBeUndefined();
    const partial = (await getScanBreakdown({ kind: "layers", place: "ver" })) as Loose;
    expect(partial).toMatchObject({ ok: true, found: false, ambiguous: true });
    expect(partial.candidates.map((c: Loose) => c.divisionId).sort()).toEqual(["div-1", "div-2", "div-3"]);
  });

  it("treats regex-looking and unicode place names literally", async () => {
    const calls = stub();
    expect(await getScanBreakdown({ kind: "layers", place: ".*" })).toMatchObject({ found: false });
    expect(await getScanBreakdown({ kind: "layers", place: "日本" })).toMatchObject({ found: false });
    expect(await getScanBreakdown({ kind: "layers", place: "a".repeat(200) })).toMatchObject({ found: false });
    expect(breakdownUrl(calls)).toBeUndefined();
  });

  it("passes a refusal of the scan list through when resolving a place", async () => {
    stub({ list: () => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 12 }, { status: 429 }) });
    expect(await getScanBreakdown({ kind: "layers", place: "Verona" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 12 });
  });

  it("is unreachable when the scan list cannot be fetched", async () => {
    stub({ list: () => { throw new Error("ECONNRESET"); } });
    expect(await getScanBreakdown({ kind: "layers", place: "Verona" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });
});

describe("get_scan_breakdown upstream failures", () => {
  it("passes 404 with the dashboard's message and no hint", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "scan not found" }, { status: 404 }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "nope" })) as Loose;
    expect(a).toMatchObject({ ok: false, status: 404, error: "scan not found" });
    expect(a.hint).toBeUndefined();
    expect(a.citation).toBeUndefined();
  });

  it("passes 429 with retryAfterSeconds from the body, and a hint", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "limit", retryAfterSeconds: 30 }, { status: 429 }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "s" })) as Loose;
    expect(a).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 30 });
    expect(a.hint).toContain("retryAfterSeconds");
  });

  it("falls back to the Retry-After header", async () => {
    stub({ breakdown: () => new Response(JSON.stringify({ ok: false, error: "limit" }), { status: 429, headers: { "Retry-After": "45", "Content-Type": "application/json" } }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "s" })).toMatchObject({ status: 429, retryAfterSeconds: 45 });
  });

  it("ignores a non-numeric or non-positive Retry-After", async () => {
    for (const value of ["soon", "0", "-5"]) {
      stub({ breakdown: () => new Response("{}", { status: 429, headers: { "Retry-After": value } }) });
      const a = (await getScanBreakdown({ kind: "layers", scanId: `s-${value}` })) as Loose;
      expect(a.status).toBe(429);
      expect(a.retryAfterSeconds).toBeUndefined();
    }
  });

  it("passes a 5xx with a JSON body, and a 502 gateway page with no JSON, through with a generic message", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "kaput" }, { status: 500 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "a" })).toMatchObject({ ok: false, status: 500, error: "kaput" });
    stub({ breakdown: () => new Response("<html>Bad Gateway</html>", { status: 502 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "b" })).toMatchObject({ ok: false, status: 502, error: "The audit service answered 502." });
  });

  it("hints for 503 and 401", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "paused", retryAfterSeconds: 60 }, { status: 503 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "a" })).toMatchObject({ status: 503, hint: expect.stringContaining("paused or busy"), retryAfterSeconds: 60 });
    stub({ breakdown: () => Response.json({ ok: false, error: "no" }, { status: 401 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "b" })).toMatchObject({ status: 401, hint: expect.stringContaining("API key") });
  });

  it("treats an opted out 403 as the opt-out refusal", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "x", reason: "opted_out" }, { status: 403 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "a" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("a plain 403 keeps its status and hint", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "forbidden" }, { status: 403 }) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "a" })).toMatchObject({ ok: false, status: 403, hint: expect.stringContaining("Do not retry") });
  });

  it("is unreachable (503) when the breakdown fetch throws", async () => {
    stub({ breakdown: () => { throw new TypeError("fetch failed"); } });
    expect(await getScanBreakdown({ kind: "layers", scanId: "a" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers before the deadline when the dashboard hangs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
    const begun = Date.now();
    const a = await withToolContext({ relayAs: "key:k1", deadline: Date.now() + 300 }, () => getScanBreakdown({ kind: "layers", scanId: "hang" }));
    expect(Date.now() - begun).toBeLessThan(1500);
    expect(a).toMatchObject({ ok: false, status: 503 });
  });

  it("does not cache a failed breakdown: the next call can succeed", async () => {
    let n = 0;
    stub({ breakdown: () => (n++ === 0 ? Response.json({ ok: false, error: "kaput" }, { status: 500 }) : Response.json({ ok: true, kind: "layers", sites: 1 })) });
    expect(await getScanBreakdown({ kind: "layers", scanId: "retry" })).toMatchObject({ ok: false, status: 500 });
    expect(await getScanBreakdown({ kind: "layers", scanId: "retry" })).toMatchObject({ ok: true });
  });

  it("answers an error object, not a throw, when the breakdown body is malformed JSON", async () => {
    stub({ breakdown: () => new Response("<html>not json", { status: 200 }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "bad-json" })) as Loose;
    expect(a).toMatchObject({ ok: false });
  });

  it("still answers the breakdown when the scan read returns malformed JSON", async () => {
    stub({ scan: () => new Response("oops", { status: 200 }) });
    const a = (await getScanBreakdown({ kind: "layers", scanId: "bad-scan-json" })) as Loose;
    expect(a.ok).toBe(true);
  });
});

describe("get_scan_breakdown: a scan whose division was removed (division: null)", () => {
  it("answers the breakdown, naming an unknown place in the scan block and the citation", async () => {
    stub({ scans: [scanOf({ division: null, slug: null })] });
    const a = (await getScanBreakdown({ scanId: "scan-1", kind: "layers" })) as Loose;
    expect(a.ok).toBe(true);
    expect(a.scan.place).toBe("(unknown place)");
    expect(a.citation).toContain("(unknown place)");
  });

  it("does not pick it when resolving a place", async () => {
    const gone = scanOf({ scanId: "gone", division: null, slug: null, startedAt: "2026-11-01T08:00:00.000Z" });
    const calls = stub({ scans: [gone, scanOf()] });
    const a = (await getScanBreakdown({ place: "Verona", kind: "layers" })) as Loose;
    expect(a.ok).toBe(true);
    expect(breakdownUrl(calls)).toContain("/scans/scan-1/breakdown/");
  });
});

describe("get_scan_breakdown as a tool call on /mcp", () => {
  const call = async (args: Record<string, unknown>, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_scan_breakdown", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };

  it("answers JSON text and structuredContent, isError false", async () => {
    stub();
    const { body } = await call({ kind: "layers", scanId: "scan-1" });
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ ok: true, kind: "layers" });
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("marks an upstream refusal isError true", async () => {
    stub({ breakdown: () => Response.json({ ok: false, error: "the scan has not finished" }, { status: 409 }) });
    const { body } = await call({ kind: "security", scanId: "scan-1" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 409 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = stub();
    for (const args of [{}, { kind: "nope", scanId: "s" }, { kind: "layers", scanId: "s", minSites: 0 }, { kind: "layers", scanId: "s", limit: 101 }, { kind: "layers", period: "2026-1", place: "Verona" }]) {
      const { body } = await call(args);
      expect(body.error ?? body.result?.isError).toBeTruthy();
    }
    expect(calls).toEqual([]);
  });

  it("requires a credential", async () => {
    const calls = stub();
    const none = await call({ kind: "layers", scanId: "s" }, {});
    expect(none.status).toBe(401);
    const bad = await call({ kind: "layers", scanId: "s" }, { Authorization: "Bearer wrong" });
    expect(bad.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("is listed as a tool with the kind enum in its schema", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const tool = ((await res.json()) as Loose).result.tools.find((t: Loose) => t.name === "get_scan_breakdown");
    expect(tool.inputSchema.properties.kind.enum).toEqual([...BREAKDOWN_KINDS]);
    expect(tool.inputSchema.required).toEqual(["kind"]);
    expect(tool.annotations.readOnlyHint).toBe(true);
  });
});
