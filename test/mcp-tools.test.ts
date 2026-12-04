import { DASHBOARD_API_URL } from "../src/core/dashboardApi.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicScanListItem, PublicScanResponse, PublicScanResult } from "../src/core/dashboardApi.js";
import { fixture } from "./helpers/content.js";
import { answerOptOutCheck, optOut } from "./helpers/optOut.js";

/**
 * Ported from tests/mcp-tools.test.ts of the website. Adapted: the imports, the
 * content documents (fixtures served to the content client, `test/setup.ts`) in
 * place of the website's modules, and the route called as `mcpHandler`. The
 * website's contact form, server card and skill tests stay on the website.
 *
 * The MCP server's tools (`src/mcp/tools.ts`) with the dashboard mocked: what
 * they send it (the backend token, and the caller's IP so each caller keeps
 * their own hourly limit), how its refusals reach the model (status and wait
 * passed through), and that a site whose owner opted out stays out of every
 * tool. Then the route itself (`app/mcp/route.ts`): an MCP client's
 * `initialize` and `tools/list`, answered by a fresh stateless server.
 */

// Answers are read by field name in these checks; their exact shapes are asserted field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

/** An in-memory `contact_submissions` behind the backend's `POST /website/v1/contact-leads`: the inserts and the hourly caps. */
type StoredRow = { name: string; email: string; service: string; priority: string; message: string; source: string; at: number };
const stored: StoredRow[] = [];

vi.mock("../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string, options: { body?: unknown } = {}) => {
      if (method === "POST" && path === "/website/v1/opt-outs/check") return answerOptOutCheck(options.body, () => new actual.BackendUnavailable("down"));
      if (method !== "POST" || path !== "/website/v1/contact-leads") throw new Error(`unexpected backend call: ${method} ${path}`);
      const { name, email, service, priority, message, source } = options.body as Record<string, string>;
      const answer = (status: number, body: Record<string, unknown>) => ({
        status,
        ok: status < 300,
        body,
        retryAfterSeconds: typeof body.retryAfterSeconds === "number" ? body.retryAfterSeconds : null,
        headers: new Headers(),
      });
      if (source === "mcp") {
        const recent = stored.filter((row) => row.source === "mcp" && Date.now() - row.at < 3_600_000);
        const wait = (rows: StoredRow[]) => Math.max(1, Math.ceil((Math.min(...rows.map((row) => row.at)) + 3_600_000 - Date.now()) / 1000));
        const sameEmail = recent.filter((row) => row.email.toLowerCase() === email.toLowerCase());
        if (sameEmail.length >= 1) {
          return answer(429, { ok: false, error: "a request from this email was already received in the last hour", retryAfterSeconds: wait(sameEmail) });
        }
        if (recent.length >= 20) {
          return answer(429, { ok: false, error: "too many requests came in through assistants in the last hour", retryAfterSeconds: wait(recent) });
        }
      }
      stored.push({ name, email, service, priority, message, source, at: Date.now() });
      return answer(201, { ok: true, lead: { id: stored.length, createdAt: new Date().toISOString() } });
    },
  };
});

const {
  startAudit,
  getAudit,
  getAuditScreenshot,
  findAudit,
  getPrices,
  searchDivisions,
  findScan,
  getScan,
  getMethodology,
  getScanBreakdown,
  rankPlaces,
  comparePlaces,
  getTrend,
  requestQuote,
  runCheck,
  getCheck,
  getAiCrawlabilityScoreRules,
  withToolContext,
  checkDetailsOf,
  CHECK_LIST_CAP,
} = await import("../src/mcp/tools.js");
const { MCP_TOOL_NAMES, MCP_TOOLS, GET_CHECK_INPUT, toolInputSchema } = await import("../src/mcp/definitions.js");
const { HUGGING_FACE_DATASET_URL, KAGGLE_DATASET_URL, ZENODO_COMMUNITY_URL } = await import("../src/core/openData.js");
const { pingLead } = await import("../src/core/contactLeads.js");
const { mcpHandler } = await import("../src/mcp/route.js");
const optOutModule = await import("../src/core/optOut.js");
const { technologiesOf } = await import("../src/core/auditTechnologies.js");
const { auditPages } = await import("../src/core/publicScans.js");
const { resetWarnings, useAnalyticsClient } = await import("../src/core/diagnostics.js");
const { METHODOLOGY_RESOURCE_URIS } = await import("../src/mcp/methodologyMarkdown.js");
const { MCP_PROMPT_NAMES } = await import("../src/mcp/prompts.js");

// The dashboard's own answers (tests/fixtures/audits): the nfw.run audit of 19 November 2026, and an older one rebuilt on read.
const storedAudit = (await import("./fixtures/audits/stored.json")).default as unknown as PublicScanResponse;
const rebuiltAudit = (await import("./fixtures/audits/rebuilt.json")).default as unknown as PublicScanResponse;

/** The sentence the contact form shows beside its checkbox: the `contact` document's. */
const consentSentence = (locale: "en" | "it") => fixture("contact").consentSentence[locale];

const KEY_A = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";
const KEY_B = "5c2d9a40-7b1e-4f3a-8d66-0e9f1a2b3c4d";

// Every call to the route needs a credential; the check of it is tested in mcp-auth.test.ts.
vi.mock("../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mcp/auth.js")>()),
  introspect: async (key: string) =>
    key === "nfw_mcp_test"
      ? { active: true, caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" } }
      : { active: false, reason: "unknown", revoked: null },
}));
const AUTHORIZED = { Authorization: "Bearer nfw_mcp_test" };

type Call = { url: string; init?: RequestInit };

/** Stubs `fetch` with one answer, recording every call. */
function dashboard(answer: (url: string, init?: RequestInit) => Response): Call[] {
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

/**
 * Stubs `fetch` as the Telegram Bot API, recording what is posted to it: the
 * real `sendTelegramMessage` runs, so the URL, chat id and text are what would
 * go out. `answer` can fail the call.
 */
type TelegramPost = { url: string; chat_id: string; text: string; parse_mode: string };
function telegram(answer: () => Response = () => Response.json({ ok: true, result: { message_id: 7 } })) {
  const posts: TelegramPost[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      posts.push({ url: String(url), ...JSON.parse(String(init?.body)) });
      return answer();
    }),
  );
  return posts;
}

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

const result = (overrides: Partial<PublicScanResult> = {}): PublicScanResult => ({
  ok: true,
  url: "https://example.com",
  scanType: "public",
  startedAt: null,
  endedAt: null,
  error: null,
  header: {
    pingSuccessful: true,
    ipAddress: "1.2.3.4",
    ipSharedWithSpam: false,
    ipReputationReport: null,
    httpVersion: "2",
    httpsEnabled: true,
    httpToHttpsStatus: 301,
    wwwCanonicalHost: null,
    wwwRedirectConsistent: true,
    tlsCertificate: null,
    cdnProvider: null,
    notes: null,
    hasRobotsTxt: true,
    hasSitemapXml: false,
    hasLlmsTxt: false,
    robotsAllowsAi: true,
    hasArdManifest: false,
    ard: { found: false, valid: false, source: null, url: null, errors: [], warnings: [] },
  },
  completion: null,
  totalPages: 1,
  pages: [
    {
      url: "https://example.com/",
      httpStatus: 200,
      isSoft404: false,
      title: "Example",
      detectedLanguage: "en",
      hasMetaDescription: true,
      metaRobotsIndex: true,
      hasCanonical: true,
      hasJsonLd: true,
      hasOgTags: true,
      hasHeadings: true,
      depthFromHome: 0,
      inSitemap: true,
      renderingStrategy: "SSR",
      lighthouse: {
        performanceScore: 95,
        accessibilityScore: 96,
        bpScore: 100,
        seoScore: 100,
        fcpMs: 900,
        ttfbMs: 100,
        lcpMs: 1500,
        cls: 0,
        totalJsBytes: 100_000,
      },
      keywordDensityIssueCount: 0,
      mediaCount: 0,
      errors: null,
    },
  ],
  aiScore: {
    legacyScore: { rulesVersion: "1.0.0", score: 80, checks: { llmsTxt: 0 }, notMeasured: [] },
    currentScore: { rulesVersion: "2.0.0", score: 75.4, checks: { llmsTxt: 0, ardManifest: 0 }, notMeasured: [] },
  },
  ...overrides,
});

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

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
  stats: {
    computedAt: "2026-10-02T08:00:00.000Z",
    activities: { total: 100, withWebsite: 60, withWorkingWebsite: 50, audited: 55, byLayer: [] },
    sites: { audited: 55, working: 50 },
    pages: { analyzed: 50, withCanonicalPct: 40, withJsonLdPct: 30 },
    searchConsole: { sites: 50, verifiedPct: 10 },
    lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
    aiScore: { sites: 50, average: 41, median: 40, checks: {}, rulesVersion: "2.0.0" },
    techs: { sites: 50, distinct: 2, top: [{ name: "WordPress", categories: ["CMS"], sites: 20, pct: 40 }], categories: [] },
  },
  ...overrides,
});

describe("State of the Web tools", () => {
  it("searches places by name and passes the filters on", async () => {
    const calls = dashboard(() => Response.json({ ok: true, term: "verona", count: 1, divisions: [division] }));
    const answer = await searchDivisions({ term: " Vérona ", country: "IT", level: "city", limit: 5 });
    expect(answer).toMatchObject({ ok: true, count: 1 });
    expect(calls[0].url).toBe(
      `${DASHBOARD_API_URL}/divisions/search-norm/V%C3%A9rona?country=IT&level=city&limit=5`,
    );
  });

  it("passes a refusal of the dashboard through", async () => {
    dashboard(() => Response.json({ ok: false, error: "invalid id" }, { status: 400 }));
    expect(await getScan({ scanId: "x" })).toEqual({ ok: false, status: 400, error: "invalid id" });
  });

  it("finds finished scans of a place, ignoring accents and case, and links their reports", async () => {
    const calls = dashboard(() =>
      Response.json({
        ok: true,
        count: 3,
        scans: [
          scanOf(),
          scanOf({ scanId: "scan-0", slug: "verona-city-september-2026", period: "2026-09", startedAt: "2026-09-01T08:00:00.000Z", scannerVersion: null }),
          scanOf({ scanId: "scan-2", status: "running", division: { ...division, id: "div-2", name: "Padova" } }),
        ],
      }),
    );
    const answer = await findScan({ place: "VÉRONA" });
    expect(calls[0].url).toContain("limit=200");
    expect(answer).toMatchObject({ ok: true, found: true });
    const scans = (answer as { scans: { scanId: string; latest: boolean; reportUrl: string }[] }).scans;
    expect(scans.map((s) => s.scanId)).toEqual(["scan-1", "scan-0"]);
    expect(scans.map((s) => s.latest)).toEqual([true, false]);
    expect(scans[0].reportUrl).toContain("verona-city");
  });

  it("answers found: false for a place nobody scanned, and asks for a name or an id", async () => {
    dashboard(() => Response.json({ ok: true, count: 0, scans: [] }));
    expect(await findScan({ place: "Atlantis" })).toMatchObject({ ok: true, found: false });
    expect(await findScan({})).toMatchObject({ ok: false });
  });

  it("reads a scan's headline figures, and the sections asked for only", async () => {
    dashboard(() => Response.json(scanOf()));
    const headline = (await getScan({ scanId: "scan-1" })) as Record<string, unknown>;
    expect(headline).toMatchObject({
      ok: true,
      final: true,
      scannerVersion: "1.2.0",
      businesses: { total: 100, withWebsite: 60, withWorkingWebsite: 50 },
      aiScore: { average: 41, median: 40, rulesVersion: "2.0.0" },
    });
    expect(headline).not.toHaveProperty("technologies");
    const detailed = (await getScan({ scanId: "scan-1", sections: ["technologies"] })) as Record<string, unknown>;
    expect(detailed.technologies).toMatchObject({ distinct: 2 });
  });

  /** Answers the scan list for `/scans?...`, one scan for `/scans/<id>`, in that order of specificity. */
  const routed = (list: unknown[]) => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        const scans = list as ReturnType<typeof scanOf>[];
        if (url.includes("/scans?")) return Response.json({ ok: true, count: scans.length, scans });
        const id = decodeURIComponent(url.split("/scans/")[1].split("?")[0]);
        const found = scans.find((s) => s.scanId === id);
        return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
      }),
    );
    return calls;
  };
  const older = scanOf({ scanId: "scan-0", slug: "verona-city-september-2026", period: "2026-09", startedAt: "2026-09-01T08:00:00.000Z", scannerVersion: "1.1.0" });

  it("reads a place's newest finished scan from its name alone", async () => {
    const calls = routed([older, scanOf(), scanOf({ scanId: "scan-run", status: "running", startedAt: "2026-10-09T08:00:00.000Z" })]);
    expect(await getScan({ place: "verona" })).toMatchObject({ ok: true, scanId: "scan-1", period: "2026-10" });
    expect(calls.some((url) => url.endsWith("/scans/scan-1"))).toBe(true);
  });

  it("reads another month or scanner version of the place when asked", async () => {
    routed([older, scanOf()]);
    expect(await getScan({ place: "Verona", period: "2026-09" })).toMatchObject({ scanId: "scan-0" });
    expect(await getScan({ place: "Verona", scannerVersion: "1.1.0" })).toMatchObject({ scanId: "scan-0" });
    expect(await getScan({ place: "Verona", period: "2025-01" })).toMatchObject({ ok: true, found: false });
  });

  it("does not guess between places that fit the name equally, and lists them", async () => {
    const county = { ...division, id: "div-9", level: "county" };
    routed([scanOf(), scanOf({ scanId: "scan-county", division: county })]);
    const answer = (await getScan({ place: "Verona" })) as { ambiguous?: boolean; candidates?: { divisionId: string }[] };
    expect(answer.ambiguous).toBe(true);
    expect(answer.candidates?.map((c) => c.divisionId).sort()).toEqual(["div-1", "div-9"]);
    // The caller then names one.
    expect(await getScan({ divisionId: "div-9" })).toMatchObject({ scanId: "scan-county" });
  });

  it("prefers an exact name over a place that only contains it", async () => {
    const other = { ...division, id: "div-5", name: "Villafranca di Verona" };
    routed([scanOf(), scanOf({ scanId: "scan-vf", division: other })]);
    expect(await getScan({ place: "Verona" })).toMatchObject({ scanId: "scan-1" });
  });

  it("asks for a scanId or a place when given neither", async () => {
    expect(await getScan({})).toMatchObject({ ok: false });
  });

  it("adds the country's figures to a scan only when asked", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        if (url.includes("/national-average")) {
          return Response.json({ ok: true, scanId: "scan-1", period: "2026-10", countryCode: "IT", upToPeriod: "2026-10", scannerVersion: "1.2.0", divisions: 2, scanIds: ["scan-1"], stats: scanOf().stats });
        }
        if (url.includes("/scans?")) return Response.json({ ok: true, count: 1, scans: [scanOf()] });
        return Response.json(scanOf());
      }),
    );
    const plain = (await getScan({ scanId: "scan-1" })) as Record<string, unknown>;
    expect(plain).not.toHaveProperty("country");
    expect(calls.some((url) => url.includes("/national-average"))).toBe(false);
    const compared = (await getScan({ scanId: "scan-1", compareToCountry: true })) as Record<string, unknown>;
    expect(compared.country).toMatchObject({ found: true, divisions: 2, countryCode: "IT" });
  });

  it("says so when no place of the country has finished a scan", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/national-average")
          ? Response.json({ ok: true, scanId: "scan-1", divisions: 0, stats: scanOf().stats })
          : url.includes("/scans?")
            ? Response.json({ ok: true, count: 1, scans: [scanOf()] })
            : Response.json(scanOf()),
      ),
    );
    expect(await getScan({ scanId: "scan-1", compareToCountry: true })).toMatchObject({ country: { found: false } });
  });

  it("defines the AI Crawlability Score in the scan's own language", async () => {
    dashboard(() => Response.json(scanOf()));
    const en = (await getScan({ scanId: "scan-1" })) as unknown as { aiScore: { meaning: string } };
    const it = (await getScan({ scanId: "scan-1", locale: "it" })) as unknown as { aiScore: { meaning: string } };
    expect(en.aiScore.meaning).toMatch(/0 to 100/);
    expect(it.aiScore.meaning).toMatch(/da 0 a 100/);
  });

  it("carries the scan's archive and a citation with its DOI, or null when it was never deposited", async () => {
    dashboard(() => Response.json(scanOf()));
    const none = (await getScan({ scanId: "scan-1" })) as Record<string, unknown>;
    expect(none.archive).toBeNull();
    expect(none.citation).not.toMatch(/doi:/);

    dashboard(() =>
      Response.json(
        scanOf({
          frozenAt: "2026-11-03T00:00:00.000Z",
          zenodo: {
            doi: "10.5281/zenodo.24402850",
            conceptDoi: "10.5281/zenodo.24054243",
            createdAt: "2026-11-03T00:00:00.000Z",
            requestedAt: "2026-11-03T00:00:00.000Z",
          },
        }),
      ),
    );
    const archived = (await getScan({ scanId: "scan-1" })) as unknown as { archive: Record<string, unknown>; citation: string };
    expect(archived.archive).toMatchObject({
      doi: "10.5281/zenodo.24402850",
      doiUrl: "https://doi.org/10.5281/zenodo.24402850",
      conceptDoi: "10.5281/zenodo.24054243",
      huggingFaceUrl: expect.stringContaining("/tree/main/scans/verona-city-october-2026-v1-2-0"),
      kaggleUrl: "https://www.kaggle.com/datasets/nfwwebstudio/state-of-the-web",
      frozenAt: "2026-11-03T00:00:00.000Z",
    });
    expect(archived.citation).toContain("doi:10.5281/zenodo.24402850");
    // The dated page, never the city's permanent address.
    expect(archived.citation).toContain("verona-city-october-2026-v1-2-0");
  });

  it("marks the figures of a running scan as provisional and gives no report link", async () => {
    dashboard(() => Response.json(scanOf({ status: "running", finishedAt: null })));
    expect(await getScan({ scanId: "scan-1" })).toMatchObject({ final: false, reportUrl: null });
  });
});

