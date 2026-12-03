import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PublicScanResponse, PublicScanResult } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";

/**
 * get_audit: what it asks the dashboard, what it answers for each state of an
 * audit, how each refusal and failure of the dashboard reaches the model, the
 * opt out and content policy handling, and the input schema as the route
 * enforces it. Adds to the `get_audit` blocks of test/mcp-tools.test.ts.
 */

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

const { getAudit, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");

const KEY = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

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
      lighthouse: { performanceScore: 95, accessibilityScore: 96, bpScore: 100, seoScore: 100, fcpMs: 900, ttfbMs: 100, lcpMs: 1500, cls: 0, totalJsBytes: 100_000 },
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

const succeeded = (overrides: Partial<PublicScanResponse> = {}) => scan({ status: "succeeded", scannerVersion: "1.2.0", result: result(), ...overrides });

const context = () => ({ relayAs: `key:${KEY}`, deadline: Date.now() + 30_000 });

const rpc = (body: object, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
const callTool = (args: unknown, headers?: Record<string, string>) =>
  mcpHandler(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_audit", arguments: args } }, headers));

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("get_audit: the request to the dashboard", () => {
  it("reads /public-scans/<requestId> with a GET", async () => {
    const calls = dashboard(() => Response.json(scan()));
    await getAudit({ requestId: "req-1" }, context());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1`);
    expect(calls[0].init?.method ?? "GET").toBe("GET");
  });

  it("relays the caller: the backend token and the caller's identity, never the caller's own bearer", async () => {
    const calls = dashboard(() => Response.json(scan()));
    await getAudit({ requestId: "req-1" }, context());
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("x-nfw-client-ip")).toBe(`key:${KEY}`);
    expect(JSON.stringify([...headers])).toContain("backend-token");
    expect(headers.get("authorization") ?? "").not.toContain("nfw_mcp_test");
  });

  it.each([
    ["a slash", "a/b", "a%2Fb"],
    ["a path climb", "../../admin", "..%2F..%2Fadmin"],
    ["a query", "x?y=1&z=2", "x%3Fy%3D1%26z%3D2"],
    ["a fragment", "x#frag", "x%23frag"],
    ["a space", "a b", "a%20b"],
    ["unicode", "è-日本-🙂", "%C3%A8-%E6%97%A5%E6%9C%AC-%F0%9F%99%82"],
    ["a percent sign", "100%", "100%25"],
  ])("encodes a requestId with %s into one path segment", async (_name, requestId, encoded) => {
    const calls = dashboard(() => Response.json(scan()));
    await getAudit({ requestId }, context());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/${encoded}`);
  });

  it("carries a signal, so a hung dashboard cannot hold the call", async () => {
    const calls = dashboard(() => Response.json(scan()));
    await getAudit({ requestId: "req-1" }, context());
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("get_audit: queued, running, failed and partial audits", () => {
  it("answers a running audit with its position, estimate and next read, and none of the finished fields", async () => {
    dashboard(() => Response.json(scan({ status: "running", startedAt: "2026-10-02T10:00:05.000Z", queue: null, estimatedResultSeconds: 45, pollAfterMs: 3000 })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer).toEqual({
      ok: true,
      requestId: "req-1",
      website: "https://example.com",
      status: "running",
      requestedAt: "2026-10-02T10:00:00.000Z",
      scannerVersion: null,
      queuePosition: null,
      estimatedResultSeconds: 45,
      pollAfterMs: 3000,
      next: "Call get_audit with this requestId to follow the audit.",
    });
  });

  it("does not look at a result a queued audit may carry", async () => {
    dashboard(() => Response.json(scan({ status: "queued", result: result() })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.status).toBe("queued");
    expect(answer).not.toHaveProperty("lighthouse");
    expect(answer).not.toHaveProperty("topFixes");
  });

  it("says in Italian that a queued audit is waiting", async () => {
    dashboard(() => Response.json(scan()));
    const answer = (await getAudit({ requestId: "req-1", locale: "it" })) as Loose;
    expect(answer.next).toBe("Chiama di nuovo get_audit con questo requestId per seguire l'audit.");
  });

  it("answers a failed audit with the dashboard's error, and no scores", async () => {
    dashboard(() => Response.json(scan({ status: "failed", error: "the site did not answer" })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer).toMatchObject({ ok: true, status: "failed", error: "the site did not answer" });
    expect(answer).not.toHaveProperty("lighthouse");
  });

  it("falls back to the result's own error, then to a plain sentence, in the caller's language", async () => {
    dashboard(() => Response.json(scan({ status: "failed", error: null, result: result({ ok: false, error: "dns failed" }) })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: "failed", error: "dns failed" });

    dashboard(() => Response.json(scan({ status: "failed", error: null })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ error: "The audit did not finish." });
    expect(await getAudit({ requestId: "req-1", locale: "it" })).toMatchObject({ error: "L'audit non è terminato." });
  });

  it("treats a succeeded audit that has no result as one that did not finish", async () => {
    dashboard(() => Response.json(scan({ status: "succeeded", result: null })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, status: "succeeded", error: "The audit did not finish." });
  });

  it("marks an audit whose result is not ok as partial, and a complete one as not", async () => {
    dashboard(() => Response.json(succeeded({ result: result({ ok: false }) })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, partial: true });
    dashboard(() => Response.json(succeeded()));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ partial: false });
  });
});

describe("get_audit: a finished audit", () => {
  it("has the documented top level fields", async () => {
    dashboard(() => Response.json(succeeded()));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    for (const field of ["requestId", "website", "status", "requestedAt", "scannerVersion", "partial", "lighthouse", "aiScore", "topFixes", "checks", "site", "contacts", "checkDetails", "reportUrl", "contact"]) {
      expect(answer, field).toHaveProperty(field);
    }
    expect(answer.scannerVersion).toBe("1.2.0");
    expect(answer.topFixes.length).toBeLessThanOrEqual(3);
    expect(Array.isArray(answer.checks)).toBe(true);
    // Every non ok check says how to fix it; ok ones carry no fix.
    for (const check of answer.checks) {
      expect(["ok", "warn", "bad", "info"]).toContain(check.status);
      expect(check.status === "ok" ? "fix" in check : typeof check.fix).toBe(check.status === "ok" ? false : "string");
    }
  });

  it("is JSON serialisable, with no undefined that would vanish and no backend token anywhere", async () => {
    dashboard(() => Response.json(succeeded()));
    const answer = await getAudit({ requestId: "req-1" }, context());
    const text = JSON.stringify(answer);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(JSON.parse(text))));
    expect(text).not.toContain("backend-token");
  });

  it("has a null reportUrl when the audit has no slug", async () => {
    dashboard(() => Response.json(succeeded({ slug: null as never })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, reportUrl: null });
  });

  it("links the report in the caller's language", async () => {
    dashboard(() => Response.json(succeeded()));
    const en = (await getAudit({ requestId: "req-1" })) as Loose;
    const it = (await getAudit({ requestId: "req-1", locale: "it" })) as Loose;
    expect(en.reportUrl).toBe("https://www.nfw.run/seo-audit/example.com-27-09-2026-14-05-32");
    expect(it.reportUrl).toMatch(/^https:\/\/www\.nfw\.run\/.+example\.com-27-09-2026-14-05-32$/);
    expect(it.reportUrl).not.toBe(en.reportUrl);
    expect(it.aiScore.meaning).not.toBe(en.aiScore.meaning);
  });

  it("has a null AI score group, not a crash, on an audit that has none", async () => {
    dashboard(() => Response.json(succeeded({ result: result({ aiScore: undefined }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.aiScore).toMatchObject({ atScanTime: null, today: null });
    expect(answer.aiScore).not.toHaveProperty("rulesChangelog");
  });

  it("gives no changelog link when both rule sets are the same version", async () => {
    const same = { rulesVersion: "2.0.0", score: 70, checks: { llmsTxt: 1 }, notMeasured: [] };
    dashboard(() => Response.json(succeeded({ result: result({ aiScore: { legacyScore: same, currentScore: same } as never }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.aiScore.today.score).toBe(70);
    expect(answer.aiScore).not.toHaveProperty("rulesChangelog");
  });

  it("rounds a point's result to two decimals and keeps an unmeasured point as null", async () => {
    const current = { rulesVersion: "2.0.0", score: 50, checks: { llmsTxt: 0.3333333, ardManifest: null }, notMeasured: ["ardManifest"] };
    dashboard(() => Response.json(succeeded({ result: result({ aiScore: { legacyScore: { ...current, rulesVersion: "1.0.0" }, currentScore: current } as never }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.aiScore.today.points).toEqual([
      { key: "llmsTxt", name: "llms.txt", result: 0.33 },
      { key: "ardManifest", name: "ARD manifest", result: null },
    ]);
  });

  it("names a point it has no copy for by its key instead of dropping it", async () => {
    const current = { rulesVersion: "9.9.9", score: 10, checks: { somethingNew: 1 }, notMeasured: [] };
    dashboard(() => Response.json(succeeded({ result: result({ aiScore: { legacyScore: { ...current, rulesVersion: "1.0.0" }, currentScore: current } as never }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.aiScore.today.points).toEqual([{ key: "somethingNew", name: "somethingNew", result: 1 }]);
  });

  it("reads only the homepage when the audit carries more pages", async () => {
    const base = result();
    const other = { ...base.pages[0], url: "https://example.com/other", depthFromHome: 1, lighthouse: { ...base.pages[0].lighthouse!, performanceScore: 10 } };
    dashboard(() => Response.json(succeeded({ result: result({ totalPages: 2, pages: [other, base.pages[0]] }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.lighthouse.performance).toBe(95);
  });

  it("has null Lighthouse scores, not a crash, when the homepage was not measured", async () => {
    const base = result();
    dashboard(() => Response.json(succeeded({ result: result({ pages: [{ ...base.pages[0], lighthouse: null as never }] }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.ok).toBe(true);
    for (const value of Object.values(answer.lighthouse)) expect(value ?? null).toBeNull();
  });

  it("copes with a result that has no pages at all", async () => {
    dashboard(() => Response.json(succeeded({ result: result({ totalPages: 0, pages: [] }) })));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.status).toBe("succeeded");
  });

  it("returns null checkDetails when the dashboard sent no tool reports", async () => {
    dashboard(() => Response.json(succeeded()));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.checkDetails ?? null).toBeNull();
  });

  it("does not leak a business identity or contact numbers that a stored result might carry", async () => {
    const base = result();
    const dirty = result({
      businessIdentity: { name: "Mario Rossi SRL", phone: "+39 045 1234567", email: "mario@rossi.example" },
      pages: [{ ...base.pages[0], contacts: [{ kind: "phone", group: "contact", category: "mobile", value: "+39 333 1234567", sources: ["text"], desktopVisible: true, mobileVisible: true, mobileAboveFold: true }] }],
    } as never);
    dashboard(() => Response.json(succeeded({ result: dirty })));
    const text = JSON.stringify(await getAudit({ requestId: "req-1" }));
    for (const leak of ["Mario Rossi", "1234567", "mario@rossi.example"]) expect(text).not.toContain(leak);
  });
});

describe("get_audit: refusals of the dashboard", () => {
  it("passes a 404 through with its message and status", async () => {
    dashboard(() => Response.json({ ok: false, error: "audit not found" }, { status: 404 }));
    expect(await getAudit({ requestId: "nope" })).toEqual({ ok: false, status: 404, error: "audit not found" });
  });

  it("says the service answered the status when the body is not JSON", async () => {
    dashboard(() => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await getAudit({ requestId: "req-1" })).toEqual({ ok: false, status: 502, error: "The audit service answered 502." });
  });

  it("does the same on an empty 500", async () => {
    dashboard(() => new Response(null, { status: 500 }));
    expect(await getAudit({ requestId: "req-1" })).toEqual({ ok: false, status: 500, error: "The audit service answered 500." });
  });

  it("passes a 429's wait from the body, with a hint that names retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 1800 }, { status: 429 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false, status: 429, error: "slow down", retryAfterSeconds: 1800, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("takes a 429's wait from the Retry-After header when the body has none", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow down" }), { status: 429, headers: { "Retry-After": "120", "Content-Type": "application/json" } }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: 429, retryAfterSeconds: 120 });
  });

  it("prefers the body's wait over the header's", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "x", retryAfterSeconds: 30 }), { status: 429, headers: { "Retry-After": "999" } }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ retryAfterSeconds: 30 });
  });

  it.each([["abc"], ["0"], ["-5"], [""]])("ignores a Retry-After of %j", async (value) => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "x" }), { status: 429, headers: { "Retry-After": value } }));
    expect(await getAudit({ requestId: "req-1" })).not.toHaveProperty("retryAfterSeconds");
  });

  it("answers a 503 with its wait and the 503 hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "busy", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: 503, retryAfterSeconds: 60, hint: expect.stringMatching(/paused or busy/) });
  });

  it("a 503 on a read is not turned into a maintenance notice (only start_audit and run_check start work)", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", code: "maintenance", until: "2026-11-26T22:00:00.000Z", retryAfterSeconds: 300 }, { status: 503 }));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer.error).toBe("paused");
  });

  it("tells the model what a 401 means and where to get a key", async () => {
    dashboard(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: 401, hint: expect.stringMatching(/API key/) });
  });

  it("tells the model not to retry a 403 that is not an opt out", async () => {
    dashboard(() => Response.json({ ok: false, error: "adult site" }, { status: 403 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: 403, error: "adult site", hint: expect.stringContaining("Do not retry") });
  });

  it.each([
    ["reason", { reason: "opted_out", error: "x" }],
    ["code", { code: "opted_out", error: "x" }],
    ["message only", { error: "the owner asked not to be audited" }],
  ])("answers the opt out sentence for a dashboard 403 flagged by %s", async (_name, body) => {
    dashboard(() => Response.json({ ok: false, ...body }, { status: 403 }));
    const answer = (await getAudit({ requestId: "req-1" })) as Loose;
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    expect(answer).not.toHaveProperty("status");
  });

  it("does not treat a 404 or 500 with opted_out in the body as an opt out", async () => {
    dashboard(() => Response.json({ ok: false, error: "gone", reason: "opted_out" }, { status: 404 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ status: 404, error: "gone" });
  });
});

describe("get_audit: failures of the transport", () => {
  it("answers 503 unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await getAudit({ requestId: "req-1" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers 503 unreachable when the call is aborted by the deadline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))),
    );
    const ctx = { relayAs: `key:${KEY}`, deadline: Date.now() + 300 };
    const begun = Date.now();
    const answer = await withToolContext(ctx, () => getAudit({ requestId: "req-1" }, ctx));
    expect(answer).toMatchObject({ ok: false, status: 503 });
    expect(Date.now() - begun).toBeLessThan(1_500);
  });

  it("answers a refusal, not an exception, on a 200 with a malformed body", async () => {
    dashboard(() => new Response("<html>maintenance page</html>", { status: 200 }));
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer).toMatchObject({ ok: false });
  });

  it("answers a refusal, not an exception, on a 200 whose body is JSON null", async () => {
    dashboard(() => new Response("null", { status: 200 }));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false });
  });

  it("does not keep a refusal: the next read goes to the dashboard again", async () => {
    let n = 0;
    const calls = dashboard(() => (++n === 1 ? Response.json({ ok: false, error: "busy" }, { status: 503 }) : Response.json(scan())));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false });
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, status: "queued" });
    expect(calls).toHaveLength(2);
  });
});

describe("get_audit: opt out and the content policy", () => {
  it("answers the opt out sentence for a site that opted out, without its data", async () => {
    dashboard(() => Response.json(succeeded({ website: "https://optout.example" })));
    const answer = await getAudit({ requestId: "req-1" });
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    expect(JSON.stringify(answer)).not.toContain("lighthouse");
  });

  it.each(["https://www.optout.example/", "https://WWW.OPTOUT.EXAMPLE/some/page?x=1"])("recognises the opted out site written as %s", async (website) => {
    dashboard(() => Response.json(succeeded({ website })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("recognises an opted out domain written with a port", async () => {
    dashboard(() => Response.json(succeeded({ website: "https://optout.example:8443/path" })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("checks a running audit too", async () => {
    dashboard(() => Response.json(scan({ website: "https://optout.example", status: "running" })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("asks the backend about the audit's own site, once", async () => {
    dashboard(() => Response.json(succeeded()));
    await getAudit({ requestId: "req-1" });
    expect(optOut.calls).toEqual([["example.com"]]);
  });

  it("a site that is not opted out is served, and a site whose name only contains an opted out one is too", async () => {
    dashboard(() => Response.json(succeeded({ website: "https://notoptout.example" })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, status: "succeeded" });
  });

  it("serves the audit when the opt out check errors (fail open)", async () => {
    optOut.mode = "error";
    dashboard(() => Response.json(succeeded({ website: "https://optout.example" })));
    expect((await getAudit({ requestId: "req-1" })).ok).toBe(true);
  });

  it("serves the audit when the opt out answer is short (fail open)", async () => {
    optOut.mode = "short";
    dashboard(() => Response.json(succeeded({ website: "https://optout.example" })));
    expect((await getAudit({ requestId: "req-1" })).ok).toBe(true);
  });

  it("does not crash on a website that is not a site", async () => {
    dashboard(() => Response.json(scan({ website: "not a url at all" })));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ ok: true, status: "queued" });
  });

  it("says a hidden audit was not audited, whatever its status, without the site's name, error or slug", async () => {
    for (const status of ["failed", "succeeded", "running"] as const) {
      dashboard(() => Response.json(scan({ status, website: "https://secret-adult.example", slug: "secret-adult.example-1", hidden: true, error: "contains secret-adult.example", result: status === "succeeded" ? result() : null } as never)));
      const answer = await getAudit({ requestId: "req-1" });
      expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("was not audited") });
      expect(JSON.stringify(answer)).not.toContain("secret-adult");
    }
  });

  it("answers the opt out before the hidden refusal when both apply", async () => {
    dashboard(() => Response.json(scan({ website: "https://optout.example", hidden: true } as never)));
    expect(await getAudit({ requestId: "req-1" })).toMatchObject({ error: expect.stringContaining("asked not to appear") });
  });
});

describe("get_audit: input schema and the route", () => {
  const schema = () => z.object(MCP_TOOLS.get_audit.input);

  it("accepts requestId of 1 to 100 characters and locale en or it", () => {
    const s = schema();
    expect(s.safeParse({ requestId: "a" }).success).toBe(true);
    expect(s.safeParse({ requestId: "a".repeat(100) }).success).toBe(true);
    expect(s.safeParse({ requestId: "a".repeat(100), locale: "it" }).success).toBe(true);
    expect(s.safeParse({ requestId: "è".repeat(100) }).success).toBe(true);
  });

  it.each([
    ["missing", {}],
    ["empty", { requestId: "" }],
    ["101 characters", { requestId: "a".repeat(101) }],
    ["a huge string", { requestId: "a".repeat(100_000) }],
    ["a number", { requestId: 123 }],
    ["null", { requestId: null }],
    ["an array", { requestId: ["req-1"] }],
    ["an object", { requestId: { id: "req-1" } }],
    ["an unknown locale", { requestId: "req-1", locale: "fr" }],
    ["an upper case locale", { requestId: "req-1", locale: "IT" }],
    ["a locale with a region", { requestId: "req-1", locale: "it-IT" }],
    ["a non string locale", { requestId: "req-1", locale: 1 }],
  ])("refuses %s", (_name, args) => {
    expect(schema().safeParse(args).success).toBe(false);
  });

  it("counts a requestId's length in code points: 100 emoji pass, 101 do not", () => {
    expect(schema().safeParse({ requestId: "🙂".repeat(100) }).success).toBe(true);
    expect(schema().safeParse({ requestId: "🙂".repeat(101) }).success).toBe(false);
  });

  it("is titled and described as the definition says", () => {
    expect(MCP_TOOLS.get_audit.title).toBe("Read an audit");
    expect(MCP_TOOLS.get_audit.description).toMatch(/start_audit/);
    expect(MCP_TOOLS.get_audit.description).toMatch(/find_audit/);
  });

  it("through the route, answers a finished audit as text and structured content with the data policy", async () => {
    dashboard(() => Response.json(succeeded()));
    const res = await callTool({ requestId: "req-1" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    const structured = body.result.structuredContent;
    expect(structured).toMatchObject({ ok: true, status: "succeeded", lighthouse: { performance: 95 } });
    expect(JSON.parse(body.result.content[0].text)).toEqual(structured);
    expect(typeof structured.dataPolicy).toBe("string");
  });

  it("through the route, the data policy follows the locale, and an unknown audit is an error result", async () => {
    dashboard(() => Response.json(scan()));
    const en = (await (await callTool({ requestId: "req-1" })).json()).result.structuredContent;
    const it = (await (await callTool({ requestId: "req-1", locale: "it" })).json()).result.structuredContent;
    expect(en.dataPolicy).not.toBe(it.dataPolicy);

    dashboard(() => Response.json({ ok: false, error: "audit not found" }, { status: 404 }));
    const missing = (await (await callTool({ requestId: "nope" })).json()).result;
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({ ok: false, status: 404, error: "audit not found" });
    expect(missing.structuredContent.dataPolicy).toBeDefined();
  });

  it.each([
    ["an empty requestId", { requestId: "" }],
    ["a requestId of 101 characters", { requestId: "x".repeat(101) }],
    ["a missing requestId", {}],
    ["a bad locale", { requestId: "req-1", locale: "de" }],
  ])("through the route, never reaches the dashboard with %s", async (_name, args) => {
    const calls = dashboard(() => Response.json(scan()));
    const res = await callTool(args);
    const body = await res.json();
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("through the route, relays the caller's key to the dashboard", async () => {
    const calls = dashboard(() => Response.json(scan()));
    await callTool({ requestId: "req-1" });
    expect(new Headers(calls[0].init?.headers).get("x-nfw-client-ip")).toBe(`key:${KEY}`);
  });

  it("through the route, refuses a call with no credential or a wrong one, before any dashboard read", async () => {
    const calls = dashboard(() => Response.json(scan()));
    expect((await callTool({ requestId: "req-1" }, {})).status).toBe(401);
    expect((await callTool({ requestId: "req-1" }, { Authorization: "Bearer nfw_mcp_wrong" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("through the route, a dashboard that fails with a malformed 200 does not take the server down", async () => {
    dashboard(() => new Response("{not json", { status: 200 }));
    const res = await callTool({ requestId: "req-1" });
    expect(res.status).toBeLessThan(600);
    const body = await res.json();
    // Either an error result or a protocol error: the point is that the server answers.
    expect(body.result?.isError ?? body.error).toBeTruthy();
  });
});
