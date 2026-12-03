import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

/**
 * get_vulnerabilities: the request to the dashboard, the owner only refusals,
 * the answer's shape, failures of the transport, and the input schema as the
 * route enforces it. Adds to the "domains and known vulnerabilities" block of
 * test/mcp-tools.test.ts.
 */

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

const USER_A = "user:11111111-2222-4333-8444-555555555555";
const USER_B = "user:99999999-2222-4333-8444-555555555555";
const ANON_KEY = "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) => {
    const callers: Record<string, { relayAs: string; kind: string }> = {
      nfw_mcp_owner: { relayAs: "user:11111111-2222-4333-8444-555555555555", kind: "oauth" },
      nfw_mcp_other: { relayAs: "user:99999999-2222-4333-8444-555555555555", kind: "oauth" },
      nfw_mcp_anon: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" },
    };
    const caller = callers[key];
    return caller ? { active: true, caller: { ...caller, subject: caller.relayAs } } : { active: false, reason: "unknown", revoked: null };
  },
}));

const { getVulnerabilities, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, toolAnnotations } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");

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
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

const owner = () => ({ relayAs: USER_A, deadline: Date.now() + 30_000 });

const severity = (over: Record<string, number> = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, none: 0, ...over });
const stats = (total: number, kev = 0) => ({ total, kev, exploited: kev, bySeverity: severity({ high: total }) });
const cve = (id: string, match = "affected") => ({
  id, title: null, severity: "high", cvss: 8.1, vector: null, kev: false, exploited: false, fixedIn: ["6.4.3"], match, reason: "r", publishedAt: null, url: `https://cve.now/${id}`,
});
const summary = { technologies: 1, withVersion: 1, withoutVersion: 0, mapped: 1, affected: stats(1), possible: stats(0), unversioned: stats(0) };
const okBody = (over: Record<string, unknown> = {}) => ({
  ok: true,
  audit: { id: "req-1", slug: "example.com-05-10-2026", website: "https://example.com/", scannedAt: "2026-12-02T10:00:00.000Z" },
  summary,
  technologies: [
    {
      name: "WordPress", version: "6.4.1", versionDetected: true, order: "risk", categories: ["CMS"], cpe: "wordpress:wordpress",
      cves: [cve("CVE-2024-1")], total: 1, counts: severity({ high: 1 }), affected: 1, possible: 0, kev: 0, exploited: 0,
    },
  ],
  dataAsOf: "2026-12-02T09:00:00.000Z",
  attribution: "CVE data from the CVE Program.",
  ...over,
});