describe("start_audit", () => {
  it("relays the request with the backend token and the caller's API key, for the homepage only", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    const answer = await startAudit({ url: "https://example.com/shop?x=1", locale: "it" }, { relayAs: `key:${KEY_A}` });
    expect(answer).toMatchObject({ ok: true, requestId: "req-1", status: "queued", queuePosition: 2, created: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans`);
    expect(calls[0].init?.method).toBe("POST");
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY_A}`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ url: "https://example.com", language: "it" });
  });

  it("gives two keys their own identity, so their limits stay apart, and sends no IP address", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` });
    await startAudit({ url: "example.org" }, { relayAs: `key:${KEY_B}` });
    expect(calls.map((call) => headerOf(call, "X-NFW-Client-IP"))).toEqual([`key:${KEY_A}`, `key:${KEY_B}`]);
    for (const call of calls) expect(JSON.stringify(call.init)).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
  });

  it("names no key without the token, which the dashboard would ignore anyway", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` });
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    expect(headerOf(calls[0], "Authorization")).toBeNull();
  });

  it("passes a 429 through with when to try again", async () => {
    dashboard(() =>
      Response.json({ ok: false, error: "Too many audits from you", retryAfterSeconds: 1800 }, { status: 429 }),
    );
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toEqual({
      ok: false,
      status: 429,
      error: "Too many audits from you",
      hint: expect.stringContaining("retryAfterSeconds"),
      retryAfterSeconds: 1800,
    });
  });

  it("tells an assistant not to retry a site that cannot be audited", async () => {
    dashboard(() =>
      Response.json(
        { ok: false, error: "this website can't be audited: we don't audit adult, gambling or similar sites" },
        { status: 403 },
      ),
    );
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({
      ok: false,
      status: 403,
      hint: expect.stringMatching(/Do not retry.*audits@nfw\.run/),
    });
  });

  it("points a stale key at the key page", async () => {
    dashboard(() => Response.json({ ok: false, error: "unknown or expired API key" }, { status: 401 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({
      ok: false,
      status: 401,
      hint: expect.stringContaining("/account#keys"),
    });
  });

  it("passes a 503 through, its wait read from Retry-After", async () => {
    dashboard(() =>
      Response.json({ ok: false, error: "Queue full" }, { status: 503, headers: { "Retry-After": "60" } }),
    );
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toEqual({
      ok: false,
      status: 503,
      error: "Queue full",
      hint: expect.stringContaining("retryAfterSeconds"),
      retryAfterSeconds: 60,
    });
  });

  it("says in words that audits are paused for maintenance, with the expected end and when to try again", async () => {
    dashboard(() =>
      Response.json(
        { ok: false, error: "public audits are paused for maintenance", code: "maintenance", until: "2026-11-26T22:00:00.000Z", retryAfterSeconds: 1200 },
        { status: 503, headers: { "Retry-After": "1200" } },
      ),
    );
    const answer = await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` });
    expect(answer).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 1200 });
    expect((answer as { error: string }).error).toMatch(/paused for maintenance.*2026-11-26T22:00:00.000Z.*Try again later.*20 minutes/);
    expect((answer as { hint?: string }).hint).toMatch(/not a problem with the site/);
  });

  it("tells a gateway page that is not the backend's the same way, and leaves a queue full 503 alone", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({
      ok: false,
      status: 502,
      error: expect.stringContaining("paused for maintenance"),
    });
    dashboard(() => Response.json({ ok: false, error: "scan queue is full", code: "queue_full", retryAfterSeconds: 90 }, { status: 503 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({
      ok: false,
      status: 503,
      error: "scan queue is full",
    });
  });

  it("run_check answers the maintenance 503 in words too", async () => {
    dashboard(() =>
      Response.json({ ok: false, error: "paused", code: "maintenance", until: null, retryAfterSeconds: 300 }, { status: 503 }),
    );
    const answer = await runCheck({ check: "ssl", url: "example.com" }, { relayAs: `key:${KEY_A}` }, { waitMs: 0 });
    expect(answer).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 300, error: expect.stringContaining("paused for maintenance") });
  });

  it("passes a 400 through with the dashboard's own message", async () => {
    dashboard(() => Response.json({ ok: false, error: "Not a URL" }, { status: 400 }));
    expect(await startAudit({ url: "nope" }, { relayAs: `key:${KEY_A}` })).toEqual({ ok: false, status: 400, error: "Not a URL" });
  });

  it("never sends a site whose owner opted out", async () => {
    const calls = dashboard(() => Response.json(scan(), { status: 201 }));
    expect(await startAudit({ url: "https://www.optout.example" }, { relayAs: `key:${KEY_A}` })).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });
});

describe("get_audit", () => {
  it("says a refused audit was not audited, without naming the site", async () => {
    dashboard(() =>
      Response.json(
        scan({
          status: "failed",
          website: "https://refused.example",
          error: "not audited: we don't audit adult, gambling or similar sites",
          hidden: true,
        } as never),
      ),
    );
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("was not audited") });
    expect(JSON.stringify(answer)).not.toContain("refused.example");
  });

  it("says a queued audit is waiting, and when to ask again", async () => {
    dashboard(() => Response.json(scan()));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({
      ok: true,
      status: "queued",
      queuePosition: 2,
      pollAfterMs: 5000,
    });
  });

  it("answers a finished audit with both AI Crawlability Scores, the Lighthouse scores, the fixes and the report", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0", result: result() })));
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer).toMatchObject({
      ok: true,
      status: "succeeded",
      lighthouse: { performance: 95, accessibility: 96, bestPractices: 100, seo: 100 },
      aiScore: {
        atScanTime: { rulesVersion: "1.0.0", score: 80 },
        today: { rulesVersion: "2.0.0", score: 75.4 },
        rulesChangelog: "https://www.nfw.run/state-of-the-web/ai-crawlability-score/changelog#v2.0.0",
      },
      reportUrl: "https://www.nfw.run/seo-audit/example.com-27-09-2026-14-05-32",
      contact: { contactUrl: "https://www.nfw.run/contact-us", bookCallUrl: "https://calendly.com/nfw-info/30min" },
    });
    expect(answer).toMatchObject({ aiScore: { meaning: expect.stringMatching(/0 to 100/) } });
    if (!answer.ok || !("topFixes" in answer)) throw new Error("no fixes");
    expect(answer.topFixes.map((fix) => fix.label)).toEqual(["Sitemap", "llms.txt", "ARD manifest"]);
  });

  it("lists every check of the audit, passed ones included, with the fix of each one that did not pass", async () => {
    const base = result();
    dashboard(() => Response.json(scan({ status: "succeeded", result: result({ header: { ...base.header!, ipSharedWithSpam: true } }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as { checks: Loose[] };
    const byKey = Object.fromEntries(answer.checks.map((check) => [check.key, check]));
    expect(byKey.https).toEqual({ key: "https", label: "HTTPS", status: "ok", found: expect.any(String) });
    expect(byKey.sitemap).toMatchObject({ status: "bad", fix: expect.stringMatching(/sitemap/i) });
    expect(byKey.blacklist).toMatchObject({ status: "bad", fix: expect.any(String) });
    expect(byKey.title).toMatchObject({ status: "ok", failingPages: 0, pages: 1 });
  });

  it("explains today's AI Crawlability Score point by point, by the score page's names", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: result() })));
    const answer = (await getAudit({ requestId: "req-1" })) as { aiScore: Loose };
    expect(answer.aiScore.today.points).toEqual([
      { key: "llmsTxt", name: "llms.txt", result: 0 },
      { key: "ardManifest", name: "ARD manifest", result: 0 },
    ]);
  });

  it("says what the site runs on and how it is served and tracked, with the Security score and no TLS or header detail, and what the audit did not record", async () => {
    const base = result();
    const withProfile = result({
      securityScore: { score: 82.5, rulesVersion: "1.0.0" },
      header: { ...base.header!, cdnProvider: "Cloudflare", tlsCertificate: { valid_to: new Date(Date.now() + 40 * 86_400_000).toUTCString(), verify_ok: true, protocol: "TLSv1.3" } },
      completion: { ...base.completion!, analyticsProviders: ["Google Analytics (GA4)"], consentPlatform: "Iubenda" },
      pages: [
        {
          ...base.pages[0],
          technologies: [{ name: "WordPress", categories: ["CMS"], version: "6.5" }],
          // A stale cached answer can still carry them: they must never reach the assistant.
          securityHeaders: { strictTransportSecurity: true, contentSecurityPolicy: false, xFrameOptions: true, xContentTypeOptions: true, referrerPolicy: false, permissionsPolicy: false },
          keywordDensityIssueCount: 2,
        },
      ],
    });
    dashboard(() => Response.json(scan({ status: "succeeded", result: withProfile })));
    const answer = (await getAudit({ requestId: "req-1" })) as { site: Loose };
    expect(answer.site).toMatchObject({
      technologies: [{ name: "WordPress", categories: ["CMS"], version: "6.5" }],
      cdn: "Cloudflare",
      transport: { httpVersion: "2" },
      securityScore: { score: 82.5, rulesVersion: "1.0.0" },
      securityScoreNote: expect.stringMatching(/get_security_report[\s\S]*verify_domain|verify_domain[\s\S]*get_security_report/),
      tracking: { analyticsProviders: ["Google Analytics (GA4)"], consentPlatform: "Iubenda" },
      reputation: { ipOnSpamBlacklist: false },
      content: { keywordStuffingOnMainPage: true },
      notRecorded: [],
    });
    expect(JSON.stringify(answer)).not.toMatch(/businessIdentity/);
    // Only the score is public: no certificate, TLS or header fact anywhere in the answer.
    for (const leak of ["securityHeaders", "strictTransportSecurity", "tlsProtocol", "legacyTls", "TLSv1", "httpRedirectsToHttps", "validNow", "daysLeft"]) {
      expect(JSON.stringify(answer)).not.toContain(leak);
    }
    expect(answer.site).not.toHaveProperty("securityHeaders");
    // The dashboard sends a version only to a key of priority 4 or higher: when it does, the answer keeps it and says why.
    expect(answer.site.technologiesNote).toMatch(/priority 4 or higher/);
  });

  it("names the groups an older audit did not record, instead of leaving them out silently", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: result() })));
    const answer = (await getAudit({ requestId: "req-1" })) as { site: Loose };
    expect(answer.site.technologies).toBeNull();
    expect(answer.site.securityScore).toBeNull();
    expect(answer.site.notRecorded).toEqual(expect.arrayContaining(["technologies", "securityScore"]));
  });

  it("reports contacts, channels, forms, contact page and mail records without any number or address", async () => {
    const base = result();
    const withContacts = result({
      completion: { ...base.completion!, contactPageUrl: "https://example.com/contatti", contactPageChecked: false, emailMx: { checked: 2, withoutMx: 1 } },
      pages: [
        {
          ...base.pages[0],
          contacts: [
            { kind: "phone", group: "contact", category: "mobile", sources: ["text"], desktopVisible: true, mobileVisible: true, mobileAboveFold: false },
            { kind: "email", group: "contact", category: "free_mailbox", sources: ["mailto"], desktopVisible: true, mobileVisible: false, mobileAboveFold: null },
            { kind: "whatsapp", group: "messaging", category: null, sources: ["link"], desktopVisible: true, mobileVisible: true, mobileAboveFold: true },
            { kind: "instagram", group: "social", category: null, sources: ["jsonld"], desktopVisible: null, mobileVisible: null, mobileAboveFold: null },
          ],
          forms: [
            {
              purpose: "contact", provider: "cf7", actionUrl: null, method: "post", isAjax: true, inIframe: false, thirdPartyAction: false, mailtoAction: false,
              httpsAction: true, captcha: false, hasConsent: false, fieldCount: 4, unlabeledInputs: 2, wrongInputTypes: 0, missingAutocomplete: 0,
              desktopVisible: true, mobileVisible: true, endpointStatus: 404,
            },
            {
              purpose: "newsletter", provider: null, actionUrl: null, method: null, isAjax: null, inIframe: null, thirdPartyAction: null, mailtoAction: null,
              httpsAction: null, captcha: null, hasConsent: null, fieldCount: null, unlabeledInputs: null, wrongInputTypes: null, missingAutocomplete: null,
              desktopVisible: true, mobileVisible: true, endpointStatus: null,
            },
          ],
        },
      ],
    });
    dashboard(() => Response.json(scan({ status: "succeeded", result: withContacts })));
    const answer = (await getAudit({ requestId: "req-1" })) as { contacts: Loose };
    expect(answer.contacts.contacts).toMatchObject({
      state: "measured",
      phones: ["mobile"],
      emails: ["free_mailbox"],
      channels: [{ group: "messaging", kinds: ["whatsapp"] }],
      nothingShown: false,
      renderIssues: [{ kind: "email", issue: "desktop_only" }],
      phoneNotAboveFoldOnMobile: true,
    });
    expect(answer.contacts.forms).toMatchObject({
      state: "measured",
      total: 2,
      contactForms: [{ provider: "cf7", endpoint: "broken" }],
      otherForms: [{ purpose: "newsletter", count: 1 }],
    });
    expect(answer.contacts.forms.contactForms[0].facts).toEqual(
      expect.arrayContaining([{ fact: "noConsent", tone: "warn" }, { fact: "unlabeledInputs", tone: "warn", n: 2 }]),
    );
    expect(answer.contacts.contactPage).toEqual({ state: "linked", url: "https://example.com/contatti", audited: false });
    expect(answer.contacts.emailMx).toEqual({ domainsChecked: 2, withoutMx: 1 });
    expect(answer.contacts.note).toContain("never submitted");
  });

  it("get_audit in Italian leaves no English sentence in its notes, next steps or contact block", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: result({ securityScore: { score: 70, rulesVersion: "1.0.0" } }), toolReports: { source: "rebuilt", checks: { ssl: { status: "ready", report: {} as never } } } })));
    const it = (await getAudit({ requestId: "req-1", locale: "it" })) as Loose;
    const en = (await getAudit({ requestId: "req-1", locale: "en" })) as Loose;
    expect(it.contact.prices).toBe("Usa get_prices per i prezzi di partenza.");
    expect(it.site.technologiesNote).toMatch(/priorità 4/);
    expect(it.site.securityScoreNote).toMatch(/punteggio di sicurezza/);
    expect(it.checkDetails.note).toMatch(/Questo audit è precedente/);
    expect(it.checkDetails.checks.ssl.report.detail).toMatch(/riservati al proprietario/);
    expect(it.contacts.note).toMatch(/Letto dalla sola pagina/);
    // Nothing the Italian answer says is a sentence the English one also says.
    for (const key of ["prices"]) expect(it.contact[key]).not.toBe(en.contact[key]);
    expect(it.site.technologiesNote).not.toBe(en.site.technologiesNote);
    expect(JSON.stringify(it)).not.toMatch(/Call get_prices|owner only|Only the score is public/);
  });

  it("returns social links and handles of channels but never a phone number or an email address", async () => {
    const base = result();
    const withContacts = result({
      pages: [
        {
          ...base.pages[0],
          contacts: [
            // A stale answer could carry a raw value: it must not reach the assistant, whatever the field is called.
            { kind: "phone", group: "contact", category: "mobile", sources: ["tel_link"], desktopVisible: true, mobileVisible: true, mobileAboveFold: true, url: "tel:+390451234567", handle: "+390451234567", ...({ value: "+39 045 1234567" } as object) },
            { kind: "email", group: "contact", category: "own_domain", sources: ["mailto"], desktopVisible: true, mobileVisible: true, mobileAboveFold: null, url: "mailto:info@example.com", ...({ value: "info@example.com" } as object) },
            { kind: "instagram", group: "social", category: null, sources: ["link"], desktopVisible: true, mobileVisible: true, mobileAboveFold: null, url: "https://www.instagram.com/examplestudio", handle: "examplestudio" },
          ],
        },
      ],
    });
    dashboard(() => Response.json(scan({ status: "succeeded", result: withContacts })));
    const answer = (await getAudit({ requestId: "req-1" })) as { contacts: Loose };
    expect(answer.contacts.contacts.channelLinks).toEqual([{ group: "social", kind: "instagram", url: "https://www.instagram.com/examplestudio", handle: "examplestudio" }]);
    const text = JSON.stringify(answer.contacts);
    for (const secret of ["+39 045 1234567", "390451234567", "info@example.com", "tel:", "mailto:"]) expect(text).not.toContain(secret);
    expect(answer.contacts.contacts).toMatchObject({ phones: ["mobile"], emails: ["own_domain"] });
  });

  it("says contacts and forms were not measured on an older audit, and finds nothing on a measured empty page", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: result() })));
    const old = (await getAudit({ requestId: "req-1" })) as { contacts: Loose };
    expect(old.contacts.contacts).toMatchObject({ state: "notMeasured" });
    expect(old.contacts.forms).toMatchObject({ state: "notMeasured" });
    expect(old.contacts.contactPage).toMatchObject({ state: "notMeasured" });
    expect(old.contacts.emailMx).toBeNull();

    const base = result();
    dashboard(() => Response.json(scan({ status: "succeeded", result: result({ pages: [{ ...base.pages[0], contacts: null, forms: [] }] }) })));
    const mixed = (await getAudit({ requestId: "req-1" })) as { contacts: Loose };
    expect(mixed.contacts.contacts).toMatchObject({ state: "notMeasured", reason: "The page was not measured." });
    expect(mixed.contacts.forms).toMatchObject({ state: "measured", total: 0, contactForms: [] });

    dashboard(() => Response.json(scan({ status: "succeeded", result: result({ pages: [{ ...base.pages[0], contacts: [], forms: [] }] }) })));
    const empty = (await getAudit({ requestId: "req-1" })) as { contacts: Loose };
    expect(empty.contacts.contacts).toMatchObject({ state: "measured", nothingShown: true, phones: [], emails: [], channels: [] });
    expect(empty.contacts.contactPage).toEqual({ state: "none" });
  });

  it("writes the fixes and links in Italian when asked", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: result() })));
    const answer = await getAudit({ requestId: "req-1", locale: "it" });
    expect(answer).toMatchObject({ reportUrl: "https://www.nfw.run/audit-seo/example.com-27-09-2026-14-05-32" });
    expect(answer).toMatchObject({
      aiScore: { meaning: expect.stringMatching(/da 0 a 100/) },
      contact: { contactUrl: "https://www.nfw.run/contatti", message: expect.stringMatching(/Vuoi risolvere/) },
    });
    if (!answer.ok || !("topFixes" in answer)) throw new Error("no fixes");
    expect(answer.topFixes[2].label).toBe("Manifest ARD");
  });

  it("passes an unknown request through as the dashboard's 404", async () => {
    dashboard(() => Response.json({ ok: false, error: "Unknown request" }, { status: 404 }));
    expect(await getAudit({ requestId: "nope" })).toEqual({ ok: false, status: 404, error: "Unknown request" });
  });

  it("shows nothing of a site whose owner opted out", async () => {
    dashboard(() => Response.json(scan({ website: "https://optout.example", status: "succeeded", result: result() })));
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer.ok).toBe(false);
    expect(answer).not.toHaveProperty("lighthouse");
  });
});

describe("get_audit checkDetails", () => {
  it("carries the stored reports of each check as the dashboard gave them, and the key to the dashboard", async () => {
    const calls = dashboard(() => Response.json(storedAudit));
    const answer = (await getAudit({ requestId: storedAudit.requestId }, { relayAs: `key:${KEY_A}` })) as Loose;
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY_A}`);
    expect(answer.checkDetails.source).toBe("stored");
    expect(answer.checkDetails).not.toHaveProperty("note");
    expect(Object.keys(answer.checkDetails.checks)).toEqual(Object.keys(storedAudit.toolReports!.checks));
    expect(answer.checkDetails.checks["llms-txt"]).toEqual(storedAudit.toolReports!.checks["llms-txt"]);
    expect(answer.checkDetails.checks.ssl.status).toBe("ready");
    // The ssl check is the score and the owner only flag, never the certificate or TLS facts of the stored report.
    expect(answer.checkDetails.checks.ssl.report).toEqual({ securityScore: null, ownerOnly: true, detail: expect.stringContaining("verify_domain") });
    expect(JSON.stringify(answer.checkDetails)).not.toMatch(/"certificate"|httpToHttpsVerdict|"hostnameCovered"/);
    // The existing fields stay as they were.
    expect(answer.checks.length).toBeGreaterThan(0);
    expect(answer).toHaveProperty("aiScore");
    expect(answer).toHaveProperty("site");
  });

  it("sends no key headers without a caller, as before", async () => {
    const calls = dashboard(() => Response.json(storedAudit));
    await getAudit({ requestId: storedAudit.requestId });
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it("says a rebuilt audit did not record the newer checks, and a new audit will", async () => {
    dashboard(() => Response.json(rebuiltAudit));
    const answer = (await getAudit({ requestId: rebuiltAudit.requestId })) as Loose;
    expect(answer.checkDetails.source).toBe("rebuilt");
    expect(answer.checkDetails.note).toMatch(/19 November 2026/);
    expect(answer.checkDetails.note).toMatch(/start_audit/);
    expect(answer.checkDetails.checks["llms-txt"]).toEqual({ status: "not_recorded" });
    expect(answer.checkDetails.checks.ssl.status).toBe("ready");
    expect(answer.checkDetails.checks.techs.report.technologies.length).toBeGreaterThan(0);
  });

  it("is null when toolReports is null or absent, and never fails", async () => {
    dashboard(() => Response.json({ ...storedAudit, toolReports: null }));
    expect(((await getAudit({ requestId: "x" })) as Loose).checkDetails).toBeNull();
    const { toolReports: _omitted, ...older } = storedAudit;
    void _omitted;
    dashboard(() => Response.json(older));
    const answer = (await getAudit({ requestId: "x" })) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.checkDetails).toBeNull();
  });

  it("passes technology versions the dashboard sends and drops empty ones", async () => {
    const withVersion = structuredClone(storedAudit);
    withVersion.toolReports!.checks.techs = {
      status: "ready",
      report: { technologies: [{ name: "Next.js", categories: ["Web frameworks"], version: "16.0" }, { name: "React", categories: ["JavaScript frameworks"], version: null }] },
    };
    withVersion.result!.pages[0].technologies = [{ name: "Next.js", categories: ["Web frameworks"], version: "16.0" }];
    dashboard(() => Response.json(withVersion));
    const priority = (await getAudit({ requestId: "x" }, { relayAs: `key:${KEY_A}` })) as Loose;
    expect(priority.checkDetails.checks.techs.report.technologies).toEqual([
      { name: "Next.js", categories: ["Web frameworks"], version: "16.0" },
      { name: "React", categories: ["JavaScript frameworks"] },
    ]);
    expect(priority.site.technologies).toEqual([{ name: "Next.js", categories: ["Web frameworks"], version: "16.0" }]);
    expect(priority.checkDetails.technologiesNote).toMatch(/priority 4 or higher/);
    // A key below priority 4 gets no version from the dashboard, so none appears.
    dashboard(() => Response.json(storedAudit));
    const plain = (await getAudit({ requestId: "x" }, { relayAs: `key:${KEY_A}` })) as Loose;
    expect(JSON.stringify(plain.checkDetails.checks.techs)).not.toContain("version");
    expect(JSON.stringify(plain.site.technologies)).not.toContain("version");
  });

  it("cuts long lists to the cap and says how many there were, and sorts the spam lists", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `item ${i}`);
    const details = checkDetailsOf({
      source: "stored",
      checks: {
        blacklist: {
          status: "ready",
          report: { ip: "1.2.3.4", nsfw: { flagged: false }, lists: [{ list: "b", listed: false, note: null, error: null }, { list: "a", listed: false, note: null, error: null }] },
        },
        "llms-txt": { status: "ready", report: { found: true, title: "T", summary: null, sections: [], errors: many(40), warnings: [] } },
        schema: { status: "ready", report: { blocks: 1, malformed: 0, malformedExcerpts: [], types: [], entities: [], contextIssues: [] } },
        speed: { status: "pending", report: null },
      },
    }) as Loose;
    expect(details.checks["llms-txt"].report.errors).toHaveLength(CHECK_LIST_CAP);
    expect(details.truncated).toEqual({ "llms-txt.errors": 40 });
    expect(details.truncatedNote).toMatch(/25/);
    expect(details.checks.blacklist.report.lists.map((l: { list: string }) => l.list)).toEqual(["a", "b"]);
    expect(details.checks.speed).toEqual({ status: "pending" });
    // A report that fits is not marked.
    expect(checkDetailsOf({ source: "stored", checks: { speed: { status: "pending", report: null } } })).not.toHaveProperty("truncated");
  });

  it("cuts technologies at 60, not 25", () => {
    const technologies = Array.from({ length: 50 }, (_, i) => ({ name: `T${i}`, categories: ["X"] }));
    const details = checkDetailsOf({ source: "stored", checks: { techs: { status: "ready", report: { technologies } } } }) as Loose;
    expect(details.checks.techs.report.technologies).toHaveLength(50);
    expect(details).not.toHaveProperty("truncated");
  });
});

