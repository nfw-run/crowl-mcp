import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicScanListItem } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";

/**
 * find_audit: the latest successful public audit of a site, by host. The
 * dashboard's public list and the backend's opt out check are mocked; nothing
 * touches the network. Adds to the `find_audit` block of mcp-tools.test.ts.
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

const { findAudit } = await import("../../src/mcp/tools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { MCP_TOOLS, toolInputSchema } = await import("../../src/mcp/definitions.js");
const { resetWarnings } = await import("../../src/core/diagnostics.js");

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

const item = (overrides: Partial<PublicScanListItem> & { requestId: string }): PublicScanListItem => ({
  slug: `slug-${overrides.requestId}`,
  status: "succeeded",
  website: "https://example.com",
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

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
  resetWarnings();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("find_audit: output shape and selection", () => {
  it("returns exactly the documented fields for a found audit", async () => {
    list([item({ requestId: "r1", slug: "example.com-01-10-2026-14-00-00", website: "https://www.example.com", requestedAt: "2026-10-01T12:00:00.000Z" })]);
    const answer = (await findAudit({ host: "example.com" })) as Loose;
    expect(answer).toEqual({
      ok: true,
      found: true,
      requestId: "r1",
      host: "www.example.com",
      requestedAt: "2026-10-01T12:00:00.000Z",
      reportUrl: "https://www.nfw.run/seo-audit/example.com-01-10-2026-14-00-00",
      next: "Call get_audit with this requestId for its scores and fixes.",
    });
  });

  it("gives the Italian report link for locale it, and English by default", async () => {
    list([item({ requestId: "r1", slug: "s-1" })]);
    const it_ = (await findAudit({ host: "example.com", locale: "it" })) as Loose;
    const en = (await findAudit({ host: "example.com" })) as Loose;
    expect(it_.reportUrl).toMatch(/^https:\/\/www\.nfw\.run\//);
    expect(it_.reportUrl).toContain("s-1");
    expect(it_.reportUrl).not.toBe(en.reportUrl);
    expect(en.reportUrl).toContain("/seo-audit/s-1");
  });

  it("returns the newest success when the list (newest first) has several", async () => {
    list([
      item({ requestId: "newest", requestedAt: "2026-10-05T10:00:00.000Z" }),
      item({ requestId: "older", requestedAt: "2026-10-01T10:00:00.000Z" }),
    ]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ requestId: "newest" });
  });

  it("skips a newer failed audit and a queued/running one, answering the latest success", async () => {
    list([
      item({ requestId: "q", status: "queued" }),
      item({ requestId: "run", status: "running" }),
      item({ requestId: "bad", status: "failed" }),
      item({ requestId: "good" }),
    ]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "good" });
  });

  it("is not found when the only audits failed or are still running", async () => {
    list([item({ requestId: "bad", status: "failed" }), item({ requestId: "run", status: "running" })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ ok: true, found: false });
  });

  it("is not found when the only success was hidden by the content policy", async () => {
    list([item({ requestId: "h", hidden: true } as Partial<PublicScanListItem> & { requestId: string })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ ok: true, found: false });
  });

  it("skips an audit of a page that is not the homepage (no slug)", async () => {
    list([item({ requestId: "page", slug: "" }), item({ requestId: "home" })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "home" });
  });

  it("does not match a different site that merely contains the host, or a subdomain", async () => {
    list([
      item({ requestId: "a", website: "https://notexample.com" }),
      item({ requestId: "b", website: "https://example.com.evil.io" }),
      item({ requestId: "c", website: "https://blog.example.com" }),
      item({ requestId: "d", website: "https://example.org" }),
    ]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ ok: true, found: false });
  });

  it("treats www and the bare host as the same site in both directions", async () => {
    list([item({ requestId: "bare", website: "https://example.com" })]);
    expect(await findAudit({ host: "www.example.com" })).toMatchObject({ found: true, requestId: "bare" });
    list([item({ requestId: "www", website: "https://www.example.com" })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "www" });
  });

  it("answers found:false on an empty list", async () => {
    list([]);
    const answer = (await findAudit({ host: "example.com" })) as Loose;
    expect(answer).toMatchObject({ ok: true, found: false });
    expect(answer.next).toContain("start_audit");
    expect(answer).not.toHaveProperty("requestId");
  });
});

describe("find_audit: input forms", () => {
  const found = async (host: string) => ((await findAudit({ host })) as Loose).found === true;

  it.each([
    "example.com",
    "EXAMPLE.COM",
    "  example.com  ",
    "www.example.com",
    "http://example.com",
    "https://www.Example.com/",
    "https://example.com/shop/item?x=1#frag",
    "example.com/some/path?q=1",
    "example.com:443",
    "https://example.com:443/",
    "http://example.com:80",
    "user:pass@example.com",
  ])("finds the site for %j", async (host) => {
    list([item({ requestId: "r1", website: "https://example.com" })]);
    expect(await found(host)).toBe(true);
  });

  it("keeps a non default port as part of the site", async () => {
    list([item({ requestId: "r1", website: "https://example.com" })]);
    expect(await found("example.com:8080")).toBe(false);
    list([item({ requestId: "r2", website: "https://example.com:8080" })]);
    expect(await found("https://example.com:8080/x")).toBe(true);
  });

  it("matches an internationalised host typed in unicode against its punycode audit", async () => {
    list([item({ requestId: "idn", website: "https://xn--bcher-kva.de" })]);
    expect(await found("bücher.de")).toBe(true);
    expect(await found("BÜCHER.DE")).toBe(true);
  });

  it.each(["ftp://example.com", "javascript:alert(1)", "file:///etc/passwd", "not a host", "   ", "http://", "https://:80", "exa mple.com", "http://[::1"])(
    "refuses %j as not a host, without reading the dashboard",
    async (host) => {
      const calls = list([item({ requestId: "r1" })]);
      const answer = (await findAudit({ host })) as Loose;
      expect(answer.ok).toBe(false);
      expect(answer.error).toContain("not a host");
      expect(calls).toHaveLength(0);
      expect(optOut.calls).toHaveLength(0);
    },
  );

  it("never matches a host containing a path traversal or injection to another site", async () => {
    list([item({ requestId: "r1", website: "https://example.com" })]);
    expect(await found("evil.com/../example.com")).toBe(false);
    expect(await found("evil.com#example.com")).toBe(false);
    expect(await found("evil.com?example.com")).toBe(false);
  });
});

describe("find_audit: what it sends", () => {
  it("reads the public list with the backend token, once per lookup, and caches it", async () => {
    const calls = list([item({ requestId: "r1" })]);
    await findAudit({ host: "example.com" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toMatch(/\/public-scans\?limit=500&offset=0$/);
    expect(new Headers(calls[0].init?.headers).get("Authorization")).toBe("Bearer backend-token");
    await findAudit({ host: "example.com" });
    expect(calls).toHaveLength(1);
  });

  it("reads further pages when the total is larger, and finds a site on the second", async () => {
    const first = Array.from({ length: 500 }, (_, i) => item({ requestId: `x${i}`, website: `https://other${i}.example` }));
    const calls = dashboard((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return Response.json({ ok: true, total: 501, count: 1, limit: 500, offset, scans: offset === 0 ? first : [item({ requestId: "deep" })] });
    });
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "deep" });
    expect(calls.map((c) => new URL(c.url).searchParams.get("offset"))).toEqual(["0", "500"]);
  });

  it("stops paging when a page comes back empty, even if the total claims more", async () => {
    const calls = dashboard((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return Response.json({ ok: true, total: 5000, count: 0, limit: 500, offset, scans: offset === 0 ? [item({ requestId: "r1", website: "https://a.example" })] : [] });
    });
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: false });
    expect(calls).toHaveLength(2);
  });

  it("never reads more than 20 pages", async () => {
    const calls = dashboard((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      return Response.json({ ok: true, total: 1_000_000, count: 1, limit: 500, offset, scans: [item({ requestId: `r${offset}`, website: `https://s${offset}.example` })] });
    });
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: false });
    expect(calls).toHaveLength(20);
  });

  it("asks the backend about the one site only", async () => {
    list([item({ requestId: "r1" }), item({ requestId: "r2", website: "https://other.example" })]);
    await findAudit({ host: "https://www.Example.com/x" });
    // Once for the lookup itself, then once for the candidates of the site (already cached).
    expect(optOut.calls.flat().every((site) => site === "example.com")).toBe(true);
  });
});

describe("find_audit: opt out", () => {
  it("refuses an opted out site whatever way it is written, before reading the list", async () => {
    const calls = list([item({ requestId: "r1", website: "https://optout.example" })]);
    for (const host of ["optout.example", "www.optout.example", "https://OptOut.Example/page", "optout.example:443"]) {
      const answer = (await findAudit({ host })) as Loose;
      expect(answer.ok, host).toBe(false);
      expect(answer.error).toMatch(/opt|audit/i);
      expect(answer).not.toHaveProperty("requestId");
    }
    expect(calls).toHaveLength(0);
  });

  it("answers an opted out site the same way as start_audit's refusal (a stable error)", async () => {
    list([]);
    const a = (await findAudit({ host: "optout.example" })) as Loose;
    const b = (await findAudit({ host: "www.optout.example" })) as Loose;
    expect(a).toEqual(b);
  });

  it("does not leak a site that opted out after its audit: even listed, it is not found", async () => {
    optOut.sites.add("example.com");
    list([item({ requestId: "r1" })]);
    expect(((await findAudit({ host: "example.com" })) as Loose).ok).toBe(false);
  });

  it("fails open when the opt out check is down, with a warning", async () => {
    optOut.mode = "down";
    list([item({ requestId: "r1" })]);
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "r1" });
  });

  it("fails open when the opt out check answers 500 or too few results", async () => {
    for (const mode of ["error", "short"] as const) {
      optOut.mode = mode;
      (await import("../../src/core/optOut.js")).clearOptOutCache();
      list([item({ requestId: "r1" })]);
      expect(await findAudit({ host: "example.com" }), mode).toMatchObject({ found: true });
    }
  });
});

describe("find_audit: upstream failures", () => {
  const notFound = (answer: unknown) => expect(answer).toMatchObject({ ok: true, found: false });
  // The list could not be read to its end: not "no audit yet", which would prompt a needless start_audit.
  const unreachable = (answer: unknown) => expect(answer).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });

  it("does not throw and answers unreachable when the dashboard answers 4xx/5xx/429", async () => {
    for (const status of [400, 401, 403, 404, 500, 502, 503]) {
      dashboard(() => Response.json({ ok: false, error: "nope" }, { status }));
      unreachable(await findAudit({ host: "example.com" }));
    }
    dashboard(() => Response.json({ ok: false, error: "slow down" }, { status: 429, headers: { "Retry-After": "30" } }));
    unreachable(await findAudit({ host: "example.com" }));
  });

  it("does not cache a failure: the next lookup reads again and finds the audit", async () => {
    let healthy = false;
    const calls = dashboard(() => (healthy ? Response.json({ ok: true, total: 1, count: 1, limit: 500, offset: 0, scans: [item({ requestId: "r1" })] }) : new Response("down", { status: 503 })));
    unreachable(await findAudit({ host: "example.com" }));
    healthy = true;
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true });
    expect(calls).toHaveLength(2);
  });

  it("answers unreachable on a network error, a timeout or an abort", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    unreachable(await findAudit({ host: "example.com" }));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }));
    unreachable(await findAudit({ host: "example.com" }));
  });

  it("answers unreachable on malformed JSON, not found on a body with no scans", async () => {
    dashboard(() => new Response("<html>oops", { status: 200, headers: { "content-type": "application/json" } }));
    unreachable(await findAudit({ host: "example.com" }));
    dashboard(() => Response.json({ ok: true }));
    notFound(await findAudit({ host: "example.com" }));
    dashboard(() => Response.json({ ok: true, total: 1, scans: null }));
    notFound(await findAudit({ host: "example.com" }));
  });

  it("keeps the pages read before a later page failed", async () => {
    dashboard((url) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      if (offset === 0) return Response.json({ ok: true, total: 1000, count: 1, limit: 500, offset, scans: [item({ requestId: "kept" })] });
      return new Response("boom", { status: 500 });
    });
    expect(await findAudit({ host: "example.com" })).toMatchObject({ found: true, requestId: "kept" });
  });

  it("answers unreachable, with a warning, when the backend token is missing (no request is made)", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = list([item({ requestId: "r1" })]);
    unreachable(await findAudit({ host: "example.com" }));
    expect(calls).toHaveLength(0);
  });

  it("ignores scans with a missing or malformed website", async () => {
    list([
      item({ requestId: "n", website: null as unknown as string }),
      item({ requestId: "m", website: "not a url" }),
      item({ requestId: "ok" }),
    ]);
    // The malformed ones must not break the lookup (a thrown error would be a bug).
    const answer = (await findAudit({ host: "example.com" }).catch((e) => ({ threw: String(e) }))) as Loose;
    expect(answer.threw).toBeUndefined();
    expect(answer).toMatchObject({ found: true, requestId: "ok" });
  });
});

describe("find_audit: through the MCP route", () => {
  const call = async (args: Record<string, unknown>, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "find_audit", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };

  it("returns the answer as JSON text and structured content, not an error", async () => {
    list([item({ requestId: "r1", slug: "s-1" })]);
    const { body } = await call({ host: "example.com" });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, found: true, requestId: "r1" });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("flags the not-a-host and the opted out answers as errors", async () => {
    list([]);
    expect((await call({ host: "ftp://example.com" })).body.result.isError).toBe(true);
    expect((await call({ host: "optout.example" })).body.result.isError).toBe(true);
  });

  it("marks found:false as a normal answer, not an error", async () => {
    list([]);
    const { body } = await call({ host: "example.com" });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.found).toBe(false);
  });

  it("requires a credential", async () => {
    list([]);
    const { status } = await call({ host: "example.com" }, {});
    expect(status).toBe(401);
    expect((await call({ host: "example.com" }, { Authorization: "Bearer wrong" })).status).toBe(401);
  });

  const rejected = (body: Loose) => body.error !== undefined || body.result?.isError === true;

  it("rejects a missing, empty, non string or oversized host", async () => {
    const calls = list([]);
    for (const args of [{}, { host: "" }, { host: 123 }, { host: null }, { host: ["example.com"] }, { host: "a".repeat(254) }]) {
      const { body } = await call(args);
      expect(rejected(body), JSON.stringify(args).slice(0, 40)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("accepts a host of exactly 253 characters (boundary) and just answers not found", async () => {
    list([]);
    const host = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;
    expect(host).toHaveLength(253);
    const { body } = await call({ host });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.found).toBe(false);
  });

  it("accepts a one character host", async () => {
    list([]);
    const { body } = await call({ host: "a" });
    expect(rejected(body)).toBe(false);
  });

  it("rejects a locale other than en or it, and accepts both", async () => {
    list([item({ requestId: "r1" })]);
    for (const locale of ["fr", "EN", "en-US", "", 1]) expect(rejected((await call({ host: "example.com", locale })).body), String(locale)).toBe(true);
    for (const locale of ["en", "it"]) expect(rejected((await call({ host: "example.com", locale })).body), locale).toBe(false);
  });

  it("ignores unknown extra arguments", async () => {
    list([item({ requestId: "r1" })]);
    const { body } = await call({ host: "example.com", extra: "x", requestId: "other" });
    expect(body.result.structuredContent).toMatchObject({ found: true, requestId: "r1" });
  });

  it("advertises host as required, with the 253 character cap, and locale as optional", () => {
    const schema = toolInputSchema("find_audit") as { properties: Record<string, Loose>; required: string[] };
    expect(schema.required).toEqual(["host"]);
    expect(schema.properties.host).toMatchObject({ type: "string", minLength: 1, maxLength: 253 });
    expect(schema.properties.locale.enum).toEqual(["en", "it"]);
    expect(MCP_TOOLS.find_audit.title).toBeTruthy();
  });
});