const rpc = (body: object, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_owner" }) =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
const callTool = (args: unknown, headers?: Record<string, string>) =>
  mcpHandler(rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_vulnerabilities", arguments: args } }, headers));

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("get_vulnerabilities: the request to the dashboard", () => {
  it("is one GET to /public-scans/<id>/vulnerabilities with the backend token and the caller's identity, never the caller's bearer", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "req-1" }, owner());
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/vulnerabilities`);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.body).toBeUndefined();
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
    expect(headerOf(calls[0], "Content-Type")).toBeNull();
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("without a caller to relay, refuses with sign_in_required and never calls the dashboard", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    const answer = (await getVulnerabilities({ audit: "req-1" }, {} as never)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    expect(answer.hint).toContain("API key");
    expect(calls).toHaveLength(0);
  });

  it("without the backend token sends no identity at all, so nothing is attributed to the caller", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));
    const answer = await getVulnerabilities({ audit: "req-1" }, owner());
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    expect(answer).toMatchObject({ ok: false, status: 401 });
  });

  it.each([
    ["a slash", "a/b", "a%2Fb"],
    ["a path climb", "../../admin", "..%2F..%2Fadmin"],
    ["a query", "x?y=1&z=2", "x%3Fy%3D1%26z%3D2"],
    ["a fragment", "x#frag", "x%23frag"],
    ["a space inside", "a b", "a%20b"],
    ["unicode", "è-日本-🙂", "%C3%A8-%E6%97%A5%E6%9C%AC-%F0%9F%99%82"],
    ["a percent sign", "100%", "100%25"],
  ])("encodes an audit id with %s into one path segment", async (_name, audit, encoded) => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/${encoded}/vulnerabilities`);
  });

  it("trims the whitespace around an id", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "  req-1\n" }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/vulnerabilities`);
  });

  it("keeps the case of an id (ids and slugs are not domains)", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "Example.COM-05-10-2026" }, owner());
    expect(calls[0].url).toContain("/public-scans/Example.COM-05-10-2026/vulnerabilities");
  });

  it.each([
    ["an https report address", "https://www.nfw.run/en/audit/example.com-05-10-2026", "example.com-05-10-2026"],
    ["an http address", "http://www.nfw.run/seo-audit/example.com-05-10-2026", "example.com-05-10-2026"],
    ["an upper case scheme", "HTTPS://www.nfw.run/en/audit/abc", "abc"],
    ["a trailing slash", "https://www.nfw.run/en/audit/abc/", "abc"],
    ["an encoded slug", "https://www.nfw.run/en/audit/caf%C3%A9-1", "caf%C3%A9-1"],
    ["a fragment", "https://www.nfw.run/en/audit/abc#top", "abc"],
    ["a surrounding space", "  https://www.nfw.run/en/audit/abc  ", "abc"],
  ])("reads the id from %s", async (_name, audit, expected) => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/${expected}/vulnerabilities`);
  });

  it("reads an address's token, and an explicit token wins over it", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "https://www.nfw.run/en/audit/abc?token=from-url" }, owner());
    await getVulnerabilities({ audit: "https://www.nfw.run/en/audit/abc?token=from-url", token: "explicit" }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/abc/vulnerabilities?token=from-url`);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/abc/vulnerabilities?token=explicit`);
  });

  it("encodes a token that tries to add parameters, and sends no token when it is empty", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "abc", token: "x&summary=1#y" }, owner());
    await getVulnerabilities({ audit: "abc", token: "" }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/abc/vulnerabilities?token=x%26summary%3D1%23y`);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/abc/vulnerabilities`);
  });

  it("summary_only false asks for the full lists", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "abc", summary_only: false }, owner());
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/abc/vulnerabilities`);
  });

  it.each([[""], ["   "], ["\n\t"]])("answers 400 without a call for an id that is blank (%j)", async (audit) => {
    const calls = dashboard(() => Response.json(okBody()));
    expect(await getVulnerabilities({ audit }, owner())).toEqual({ ok: false, status: 400, error: "audit is required" });
    expect(calls).toHaveLength(0);
  });

  it("answers 400 without a call for an address that has no path to take an id from", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    expect(await getVulnerabilities({ audit: "https://www.nfw.run/" }, owner())).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("never caches: the owner's data is read again on every call", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    await getVulnerabilities({ audit: "req-1" }, owner());
    await getVulnerabilities({ audit: "req-1" }, owner());
    expect(calls).toHaveLength(2);
  });
});

describe("get_vulnerabilities: the answer", () => {
  it("has the documented fields and leaves out nothing the backend counted", async () => {
    dashboard(() => Response.json(okBody()));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(Object.keys(answer).sort()).toEqual(["attribution", "audit", "caveat", "dataAsOf", "ok", "summary", "technologies"]);
    expect(answer.summary).toEqual(summary);
    expect(answer.technologies[0]).toMatchObject({ name: "WordPress", version: "6.4.1", versionDetected: true, order: "risk" });
    expect(answer.technologies[0].cves[0]).toMatchObject({ id: "CVE-2024-1", match: "affected", fixedIn: ["6.4.3"], url: "https://cve.now/CVE-2024-1" });
    expect(answer.dataAsOf).toBe("2026-12-02T09:00:00.000Z");
  });

  it("is JSON serialisable and carries no backend token", async () => {
    dashboard(() => Response.json(okBody()));
    const answer = await getVulnerabilities({ audit: "req-1" }, owner());
    const text = JSON.stringify(answer);
    expect(JSON.parse(text)).toEqual(answer);
    expect(text).not.toContain("backend-token");
  });

  it("answers an empty list when the backend sends no technologies, and keeps a null dataAsOf", async () => {
    dashboard(() => Response.json(okBody({ technologies: undefined, dataAsOf: null })));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true, technologies: [], dataAsOf: null });
    dashboard(() => Response.json(okBody({ technologies: [] })));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true, technologies: [] });
  });

  it("summary_only answers no technologies, even if the backend sent some", async () => {
    dashboard(() => Response.json(okBody()));
    const answer = await getVulnerabilities({ audit: "req-1", summary_only: true }, owner());
    expect(answer).not.toHaveProperty("technologies");
    expect(answer).toMatchObject({ ok: true, summary });
  });

  it("passes a technology with no detected version through as it is (the 20 newest, not findings)", async () => {
    const tech = { name: "jQuery", version: null, versionDetected: false, order: "published", categories: [], cpe: null, cves: [cve("CVE-2025-9", "possible")], total: 400, counts: severity({ high: 400 }), affected: 0, possible: 400, kev: 0, exploited: 0 };
    dashboard(() => Response.json(okBody({ technologies: [tech] })));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(answer.technologies[0]).toEqual(tech);
    expect(answer.caveat).toContain("not findings for this site");
  });

  it("says in the caveat that it is not a penetration test and that matches may be incomplete", async () => {
    dashboard(() => Response.json(okBody()));
    const { caveat } = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(caveat).toMatch(/not a penetration test/);
    expect(caveat).toMatch(/incomplete or wrong/);
    expect(caveat).toMatch(/possible/);
  });

  it("does not forward fields the backend adds that are not part of the answer", async () => {
    dashboard(() => Response.json(okBody({ internalNote: "secret", ownerEmail: "o@example.com" })));
    const text = JSON.stringify(await getVulnerabilities({ audit: "req-1" }, owner()));
    expect(text).not.toContain("secret");
    expect(text).not.toContain("o@example.com");
  });
});

describe("get_vulnerabilities: auth and ownership", () => {
  const refuseUnlessOwner = () =>
    dashboard((_url, init) =>
      new Headers(init?.headers).get("X-NFW-Client-IP") === USER_A
        ? Response.json(okBody())
        : Response.json({ ok: false, error: "verify the domain first", code: "domain_not_verified", domain: "example.com" }, { status: 403 }),
    );

  it("refuses a caller whose account does not own the domain, without any of the audit's data", async () => {
    refuseUnlessOwner();
    const answer = await getVulnerabilities({ audit: "req-1" }, { relayAs: USER_B });
    expect(answer).toMatchObject({ ok: false, status: 403, code: "domain_not_verified", domain: "example.com" });
    const text = JSON.stringify(answer);
    for (const leak of ["CVE-2024-1", "WordPress", "6.4.1", "summary", "technologies"]) expect(text).not.toContain(leak);
  });

  it("serves the owner and refuses the other user on the same audit, one after the other (no shared cache)", async () => {
    refuseUnlessOwner();
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true });
    expect(await getVulnerabilities({ audit: "req-1" }, { relayAs: USER_B })).toMatchObject({ ok: false, code: "domain_not_verified" });
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true });
  });

  it("serves the other user first and the owner after: a refusal is not remembered either", async () => {
    refuseUnlessOwner();
    expect(await getVulnerabilities({ audit: "req-1" }, { relayAs: USER_B })).toMatchObject({ ok: false });
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true });
  });

  it("explains how to become the owner: verify_domain with the domain, check_domain, then this tool again", async () => {
    refuseUnlessOwner();
    const answer = (await getVulnerabilities({ audit: "req-1" }, { relayAs: USER_B })) as Loose;
    expect(answer.next).toMatch(/verify_domain with domain "example\.com"/);
    expect(answer.next).toMatch(/check_domain/);
    expect(answer.next).toMatch(/get_vulnerabilities again/);
    expect(answer.next).not.toContain("get_security_report");
    expect(answer.hint).toBe("Only the verified owner of a site can see its known vulnerabilities.");
  });

  it("keeps the backend's own sentence and hint on domain_not_verified, and falls back when it sends none", async () => {
    dashboard(() => Response.json({ ok: false, code: "domain_not_verified" }, { status: 403 }));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(answer.error).toBe("This account has no verified domain covering the audited site.");
    expect(answer).not.toHaveProperty("domain");
    expect(answer.next).toMatch(/^Call verify_domain to get the DNS TXT record/);
  });

  it("relays sign_in_required with the fixed sentence, not the backend's, for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "backend wording", code: "sign_in_required" }, { status: 403 }));
    const answer = (await getVulnerabilities({ audit: "req-1" }, { relayAs: ANON_KEY })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    expect(answer.error).not.toBe("backend wording");
    expect(answer.hint).toMatch(/anonymous API key/i);
  });

  it("a 403 with domain_not_verified but another status is not treated as a verification refusal", async () => {
    dashboard(() => Response.json({ ok: false, error: "gone", code: "domain_not_verified" }, { status: 404 }));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 404, code: "domain_not_verified" });
    expect(answer).not.toHaveProperty("next");
  });

  it("a plain 403 (no code) is the generic one: it does not talk about domains", async () => {
    dashboard(() => Response.json({ ok: false, error: "forbidden" }, { status: 403 }));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, error: "forbidden" });
    expect(answer).not.toHaveProperty("code");
  });

  it("through the route, the owner is relayed as their account and the other user as theirs", async () => {
    const calls = dashboard((_url, init) =>
      new Headers(init?.headers).get("X-NFW-Client-IP") === USER_A
        ? Response.json(okBody())
        : Response.json({ ok: false, error: "no", code: "domain_not_verified", domain: "example.com" }, { status: 403 }),
    );
    const mine = (await (await callTool({ audit: "req-1" })).json()).result;
    const theirs = (await (await callTool({ audit: "req-1" }, { Authorization: "Bearer nfw_mcp_other" })).json()).result;
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
    expect(headerOf(calls[1], "X-NFW-Client-IP")).toBe(USER_B);
    expect(mine.isError).toBe(false);
    expect(mine.structuredContent).toMatchObject({ ok: true, summary });
    expect(theirs.isError).toBe(true);
    expect(theirs.structuredContent).toMatchObject({ ok: false, status: 403, code: "domain_not_verified" });
    expect(JSON.stringify(theirs)).not.toContain("CVE-2024-1");
  });

  it("through the route, an anonymous API key is relayed as a key and the backend's sign_in_required reaches the model", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "x", code: "sign_in_required" }, { status: 403 }));
    const result = (await (await callTool({ audit: "req-1" }, { Authorization: "Bearer nfw_mcp_anon" })).json()).result;
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(ANON_KEY);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "sign_in_required" });
  });

  it("through the route, a call with no credential or a wrong one is refused with 401 before any dashboard read", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    expect((await callTool({ audit: "req-1" }, {})).status).toBe(401);
    expect((await callTool({ audit: "req-1" }, { Authorization: "Bearer nfw_mcp_wrong" })).status).toBe(401);
    expect((await callTool({ audit: "req-1" }, { Authorization: "Basic nfw_mcp_owner" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe("get_vulnerabilities: refusals and failures of the dashboard", () => {
  it("passes a 404 with its message and status", async () => {
    dashboard(() => Response.json({ ok: false, error: "audit not found" }, { status: 404 }));
    expect(await getVulnerabilities({ audit: "nope" }, owner())).toEqual({ ok: false, status: 404, error: "audit not found" });
  });

  it("passes not_ready through with a hint to wait on get_audit", async () => {
    dashboard(() => Response.json({ ok: false, error: "not finished", code: "not_ready" }, { status: 409 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false, status: 409, code: "not_ready", hint: expect.stringContaining("get_audit") });
  });

  it("a 409 with another code does not claim the audit is not ready", async () => {
    dashboard(() => Response.json({ ok: false, error: "conflict", code: "other" }, { status: 409 }));
    const answer = (await getVulnerabilities({ audit: "req-1" }, owner())) as Loose;
    expect(answer.hint).toBeUndefined();
    expect(answer.code).toBe("other");
  });

  it.each([[500], [502], [504]])("says the service answered %i when the body is not JSON", async (status) => {
    dashboard(() => new Response("<html>bad gateway</html>", { status }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toEqual({ ok: false, status, error: `The service answered ${status}.` });
  });

  it("does the same on an empty 500", async () => {
    dashboard(() => new Response(null, { status: 500 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toEqual({ ok: false, status: 500, error: "The service answered 500." });
  });

  it("passes a 429's wait from the body with a hint that names retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 1800 }, { status: 429 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 1800, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("takes a 429's wait from Retry-After when the body has none, and prefers the body's", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "x" }), { status: 429, headers: { "Retry-After": "120" } }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ status: 429, retryAfterSeconds: 120 });
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "x", retryAfterSeconds: 30 }), { status: 429, headers: { "Retry-After": "999" } }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ retryAfterSeconds: 30 });
  });

  it("takes the wait from Retry-After on a 429 with no body at all", async () => {
    dashboard(() => new Response(null, { status: 429, headers: { "Retry-After": "45" } }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false, status: 429, error: "The service answered 429.", retryAfterSeconds: 45 });
  });

  it.each([["abc"], ["0"], ["-5"], [""]])("ignores a Retry-After of %j", async (value) => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "x" }), { status: 429, headers: { "Retry-After": value } }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).not.toHaveProperty("retryAfterSeconds");
  });

  it("answers a 401 with a hint about the API key", async () => {
    dashboard(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ status: 401, hint: expect.stringMatching(/API key/) });
  });

  it("answers a 503 with its wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "busy", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ status: 503, retryAfterSeconds: 60 });
  });

  it("answers 503 unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers 503 unreachable when the deadline aborts a hung dashboard", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))),
    );
    const ctx = { relayAs: USER_A, deadline: Date.now() + 300 };
    const begun = Date.now();
    const answer = await withToolContext(ctx, () => getVulnerabilities({ audit: "req-1" }, ctx));
    expect(answer).toMatchObject({ ok: false, status: 503 });
    expect(Date.now() - begun).toBeLessThan(1_500);
  });

  it("does not keep a failure: the next read goes to the dashboard again", async () => {
    let n = 0;
    const calls = dashboard(() => (++n === 1 ? Response.json({ ok: false, error: "busy" }, { status: 503 }) : Response.json(okBody())));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false });
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("answers a refusal, not an exception, on a 200 with a malformed body", async () => {
    dashboard(() => new Response("<html>maintenance page</html>", { status: 200 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false });
  });

  it("answers a refusal, not an exception, on a 200 whose body is JSON null", async () => {
    dashboard(() => new Response("null", { status: 200 }));
    expect(await getVulnerabilities({ audit: "req-1" }, owner())).toMatchObject({ ok: false });
  });

  it("through the route, a malformed 200 does not take the server down", async () => {
    dashboard(() => new Response("{not json", { status: 200 }));
    const res = await callTool({ audit: "req-1" });
    expect(res.status).toBeLessThan(600);
    const body = await res.json();
    expect(body.result?.isError ?? body.error).toBeTruthy();
  });
});

describe("get_vulnerabilities: input schema and the route", () => {
  const schema = () => z.object(MCP_TOOLS.get_vulnerabilities.input);

  it("accepts audit of 1 to 2048 characters, an optional token of 1 to 200 and a boolean summary_only", () => {
    const s = schema();
    expect(s.safeParse({ audit: "a" }).success).toBe(true);
    expect(s.safeParse({ audit: "a".repeat(2048) }).success).toBe(true);
    expect(s.safeParse({ audit: "è".repeat(2048) }).success).toBe(true);
    expect(s.safeParse({ audit: "🙂".repeat(2048) }).success).toBe(true);
    expect(s.safeParse({ audit: "a", token: "t".repeat(200) }).success).toBe(true);
    expect(s.safeParse({ audit: "a", summary_only: false }).success).toBe(true);
  });

  it.each([
    ["missing", {}],
    ["empty", { audit: "" }],
    ["2049 characters", { audit: "a".repeat(2049) }],
    ["a huge string", { audit: "a".repeat(200_000) }],
    ["a number", { audit: 123 }],
    ["null", { audit: null }],
    ["an array", { audit: ["req-1"] }],
    ["an object", { audit: { id: "req-1" } }],
    ["an empty token", { audit: "a", token: "" }],
    ["a token of 201 characters", { audit: "a", token: "t".repeat(201) }],
    ["a numeric token", { audit: "a", token: 1 }],
    ["a string summary_only", { audit: "a", summary_only: "true" }],
    ["a numeric summary_only", { audit: "a", summary_only: 1 }],
    ["a null summary_only", { audit: "a", summary_only: null }],
  ])("refuses %s", (_name, args) => {
    expect(schema().safeParse(args).success).toBe(false);
  });

  it("is titled, described and annotated as the definition says", () => {
    expect(MCP_TOOLS.get_vulnerabilities.title).toBe("Known vulnerabilities of an audited site");
    expect(MCP_TOOLS.get_vulnerabilities.description).toMatch(/verified owner/);
    expect(MCP_TOOLS.get_vulnerabilities.description).toMatch(/domain_not_verified/);
    expect(MCP_TOOLS.get_vulnerabilities.description).toMatch(/not_ready/);
    expect(toolAnnotations("get_vulnerabilities")).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });

  it("through the route, answers the owner as text and structured content that agree", async () => {
    dashboard(() => Response.json(okBody()));
    const res = await callTool({ audit: "req-1" });
    expect(res.status).toBe(200);
    const result = (await res.json()).result;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.structuredContent).toMatchObject({ ok: true, technologies: [{ name: "WordPress" }] });
  });

  it("through the route, a report address with a token and summary_only reach the dashboard as one query", async () => {
    const calls = dashboard(() => Response.json(okBody({ technologies: undefined })));
    const res = await callTool({ audit: "https://www.nfw.run/en/audit/slug-1?token=h", summary_only: true });
    expect((await res.json()).result.structuredContent).not.toHaveProperty("technologies");
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/slug-1/vulnerabilities?token=h&summary=1`);
  });

  it.each([
    ["an empty audit", { audit: "" }],
    ["an audit of 2049 characters", { audit: "x".repeat(2049) }],
    ["a missing audit", {}],
    ["an empty token", { audit: "req-1", token: "" }],
    ["a string summary_only", { audit: "req-1", summary_only: "yes" }],
  ])("through the route, never reaches the dashboard with %s", async (_name, args) => {
    const calls = dashboard(() => Response.json(okBody()));
    const body = await (await callTool(args)).json();
    expect(body.error ?? body.result?.isError).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("through the route, a blank audit passes the schema but is answered 400 without a dashboard call", async () => {
    const calls = dashboard(() => Response.json(okBody()));
    const result = (await (await callTool({ audit: "   " })).json()).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});