describe("run_check", () => {
  const created = (overrides: Record<string, unknown> = {}) => ({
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
    },
    ...overrides,
  });

  it("relays the page with the backend token and the caller's key, and answers how to follow it", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const answer = await runCheck({ check: "ssl", url: "example.com/shop?x=1#top" }, { relayAs: `key:${KEY_A}` }, noWait);
    expect(answer).toMatchObject({
      ok: true,
      checkId: "chk-1",
      tool: "ssl",
      status: "queued",
      created: true,
      queuePosition: 3,
      estimatedResultSeconds: 360,
      pollAfterMs: 2000,
      page: expect.stringMatching(/^https:\/\/www\.nfw\.run\/.+ssl-checker/),
      next: expect.stringContaining("Call get_check with this check and checkId to follow it."),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/tools/ssl`);
    expect(calls[0].init?.method).toBe("POST");
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY_A}`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ website: "https://example.com/shop?x=1" });
  });

  const noWait = { waitMs: 0 };
  const ready = () => ({
    ok: true,
    check: { ...created().check, status: "succeeded", queue: null, estimatedResultSeconds: null, report: storedAudit.toolReports!.checks.ssl!.report, finishedAt: null },
  });
  const running = (overrides: Record<string, unknown> = {}) => ({
    ok: true,
    check: { ...created().check, status: "running", queue: null, estimatedResultSeconds: 20, ...overrides },
  });
  const waitOf = (call: Call) => new URL(call.url).searchParams.get("waitMs");

  it("returns the report in one long poll, asking for at most 40 seconds", async () => {
    const calls = dashboard(() => (calls.length === 1 ? Response.json(created(), { status: 201 }) : Response.json(ready())));
    const answer = (await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => 0 })) as Loose;
    expect(calls.map((c) => c.url.split("?")[0])).toEqual([`${DASHBOARD_API_URL}/tools/ssl`, `${DASHBOARD_API_URL}/tools/ssl/chk-1`]);
    expect(waitOf(calls[1])).toBe("40000");
    expect(headerOf(calls[1], "X-NFW-Client-IP")).toBe(`key:${KEY_A}`);
    expect(answer).toMatchObject({ ok: true, status: "succeeded", checkId: "chk-1", created: true, auditStillRunning: true });
    expect(answer.page).toMatch(/ssl-checker/);
    expect(answer.report).toEqual({ securityScore: null, ownerOnly: true, detail: expect.stringContaining("get_security_report") });
    expect(JSON.stringify(answer.report)).not.toMatch(/issuer|httpsEnabled|verifyOk|daysToExpiry/);
  });

  it("asks only for the time left, and not at all when none is left", async () => {
    let at = 0;
    const calls = dashboard(() => {
      at = 30_000;
      return calls.length === 1 ? Response.json(created(), { status: 201 }) : Response.json(ready());
    });
    await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => at });
    expect(waitOf(calls[1])).toBe("15000");
    const none = dashboard(() => Response.json(created(), { status: 201 }));
    await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, noWait);
    expect(none).toHaveLength(1);
  });

  it("returns the checkId, the status and the estimate when the check is still running", async () => {
    const calls = dashboard(() => Response.json(calls.length === 1 ? created() : running(), { status: 201 }));
    const answer = (await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => 0 })) as Loose;
    expect(calls).toHaveLength(2);
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1", status: "running", estimatedResultSeconds: 20, next: expect.stringContaining("Call get_check with this check and checkId to follow it.") });
    expect(answer).not.toHaveProperty("report");
  });

  it("keeps the started answer when the long poll is refused", async () => {
    const calls = dashboard(() => (calls.length === 1 ? Response.json(created(), { status: 201 }) : Response.json({ ok: false, error: "invalid waitMs" }, { status: 400 })));
    const answer = (await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => 0 })) as Loose;
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1", status: "queued", estimatedResultSeconds: 360 });
  });

  it("waits for speed or broken-links only when the estimate fits in the time left", async () => {
    const slow = dashboard(() => Response.json(created({ check: { ...created().check, tool: "speed" } }), { status: 201 }));
    const answer = (await runCheck({ check: "speed", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => 0 })) as Loose;
    expect(slow).toHaveLength(1);
    expect(answer).toMatchObject({ status: "queued", estimatedResultSeconds: 360 });

    const fast = dashboard(() =>
      fast.length === 1
        ? Response.json(created({ check: { ...created().check, tool: "broken-links", estimatedResultSeconds: 30 } }), { status: 201 })
        : Response.json(ready()),
    );
    const done = (await runCheck({ check: "broken-links", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, { now: () => 0 })) as Loose;
    expect(fast).toHaveLength(2);
    expect(waitOf(fast[1])).toBe("40000");
    expect(done).toMatchObject({ status: "succeeded" });
  });

  it("passes the dashboard's estimate through, and omits it once it is null", async () => {
    dashboard(() => Response.json(created(), { status: 201 }));
    const queued = (await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, noWait)) as Loose;
    expect(queued.estimatedResultSeconds).toBe(360);
    dashboard(() => Response.json(created({ check: { ...created().check, estimatedResultSeconds: null } }), { status: 201 }));
    const none = (await runCheck({ check: "ssl", url: "example.com/shop" }, { relayAs: `key:${KEY_A}` }, noWait)) as Loose;
    expect(none).not.toHaveProperty("estimatedResultSeconds");
    dashboard(() => Response.json(running({ estimatedResultSeconds: 45 })));
    const read = (await getCheck({ check: "ssl", checkId: "chk-1" })) as Loose;
    expect(read.estimatedResultSeconds).toBe(45);
  });

  it("refuses an opted out site without calling the dashboard", async () => {
    const calls = dashboard(() => Response.json(created(), { status: 201 }));
    const answer = await runCheck({ check: "ssl", url: "https://optout.example/page" }, { relayAs: `key:${KEY_A}` });
    expect(answer).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });

  it("turns a 501 into coming soon, and passes other refusals through with their wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "this tool is coming soon", reason: "coming_soon" }, { status: 501 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, { relayAs: `key:${KEY_A}` }, noWait)).toEqual({
      ok: false,
      status: 501,
      error: "This tool is coming soon.",
    });
    dashboard(() => Response.json({ ok: false, error: "rate limit reached", retryAfterSeconds: 900 }, { status: 429 }));
    expect(await runCheck({ check: "ssl", url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({
      ok: false,
      status: 429,
      retryAfterSeconds: 900,
    });
  });

  it("offers only the tools whose check exists", () => {
    const options = (MCP_TOOLS.run_check.input.check as unknown as { options: string[] }).options;
    expect(options).toContain("ssl");
    expect(options).not.toContain("llms-txt-generator");
  });
});

describe("get_check", () => {
  const check = (overrides: Record<string, unknown> = {}) => ({
    ok: true,
    check: {
      id: "chk-1",
      tool: "ssl",
      website: "https://example.com",
      status: "succeeded",
      queue: null,
      estimatedResultSeconds: null,
      report: storedAudit.toolReports!.checks.ssl!.report,
      error: null,
      requestedAt: "2026-11-19T10:00:00.000Z",
      finishedAt: "2026-11-19T10:02:00.000Z",
      scanner: "1.2.1",
      pollAfterMs: 2000,
      ...overrides,
    },
  });

  it("passes the report through, with the key to the dashboard", async () => {
    const calls = dashboard(() => Response.json(check()));
    const answer = (await getCheck({ check: "ssl", checkId: "chk-1" }, { relayAs: `key:${KEY_A}` })) as Loose;
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/tools/ssl/chk-1`);
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(`key:${KEY_A}`);
    expect(answer).toMatchObject({ ok: true, status: "succeeded", auditStillRunning: false, error: null });
    expect(answer.report).toEqual({ securityScore: null, ownerOnly: true, detail: expect.stringContaining("get_security_report") });
    expect(JSON.stringify(answer.report)).not.toMatch(/issuer|httpsEnabled|verifyOk|daysToExpiry/);
    expect(answer).not.toHaveProperty("pollAfterMs");
  });

  it("accepts checkId, and id as its deprecated alias, and refuses neither", async () => {
    dashboard(() => Response.json(check()));
    expect(await getCheck({ check: "ssl", checkId: "chk-1" })).toMatchObject({ ok: true, checkId: "chk-1" });
    expect(await getCheck({ check: "ssl", checkId: "chk-1" })).toMatchObject({ ok: true, checkId: "chk-1" });
    expect(GET_CHECK_INPUT.safeParse({ check: "ssl", checkId: "chk-1" }).success).toBe(true);
    expect(GET_CHECK_INPUT.safeParse({ check: "ssl", id: "chk-1" }).success).toBe(true);
    expect(GET_CHECK_INPUT.safeParse({ check: "ssl" }).success).toBe(false);
    const advertised = toolInputSchema("get_check") as { properties: Record<string, unknown> };
    expect(advertised.properties).toHaveProperty("checkId");
  });

  it("says the audit is still running when the check is ready but the audit has not ended", async () => {
    dashboard(() => Response.json(check({ finishedAt: null })));
    const answer = (await getCheck({ check: "ssl", checkId: "chk-1" })) as Loose;
    expect(answer).toMatchObject({ status: "succeeded", auditStillRunning: true, finishedAt: null });
    expect(answer.next).toMatch(/still running/);
  });

  it("says when to ask again while it is queued, and adds what a check means", async () => {
    dashboard(() => Response.json(check({ tool: "speed", status: "queued", report: null, queue: { position: 2, estimatedStartSeconds: 30 }, estimatedResultSeconds: 90, finishedAt: null })));
    const answer = (await getCheck({ check: "speed", id: "chk-1" })) as Loose;
    expect(answer).toMatchObject({ status: "queued", queuePosition: 2, pollAfterMs: 2000, report: null, auditStillRunning: false });
    expect(answer.meaning).toMatch(/lab test/);
  });

  it("refuses a check of an opted out site and passes a 404 through", async () => {
    dashboard(() => Response.json(check({ website: "https://optout.example" })));
    expect(await getCheck({ check: "ssl", checkId: "chk-1" })).toMatchObject({ ok: false });
    dashboard(() => Response.json({ ok: false, error: "check not found" }, { status: 404 }));
    expect(await getCheck({ check: "ssl", id: "nope" })).toMatchObject({ ok: false, status: 404, error: "check not found" });
  });

  it("cuts a long list and gives its count", async () => {
    const broken = Array.from({ length: 60 }, (_, i) => ({ url: `https://example.com/${i}`, status: 404, error: null, internal: true }));
    dashboard(() => Response.json(check({ tool: "broken-links", report: { checked: 100, ok: 40, broken, brokenInternal: 60, brokenExternal: 0, blocked: [], notChecked: [], truncated: false } })));
    const answer = (await getCheck({ check: "broken-links", id: "chk-1" })) as Loose;
    expect(answer.report.broken).toHaveLength(CHECK_LIST_CAP);
    expect(answer.truncated).toEqual({ "broken-links.broken": 60 });
    expect(answer.report.brokenInternal).toBe(60);
  });
});

describe("find_audit", () => {
  const item = (overrides: Partial<PublicScanListItem>): PublicScanListItem => ({
    requestId: "id",
    slug: `slug-${overrides.requestId ?? "id"}`,
    status: "succeeded",
    website: "https://www.example.com",
    scanType: "public",
    requestedAt: "2026-10-01T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    durationSeconds: 60,
    error: null,
    scannerVersion: "1.1.0",
    hasResult: true,
    emailedAt: null,
    ...overrides,
  });
  const list = (scans: PublicScanListItem[]) =>
    dashboard(() => Response.json({ ok: true, total: scans.length, count: scans.length, limit: 500, offset: 0, scans }));

  it("finds the latest successful audit of the site, whatever the www and scheme", async () => {
    const calls = list([
      item({ requestId: "failed", status: "failed", requestedAt: "2026-10-02T10:00:00.000Z" }),
      item({
        requestId: "latest",
        slug: "example.com-01-10-2026-14-00-00",
        website: "https://example.com",
        requestedAt: "2026-10-01T12:00:00.000Z",
      }),
      item({ requestId: "older" }),
      item({ requestId: "other", website: "https://notexample.com" }),
    ]);
    expect(await findAudit({ host: "https://www.Example.com/" })).toMatchObject({
      ok: true,
      found: true,
      requestId: "latest",
      reportUrl: "https://www.nfw.run/seo-audit/example.com-01-10-2026-14-00-00",
    });
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
  });

  it("says when a site has no public audit yet", async () => {
    list([item({ website: "https://notexample.com" })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ ok: true, found: false });
  });

  it("never finds a site whose owner opted out", async () => {
    const calls = list([item({ website: "https://optout.example" })]);
    expect((await findAudit({ host: "optout.example" })).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("get_prices", () => {
  it("quotes the pricing page's own starting prices, each with its page", async () => {
    const en = await getPrices({});
    expect(en.pricingUrl).toBe("https://www.nfw.run/pricing");
    const rows = en.tables.flatMap((table) => table.rows);
    expect(rows.length).toBeGreaterThan(3);
    const landing = rows.find((row) => row.url === "https://www.nfw.run/landing-page-design");
    expect(landing?.price).toMatch(/^(from )?€\d/);
    expect(landing?.startingPriceEur).toBeGreaterThan(0);
    expect((await getPrices({ locale: "it" })).pricingUrl).toBe("https://www.nfw.run/prezzi");
  });
});

describe("request_quote", () => {
  const person = { name: "Ada Rossi", email: "ada@example.com", message: "Please quote the fixes.", service: "SEO" };
  const agreed = (locale: "en" | "it" = "en") => ({
    ...person,
    locale,
    consent: true,
    consentText: consentSentence(locale),
  });

  beforeEach(() => {
    stored.length = 0;
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:TEST");
    vi.stubEnv("TELEGRAM_CHANNEL_ID", "-100123");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("stores nothing on the first call and hands back the privacy link and the exact sentence", async () => {
    const sent = telegram();
    const answer = await requestQuote(person);
    expect(answer).toMatchObject({
      ok: false,
      consentRequired: true,
      privacyPolicyUrl: "https://www.nfw.run/privacy",
      consentText: "I've read the Privacy Policy and understand my data will only be used to answer this request.",
    });
    expect(stored).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it("needs no details on the consent call, and its schema requires none and keeps the fields tight", async () => {
    expect(await requestQuote({})).toMatchObject({ ok: false, consentRequired: true });
    expect(await requestQuote({ locale: "it" })).toMatchObject({ ok: false, consentRequired: true });
    expect(stored).toHaveLength(0);
    const schema = toolInputSchema("request_quote") as {
      required?: string[];
      properties: Record<string, { maxLength?: number }>;
    };
    expect(schema.required ?? []).toEqual([]);
    expect(Object.fromEntries(["name", "email", "message", "service"].map((key) => [key, schema.properties[key].maxLength]))).toEqual({
      name: 200,
      email: 254,
      message: 4000,
      service: 120,
    });
  });

  it("asks for the missing details only once the person has consented", async () => {
    expect(await requestQuote({ consent: true, consentText: consentSentence("en") })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/required/),
    });
    expect(stored).toHaveLength(0);
  });

  it("builds the sentence and the link in Italian from the form's own keys", async () => {
    const answer = await requestQuote({ ...person, locale: "it" });
    expect(answer).toMatchObject({
      consentRequired: true,
      privacyPolicyUrl: "https://www.nfw.run/informativa-privacy",
      consentText: "Ho letto la Privacy Policy e so che i miei dati saranno usati solo per rispondere a questa richiesta.",
    });
  });

  it("refuses consent: true with a consent text that is not the exact sentence", async () => {
    for (const consentText of [undefined, "", "yes", "I agree to the privacy policy"]) {
      const answer = await requestQuote({ ...person, consent: true, consentText });
      expect(answer).toMatchObject({ ok: false, consentRequired: true });
    }
    // The English sentence does not stand for the Italian one.
    expect(await requestQuote({ ...person, locale: "it", consent: true, consentText: consentSentence("en") })).toMatchObject({
      consentRequired: true,
    });
    expect(stored).toHaveLength(0);
  });

  it("refuses consent: false even with the right text", async () => {
    const answer = await requestQuote({ ...agreed(), consent: false });
    expect(answer).toMatchObject({ ok: false, consentRequired: true });
    expect(stored).toHaveLength(0);
  });

  it("stores one row marked mcp", async () => {
    telegram();
    const answer = await requestQuote(agreed());
    expect(answer).toMatchObject({ ok: true });
    expect(stored).toEqual([
      expect.objectContaining({
        name: "Ada Rossi",
        email: "ada@example.com",
        service: "SEO",
        priority: "",
        message: "Please quote the fixes.",
        source: "mcp",
      }),
    ]);
  });

  it("notifies Telegram once, to the configured channel, citing the MCP source and no personal data", async () => {
    const sent = telegram();
    await requestQuote(agreed());
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://api.telegram.org/bot123:TEST/sendMessage");
    expect(sent[0]).toMatchObject({ chat_id: "-100123", parse_mode: "HTML" });
    expect(sent[0].text).toMatch(/assistente AI/);
    expect(sent[0].text).toContain("Fonte: server MCP (strumento request_quote)");
    for (const personal of ["Ada", "ada@example.com", "quote the fixes", "SEO"]) expect(sent[0].text).not.toContain(personal);
  });

  it("sends no notification for a refused call", async () => {
    const sent = telegram();
    await requestQuote(person);
    await requestQuote({ ...agreed(), email: "bad" });
    await requestQuote(agreed());
    await requestQuote(agreed());
    expect(sent).toHaveLength(1);
  });

  it("keeps the lead and answers ok when Telegram rejects the ping, and logs it", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    telegram(() => new Response("bad request", { status: 400 }));
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    expect(stored).toHaveLength(1);
    // Nothing is printed: the failure goes to PostHog as a warning (core/diagnostics.ts).
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it("keeps the lead and answers ok when Telegram is not configured", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
    const sent = telegram();
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    expect(stored).toHaveLength(1);
    expect(sent).toHaveLength(0);
    log.mockRestore();
  });

  it("reports a lost ping to the caller of pingLead", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    telegram(() => Response.json({ ok: false }));
    expect(await pingLead("mcp")).toBe(false);
    telegram();
    expect(await pingLead("mcp")).toBe(true);
    log.mockRestore();
  });

  it("clamps the fields to the form's limits", async () => {
    await requestQuote({ ...agreed(), name: "n".repeat(500), message: "m".repeat(9000), service: "s".repeat(500) });
    expect(stored[0].name).toHaveLength(120);
    expect(stored[0].message).toHaveLength(4000);
    expect(stored[0].service).toHaveLength(120);
  });

  it("refuses an invalid email and missing fields without storing", async () => {
    expect(await requestQuote({ ...agreed(), email: "not-an-email" })).toMatchObject({ ok: false, error: expect.stringMatching(/email/) });
    expect(await requestQuote({ ...agreed(), name: "  " })).toMatchObject({ ok: false });
    expect(await requestQuote({ ...agreed(), message: "" })).toMatchObject({ ok: false });
    expect(stored).toHaveLength(0);
  });

  it("refuses a second request from the same email within the hour, with when to retry", async () => {
    await requestQuote(agreed());
    const again = await requestQuote({ ...agreed(), email: "ADA@example.com" });
    expect(again).toMatchObject({ ok: false, status: 429 });
    if (again.ok || !("retryAfterSeconds" in again)) throw new Error("no wait");
    expect(again.retryAfterSeconds).toBeGreaterThan(3500);
    expect(again.retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(stored).toHaveLength(1);
  });

  it("lets the same email back in after an hour", async () => {
    await requestQuote(agreed());
    stored[0].at -= 3_601_000;
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    expect(stored).toHaveLength(2);
  });

  it("caps the tool at 20 requests an hour overall", async () => {
    for (let i = 0; i < 20; i++) expect(await requestQuote({ ...agreed(), email: `p${i}@example.com` })).toMatchObject({ ok: true });
    const over = await requestQuote({ ...agreed(), email: "late@example.com" });
    expect(over).toMatchObject({ ok: false, status: 429, retryAfterSeconds: expect.any(Number) });
    expect(stored).toHaveLength(20);
  });

  it("does not count the contact form's rows against the tool", async () => {
    stored.push({ ...person, priority: "", source: "form", at: Date.now() });
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
  });

  it("is reachable through /mcp, annotated as writing and not destructive", async () => {
    const POST = mcpHandler;
    const call = await POST(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTHORIZED },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "request_quote", arguments: person },
        }),
      }),
    );
    const body = await call.json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent.consentRequired).toBe(true);
    expect(stored).toHaveLength(0);
  });

  it("is pointed at by the contact block of get_audit", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0", result: result() })));
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer).toMatchObject({ contact: { requestQuote: expect.stringContaining("request_quote") } });
  });
});

describe("get_methodology", () => {
  type Answer = {
    ok: boolean;
    topic: string;
    sections: { id: string; h2: string; paragraphs: string[]; table?: { rows: string[][] } }[];
    citation: string;
    attribution: string;
    pageUrl: string;
    markdownUrl: string;
    layers?: { rows: { layer: string }[] };
    scan?: Record<string, unknown>;
  };

  /** Answers the scan list for `/scans?...` and one scan for `/scans/<id>`. */
  const routed = (list: unknown[]) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const scans = list as ReturnType<typeof scanOf>[];
        if (String(url).includes("/scans?")) return Response.json({ ok: true, count: scans.length, scans });
        const id = decodeURIComponent(String(url).split("/scans/")[1].split("?")[0]);
        const found = scans.find((s) => s.scanId === id);
        return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
      }),
    );
  };

  it("answers the overview with no call to the dashboard, and says the AI Crawlability Score is ours", async () => {
    const calls = dashboard(() => Response.json({}));
    const answer = (await getMethodology({})) as unknown as Answer & { notAStandard: string };
    expect(calls).toEqual([]);
    expect(answer).toMatchObject({ ok: true, topic: "overview", attribution: "© OpenStreetMap contributors, Overture Maps Foundation" });
    expect(answer.notAStandard).toContain("not an industry standard");
    expect(answer.citation).toContain("Overture Maps Foundation, overturemaps.org");
  });

  it("states places are licensed per provider, never one licence for the theme", async () => {
    const answer = (await getMethodology({ topic: "source" })) as unknown as Answer;
    const text = answer.sections.flatMap((s) => s.paragraphs).join("\n");
    expect(text).toMatch(/no single licence|nessuna licenza unica|non hanno una licenza unica/i);
    expect(text).toContain("CDLA Permissive 2.0");
    expect(text).toContain("Foursquare");
    expect(text).toContain("ODbL");
    expect(answer.pageUrl).toBe("https://www.nfw.run/state-of-the-web/overture-maps");
  });

  it("returns the whole category table, one row per reported sector", async () => {
    const ACTIVITY_LAYERS = fixture("methodology").layers.en.rows.map((row) => row.layer);
    const answer = (await getMethodology({ topic: "layers" })) as unknown as Answer;
    expect(answer.layers?.rows.map((r) => r.layer)).toEqual(ACTIVITY_LAYERS);
    const table = answer.sections.find((s) => s.table)?.table;
    expect(table?.rows).toHaveLength(ACTIVITY_LAYERS.length);
  });

  it("lists every AI Crawlability Score point with its weight under each rules version, summing to 100", async () => {
    const answer = (await getMethodology({ topic: "ai_crawlability_score" })) as unknown as Answer;
    const rules = answer.sections.filter((s) => s.id.startsWith("ai-crawlability-score-rules-"));
    expect(rules.map((s) => s.id)).toEqual(["ai-crawlability-score-rules-2.0.0", "ai-crawlability-score-rules-1.0.0"]);
    for (const ruleset of rules) {
      const rows = ruleset.table!.rows;
      expect(rows[rows.length - 1][1]).toBe("100");
    }
    expect(rules[0].table!.rows.some((row) => row[0].includes("ARD") && row[1] === "5")).toBe(true);
  });

  it("answers in Italian with the Italian page address", async () => {
    const answer = (await getMethodology({ topic: "limits", locale: "it" })) as unknown as Answer;
    expect(answer.sections.map((s) => s.id)).toContain("limiti");
    expect(answer.pageUrl).toContain("/stato-del-web/");
  });

  it("adds a city's scan facts: dataset date, versions, failed share and AI Crawlability Score statistics", async () => {
    routed([
      scanOf({
        fileId: "file-1",
        fileCreatedAt: "2026-08-19T00:00:00.000Z",
        stats: {
          ...scanOf().stats,
          aiScore: {
            sites: 40,
            average: 41,
            median: 40,
            rulesVersion: "2.0.0",
            checks: { llmsTxt: { weight: 10, sites: 40, score: 3 } },
          },
        },
      }),
    ]);
    const answer = (await getMethodology({ topic: "overview", place: "Verona" })) as unknown as Answer;
    expect(answer.scan).toMatchObject({
      scannerVersion: "1.2.0",
      dataset: { fileId: "file-1", fileCreatedAt: "2026-08-19T00:00:00.000Z" },
      sites: { audited: 55, working: 50, failed: 5, failedPct: 9.1 },
      aiScore: { rulesVersion: "2.0.0", average: 41, median: 40, checks: { llmsTxt: { weight: 10 } } },
    });
    expect(answer.citation).toContain("2026-08-19");
    expect(answer.citation).toContain("v1.2.0");
  });

  it.each(["en", "it"] as const)("lists the three open data repositories, for any topic (%s)", async (locale) => {
    for (const topic of ["overview", "limits", "source"] as const) {
      const answer = (await getMethodology({ topic, locale })) as unknown as Answer & { openData: Record<string, string> };
      expect(answer.openData).toMatchObject({
        zenodoCommunity: ZENODO_COMMUNITY_URL,
        huggingFace: HUGGING_FACE_DATASET_URL,
        kaggle: KAGGLE_DATASET_URL,
      });
      expect(answer.openData.description).toBeTruthy();
    }
  });

  it.each(["en", "it"] as const)("serves the open data section under the source topic (%s)", async (locale) => {
    const answer = (await getMethodology({ topic: "source", locale })) as unknown as Answer;
    const section = answer.sections.find((s) => s.id === "open-data");
    expect(section?.paragraphs.length).toBeGreaterThan(0);
  });

  it("cites a deposited finished scan with its DOI and the dated address, and a scan with no deposit without one", async () => {
    routed([scanOf()]);
    const none = (await getMethodology({ topic: "overview", place: "Verona" })) as unknown as Answer;
    expect(none.citation).not.toContain("doi:");
    expect(none.citation).toContain("/state-of-the-web/verona-city-october-2026-v1-2-0");

    routed([scanOf({ zenodo: { doi: "10.5281/zenodo.24402850", conceptDoi: null, createdAt: null, requestedAt: null } })]);
    const deposited = (await getMethodology({ topic: "overview", place: "Verona" })) as unknown as Answer;
    expect(deposited.citation).toContain("verona-city-october-2026-v1-2-0, doi:10.5281/zenodo.24402850");
  });

  it("gives a scan that is not finished no report address in its citation, DOI or not", async () => {
    routed([scanOf({ status: "running", finishedAt: null, zenodo: { doi: "10.5281/zenodo.24402850", conceptDoi: null, createdAt: null, requestedAt: null } })]);
    const answer = (await getMethodology({ topic: "overview", place: "Verona" })) as unknown as Answer;
    expect(answer.citation).not.toContain("/state-of-the-web/verona");
  });

  it("hands back an unknown place's refusal instead of inventing facts", async () => {
    routed([]);
    const answer = (await getMethodology({ topic: "limits", place: "Atlantis" })) as unknown as Answer;
    expect(answer.ok).toBe(true);
    expect(answer.scan).toMatchObject({ found: false });
  });
});

describe("scan breakdowns, rankings, comparisons and trends", () => {
  const padova = { ...division, id: "div-2", name: "Padova" };
  const stats = (over: Record<string, unknown> = {}, ai = 41) => ({
    ...scanOf().stats,
    lighthouse: { sites: 50, performance: 65, accessibility: 80, bestPractices: 85, seo: 90 },
    sitemap: { sites: 50, withSitemap: 25, pct: 50 },
    aiScore: { sites: 50, average: ai, median: ai - 1, checks: {}, rulesVersion: "2.0.0" },
    ...over,
  });
  const verona = scanOf({ stats: stats() });
  const padovaScan = scanOf({
    scanId: "scan-p",
    slug: "padova-city-october-2026-v1-2-0",
    division: padova,
    stats: stats({ lighthouse: { sites: 50, performance: 80, accessibility: 80, bestPractices: 85, seo: 90 } }, 60),
  });
  const verona11 = scanOf({
    scanId: "scan-v11",
    slug: "verona-city-september-2026-v1-1-0",
    period: "2026-09",
    startedAt: "2026-09-01T08:00:00.000Z",
    scannerVersion: "1.1.0",
    stats: stats({}, 35),
  });

  /** The scan list, one scan, and whatever else (breakdown, rankings) answered by `extra`. */
  const routedAll = (list: unknown[], extra: (url: string) => Response | null = () => null) => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        const hit = extra(String(url));
        if (hit) return hit;
        const scans = list as ReturnType<typeof scanOf>[];
        if (String(url).includes("/scans?")) return Response.json({ ok: true, count: scans.length, scans });
        const id = decodeURIComponent(String(url).split("/scans/")[1].split("?")[0]);
        const found = scans.find((x) => x.scanId === id);
        return found ? Response.json(found) : Response.json({ ok: false, error: "scan not found" }, { status: 404 });
      }),
    );
    return calls;
  };

  it("reads a breakdown of the scan a place resolves to, with its citation", async () => {
    const calls = routedAll([verona], (url) =>
      url.includes("/breakdown/")
        ? Response.json({ ok: true, scanId: "scan-1", kind: "layers", sites: 50, layers: [{ layer: "dental", sites: 12 }] })
        : null,
    );
    const answer = (await getScanBreakdown({ kind: "layers", place: "Verona", minSites: 10 })) as Loose;
    expect(calls.find((c) => c.includes("/breakdown/"))).toBe(`${DASHBOARD_API_URL}/scans/scan-1/breakdown/layers?minSites=10`);
    expect(answer).toMatchObject({ ok: true, kind: "layers", scan: { place: "Verona", scannerVersion: "1.2.0" } });
    expect(answer.citation).toContain("Overture Maps Foundation, overturemaps.org");
    expect(answer.note).toContain("home page");
  });

  it("reads the channels, contacts and forms breakdowns with every row, a null meaning not measured", async () => {
    const calls = routedAll([verona], (url) =>
      url.includes("/breakdown/contacts")
        ? Response.json({ ok: true, scanId: "scan-1", kind: "contacts", sites: 50, minSites: 1, sitesMeasured: 0, contacts: null })
        : url.includes("/breakdown/channels")
          ? Response.json({ ok: true, scanId: "scan-1", kind: "channels", sites: 50, sitesChecked: 40, noChannelPct: 12.5 })
          : url.includes("/breakdown/forms")
            ? Response.json({ ok: true, scanId: "scan-1", kind: "forms", sites: 50, sitesMeasured: 30, forms: { captchaPct: null } })
            : null,
    );
    const contacts = (await getScanBreakdown({ kind: "contacts", place: "Verona" })) as Loose;
    expect(calls.find((c) => c.includes("/breakdown/contacts"))).toBe(`${DASHBOARD_API_URL}/scans/scan-1/breakdown/contacts?minSites=1&limit=100`);
    expect(contacts).toMatchObject({ ok: true, kind: "contacts", sitesMeasured: 0, contacts: null });
    expect(contacts.measurement).toContain("null block means not measured");
    expect(contacts.measurement).toContain("not a share of businesses without a website");
    const channels = (await getScanBreakdown({ kind: "channels", scanId: "scan-1", minSites: 5 })) as Loose;
    expect(calls.find((c) => c.includes("/breakdown/channels"))).toBe(`${DASHBOARD_API_URL}/scans/scan-1/breakdown/channels?minSites=5&limit=100`);
    expect(channels).toMatchObject({ sitesChecked: 40, noChannelPct: 12.5 });
    const forms = (await getScanBreakdown({ kind: "forms", scanId: "scan-1" })) as Loose;
    expect(forms.forms.captchaPct).toBeNull();
    expect(forms.measurement).toContain("never submitted");
  });

  it("passes the dashboard's refusal of an unfinished scan through", async () => {
    routedAll([verona], (url) => (url.includes("/breakdown/") ? Response.json({ ok: false, error: "the scan has not finished" }, { status: 409 }) : null));
    expect(await getScanBreakdown({ kind: "security", scanId: "scan-1" })).toMatchObject({ ok: false, status: 409 });
  });

  it("ranks places through the dashboard, passing the filters on", async () => {
    const calls = routedAll([], () => Response.json({ ok: true, metric: "aiScore", scannerVersion: "1.2.0", ranked: 1, ranking: [{ rank: 1, name: "Padova", value: 60 }] }));
    const answer = (await rankPlaces({ metric: "seo", country: "IT", level: "city", minSites: 50, order: "asc" })) as Loose;
    expect(calls[0]).toBe(`${DASHBOARD_API_URL}/rankings?metric=seo&country=IT&level=city&minSites=50&order=asc`);
    expect(answer.ranking[0].name).toBe("Padova");
    expect(answer.note).toContain("not the quality of a place");
  });

  it("compares two places on one scanner version and says who is ahead", async () => {
    routedAll([verona, padovaScan, verona11]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ ok: true, comparable: true, scannerLine: "1.2.x", scannerVersion: "1.2.0" });
    const row = (metric: string) => answer.rows.find((r: { metric: string }) => r.metric === metric);
    expect(row("aiScore")).toMatchObject({ a: 41, b: 60, better: "b" });
    expect(row("accessibility")).toMatchObject({ better: "inLine" });
    expect(row("performance")).toMatchObject({ a: 65, b: 80, better: "b" });
    expect(answer.verdict).toContain("Padova is ahead on");
    expect(answer.verdict).not.toContain("Verona is ahead");
  });

  it("will not compare places with no scanner version in common", async () => {
    routedAll([verona11, padovaScan]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ ok: true, comparable: false });
    expect(answer.placeA.scannerVersions).toEqual(["1.1.0"]);
    expect(answer.placeB.scannerVersions).toEqual(["1.2.0"]);
  });

  it("follows a figure over time in one series per scanner version", async () => {
    routedAll([verona, verona11]);
    const answer = (await getTrend({ place: "Verona", metric: "aiScore" })) as Loose;
    expect(answer.series.map((s: { scannerLine: string }) => s.scannerLine).sort()).toEqual(["1.1.x", "1.2.x"]);
    expect(answer.series.every((s: { points: unknown[] }) => s.points.length === 1)).toBe(true);
    expect(answer.note).toContain("no trend to read yet");
  });

  const verona121 = () =>
    scanOf({
      scanId: "scan-v121",
      slug: "verona-city-november-2026-v1-2-1",
      period: "2026-11",
      startedAt: "2026-11-01T08:00:00.000Z",
      scannerVersion: "1.2.1",
      stats: stats({}, 45),
    });
  const veronaOld = () =>
    scanOf({ scanId: "scan-v10", slug: "verona-city-september-2026-v1-0-0", period: "2026-09", startedAt: "2026-09-01T08:00:00.000Z", scannerVersion: "1.0.0", stats: stats({}, 30) });
  const veronaNone = () =>
    scanOf({ scanId: "scan-vnone", slug: "verona-city-august-2026", period: "2026-08", startedAt: "2026-08-01T08:00:00.000Z", scannerVersion: null, stats: stats({}, 20) });

  it("groups a trend by scanner line: 1.2.0 and 1.2.1 are one series, 1.0.0 and an unversioned scan stay their own", async () => {
    routedAll([verona, verona121(), veronaOld(), veronaNone()]);
    const answer = (await getTrend({ place: "Verona", metric: "aiScore" })) as Loose;
    const byLine = Object.fromEntries(answer.series.map((s: Loose) => [String(s.scannerLine), s]));
    expect(Object.keys(byLine).sort()).toEqual(["1.0.x", "1.2.x", "null"]);
    expect(byLine["1.2.x"].scannerVersions).toEqual(["1.2.0", "1.2.1"]);
    expect(byLine["1.2.x"].points.map((p: Loose) => [p.period, p.scannerVersion, p.value])).toEqual([
      ["2026-10", "1.2.0", 41],
      ["2026-11", "1.2.1", 45],
    ]);
    expect(byLine["null"].points).toHaveLength(1);
    expect(answer.note).toContain("1.2.x groups 1.2.0 and 1.2.1");
  });

  it("reads a place's own scans, not the newest scans of every place", async () => {
    const urls: string[] = [];
    const others = Array.from({ length: 3 }, (_, i) => scanOf({ scanId: `o-${i}`, division: { ...division, id: `other-${i}`, name: `Other ${i}` } }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(String(url));
        if (String(url).includes("/scans?")) {
          // Unscoped, the list is cut to the newest scans of every place: Verona's older ones are not in it.
          const scoped = String(url).includes(`divisionId=${division.id}`);
          const list = scoped ? [verona, verona121(), veronaOld()] : [...others, verona];
          return Response.json({ ok: true, count: list.length, scans: list });
        }
        return Response.json({ ok: false }, { status: 404 });
      }),
    );
    const answer = (await getTrend({ place: "Verona" })) as Loose;
    expect(urls.some((u) => u.includes(`divisionId=${division.id}`))).toBe(true);
    expect(answer.series.map((s: Loose) => s.scannerLine).sort()).toEqual(["1.0.x", "1.2.x"]);
  });

  it("compares a patch with its minor and says which versions were grouped", async () => {
    routedAll([verona121(), scanOf({ ...padovaScan, scannerVersion: "1.2.0" })]);
    const answer = (await comparePlaces({ placeA: "Verona", placeB: "Padova" })) as Loose;
    expect(answer).toMatchObject({ comparable: true, scannerLine: "1.2.x", scannerVersion: null });
    expect(answer.placeA.scannerVersion).toBe("1.2.1");
    expect(answer.placeB.scannerVersion).toBe("1.2.0");
    expect(answer.groupingNote).toContain("1.2.x patches compare");
    const asked = (await comparePlaces({ placeA: "Verona", placeB: "Padova", scannerVersion: "1.2.1" })) as Loose;
    expect(asked.comparable).toBe(true);
  });

  it("says rank_places pools patches of a minor and names the line", async () => {
    routedAll([], () => Response.json({ ok: true, metric: "aiScore", scannerVersion: "1.2.1", ranked: 0, ranking: [] }));
    const answer = (await rankPlaces({ scannerVersion: "1.2.0" })) as Loose;
    expect(answer.scannerLine).toBe("1.2.x");
    expect(answer.note).toContain("1.2.0 and 1.2.1");
  });
});

describe("the archive and open data in the MCP surfaces", () => {
  it("says get_scan answers with the archive and DOI, and get_methodology names the repositories", () => {
    expect(MCP_TOOLS.get_scan.description).toMatch(/archive/);
    expect(MCP_TOOLS.get_scan.description).toMatch(/DOI/);
    for (const name of ["Zenodo", "Hugging Face", "Kaggle"]) {
      expect(MCP_TOOLS.get_methodology.description).toContain(name);
    }
  });

});

describe("/mcp", () => {
  const rpc = (body: object) =>
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTHORIZED },
      body: JSON.stringify(body),
    });

  it("initializes and lists the tools of the server card, statelessly", async () => {
    const POST = mcpHandler;
    const init = await POST(
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }),
    );
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const initBody = await init.json();
    expect(initBody.result.serverInfo.name).toBe("ai.crowl/mcp");
    // The instructions say plainly what the tool is, then the data policy.
    expect(initBody.result.instructions).toMatch(/own clients' sites/);
    expect(initBody.result.instructions).toMatch(/no pro version/);
    expect(initBody.result.instructions).toMatch(/We do not sell data/);
    expect(initBody.result.instructions).toContain("never infer consent");

    const list = await POST(rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }));
    const listBody = await list.json();
    expect(listBody.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it("calls a tool and returns its answer as structured content", async () => {
    const POST = mcpHandler;
    const call = await POST(
      rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_prices", arguments: { locale: "en" } } }),
    );
    const body = await call.json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.pricingUrl).toBe("https://www.nfw.run/pricing");
  });

  it("lists and reads the methodology resources, as the same text the tool answers with", async () => {
    const POST = mcpHandler;
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    };
    const initBody = await (await POST(rpc(init))).json();
    expect(initBody.result.capabilities.resources).toBeDefined();
    const list = await (await POST(rpc({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} }))).json();
    expect(list.result.resources.map((r: { uri: string }) => r.uri)).toEqual(METHODOLOGY_RESOURCE_URIS);
    const read = await (
      await POST(rpc({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "nfw://methodology/layers" } }))
    ).json();
    const text = read.result.contents[0].text as string;
    expect(read.result.contents[0].mimeType).toBe("text/markdown");
    expect(text).toContain("| restaurant");
    expect(text).toContain("© OpenStreetMap contributors, Overture Maps Foundation");
  });

  it("lists the prompts and returns one as a user message naming the tools", async () => {
    const POST = mcpHandler;
    const init = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    };
    expect((await (await POST(rpc(init))).json()).result.capabilities.prompts).toBeDefined();
    const list = await (await POST(rpc({ jsonrpc: "2.0", id: 2, method: "prompts/list", params: {} }))).json();
    expect(list.result.prompts.map((p: { name: string }) => p.name)).toEqual(MCP_PROMPT_NAMES);
    const got = await (
      await POST(rpc({ jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "audit_my_site", arguments: { url: "example.com" } } }))
    ).json();
    expect(got.result.messages[0].content.text).toContain("start_audit");
    expect(got.result.messages[0].content.text).toContain("example.com");
  });

  it("answers a plain GET with what the endpoint is", async () => {
    const GET = mcpHandler;
    const res = await GET(new Request("https://mcp.crowl.ai/"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ serverCard: "https://mcp.crowl.ai/.well-known/mcp/server-card.json" });
  });
});

/**
 * A dashboard that never answers: the stub resolves only when the call's own
 * signal aborts (a rejection, as `fetch` does), so each tool is held to the time
 * limit `dashboardFetch` sets from the request's deadline.
 */
describe("the request deadline", () => {
  const hangs = () => {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string, init?: RequestInit) =>
          new Promise<Response>((_, reject) => {
            calls.push({ url: String(url), init });
            if (!init?.signal) return; // would hang the test: every call must carry a signal
            init.signal.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
    return calls;
  };
  const SOON = 400;
  const ctx = (): { relayAs: string; deadline: number } => ({ relayAs: `key:${KEY_A}`, deadline: Date.now() + SOON });
  const UNREACHABLE = { ok: false, status: 503, error: "The audit service cannot be reached right now." };

  it("answers every tool before the deadline when the dashboard hangs", async () => {
    const calls = hangs();
    const context = ctx();
    const begun = Date.now();
    const answers = await withToolContext(context, () =>
      Promise.all([
        startAudit({ url: "example.com" }, context),
        getAudit({ requestId: "req-1" }, context),
        getCheck({ check: "ssl", checkId: "chk-1" }, context),
        runCheck({ check: "ssl", url: "example.com" }, context),
        searchDivisions({ term: "verona" }),
        findScan({ divisionId: "d-1" }),
        getScan({ scanId: "s-1" }),
        getAiCrawlabilityScoreRules({}, context),
        getScanBreakdown({ scanId: "s-1", kind: "layers" }),
        rankPlaces({ metric: "aiScore" }),
        getTrend({ divisionId: "d-1" }),
      ]),
    );
    expect(Date.now() - begun).toBeLessThan(SOON + 200);
    for (const answer of answers) expect(answer).toMatchObject({ ok: false });
    expect(answers[0]).toEqual(UNREACHABLE);
    expect(answers[1]).toEqual(UNREACHABLE);
    // Two reads of the same scan (`getScan` and `getScanBreakdown`) share one fetch (`core/cache.ts`).
    expect(calls.length).toBeGreaterThanOrEqual(answers.length - 1);
    for (const call of calls) expect(call.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("cancels every outgoing call when the caller leaves, before any timeout", async () => {
    hangs();
    const gone = new AbortController();
    const context = { relayAs: `key:${KEY_A}`, deadline: Date.now() + 60_000, signal: gone.signal };
    const begun = Date.now();
    const pending = withToolContext(context, () => Promise.all([startAudit({ url: "example.com" }, context), getAudit({ requestId: "req-1" }, context), findScan({ divisionId: "d-1" })]));
    setTimeout(() => gone.abort(new Error("client left")), 50);
    const answers = await pending;
    expect(Date.now() - begun).toBeLessThan(1_000);
    for (const answer of answers) expect(answer).toMatchObject({ ok: false });
  });

  it("gives run_check's long poll no more than the time left minus 8 seconds", async () => {
    const calls: Call[] = [];
    const started = { ok: true, created: true, retryAt: null, retryAfterSeconds: null, check: { id: "chk-1", tool: "ssl", website: "https://example.com", status: "running", queue: null, estimatedResultSeconds: 20, report: null, error: null, requestedAt: "2026-11-19T10:00:00.000Z", finishedAt: null, scanner: null, pollAfterMs: 2000 } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return init?.method === "POST" ? Response.json(started, { status: 201 }) : Response.json({ ok: true, check: started.check });
      }),
    );
    const context = { relayAs: `key:${KEY_A}`, deadline: Date.now() + 20_000 };
    await runCheck({ check: "ssl", url: "example.com" }, context);
    const asked = Number(new URL(calls[1].url).searchParams.get("waitMs"));
    expect(asked).toBeLessThanOrEqual(12_000);
    expect(asked).toBeGreaterThan(11_000);
  });

  it("returns run_check still running, with checkId and next, when the poll hits the deadline", async () => {
    const started = { ok: true, created: true, retryAt: null, retryAfterSeconds: null, check: { id: "chk-1", tool: "ssl", website: "https://example.com", status: "running", queue: null, estimatedResultSeconds: 20, report: null, error: null, requestedAt: "2026-11-19T10:00:00.000Z", finishedAt: null, scanner: null, pollAfterMs: 2000 } };
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            if (init?.method === "POST") return resolve(Response.json(started, { status: 201 }));
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
    // A 9 second deadline: reserve 5 and 8 leave no time to poll at all, so the started shape returns at once.
    const context = { relayAs: `key:${KEY_A}`, deadline: Date.now() + 9_000 };
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, context)) as Loose;
    expect(answer).toMatchObject({ ok: true, checkId: "chk-1", status: "running", next: expect.stringContaining("get_check") });
  // The poll is held to 6 seconds (its wait of 1 second plus the 5 the dashboard may take to answer), over vitest's default of 5: the behaviour is the website's, the timeout is the test's.
  }, 15_000);

  it("returns get_audit still running with a next line", async () => {
    dashboard(() => Response.json(scan({ status: "running" })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({
      ok: true,
      status: "running",
      next: "Call get_audit with this requestId to follow the audit.",
    });
  });
});

/* ---------- the backend's opt out check ---------- */

describe("the backend's opt out check", () => {
  const { optedOutSites, isOptedOut, optOutCacheSize, OPT_OUT_BATCH, clearOptOutCache } = optOutModule;
  const warnings: string[] = [];
  beforeEach(() => {
    warnings.length = 0;
    resetWarnings();
    useAnalyticsClient(() => ({ capture: (message: { properties: { code: string } }) => void warnings.push(message.properties.code) }) as never);
  });
  afterEach(() => {
    useAnalyticsClient(() => null);
    vi.useRealTimers();
  });

  const hosts = (count: number) => Array.from({ length: count }, (_, i) => `https://site${i}.example`);

  it("sends the site key, in batches of 100, and reads each answer by its place in the input", async () => {
    optOut.sites.add("site150.example");
    const result = await optedOutSites([...hosts(250), "https://WWW.site150.example/shop", "not a url"]);
    expect(OPT_OUT_BATCH).toBe(100);
    expect(optOut.calls.map((sites) => sites.length)).toEqual([100, 100, 50]);
    expect(optOut.calls[0][0]).toBe("site0.example");
    expect(result.size).toBe(250);
    expect(result.get("site150.example")).toBe(true);
    expect(result.get("site149.example")).toBe(false);
  });

  it("treats an invalid site as not opted out", async () => {
    optOut.sites.add("site1.example");
    expect(await isOptedOut("https://site1.example")).toBe(true);
    clearOptOutCache();
    const spy = vi.spyOn(optOut.sites, "has").mockReturnValue(true);
    expect(await isOptedOut("not a url at all")).toBe(false);
    spy.mockRestore();
  });

  it("remembers each answer for 60 seconds, then asks again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));
    expect(await isOptedOut("https://www.optout.example")).toBe(true);
    expect(await isOptedOut("https://optout.example/other-page")).toBe(true);
    expect(await isOptedOut("https://fine.example")).toBe(false);
    expect(optOut.calls).toEqual([["optout.example"], ["fine.example"]]);
    vi.setSystemTime(new Date("2026-11-28T10:00:59Z"));
    await isOptedOut("https://optout.example");
    expect(optOut.calls).toHaveLength(2);
    vi.setSystemTime(new Date("2026-11-28T10:01:01Z"));
    await isOptedOut("https://optout.example");
    expect(optOut.calls).toHaveLength(3);
  });

  it("keeps its memory bounded", async () => {
    await optedOutSites(hosts(2_300));
    expect(optOutCacheSize()).toBeLessThanOrEqual(2_000);
  });

  it.each(["down", "error", "short"] as const)("fails open when the backend cannot answer (%s), says so once, and asks again next time", async (mode) => {
    optOut.mode = mode;
    expect(await isOptedOut("https://optout.example")).toBe(false);
    expect(await isOptedOut("https://optout.example")).toBe(false);
    expect(optOut.calls).toHaveLength(2);
    expect(warnings).toEqual(["opt_out_check_failed"]);
    optOut.mode = "ok";
    expect(await isOptedOut("https://optout.example")).toBe(true);
  });

  it("start_audit goes ahead when the check fails, and answers the same refusal when the dashboard says 403 opted_out", async () => {
    optOut.mode = "down";
    const calls = dashboard(() => Response.json({ ok: false, error: "The owner of this site asked not to be audited.", reason: "opted_out" }, { status: 403 }));
    const answer = await startAudit({ url: "https://optout.example" }, { relayAs: `key:${KEY_A}` });
    expect(calls).toHaveLength(1);
    optOut.mode = "ok";
    clearOptOutCache();
    const early = await startAudit({ url: "https://optout.example" }, { relayAs: `key:${KEY_A}` });
    expect(answer).toEqual(early);
    expect(early).toEqual({ ok: false, error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here." });
    // Any other 403 is still the dashboard's own refusal.
    dashboard(() => Response.json({ ok: false, error: "adult site", reason: "content_policy" }, { status: 403 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({ ok: false, status: 403 });
  });

  it("run_check goes ahead when the check fails, and maps the dashboard's 403 opted_out to the same refusal", async () => {
    optOut.mode = "error";
    const calls = dashboard(() => Response.json({ ok: false, error: "no", reason: "opted_out" }, { status: 403 }));
    const answer = await runCheck({ check: "ssl", url: "https://optout.example" }, { relayAs: `key:${KEY_A}` }, { waitMs: 0 });
    expect(calls).toHaveLength(1);
    expect(answer).toEqual({ ok: false, error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here." });
  });

  it("maps a 403 opted out by its reason, its code or, from a dashboard not yet updated, its message", async () => {
    const refused = { ok: false, error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here." };
    const bodies = [
      { ok: false, error: "refused", reason: "opted_out" },
      { ok: false, error: "refused", code: "opted_out" },
      { ok: false, error: "this site asked not to be audited" },
    ];
    for (const body of bodies) {
      optOut.mode = "down";
      dashboard(() => Response.json(body, { status: 403 }));
      expect(await startAudit({ url: "https://optout.example" }, { relayAs: `key:${KEY_A}` }), JSON.stringify(body)).toEqual(refused);
    }
    // A 403 for another reason is still the dashboard's own refusal.
    dashboard(() => Response.json({ ok: false, error: "this website can't be audited", reason: "content_policy" }, { status: 403 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({ ok: false, status: 403 });
  });

  it("get_audit and get_check fail open on a read, with the warning", async () => {
    optOut.mode = "down";
    dashboard(() => Response.json(scan({ website: "https://optout.example", status: "succeeded", result: result() })));
    expect((await getAudit({ requestId: "req-1" })).ok).toBe(true);
    dashboard(() => Response.json({ ok: true, check: { id: "chk-1", tool: "ssl", website: "https://optout.example", status: "queued", queue: { position: 1 }, estimatedResultSeconds: 30, report: null, error: null, requestedAt: "2026-11-19T10:00:00.000Z", finishedAt: null, pollAfterMs: 2000 } }));
    expect((await getCheck({ check: "ssl", checkId: "chk-1" })).ok).toBe(true);
    expect(warnings).toEqual(["opt_out_check_failed"]);
  });

  it("find_audit filters the public list in batches of 100 sites, and a lookup of one site asks about one", async () => {
    const scans = hosts(230).map((website, i) => ({ requestId: `r${i}`, slug: `s${i}`, status: "succeeded", website, scanType: "public", requestedAt: "2026-10-01T10:00:00.000Z", startedAt: null, finishedAt: null, durationSeconds: 1, error: null, scannerVersion: "1.1.0", hasResult: true, emailedAt: null })) as PublicScanListItem[];
    dashboard(() => Response.json({ ok: true, total: scans.length, count: scans.length, limit: 500, offset: 0, scans }));
    const pages = await auditPages();
    expect(pages).toHaveLength(230);
    expect(optOut.calls.map((sites) => sites.length)).toEqual([100, 100, 30]);

    optOut.calls.length = 0;
    clearOptOutCache();
    optOut.sites.add("site7.example");
    expect((await auditPages(undefined, { only: "site7.example" })).map((page) => page.host)).toEqual([]);
    expect(optOut.calls).toEqual([["site7.example"]]);
    expect((await auditPages(undefined, { only: "site8.example" })).map((page) => page.host)).toEqual(["site8.example"]);
  });
});

/* ---------- the website's content is not a hard dependency ---------- */

describe("when the website's content cannot be had", () => {
  const contentDown = async () => {
    const { createContentClient } = await import("../src/content/client.js");
    const { setContentClient } = await import("../src/content/index.js");
    setContentClient(createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("down", { status: 503 })) as typeof fetch }));
  };

  it("a refusal of the audit service still carries its hint, with the addresses written in the code", async () => {
    await contentDown();
    dashboard(() => Response.json({ ok: false, error: "bad key" }, { status: 401 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toEqual({
      ok: false,
      status: 401,
      error: "bad key",
      hint: "This sign in or API key is not accepted by the audit service. Connect again, or make a new API key in your account: https://www.nfw.run/account#keys.",
    });
    dashboard(() => Response.json({ ok: false, error: "no" }, { status: 403 }));
    expect(await startAudit({ url: "example.com" }, { relayAs: `key:${KEY_A}` })).toMatchObject({ hint: expect.stringContaining("write to audits@nfw.run") });
  });

  it("a check that was started always returns its id, with no page address when the content is down", async () => {
    await contentDown();
    const started = { ok: true, created: true, retryAt: null, retryAfterSeconds: null, check: { id: "chk-9", tool: "ssl", website: "https://example.com", status: "queued", queue: null, estimatedResultSeconds: 20, report: null, error: null, requestedAt: "2026-11-19T10:00:00.000Z", finishedAt: null, scanner: null, pollAfterMs: 2000 } };
    const calls = dashboard(() => Response.json(started, { status: 201 }));
    const answer = await runCheck({ check: "ssl", url: "example.com" }, { relayAs: `key:${KEY_A}` }, { waitMs: 0 });
    expect(answer).toMatchObject({ ok: true, checkId: "chk-9", page: null });
    expect(calls).toHaveLength(1);
  });

  it("the page address of a started check is read before the dashboard is asked to start it", async () => {
    const order: string[] = [];
    const { createContentClient } = await import("../src/content/client.js");
    const { setContentClient } = await import("../src/content/index.js");
    setContentClient(
      createContentClient({
        baseUrl: "https://content.test",
        fetch: (async (input: RequestInfo | URL) => {
          order.push("content");
          const name = new URL(String(input)).pathname.split("/").pop()!.replace(".json", "");
          return new Response(JSON.stringify(fixture(name as "site")), { headers: { ETag: '"x"', "Cache-Control": "max-age=300" } });
        }) as typeof fetch,
      }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        order.push("dashboard");
        return Response.json({ ok: true, created: true, check: { id: "chk-1", tool: "ssl", website: "https://example.com", status: "queued", queue: null, estimatedResultSeconds: 20, report: null, error: null, requestedAt: "2026-11-19T10:00:00.000Z", finishedAt: null, pollAfterMs: 2000 } }, { status: 201 });
      }),
    );
    const answer = (await runCheck({ check: "ssl", url: "example.com" }, { relayAs: `key:${KEY_A}` }, { waitMs: 0 })) as Loose;
    expect(order[0]).toBe("content");
    expect(order).toContain("dashboard");
    expect(answer.page).toMatch(/^https:\/\/www\.nfw\.run\//);
  });

  it("reading a methodology resource says so in the words a tool uses, without naming the document", async () => {
    await contentDown();
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTHORIZED },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "nfw://methodology/layers" } }),
      }),
    );
    const body = await res.json();
    expect(body.error.message).toContain("could not load NFW Web Studio's published content");
    expect(JSON.stringify(body)).not.toContain("methodology\" is unavailable");
    expect(JSON.stringify(body)).not.toContain("content.test");
  });
});

describe("what is sorted is sorted in English", () => {
  it("sorts spam lists and technologies by the English collation, not the machine's", () => {
    const original = String.prototype.localeCompare;
    const calls: unknown[] = [];
    String.prototype.localeCompare = function (this: string, that: string, locales?: string | string[], options?: Intl.CollatorOptions) {
      calls.push(locales);
      return original.call(this, that, locales, options);
    };
    try {
      technologiesOf({ technologies: [{ name: "b", categories: ["x"] }, { name: "a", categories: ["x"] }] } as never);
    } finally {
      String.prototype.localeCompare = original;
    }
    expect(calls.length).toBeGreaterThan(0);
    for (const locales of calls) expect(locales).toBe("en");
  });

  it("has no localeCompare without a locale in the tools or the core", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const files = [new URL("../src/mcp/tools.ts", import.meta.url), ...readdirSync(new URL("../src/core/", import.meta.url)).map((name) => new URL(`../src/core/${name}`, import.meta.url))];
    for (const file of files) {
      for (const match of readFileSync(file, "utf8").matchAll(/localeCompare\((?:[^()]|\([^()]*\))*\)/g)) expect(match[0], file.pathname).toMatch(/,\s*"en"\)$/);
    }
  });
});

/* ---------- 1.14.0: the audit's business, place, benchmark, ranking, safety, screenshots ---------- */

const { windowRows, humanizeCategory } = await import("../src/mcp/auditExtras.js");
const sharp = (await import("sharp")).default;

const scores = (n: number) => ({ performance: n, accessibility: n, bestPractices: n, seo: n, ai: n, security: 0 });
const rowsOf = (count: number, selfRank: number) =>
  Array.from({ length: count }, (_, i) => ({ rank: i + 1, self: i + 1 === selfRank, scores: scores(100 - i), total: (100 - i) * 5 }));

describe("the ranking rows an assistant gets", () => {
  it("keeps the top 5 and the site's two neighbours each side, in rank order, and shows the cut", () => {
    const rows = windowRows(rowsOf(500, 300));
    expect(rows.map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 298, 299, 300, 301, 302]);
    expect(rows.filter((row) => row.self).map((row) => row.rank)).toEqual([300]);
  });

  it("does not repeat a row when the site is in the top 5, and keeps its neighbours", () => {
    expect(windowRows(rowsOf(500, 3)).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(windowRows(rowsOf(500, 6)).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("keeps a short table whole, and the last rows around the last site", () => {
    expect(windowRows(rowsOf(4, 2))).toHaveLength(4);
    expect(windowRows(rowsOf(500, 500)).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 498, 499, 500]);
  });

  it("keeps rows that tie on a rank, each once", () => {
    const tied = rowsOf(20, 9).map((row, i) => ({ ...row, rank: i < 12 ? 1 + Math.floor(i / 4) * 4 : row.rank }));
    const out = windowRows(tied);
    expect(out).toHaveLength(new Set(out).size);
    expect(out.some((row) => row.self)).toBe(true);
  });

  it("writes an Overture id as words", () => {
    expect(humanizeCategory("italian_restaurant")).toBe("Italian restaurant");
  });
});

describe("get_audit, 1 December 2026 fields", () => {
  const full = () =>
    result({
      classification: { primary: "italian_restaurant", secondary: ["pizza_restaurant"], source: "overture" },
      nfwClassification: { homepage: [], requestedPage: [] },
      location: {
        precision: "point",
        comune: "Verona",
        provinceCode: "VR",
        country: "IT",
        division: { id: 7, name: "Verona" },
        method: "overture",
        sources: ["overture"],
      },
      benchmark: {
        division: { id: 7, name: "Verona" },
        auditedSites: 812,
        scannerVersion: "1.2.0",
        aiRulesVersion: "2.0.0",
        computedAt: "2026-12-01T10:00:00.000Z",
        areas: {
          performance: { value: 80, percentile: 61.5, cityMedian: 72 },
          accessibility: { value: 90, percentile: 70, cityMedian: 85 },
          bestPractices: { value: 100, percentile: 90, cityMedian: 92 },
          seo: { value: 95, percentile: 55, cityMedian: 92 },
          ai: { value: 75.4, percentile: 40, cityMedian: 70 },
          security: { value: 71.5, percentile: 55, cityMedian: 64 },
        },
      },
      ranking: {
        category: { id: "italian_restaurant", label: "Italian restaurant" },
        formula: "performance+accessibility+bestPractices+seo+ai+security",
        computedAt: "2026-12-01T10:00:00.000Z",
        city: { division: { id: 7, name: "Verona" }, rank: 300, of: 500, sincePrevious: 4, sinceFirst: -2, rows: rowsOf(500, 300), truncated: true },
        nearby: { radiusKm: 10, rank: 2, of: 40, sincePrevious: null, sinceFirst: null, rows: rowsOf(40, 2), truncated: false },
        country: { country: "IT", rank: 1200, of: 9000, sincePrevious: null, sinceFirst: null },
      },
      screenshots: {
        thumbnails: [1, 2, 3].map((n) => ({ sha256: `t${n}`.padEnd(64, "0"), format: "avif" as const, bytes: 10, url: "x", timingMs: n * 300 })),
        final: { sha256: "f".repeat(64), format: "avif", bytes: 10, url: "x", timingMs: 1200 },
        fullPage: { sha256: "a".repeat(64), format: "avif", bytes: 10, url: "x", timingMs: null, width: 412, height: 3000 },
      },
    });
  const history = [
    { requestId: "req-1", slug: null, requestedAt: "2026-12-01T09:00:00.000Z", status: "succeeded" as const, scannerVersion: "1.2.0", scores: { ...scores(80), total: 400 } },
    ...Array.from({ length: 7 }, (_, i) => ({
      requestId: `old-${i}`,
      slug: null,
      requestedAt: `2026-11-${20 - i}T09:00:00.000Z`,
      status: "succeeded" as const,
      scannerVersion: "1.2.0",
      scores: i === 1 ? null : { ...scores(70 + i), total: 350 + i },
    })),
  ];

  it("never carries a coordinate, even when the backend sends one (location lat/lng, nearby center)", async () => {
    const leaky = full() as Loose;
    leaky.location = { ...leaky.location, lat: 45.4384, lng: 10.9916 };
    leaky.ranking.nearby = { ...leaky.ranking.nearby, center: { lat: 45.4384, lng: 10.9916 }, lat: 45.4384, lng: 10.9916 };
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0", result: leaky as never, history })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    const json = JSON.stringify(answer);
    for (const key of ["lat", "lng", "center", "latitude", "longitude"]) expect(json).not.toContain(`"${key}":`);
    expect(json).not.toContain("45.4384");
    expect(json).not.toContain("10.9916");
  });

  it("answers the business, the place, the city benchmark, the ranking, the earlier audits, the safety and the screenshots index", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0", result: full(), history })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.business).toEqual({ category: { id: "italian_restaurant", label: "Italian restaurant" }, secondary: ["pizza_restaurant"], source: "overture" });
    expect(answer.location).toEqual({ comune: "Verona", provinceCode: "VR", country: "IT", division: "Verona", precision: "point", method: "overture" });
    expect(answer.benchmark).toMatchObject({
      city: "Verona",
      auditedSites: 812,
      scannerVersion: "1.2.0",
      aiRulesVersion: "2.0.0",
      areas: {
        performance: { value: 80, percentile: 61.5, cityMedian: 72 },
        ai: { value: 75.4, percentile: 40, cityMedian: 70 },
        security: { value: 71.5, percentile: 55, cityMedian: 64 },
      },
      meaning: expect.stringMatching(/our own scans[\s\S]*Security score/i),
    });
    expect(answer.ranking.category).toEqual({ id: "italian_restaurant", label: "Italian restaurant" });
    expect(answer.ranking.city).toMatchObject({ division: "Verona", rank: 300, of: 500, sincePrevious: 4, sinceFirst: -2, rowsShown: 10, truncated: true });
    expect(answer.ranking.city.rows.map((row: Loose) => row.rank)).toEqual([1, 2, 3, 4, 5, 298, 299, 300, 301, 302]);
    expect(answer.ranking.city.rows.find((row: Loose) => row.self)).toMatchObject({ rank: 300, total: expect.any(Number), scores: expect.any(Object) });
    expect(answer.ranking.nearby).toMatchObject({ radiusKm: 10, rank: 2, of: 40, rowsShown: 5 });
    expect(answer.ranking.country).toEqual({ country: "IT", rank: 1200, of: 9000, sincePrevious: null, sinceFirst: null });
    expect(answer.ranking.meaning).toMatch(/anonymous/);
    // No other business carries a name, a website or an id: a row is its rank, its total and its scores.
    for (const row of answer.ranking.city.rows) expect(Object.keys(row).sort()).toEqual(["rank", "scores", "self", "total"]);
    expect(answer.earlierAudits).toHaveLength(5);
    expect(answer.earlierAudits.map((a: Loose) => a.requestId)).toEqual(["old-0", "old-1", "old-2", "old-3", "old-4"]);
    expect(answer.earlierAudits[1].scores).toBeNull();
    expect(answer.earlierAudits[0]).toMatchObject({ requestedAt: expect.any(String), status: "succeeded", scannerVersion: "1.2.0", scores: { total: 350 } });
    expect(answer.safety).toMatchObject({ homepage: [], requestedPage: [], flagged: false });
    expect(answer.screenshots).toMatchObject({ final: true, fullPage: { width: 412, height: 3000 }, filmstripFrames: 3, next: expect.stringContaining("get_audit_screenshot") });
    expect(JSON.stringify(answer)).not.toContain("a".repeat(64));
  });

  it("answers null for each field an older audit lacks, and keeps the rest", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", scannerVersion: "1.2.0", result: result() })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer).toMatchObject({ ok: true, business: null, location: null, benchmark: null, ranking: null, safety: null, screenshots: null, earlierAudits: [] });
    expect(answer.lighthouse.performance).toBe(95);
  });

  it("has no category for `other`, and a flagged safety result", async () => {
    dashboard(() =>
      Response.json(
        scan({ status: "succeeded", result: result({ classification: { primary: "other", secondary: [], source: "other" }, nfwClassification: { homepage: ["gambling"], requestedPage: null } }) }),
      ),
    );
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.business).toEqual({ category: { id: null, label: null }, secondary: [], source: "other" });
    expect(answer.safety).toMatchObject({ homepage: ["gambling"], requestedPage: null, flagged: true });
  });
});

describe("get_audit_screenshot", () => {
  const SHA = (c: string) => c.repeat(64);
  const R2 = "https://acct.eu.r2.cloudflarestorage.com";
  let calls: { url: string; headers: Headers }[];
  const images = new Map<string, Buffer>();

  beforeEach(async () => {
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_URL", R2);
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_BUCKET", "shots");
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_R_ACCESS_KEY_ID", "AKIDTEST");
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_R_SECRET_ACCESS_KEY", "secrettest");
    images.clear();
    // The real thing, small: an AVIF phone-width page (what the store holds), a final frame and three filmstrip frames.
    const bands = Buffer.alloc(412 * 3000 * 3);
    for (let y = 0; y < 3000; y++) for (let x = 0; x < 412 * 3; x++) bands[y * 412 * 3 + x] = (y >> 5) % 2 ? 230 : (x * 7 + y) % 256;
    images.set(`screenshots/${SHA("a")}.avif`, await sharp(bands, { raw: { width: 412, height: 3000, channels: 3 } }).avif({ quality: 30, effort: 0 }).toBuffer());
    const frame = (color: string) => sharp({ create: { width: 412, height: 915, channels: 3, background: color } }).avif({ quality: 30, effort: 0 }).toBuffer();
    images.set(`screenshots/${SHA("f")}.avif`, await frame("#336699"));
    images.set(`screenshots/${SHA("1")}.webp`, await sharp({ create: { width: 80, height: 180, channels: 3, background: "#ff0000" } }).webp().toBuffer());
    images.set(`screenshots/${SHA("2")}.jpg`, await sharp({ create: { width: 80, height: 180, channels: 3, background: "#00ff00" } }).jpeg().toBuffer());
    images.set(`screenshots/${SHA("3")}.png`, await sharp({ create: { width: 80, height: 180, channels: 3, background: "#0000ff" } }).png().toBuffer());
  });

  const withShots = (extra: Partial<PublicScanResult> = {}) =>
    scan({
      status: "succeeded",
      result: result({
        screenshots: {
          thumbnails: [
            { sha256: SHA("1"), format: "webp", bytes: 10, url: "x", timingMs: 300 },
            { sha256: SHA("2"), format: "jpeg", bytes: 10, url: "x", timingMs: 600 },
            { sha256: SHA("3"), format: "png", bytes: 10, url: "x", timingMs: 900 },
          ],
          final: { sha256: SHA("f"), format: "avif", bytes: 10, url: "x", timingMs: 1200 },
          fullPage: { sha256: SHA("a"), format: "avif", bytes: 10, url: "x", timingMs: null, width: 412, height: 3000 },
        },
        ...extra,
      }),
    });

  /** The dashboard answers the audit; the fake R2 answers a signed GET of `screenshots/<sha>.<ext>`, or 404. */
  function fakeServices(audit: PublicScanResponse) {
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input as never, init);
        calls.push({ url: request.url, headers: request.headers });
        if (request.url.startsWith(R2)) {
          const key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/shots\//, ""));
          const body = images.get(key);
          return body ? new Response(new Uint8Array(body), { headers: { "Content-Type": "image/avif" } }) : new Response("nope", { status: 404 });
        }
        return Response.json(audit);
      }),
    );
  }

  type ImageAnswer = Loose & { images?: { data: string; mimeType: string }[] };
  const shot = async (args: { image: "final" | "fullPage" | "filmstrip" | "favicon"; part?: number }) =>
    (await getAuditScreenshot({ requestId: "req-1", ...args })) as ImageAnswer;
  const dims = async (block: { data: string }) => {
    const meta = await sharp(Buffer.from(block.data, "base64")).metadata();
    return { format: meta.format, width: meta.width, height: meta.height };
  };

  it("says screenshots are not available when the store is not configured, without asking the dashboard", async () => {
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_URL", "");
    fakeServices(withShots());
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, error: expect.stringContaining("not available on this server") });
    expect(calls).toHaveLength(0);
  });

  it("returns an SVG favicon as one small WebP, and says an ICO one is stored as ICO with its URL (1.15.0)", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#c00"/></svg>');
    images.set(`screenshots/${SHA("5")}.svg`, svg);
    const favicon = (format: string, sha: string) => ({ sha256: sha, format, bytes: 10, url: `/state-of-the-web/v1/public-scans/req-1/screenshots/${sha}`, timingMs: null, width: 32, height: 32 });
    const base = withShots();
    base.result!.screenshots = { ...base.result!.screenshots!, favicon: favicon("svg", SHA("5")) } as never;
    fakeServices(base);
    const out = await shot({ image: "favicon" });
    expect(out).toMatchObject({ ok: true, image: "favicon", format: "svg" });
    expect(out.images).toHaveLength(1);
    expect(await dims(out.images![0]!)).toMatchObject({ format: "webp", width: 256, height: 256 });

    const ico = withShots();
    ico.result!.screenshots = { ...ico.result!.screenshots!, favicon: favicon("ico", SHA("6")) } as never;
    fakeServices(ico);
    const answer = await shot({ image: "favicon" });
    expect(answer).toMatchObject({ ok: true, format: "ico", url: expect.stringMatching(/^https?:\/\/.+\/screenshots\/6{64}$/), shows: expect.stringContaining("ICO") });
    expect(answer.images ?? []).toHaveLength(0);
    expect(calls.some((call) => call.url.includes(`/screenshots/${SHA("6")}`) && call.url.startsWith(R2))).toBe(false);

    fakeServices(withShots());
    expect(await shot({ image: "favicon" })).toMatchObject({ ok: false, error: expect.stringContaining("no favicon") });
  });

  it("lists the favicon in the screenshots index", () => {
    const { screenshotsIndexOf } = auditExtrasModule;
    const f = { sha256: SHA("5"), format: "gif", bytes: 1, url: "x", timingMs: null, width: 16, height: 16 } as never;
    expect(screenshotsIndexOf({ thumbnails: [], final: null, fullPage: null, favicon: f })).toMatchObject({ final: false, favicon: { format: "gif", width: 16, height: 16 } });
    expect(screenshotsIndexOf({ thumbnails: [], final: null, fullPage: null, favicon: null })).toBeNull();
  });

  it("returns the final frame as one WebP read from the bucket with a signed request", async () => {
    fakeServices(withShots());
    const answer = await shot({ image: "final" });
    expect(answer).toMatchObject({ ok: true, requestId: "req-1", image: "final" });
    expect(answer.images).toHaveLength(1);
    expect(answer.images![0]!.mimeType).toBe("image/webp");
    expect(await dims(answer.images![0]!)).toEqual({ format: "webp", width: 412, height: 915 });
    const r2 = calls.find((call) => call.url.startsWith(R2))!;
    expect(r2.url).toBe(`${R2}/shots/screenshots/${SHA("f")}.avif`);
    expect(r2.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/auto\/s3\/aws4_request/);
  });

  it("cuts the full page into tiles of at most 1,200 px, and says which part and how many", async () => {
    fakeServices(withShots());
    const first = await shot({ image: "fullPage" });
    expect(first).toMatchObject({ ok: true, part: 1, parts: 3, width: 412, height: 3000, next: expect.stringContaining("part 2") });
    expect(await dims(first.images![0]!)).toEqual({ format: "webp", width: 412, height: 1200 });
    const last = await shot({ image: "fullPage", part: 3 });
    expect(last).toMatchObject({ part: 3, parts: 3 });
    expect(last).not.toHaveProperty("next");
    expect(await dims(last.images![0]!)).toEqual({ format: "webp", width: 412, height: 600 });
    expect(await shot({ image: "fullPage", part: 4 })).toMatchObject({ ok: false, error: expect.stringContaining("3 parts") });
  });

  it("puts the filmstrip frames, of any stored format, side by side in one image", async () => {
    fakeServices(withShots());
    const answer = await shot({ image: "filmstrip" });
    expect(answer).toMatchObject({ ok: true, frames: [{ timingMs: 300 }, { timingMs: 600 }, { timingMs: 900 }] });
    expect(answer.images).toHaveLength(1);
    const meta = await dims(answer.images![0]!);
    expect(meta.height).toBeLessThanOrEqual(320);
    expect(meta.width).toBeGreaterThan(300);
    expect(meta.width).toBeLessThanOrEqual(1568);
  });

  it("withholds every image of a page the safety check flagged, and names the tags", async () => {
    fakeServices(withShots({ nfwClassification: { homepage: [], requestedPage: ["gambling", "dating"] } }));
    const answer = await shot({ image: "final" });
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/gambling, dating.*withheld from assistants/) });
    expect(answer.images).toBeUndefined();
    expect(calls.some((call) => call.url.startsWith(R2))).toBe(false);
  });

  it("refuses like get_audit: a running audit, one without screenshots, a refused one, and an image gone from the store", async () => {
    fakeServices(scan());
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 409 });
    fakeServices(scan({ status: "succeeded", result: result() }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no screenshots") });
    fakeServices(scan({ status: "failed", website: "https://refused.example", hidden: true, error: "x" } as never));
    const refused = await shot({ image: "final" });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("was not audited") });
    expect(JSON.stringify(refused)).not.toContain("refused.example");
    fakeServices(scan({ status: "succeeded", website: "https://optout.example", result: result() }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    images.clear();
    fakeServices(withShots());
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no longer in the store") });
  });

  it("is a read tool on /mcp that answers an image content block beside its text, with no bytes in the JSON", async () => {
    fakeServices(withShots());
    const call = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...AUTHORIZED },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_audit_screenshot", arguments: { requestId: "req-1", image: "fullPage", part: 2 } } }),
      }),
    );
    const body = await call.json();
    expect(body.result.isError).toBe(false);
    const [text, image] = body.result.content;
    expect(text.type).toBe("text");
    expect(JSON.parse(text.text)).toMatchObject({ ok: true, part: 2, parts: 3 });
    expect(text.text).not.toContain("images");
    expect(image).toMatchObject({ type: "image", mimeType: "image/webp" });
    expect(await dims(image)).toMatchObject({ format: "webp", height: 1200 });
    expect(body.result.structuredContent).not.toHaveProperty("images");
    expect(MCP_TOOLS.get_audit_screenshot.input).toHaveProperty("image");
  });
});

const auditExtrasModule = await import("../src/mcp/auditExtras.js");
const screenshotsModule = await import("../src/mcp/auditScreenshots.js");

/* ---------- 1.14.0 review fixes: history order, truncated tables, image limits ---------- */

describe("earlier audits, windowed rows and image limits (review fixes)", () => {
  const { earlierAuditsOf } = auditExtrasModule;
  const item = (id: string, day: number) => ({
    requestId: id,
    slug: null,
    requestedAt: `2026-11-${String(day).padStart(2, "0")}T09:00:00.000Z`,
    status: "succeeded" as const,
    scannerVersion: "1.2.0",
    scores: null,
  });

  it("lists only the audits before this one when this one is in the middle of the history (2026-12-01 review: newer ones were called earlier)", () => {
    const history = [item("new-2", 28), item("new-1", 27), item("mid", 20), item("old-1", 15), item("old-2", 10)];
    expect(earlierAuditsOf(history, "mid").map((a) => a.requestId)).toEqual(["old-1", "old-2"]);
    expect(earlierAuditsOf(history, "new-2").map((a) => a.requestId)).toEqual(["new-1", "mid", "old-1", "old-2"]);
    expect(earlierAuditsOf(history, "old-2")).toEqual([]);
  });

  it("shows the top 5 and the site only when a truncated table ends with the site far below it (ranks 497-498 are not its neighbours)", () => {
    const best = rowsOf(499, 0);
    const self = { rank: 3200, self: true, scores: scores(10), total: 50 };
    expect(windowRows([...best, self], true).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 3200]);
    // Without the flag the same rows are contiguous by definition, as before.
    expect(windowRows([...best, { ...self, rank: 500 }]).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 498, 499, 500]);
    // A truncated table whose site is inside the sent ranks keeps its true neighbours.
    expect(windowRows(rowsOf(499, 300), true).map((row) => row.rank)).toEqual([1, 2, 3, 4, 5, 298, 299, 300, 301, 302]);
  });

  const shotOf = (sha256: string, format: string) => ({ sha256, format, bytes: 1, url: "x", timingMs: null }) as never;
  const sourceNever = () => {
    const calls: unknown[] = [];
    return { calls, source: async (s: unknown) => (calls.push(s), { ok: false as const, error: "never" }) };
  };

  it("does not build a key or URL from a sha256 or format that is not valid", async () => {
    const { renderScreenshot, screenshotKey } = screenshotsModule;
    expect(screenshotKey({ sha256: "../../etc/passwd", format: "avif" })).toBeNull();
    expect(screenshotKey({ sha256: "a".repeat(64), format: "bmp" as never })).toBeNull();
    expect(screenshotKey({ sha256: "a".repeat(64), format: "svg" })).toBe(`screenshots/${"a".repeat(64)}.svg`);
    expect(screenshotKey({ sha256: "a".repeat(64), format: "ico" })).toBe(`screenshots/${"a".repeat(64)}.ico`);
    expect(screenshotKey({ sha256: "A".repeat(64), format: "avif" })).toBeNull();
    expect(screenshotKey({ sha256: "a".repeat(64), format: "jpeg" })).toBe(`screenshots/${"a".repeat(64)}.jpg`);
    for (const bad of [shotOf("../x", "avif"), shotOf("a".repeat(64), "bmp"), shotOf("a".repeat(64), undefined as never)]) {
      const { calls, source } = sourceNever();
      const out = await renderScreenshot({ thumbnails: [], final: bad, fullPage: null }, { image: "final", source });
      expect(out).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("not available") });
      expect(calls).toHaveLength(0);
    }
  });

  it("re-encodes an image whose base64 would pass the ceiling", async () => {
    const { renderScreenshot, MAX_BASE64_CHARS } = screenshotsModule;
    const noise = Buffer.alloc(1568 * 1500 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (Math.imul(i, 2654435761) >>> 13) & 255;
    const png = await sharp(noise, { raw: { width: 1568, height: 1500, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    expect(png.length).toBeLessThan(20 * 1024 * 1024);
    const out = await renderScreenshot(
      { thumbnails: [], final: shotOf("b".repeat(64), "png"), fullPage: null },
      { image: "final", source: async () => ({ ok: true, bytes: png }) },
    );
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.images[0]!.data.length).toBeLessThanOrEqual(MAX_BASE64_CHARS);
  }, 60_000);

  it("reads at most the cap of a body and stops reading past it, whatever the API said the size was", async () => {
    const { readCapped } = screenshotsModule;
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    expect(await readCapped(new Response(endless), 5 * 1024 * 1024)).toBeNull();
    expect(pulled).toBeLessThan(20);
    expect((await readCapped(new Response(new Uint8Array(1000)), 5000))!.length).toBe(1000);
    expect(await readCapped(new Response("x", { headers: { "content-length": "99999999" } }), 5000)).toBeNull();
    const out = await screenshotsModule.renderScreenshot(
      { thumbnails: [], final: shotOf("c".repeat(64), "png"), fullPage: null },
      { image: "final", source: async () => ({ ok: true, bytes: Buffer.alloc(screenshotsModule.MAX_SOURCE_BYTES + 1) }) },
    );
    expect(out).toMatchObject({ ok: false, status: 413 });
  });

  it("answers busy instead of queueing without limit, and serves the waiting one once a render ends", async () => {
    const { renderScreenshot, MAX_CONCURRENT_RENDERS } = screenshotsModule;
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: "#123456" } }).png().toBuffer();
    const release: (() => void)[] = [];
    const slow = () => new Promise<{ ok: true; bytes: Buffer }>((resolve) => release.push(() => resolve({ ok: true, bytes: png })));
    const screenshots = { thumbnails: [], final: shotOf("d".repeat(64), "png"), fullPage: null };
    const running = Array.from({ length: MAX_CONCURRENT_RENDERS }, () => renderScreenshot(screenshots, { image: "final", source: slow }));
    await new Promise((r) => setTimeout(r, 20));
    expect(await renderScreenshot(screenshots, { image: "final", source: slow, waitMs: 30 })).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("try again") });
    const waiting = renderScreenshot(screenshots, { image: "final", source: async () => ({ ok: true, bytes: png }), waitMs: 5000 });
    release.shift()!();
    expect((await waiting).ok).toBe(true);
    release.forEach((r) => r());
    expect((await Promise.all(running)).every((r) => r.ok)).toBe(true);
  });

  it("refuses an image of more pixels than the limit instead of decoding it", async () => {
    const { renderScreenshot } = screenshotsModule;
    const huge = await sharp({ create: { width: 8000, height: 7000, channels: 3, background: "#ffffff" } }).png().toBuffer();
    const out = await renderScreenshot(
      { thumbnails: [], final: null, fullPage: { ...(shotOf("e".repeat(64), "png") as object), width: 8000, height: 7000 } as never },
      { image: "fullPage", source: async () => ({ ok: true, bytes: huge }) },
    );
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining("could not be decoded") });
  }, 60_000);

  it("states that images are withheld only when a tag was found", async () => {
    expect(auditExtrasModule.safetyOf({ homepage: null, requestedPage: null })!.meaning).toMatch(/only when flagged is true/);
    expect(MCP_TOOLS.get_audit_screenshot.description).toMatch(/withheld only when a tag was found/);
  });
});

describe("domains and known vulnerabilities (verify_domain, check_domain, list_domains, get_vulnerabilities, lookup_cve)", () => {
  const tools = () => import("../src/mcp/tools.js");
  const DOMAIN_ID = "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff";
  const domain = (overrides: Record<string, unknown> = {}) => ({
    id: DOMAIN_ID,
    domain: "example.com",
    status: "pending",
    record: { type: "TXT", name: "_nfw-verification.example.com", value: `nfw-domain-verification=${"a".repeat(64)}` },
    createdAt: "2026-12-02T10:00:00.000Z",
    verifiedAt: null,
    lastCheckedAt: null,
    lastError: null,
    ...overrides,
  });
  const USER = { relayAs: "user:11111111-2222-4333-8444-555555555555" };
  const signIn = () =>
    Response.json({ ok: false, error: "sign in to an NFW account to verify domains and see known vulnerabilities", code: "sign_in_required" }, { status: 403 });

  it("verify_domain relays the caller, posts the domain and answers with the record and the next step", async () => {
    const { verifyDomain } = await tools();
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }, { status: 201 }));
    const answer = await verifyDomain({ domain: "example.com" }, USER);
    // One read of the account's domains, then the post.
    expect(calls.map((c) => c.init?.method)).toEqual(["GET", "POST"]);
    const post = calls[1];
    expect(post.url).toBe(`${DASHBOARD_API_URL}/domains`);
    expect(JSON.parse(String(post.init?.body))).toEqual({ domain: "example.com" });
    expect(headerOf(post, "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(post, "X-NFW-Client-IP")).toBe(USER.relayAs);
    expect(answer).toMatchObject({
      ok: true,
      alreadyAdded: false,
      domain: { status: "pending", record: { type: "TXT", name: "_nfw-verification.example.com" } },
      covers: expect.stringContaining("subdomains"),
      next: expect.stringContaining("check_domain"),
    });
  });

  it("verify_domain says a verified domain needs nothing, and that the same domain added again is the same row", async () => {
    const { verifyDomain } = await tools();
    dashboard(() => Response.json({ ok: true, domain: domain({ status: "verified" }) }, { status: 200 }));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: true, alreadyAdded: true, next: expect.stringContaining("verified") });
  });

  it("verify_domain answers that a verified root domain already covers a subdomain, and adds nothing", async () => {
    const { verifyDomain } = await tools();
    const calls = dashboard(() => Response.json({ ok: true, domains: [domain({ status: "verified" })] }));
    const answer = await verifyDomain({ domain: "www.example.com" }, USER);
    expect(answer).toMatchObject({ ok: true, covered: true, requested: "www.example.com", coveredBy: { domain: "example.com", id: DOMAIN_ID, status: "verified" } });
    expect(calls.every((c) => c.init?.method === "GET")).toBe(true);
    // A pending root does not cover anything yet, and an unrelated suffix is not a subdomain.
    for (const [entry, asked] of [[domain(), "www.example.com"], [domain({ status: "verified" }), "notexample.com"]] as const) {
      const posts = dashboard((url, init) =>
        init?.method === "POST" ? Response.json({ ok: true, domain: domain({ domain: asked }) }, { status: 201 }) : Response.json({ ok: true, domains: [entry] }),
      );
      expect(await verifyDomain({ domain: asked }, USER)).toMatchObject({ ok: true, alreadyAdded: false });
      expect(posts.some((c) => c.init?.method === "POST")).toBe(true);
    }
  });

  it("verify_domain renders the backend's own covered answer, and an unexpected 200 body", async () => {
    const { verifyDomain } = await tools();
    dashboard((url, init) =>
      init?.method === "POST"
        ? Response.json({ ok: true, domain: "www.example.com", coveredBy: "example.com", message: "Covered by example.com." })
        : Response.json({ ok: true, domains: [] }),
    );
    expect(await verifyDomain({ domain: "www.example.com" }, USER)).toMatchObject({
      ok: true,
      covered: true,
      coveredBy: { domain: "example.com" },
      message: "Covered by example.com.",
    });
    dashboard((url, init) => (init?.method === "POST" ? Response.json({ ok: true }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.org" }, USER)).toMatchObject({ ok: true, next: expect.stringContaining("list_domains") });
  });

  it("answers sign_in_required in words, for the backend's refusal and for a call with nobody to relay for", async () => {
    const tools_ = await tools();
    dashboard(signIn);
    const refused = await tools_.verifyDomain({ domain: "example.com" }, { relayAs: `key:${KEY_A}` });
    expect(refused).toMatchObject({ ok: false, status: 403, code: "sign_in_required", error: expect.stringMatching(/Sign in to an NFW account/), hint: expect.stringContaining("API key") });
    for (const run of [
      () => tools_.listDomains({}, { relayAs: "" }),
      () => tools_.checkDomain({ domain_id: DOMAIN_ID }, { relayAs: "" }),
      () => tools_.getVulnerabilities({ audit: "abc" }, { relayAs: "" }),
    ]) {
      const calls = dashboard(signIn);
      expect(await run()).toMatchObject({ ok: false, code: "sign_in_required" });
      expect(calls).toHaveLength(0);
    }
  });

  it("list_domains reads the account's domains", async () => {
    const { listDomains } = await tools();
    const calls = dashboard(() => Response.json({ ok: true, domains: [domain(), domain({ id: "x", domain: "b.example", status: "verified" })] }));
    const answer = await listDomains({}, USER);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains`);
    expect(calls[0].init?.method).toBe("GET");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER.relayAs);
    expect(answer).toMatchObject({ ok: true, count: 2 });
  });

  it("check_domain checks by id, and resolves a name through the list", async () => {
    const { checkDomain } = await tools();
    const byId = dashboard(() => Response.json({ ok: true, domain: domain({ status: "verified", verifiedAt: "2026-12-02T11:00:00.000Z" }) }));
    expect(await checkDomain({ domain_id: DOMAIN_ID }, USER)).toMatchObject({ ok: true, domain: { status: "verified" }, next: expect.stringContaining("get_vulnerabilities") });
    expect(byId[0].url).toBe(`${DASHBOARD_API_URL}/domains/${DOMAIN_ID}/check`);
    expect(byId[0].init?.method).toBe("POST");

    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return String(url).endsWith("/check") ? Response.json({ ok: true, domain: domain() }) : Response.json({ ok: true, domains: [domain()] });
      }),
    );
    expect(await checkDomain({ domain: "https://Example.com/shop" }, USER)).toMatchObject({ ok: true, domain: { status: "pending" } });
    expect(calls.map((call) => call.url)).toEqual([`${DASHBOARD_API_URL}/domains`, `${DASHBOARD_API_URL}/domains/${DOMAIN_ID}/check`]);
    expect(await checkDomain({ domain: "other.org" }, USER)).toMatchObject({ ok: false, status: 404 });
    expect(await checkDomain({}, USER)).toMatchObject({ ok: false, status: 400 });
  });

  it("check_domain passes the 429 through with its wait", async () => {
    const { checkDomain } = await tools();
    dashboard(() =>
      Response.json({ ok: false, error: "too many checks", code: "rate_limited", retryAfterSeconds: 42 }, { status: 429, headers: { "Retry-After": "42" } }),
    );
    expect(await checkDomain({ domain_id: DOMAIN_ID }, USER)).toMatchObject({ ok: false, status: 429, code: "rate_limited", retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("get_vulnerabilities relays the caller, takes an id, a slug or a report address, and passes the backend summary through", async () => {
    const { getVulnerabilities } = await tools();
    const cve = (id: string, match: string, kev = false) => ({
      id, title: null, severity: "high", cvss: 8.1, vector: null, kev, exploited: kev, fixedIn: ["6.4.3"], match, reason: "r", publishedAt: null, url: `https://cve.now/${id}`,
    });
    const stats = (total: number, kev = 0) => ({ total, kev, exploited: kev, bySeverity: { critical: 0, high: total, medium: 0, low: 0, none: 0 } });
    const summary = {
      technologies: 2, withVersion: 1, withoutVersion: 1, mapped: 2,
      affected: stats(1, 1), possible: stats(1), unversioned: stats(400),
    };
    const body = {
      ok: true,
      audit: { id: "req-1", slug: "example.com-05-10-2026", website: "https://example.com/", scannedAt: "2026-12-02T10:00:00.000Z" },
      summary,
      technologies: [
        {
          name: "WordPress", version: "6.4.1", versionDetected: true, order: "risk", categories: ["CMS"], cpe: "wordpress:wordpress",
          cves: [cve("CVE-2024-1", "affected", true), cve("CVE-2024-2", "possible")], total: 2, counts: { critical: 0, high: 2, medium: 0, low: 0, none: 0 },
          affected: 1, possible: 1, kev: 1, exploited: 1,
        },
        {
          name: "jQuery", version: null, versionDetected: false, order: "published", categories: ["JavaScript libraries"], cpe: "jquery:jquery",
          cves: [cve("CVE-2025-9", "possible")], total: 400, counts: { critical: 0, high: 400, medium: 0, low: 0, none: 0 },
          affected: 0, possible: 400, kev: 0, exploited: 0,
        },
      ],
      dataAsOf: "2026-12-02T09:00:00.000Z",
      attribution: "CVE data from the CVE Program.",
    };
    const calls = dashboard(() => Response.json(body));
    const answer = await getVulnerabilities({ audit: "https://www.nfw.run/en/audit/example.com-05-10-2026?token=hid%20den" }, USER);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/example.com-05-10-2026/vulnerabilities?token=hid%20den`);
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER.relayAs);
    expect(answer).toMatchObject({
      ok: true,
      summary,
      technologies: [{ name: "WordPress", order: "risk" }, { name: "jQuery", versionDetected: false, order: "published" }],
      attribution: "CVE data from the CVE Program.",
      caveat: expect.stringContaining("could not be confirmed"),
    });
    expect((answer as { caveat: string }).caveat).toContain("not findings for this site");
    expect((answer as { caveat: string }).caveat).toContain("20 newest");
    await getVulnerabilities({ audit: "req-1" }, USER);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/vulnerabilities`);
  });

  it("get_vulnerabilities summary_only asks for ?summary=1 (with the token kept) and answers only the audit and the summary", async () => {
    const { getVulnerabilities } = await tools();
    const empty = { total: 0, kev: 0, exploited: 0, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, none: 0 } };
    const summary = { technologies: 3, withVersion: 2, withoutVersion: 1, mapped: 3, affected: empty, possible: empty, unversioned: empty };
    const calls = dashboard(() =>
      Response.json({ ok: true, audit: { id: "req-1", slug: null, website: "https://example.com/", scannedAt: null }, summary, dataAsOf: null, attribution: "a" }),
    );
    const answer = await getVulnerabilities({ audit: "req-1", summary_only: true }, USER);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/vulnerabilities?summary=1`);
    expect(answer).toMatchObject({ ok: true, summary, caveat: expect.stringContaining("not findings for this site") });
    expect(answer).not.toHaveProperty("technologies");
    await getVulnerabilities({ audit: "req-1", token: "hid den", summary_only: true }, USER);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/vulnerabilities?token=hid%20den&summary=1`);
  });

  it("get_vulnerabilities turns domain_not_verified into a way forward, and passes not_ready through", async () => {
    const { getVulnerabilities } = await tools();
    dashboard(() =>
      Response.json({ ok: false, error: "verify the domain first", code: "domain_not_verified", domain: "example.com", hint: "Add the TXT record." }, { status: 403 }),
    );
    expect(await getVulnerabilities({ audit: "req-1" }, USER)).toMatchObject({
      ok: false,
      status: 403,
      code: "domain_not_verified",
      domain: "example.com",
      hint: "Add the TXT record.",
      next: expect.stringMatching(/verify_domain with domain "example\.com".*check_domain/),
    });
    dashboard(() => Response.json({ ok: false, error: "not finished", code: "not_ready" }, { status: 409 }));
    expect(await getVulnerabilities({ audit: "req-1" }, USER)).toMatchObject({ ok: false, status: 409, code: "not_ready", hint: expect.stringContaining("get_audit") });
  });

  it("lookup_cve is public: no token, no caller sent, and a bad id never reaches the backend", async () => {
    const { lookupCve } = await tools();
    const calls = dashboard(() => Response.json({ ok: true, cve: { id: "CVE-2024-0001", title: "t" }, attribution: "a" }));
    expect(await lookupCve({ id: "cve-2024-0001" })).toMatchObject({ ok: true, cve: { id: "CVE-2024-0001" } });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves/CVE-2024-0001`);
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    expect(await lookupCve({ id: "nonsense" })).toMatchObject({ ok: false, status: 400 });
    expect(await lookupCve({})).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(1);
  });

  it("lookup_cve by technology sends tech, version and limit, and passes a 404 through", async () => {
    const { lookupCve } = await tools();
    const calls = dashboard(() => Response.json({ ok: true, name: "WordPress", version: "6.4.1", categories: [], cpe: null, cves: [], total: 0, counts: {}, dataAsOf: null, attribution: "a" }));
    expect(await lookupCve({ tech: "WordPress", version: "6.4.1", limit: 5 })).toMatchObject({ ok: true, name: "WordPress", caveat: expect.any(String) });
    const versionless = await lookupCve({ tech: "WordPress" });
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/cves?tech=WordPress`);
    expect((versionless as { caveat: string }).caveat).toContain("20 newest");
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves?tech=WordPress&version=6.4.1&limit=5`);
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    dashboard(() => Response.json({ ok: false, error: "not found", code: "not_found" }, { status: 404 }));
    expect(await lookupCve({ id: "CVE-1999-9999" })).toMatchObject({ ok: false, status: 404 });
  });

  it("annotates the new tools: only the domain writers write, only check_domain reaches outside", async () => {
    const { toolAnnotations } = await import("../src/mcp/definitions.js");
    expect(toolAnnotations("verify_domain")).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(toolAnnotations("check_domain")).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    for (const name of ["list_domains", "get_vulnerabilities", "lookup_cve"] as const) {
      expect(toolAnnotations(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });
});

// 2026-12-02, docs audit: lookup_cve took a version of up to 100 characters while the backend's GET /cves answers
// 400 above 50, so an assistant could send one the backend always refused.
describe("the Security score: public score, owner only detail (get_security_report, get_security_score_rules)", () => {
  const tools = () => import("../src/mcp/tools.js");
  const USER = { relayAs: "user:11111111-2222-4333-8444-555555555555" };
  const report = {
    ok: true,
    audit: { requestId: "req-1", host: "www.example.com", scannedAt: "2026-12-03T10:00:00.000Z" },
    securityScore: {
      score: 71.5,
      rulesVersion: "1.0.0",
      coverage: 0.9,
      groups: [
        { id: "certificate", points: 20, max: 20, findings: [] },
        { id: "headers", points: 8, max: 20, findings: [{ code: "csp-missing", detail: "No Content-Security-Policy" }, { code: "hsts-missing", detail: "No Strict-Transport-Security" }] },
      ],
      caps: [],
      vulnerabilities: { malus: 6, endOfLifeMalus: 5, perTech: [{ tech: "WordPress", malus: 6, cves: 2, kev: 0 }], dataAsOf: "2026-12-03T09:00:00.000Z" },
      distrustedCa: null,
    },
    ssl: {
      httpsEnabled: true,
      httpToHttpsStatus: 301,
      httpToHttpsVerdict: "permanent",
      wwwCanonicalHost: null,
      wwwRedirectConsistent: true,
      httpVersion: "h2",
      certificate: {
        subject: "CN=www.example.com", issuer: "C=US, O=Let's Encrypt, CN=R11", validFrom: "2026-11-01T00:00:00.000Z", validTo: "2027-01-30T00:00:00.000Z",
        daysToExpiry: 58, expired: false, notYetValid: false, verifyOk: true, hostnameCovered: true, alternativeNames: [], key: "EC prime256v1",
        signatureAlgorithm: "ecdsa-with-SHA384", chainComplete: true, trustAnchor: "ISRG Root X1", sha256: "ab".repeat(32), distrust: null,
        chain: [{ depth: 0, subject: "CN=www.example.com", issuer: "CN=R11", key: "EC prime256v1", signatureAlgorithm: "ecdsa-with-SHA384", validFrom: null, validTo: null, sha256: "cd".repeat(32) }],
      },
      connection: { protocol: "TLSv1.3", cipher: "TLS_AES_256_GCM_SHA384", keyExchangeGroup: "X25519" },
      legacyProtocols: { tls1_0: false, tls1_1: true },
      mixedContent: { blockable: [{ url: "http://example.com/a.js", kind: "script" }], upgradable: [], insecureForms: [], total: 1, source: "rendered" },
    },
    headers: {
      presence: { strictTransportSecurity: false, contentSecurityPolicy: false, xFrameOptions: true, xContentTypeOptions: true, referrerPolicy: false, permissionsPolicy: false },
      values: { "x-frame-options": "SAMEORIGIN", "strict-transport-security": null },
    },
    cookies: [{ name: "PHPSESSID", domain: "www.example.com", path: "/", secure: false, httpOnly: false, sameSite: null, session: true }],
    emailAuth: { domain: "example.com", spf: { record: "v=spf1 -all", all: "-all" }, dmarc: null, error: null },
  };

  it("get_security_report relays the caller, takes an id, a slug or a report address and answers the owner's detail compactly", async () => {
    const { getSecurityReport } = await tools();
    const calls = dashboard(() => Response.json(report));
    const answer = (await getSecurityReport({ audit: "https://www.nfw.run/en/audit/example.com-05-10-2026?token=hid%20den" }, USER)) as Loose;
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/example.com-05-10-2026/security?token=hid%20den`);
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER.relayAs);
    expect(answer).toMatchObject({
      ok: true,
      audit: { requestId: "req-1", host: "www.example.com" },
      securityScore: { score: 71.5, rulesVersion: "1.0.0", coverage: 0.9, caps: [] },
      vulnerabilities: { malus: 6, endOfLifeMalus: 5, perTech: [{ tech: "WordPress", malus: 6, cves: 2, kev: 0 }] },
      distrustedCa: null,
      transport: { https: true, httpToHttps: { verdict: "permanent", status: 301 }, protocol: "TLSv1.3", legacyProtocols: { tls1_0: false, tls1_1: true } },
      mixedContent: { total: 1, blockable: ["script: http://example.com/a.js"] },
      emailAuth: { spf: { all: "-all" }, dmarc: null },
      caveat: expect.stringContaining("our own measure"),
    });
    expect(answer.groups).toEqual([
      { id: "certificate", points: 20, max: 20, findings: [] },
      { id: "headers", points: 8, max: 20, findings: ["csp-missing: No Content-Security-Policy", "hsts-missing: No Strict-Transport-Security"] },
    ]);
    expect(answer.certificate).toMatchObject({ issuer: expect.stringContaining("Let's Encrypt"), daysToExpiry: 58, key: "EC prime256v1", trustAnchor: "ISRG Root X1", distrust: null });
    expect(answer.certificate.chain).toEqual(["0: CN=www.example.com (issuer CN=R11; EC prime256v1; ecdsa-with-SHA384)"]);
    expect(answer.headers.present).toEqual(["xFrameOptions", "xContentTypeOptions"]);
    expect(answer.headers.missing).toEqual(["strictTransportSecurity", "contentSecurityPolicy", "referrerPolicy", "permissionsPolicy"]);
    expect(answer.headers.values).toEqual({ "x-frame-options": "SAMEORIGIN" });
    expect(answer.cookies).toEqual(report.cookies);
    // Fingerprints are compacted away: the assistant gets the facts, not the hashes.
    expect(JSON.stringify(answer)).not.toContain("abab");
    await getSecurityReport({ audit: "req-1" }, USER);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/security`);
    await getSecurityReport({ audit: "req-1", token: "hid den" }, USER);
    expect(calls[2].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/security?token=hid%20den`);
  });

  // review r2 2026-12-04 B2-13: a server that ANSWERED by refusing the handshake (`reachable: false`) was labelled
  // "unreachable" in the MCP summary, the opposite of the API's meaning; nothing tested the pqSurface summary.
  it("get_security_report says a refused handshake is refused, not unreachable (B2-13)", async () => {
    const { getSecurityReport } = await tools();
    const host = (o: object) => ({ host: "x.example.com", role: "subdomain", reachable: null, hybrid: null, group: null, reason: null, ...o });
    const withSurface = {
      ...report,
      pqSurface: {
        version: 1, generatedAt: "2026-12-04T10:00:00.000Z", durationMs: 1, truncated: false,
        client: { lib: "node", openssl: "3.5.0", canOfferHybrid: true },
        main: { host: "www.example.com", matrix: null, classicalFallback: null, preference: null, reason: null },
        hosts: [host({ host: "refused.example.com", reachable: false, reason: "refused" }), host({ host: "down.example.com", reason: "unreachable" })],
        mx: { status: "none", reason: "no_mx", hosts: [] },
        ct: { source: "cache", total: 0, names: [], probed: 0 },
        keyReuse: [], dropped: { own: 0, thirdParty: 0 },
      },
    };
    dashboard(() => Response.json(withSurface));
    const answer = (await getSecurityReport({ audit: "req-1" }, USER)) as Loose;
    const lines: string[] = JSON.stringify(answer.pqSurface).match(/[a-z.]+\.example\.com \([a-z_]+\): [^"]+/g) ?? [];
    expect(lines.find((l) => l.startsWith("refused.example.com"))).toContain("handshake refused");
    expect(lines.find((l) => l.startsWith("down.example.com"))).toContain("unknown (unreachable)");
    expect(lines.join(" ")).not.toMatch(/\): unreachable/);
  });

  it("get_security_report answers sign_in_required without a caller (no call made), and the same for an account that is not signed in", async () => {
    const { getSecurityReport } = await tools();
    const calls = dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    expect(await getSecurityReport({ audit: "req-1" }, { relayAs: "" })).toMatchObject({ ok: false, status: 403, code: "sign_in_required", hint: expect.stringContaining("API key") });
    expect(calls).toHaveLength(0);
    expect(await getSecurityReport({ audit: "req-1" }, { relayAs: `key:${KEY_A}` })).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    expect(await getSecurityReport({ audit: "" }, USER)).toMatchObject({ ok: false, status: 400 });
  });

  it("get_security_report turns domain_not_verified into a way forward that names get_security_report, and passes not_ready and 404 through", async () => {
    const { getSecurityReport } = await tools();
    dashboard(() => Response.json({ ok: false, error: "verify the domain first", code: "domain_not_verified", domain: "example.com", hint: "Add the TXT record." }, { status: 403 }));
    expect(await getSecurityReport({ audit: "req-1" }, USER)).toMatchObject({
      ok: false,
      status: 403,
      code: "domain_not_verified",
      domain: "example.com",
      hint: "Add the TXT record.",
      next: expect.stringMatching(/verify_domain with domain "example\.com".*check_domain.*get_security_report again/),
    });
    dashboard(() => Response.json({ ok: false, error: "verify the domain first", code: "domain_not_verified" }, { status: 403 }));
    expect(await getSecurityReport({ audit: "req-1" }, USER)).toMatchObject({ hint: expect.stringContaining("Security score itself is public") });
    dashboard(() => Response.json({ ok: false, error: "not finished", code: "not_ready" }, { status: 409 }));
    expect(await getSecurityReport({ audit: "req-1" }, USER)).toMatchObject({ ok: false, status: 409, code: "not_ready", hint: expect.stringContaining("get_audit") });
    dashboard(() => Response.json({ ok: false, error: "not found" }, { status: 404 }));
    expect(await getSecurityReport({ audit: "nope" }, USER)).toMatchObject({ ok: false, status: 404 });
  });

  it("get_vulnerabilities keeps its own words when a domain is not verified", async () => {
    const { getVulnerabilities } = await tools();
    dashboard(() => Response.json({ ok: false, error: "verify", code: "domain_not_verified", domain: "example.com" }, { status: 403 }));
    expect(await getVulnerabilities({ audit: "req-1" }, USER)).toMatchObject({
      hint: expect.stringContaining("known vulnerabilities"),
      next: expect.stringContaining("get_vulnerabilities again"),
    });
  });

  it("run_check ssl answers the score and the owner only flag, and points at verify_domain and get_security_report", async () => {
    const { getCheck } = await tools();
    dashboard(() =>
      Response.json({
        ok: true,
        check: {
          id: "chk-1", tool: "ssl", website: "https://example.com", status: "succeeded", queue: null, estimatedResultSeconds: null,
          report: { securityScore: { score: 82.5, rulesVersion: "1.0.0" }, ownerOnly: true },
          error: null, requestedAt: "2026-12-03T10:00:00.000Z", finishedAt: "2026-12-03T10:02:00.000Z", scanner: "1.2.3", pollAfterMs: 2000,
        },
      }),
    );
    const answer = (await getCheck({ check: "ssl", checkId: "chk-1" }, USER)) as Loose;
    expect(answer.report).toMatchObject({ securityScore: { score: 82.5, rulesVersion: "1.0.0" }, ownerOnly: true });
    expect(answer.report.detail).toMatch(/verify_domain[\s\S]*get_security_report/);
    expect(answer.meaning).toMatch(/Owner only[\s\S]*get_security_report/);
    expect(JSON.stringify(answer)).not.toMatch(/httpToHttps|tlsProtocol|"certificate"/);
  });

  it("the redirect check no longer carries the HTTP to HTTPS verdict, even from an older cached answer", async () => {
    const { getCheck } = await tools();
    dashboard(() =>
      Response.json({
        ok: true,
        check: {
          id: "chk-2", tool: "redirect", website: "https://example.com", status: "succeeded", queue: null, estimatedResultSeconds: null,
          report: { hops: [], hopCount: 0, finalUrl: "https://example.com/", finalStatus: 200, loop: false, hints: [], httpToHttpsStatus: 301, httpToHttpsVerdict: "permanent", wwwCanonicalHost: null, wwwRedirectConsistent: true },
          error: null, requestedAt: "2026-12-03T10:00:00.000Z", finishedAt: "2026-12-03T10:02:00.000Z", scanner: "1.2.3", pollAfterMs: 2000,
        },
      }),
    );
    const answer = (await getCheck({ check: "redirect", checkId: "chk-2" }, USER)) as Loose;
    expect(answer.report).toMatchObject({ finalStatus: 200, wwwRedirectConsistent: true });
    expect(answer.report).not.toHaveProperty("httpToHttpsStatus");
    expect(answer.report).not.toHaveProperty("httpToHttpsVerdict");
  });

  it("get_security_score_rules gives the rules 1.1.0 exactly: the groups, the caps, the CVE malus, the rescaling and the sources", async () => {
    const { getSecurityScoreRules, SECURITY_SCORE_RULES } = await tools();
    const answer = (await getSecurityScoreRules({})) as Loose;
    expect(answer).toMatchObject({ ok: true, current: "1.1.0", meaning: expect.stringMatching(/our own[\s\S]*not an industry standard/), visibility: expect.stringContaining("get_security_report") });
    const max = Object.fromEntries(SECURITY_SCORE_RULES.groups.map((g) => [g.id, g.max]));
    expect(max).toEqual({ certificate: 20, tls: 15, https: 15, mixedContent: 10, headers: 20, cookies: 5, email: 10, ipReputation: 5 });
    expect(Object.values(max).reduce((a, b) => a + b, 0)).toBe(100);
    expect(Object.fromEntries(SECURITY_SCORE_RULES.caps.map((c) => [c.id, c.cap]))).toEqual({ "no-https": 20, "invalid-certificate": 30, "compromised-ca": 30, "legacy-protocol-only": 50 });
    expect(SECURITY_SCORE_RULES.vulnerabilities).toMatchObject({
      perCve: { critical: 8, high: 4, medium: 1.5, low: 0.5, unknown: 1 },
      perTechnologyCap: 25,
      totalCap: 50,
      endOfLife: expect.stringContaining("5 points"),
      multipliers: expect.stringMatching(/x2.*Known Exploited.*x1\.5/),
      counted: expect.stringContaining("possible matches count 0"),
    });
    expect(SECURITY_SCORE_RULES.coverage).toMatch(/rescaled/);
    expect(SECURITY_SCORE_RULES.sources.map((x) => x.name).join(" ")).toMatch(/SSL Labs[\s\S]*Mozilla[\s\S]*NVD[\s\S]*CISA/);
    // The headers' deductions add up to the group's 20 points.
    expect(JSON.stringify(SECURITY_SCORE_RULES.groups.find((g) => g.id === "headers"))).toMatch(/Strict-Transport-Security: 6[\s\S]*Content-Security-Policy[\s\S]*: 6[\s\S]*4[\s\S]*: 2[\s\S]*: 2/);
    expect(answer.methodUrl).toMatch(/state-of-the-web\/method#security-score$/);
    expect(((await getSecurityScoreRules({ locale: "it" })) as Loose).methodUrl).toMatch(/#punteggio-sicurezza$/);
    expect(((await getSecurityScoreRules({ locale: "it" })) as Loose).changelogUrl).toMatch(/\/stato-del-web\/punteggio-sicurezza\/changelog$/);
  });

  it("get_security_score_rules still answers, without a changelog link, while the website has not published that page", async () => {
    const { useContentFixtures } = await import("./helpers/content.js");
    useContentFixtures({
      site: (doc) => {
        const { "/state-of-the-web/security-score/changelog": _gone, ...pages } = doc.pages;
        return { ...doc, pages };
      },
    });
    const { getSecurityScoreRules } = await tools();
    const answer = (await getSecurityScoreRules({})) as Loose;
    expect(answer).toMatchObject({ ok: true, current: "1.1.0", changelogUrl: null });
    expect(answer.methodUrl).toMatch(/state-of-the-web\/method/);
  });

  it("annotates the two tools as read only and closed world", async () => {
    const { toolAnnotations, MCP_TOOLS } = await import("../src/mcp/definitions.js");
    for (const name of ["get_security_report", "get_security_score_rules"] as const) {
      expect(MCP_TOOLS).toHaveProperty(name);
      expect(toolAnnotations(name)).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
  });
});

describe("lookup_cve input matches the backend's limits", () => {
  it("refuses a version longer than 50 characters before calling the backend", async () => {
    const { MCP_TOOLS } = await import("../src/mcp/definitions.js");
    const { z } = await import("zod");
    const input = z.object(MCP_TOOLS.lookup_cve.input);
    expect(input.safeParse({ tech: "WordPress", version: "1".repeat(50) }).success).toBe(true);
    expect(input.safeParse({ tech: "WordPress", version: "1".repeat(51) }).success).toBe(false);
  });
});
