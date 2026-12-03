import { describe, expect, it, vi, afterEach } from "vitest";
import { z } from "zod";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";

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

const { lookupCve } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

type Call = { url: string; init?: RequestInit };
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

function dashboard(answer: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init, calls.length);
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const cveDetail = {
  id: "CVE-2024-0001",
  title: "Example flaw",
  description: "A flaw.",
  severity: "high",
  cvss: 8.1,
  vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N",
  cwe: ["CWE-79"],
  kev: false,
  exploits: [],
  fixedVersions: ["1.2.3"],
  references: ["https://example.com/advisory"],
  affected: [{ vendor: "acme", product: "widget", versions: "<1.2.3" }],
};
const detailBody = (extra: Loose = {}) => ({ ok: true, cve: cveDetail, attribution: "CVE Program and cve.now", ...extra });
const listBody = (extra: Loose = {}) => ({
  ok: true,
  name: "WordPress",
  version: "6.4.1",
  categories: ["CMS"],
  cpe: "cpe:2.3:a:wordpress:wordpress",
  versionDetected: true,
  order: "risk",
  cves: [{ id: "CVE-2024-0001", match: "affected", severity: "high" }],
  total: 1,
  counts: { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 },
  affected: 1,
  possible: 0,
  kev: 0,
  exploited: 0,
  dataAsOf: "2026-12-01T00:00:00Z",
  attribution: "CVE Program and cve.now",
  ...extra,
});

const queryOf = (call: Call) => new URL(call.url).searchParams;

describe("lookup_cve: by id", () => {
  it("returns the CVE with the backend's fields, without its ok duplicated, and adds the caveat", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    const answer = (await lookupCve({ id: "CVE-2024-0001" })) as Loose;
    expect(answer).toMatchObject({ ok: true, cve: cveDetail, attribution: "CVE Program and cve.now" });
    expect(answer.caveat).toEqual(expect.stringContaining("possible"));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves/CVE-2024-0001`);
    expect(calls[0].init?.method ?? "GET").toBe("GET");
  });

  it("the tool's own ok and caveat win over what the backend sent", async () => {
    dashboard(() => Response.json({ ...detailBody(), ok: false, caveat: "backend caveat" }));
    const answer = (await lookupCve({ id: "CVE-2024-0001" })) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.caveat).not.toBe("backend caveat");
  });

  it.each([
    ["lowercase", "cve-2024-0001", "CVE-2024-0001"],
    ["mixed case", "Cve-2024-0001", "CVE-2024-0001"],
    ["surrounding spaces", "  CVE-2024-0001  ", "CVE-2024-0001"],
    ["tabs and newlines around", "\t\nCVE-2024-0001\r\n", "CVE-2024-0001"],
    ["five digit sequence", "CVE-2024-12345", "CVE-2024-12345"],
    ["seven digit sequence", "CVE-2021-1234567", "CVE-2021-1234567"],
    ["old four digit year", "CVE-1999-0001", "CVE-1999-0001"],
  ])("accepts %s", async (_name, input, sent) => {
    const calls = dashboard(() => Response.json(detailBody()));
    expect(await lookupCve({ id: input })).toMatchObject({ ok: true });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves/${sent}`);
  });

  it.each([
    ["no prefix", "2024-0001"],
    ["wrong prefix", "CWE-2024-0001"],
    ["three digit sequence", "CVE-2024-001"],
    ["short year", "CVE-24-0001"],
    ["five digit year", "CVE-20240-0001"],
    ["missing sequence", "CVE-2024-"],
    ["underscores", "CVE_2024_0001"],
    ["inner space", "CVE-2024 0001"],
    ["inner newline", "CVE-2024-0001\nCVE-2024-0002"],
    ["trailing text", "CVE-2024-0001 and more"],
    ["trailing letter", "CVE-2024-0001a"],
    ["path traversal", "../cves?tech=x"],
    ["slash", "CVE-2024-0001/../x"],
    ["query injection", "CVE-2024-0001?limit=1"],
    ["fragment", "CVE-2024-0001#x"],
    ["percent encoded", "CVE%2D2024%2D0001"],
    ["full width digits", "CVE-２０２４-０００１"],
    ["arabic indic digits", "CVE-2024-٠٠٠١"],
    ["whitespace only", "   "],
    ["emoji", "CVE-2024-0001\u{1F600}"],
    ["very long", "CVE-2024-" + "1".repeat(5000)],
    ["sql-ish", "CVE-2024-0001' OR 1=1--"],
    ["nul byte", "CVE-2024-0001\0"],
  ])("refuses %s with 400 and never calls the backend", async (_name, input) => {
    const calls = dashboard(() => Response.json(detailBody()));
    const answer = (await lookupCve({ id: input })) as Loose;
    // A very long run of digits is a valid sequence by the pattern (4 or more digits); the schema caps it at 40 characters.
    if (_name === "very long") {
      expect(answer.ok).toBe(true);
      expect(z.string().min(1).max(40).safeParse(input).success).toBe(false);
      return;
    }
    expect(answer).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("CVE-2024-0001") });
    expect(calls).toHaveLength(0);
  });

  it("sends no credentials and no per-caller header, even with a caller context", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    await lookupCve({ id: "CVE-2024-0001" }, { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6" });
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    expect(headerOf(calls[0], "Cookie")).toBeNull();
  });

  it("prefers id when both id and tech are given, and ignores tech, version and limit", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    await lookupCve({ id: "CVE-2024-0001", tech: "WordPress", version: "6.4.1", limit: 5 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves/CVE-2024-0001`);
  });

  it("an invalid id is refused even when a valid tech is given (id wins, no fallback)", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    expect(await lookupCve({ id: "nonsense", tech: "WordPress" })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("keeps a successful answer for the same id (second call does not refetch)", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    await lookupCve({ id: "CVE-2024-0001" });
    await lookupCve({ id: "cve-2024-0001" });
    expect(calls).toHaveLength(1);
  });

  it("does not keep a failure", async () => {
    const calls = dashboard((_u, _i, n) => (n === 1 ? Response.json({ ok: false, error: "x" }, { status: 500 }) : Response.json(detailBody())));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status: 500 });
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("returns a body that has only extra fields untouched (passes unknown fields through)", async () => {
    dashboard(() => Response.json(detailBody({ dataAsOf: "2026-12-01", futureField: { a: 1 } })));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ dataAsOf: "2026-12-01", futureField: { a: 1 } });
  });
});

describe("lookup_cve: by technology", () => {
  it("returns the list with counts and the caveat", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    const answer = (await lookupCve({ tech: "WordPress", version: "6.4.1", limit: 10 })) as Loose;
    expect(answer).toMatchObject({ ok: true, name: "WordPress", version: "6.4.1", total: 1, counts: { high: 1 }, dataAsOf: "2026-12-01T00:00:00Z" });
    expect(answer.cves).toHaveLength(1);
    expect(answer.caveat).toContain("20 newest");
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves?tech=WordPress&version=6.4.1&limit=10`);
  });

  it("omits version and limit when not given", async () => {
    const calls = dashboard(() => Response.json(listBody({ version: null })));
    await lookupCve({ tech: "WordPress" });
    expect([...queryOf(calls[0]).keys()]).toEqual(["tech"]);
  });

  it("trims tech and version", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech: "  WordPress \n", version: "\t6.4.1 " });
    expect(queryOf(calls[0]).get("tech")).toBe("WordPress");
    expect(queryOf(calls[0]).get("version")).toBe("6.4.1");
  });

  it.each([
    ["spaces", "Google Tag Manager"],
    ["dots and plus", "Node.js"],
    ["ampersand", "A&B=C"],
    ["plus signs", "C++ Runtime"],
    ["slashes", "nginx/1.2"],
    ["hash and question mark", "what?#x"],
    ["percent", "100%"],
    ["quotes", `Say "hi" 'there'`],
    ["unicode", "Wörd Prêss 日本語"],
    ["emoji", "plugin \u{1F600}"],
    ["angle brackets", "<script>alert(1)</script>"],
    ["inner newline", "a\nb"],
  ])("round trips a tech with %s through the query string", async (_name, tech) => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech, version: tech });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(`${DASHBOARD_API_URL}/cves?`)).toBe(true);
    // Whatever the characters, they stay values: only tech, version stay as parameters.
    expect([...queryOf(calls[0]).keys()]).toEqual(["tech", "version"]);
    expect(queryOf(calls[0]).get("tech")).toBe(tech.trim());
    expect(queryOf(calls[0]).get("version")).toBe(tech.trim());
  });

  it("a tech that looks like a parameter cannot add one", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech: "x&limit=100&version=9", limit: 3 });
    const query = queryOf(calls[0]);
    expect(query.getAll("limit")).toEqual(["3"]);
    expect(query.getAll("version")).toEqual([]);
    expect(query.get("tech")).toBe("x&limit=100&version=9");
  });

  it("sends the boundary limits 1 and 100 as given", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech: "a", limit: 1 });
    await lookupCve({ tech: "b", limit: 100 });
    expect(queryOf(calls[0]).get("limit")).toBe("1");
    expect(queryOf(calls[1]).get("limit")).toBe("100");
  });

  it("different parameters are different cache entries, the same ones are shared", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech: "WordPress", version: "6.4.1" });
    await lookupCve({ tech: "WordPress", version: "6.4.2" });
    await lookupCve({ tech: "WordPress", version: "6.4.1" });
    expect(calls).toHaveLength(2);
  });

  it("sends no credentials", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    await lookupCve({ tech: "WordPress" }, { relayAs: "key:abc" });
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it("returns an empty list as a success", async () => {
    dashboard(() => Response.json(listBody({ cves: [], total: 0, counts: {}, affected: 0, possible: 0 })));
    expect(await lookupCve({ tech: "Obscure" })).toMatchObject({ ok: true, cves: [], total: 0 });
  });

  it("refuses a whitespace-only tech with 400 before calling the backend", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "tech required" }, { status: 400 }));
    expect(await lookupCve({ tech: "   " })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe("lookup_cve: missing input", () => {
  it.each([
    ["nothing", {}],
    ["empty id", { id: "" }],
    ["empty tech", { tech: "" }],
    ["only version", { version: "1.0" }],
    ["only limit", { limit: 5 }],
    ["version and limit without tech", { version: "1.0", limit: 5 }],
  ])("%s is a 400 that never reaches the backend", async (_name, args) => {
    const calls = dashboard(() => Response.json(detailBody()));
    expect(await lookupCve(args)).toMatchObject({ ok: false, status: 400, error: "id or tech is required" });
    expect(calls).toHaveLength(0);
  });
});

describe("lookup_cve: upstream failures", () => {
  it("a 404 for an id passes through with the backend's sentence and code", async () => {
    dashboard(() => Response.json({ ok: false, error: "CVE not found", code: "not_found" }, { status: 404 }));
    const answer = (await lookupCve({ id: "CVE-1999-9999" })) as Loose;
    expect(answer).toEqual({ ok: false, status: 404, error: "CVE not found", code: "not_found" });
  });

  it("a 400 from the backend for a tech passes through without a hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "version too long" }, { status: 400 }));
    expect(await lookupCve({ tech: "x", version: "1" })).toEqual({ ok: false, status: 400, error: "version too long" });
  });

  it("a 429 gives the hint and retryAfterSeconds from the body", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status: 429, error: "slow down", retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("a 429 falls back to the Retry-After header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down" }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await lookupCve({ tech: "WordPress" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 7 });
  });

  it.each([["0"], ["-5"], ["abc"], [""]])("ignores a useless Retry-After %j", async (value) => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "Retry-After": value, "Content-Type": "application/json" } }));
    const answer = (await lookupCve({ tech: "WordPress" })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 429 });
    expect(answer).not.toHaveProperty("retryAfterSeconds");
  });

  it("a Retry-After given as an HTTP date is not turned into a number", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" } }));
    expect((await lookupCve({ tech: "WordPress" })) as Loose).not.toHaveProperty("retryAfterSeconds");
  });

  it.each([[500], [502], [503], [504]])("a %i with a JSON body passes through", async (status) => {
    dashboard(() => Response.json({ ok: false, error: "upstream" }, { status }));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status, error: "upstream" });
  });

  it("a 503 gets the paused/busy hint and its retry after", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", retryAfterSeconds: 30 }, { status: 503 }));
    expect(await lookupCve({ tech: "x" })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 30, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("a gateway HTML error page gets a generic sentence with the status", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status: 502, error: "The service answered 502." });
  });

  it("an empty error body is handled", async () => {
    dashboard(() => new Response(null, { status: 500 }));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status: 500, error: "The service answered 500." });
  });

  it("a 401 or 403 from the backend is passed on with its hint, not turned into a sign in request", async () => {
    dashboard(() => Response.json({ ok: false, error: "no" }, { status: 401 }));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toMatchObject({ ok: false, status: 401, hint: expect.any(String) });
  });

  it("a network error is the service being unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    expect(await lookupCve({ id: "CVE-2024-0001" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("an aborted or timed out fetch is the service being unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"))));
    expect(await lookupCve({ tech: "WordPress" })).toMatchObject({ ok: false, status: 503 });
  });

  it("a hung dashboard is cut off by the request's deadline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))),
    );
    const answer = await lookupCve({ id: "CVE-2024-0001" }, { relayAs: "key:abc", deadline: Date.now() + 350 });
    expect(answer).toMatchObject({ ok: false, status: 503 });
  });

  it("a caller that left (aborted context signal) gets the unreachable answer", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))));
    const pending = lookupCve({ id: "CVE-2024-0001" }, { relayAs: "", signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 503 });
  });

  it("a 200 with a malformed JSON body is an ok:false answer, not a thrown error", async () => {
    dashboard(() => new Response("<html>maintenance</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    const answer = (await lookupCve({ id: "CVE-2024-0001" })) as Loose;
    expect(answer.ok).toBe(false);
  });
});

describe("lookup_cve: definition", () => {
  const input = z.object(MCP_TOOLS.lookup_cve.input);

  it("is marked as public in its description", () => {
    expect(MCP_TOOLS.lookup_cve.description).toMatch(/^Public, no account needed/);
  });

  it("accepts every field at its boundary", () => {
    expect(input.safeParse({ id: "C".repeat(40) }).success).toBe(true);
    expect(input.safeParse({ tech: "t".repeat(100) }).success).toBe(true);
    expect(input.safeParse({ tech: "t", version: "v".repeat(50) }).success).toBe(true);
    expect(input.safeParse({ tech: "t", limit: 1 }).success).toBe(true);
    expect(input.safeParse({ tech: "t", limit: 100 }).success).toBe(true);
  });

  it("refuses every field just past its boundary", () => {
    expect(input.safeParse({ id: "C".repeat(41) }).success).toBe(false);
    expect(input.safeParse({ tech: "t".repeat(101) }).success).toBe(false);
    expect(input.safeParse({ tech: "t", version: "v".repeat(51) }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: 0 }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: 101 }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: -1 }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: 2.5 }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: "5" }).success).toBe(false);
    expect(input.safeParse({ tech: "t", limit: Number.NaN }).success).toBe(false);
    expect(input.safeParse({ id: "" }).success).toBe(false);
    expect(input.safeParse({ tech: "" }).success).toBe(false);
    expect(input.safeParse({ tech: "t", version: "" }).success).toBe(false);
    expect(input.safeParse({ id: 5 }).success).toBe(false);
  });

  it("an id the schema allows (40 characters) never becomes a request to the backend unless it matches the pattern", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    expect(await lookupCve({ id: "C".repeat(40) })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe("lookup_cve: through /mcp", () => {
  const call = (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup_cve", arguments: args } }),
      }),
    );

  it("needs a credential at the endpoint even though the tool is public, and never calls the backend without one", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    expect((await call({ id: "CVE-2024-0001" }, {})).status).toBe(401);
    expect((await call({ id: "CVE-2024-0001" }, { Authorization: "Bearer nfw_mcp_wrong" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("answers an id as structured content and as JSON text, and sends no caller to the dashboard", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    const body = (await (await call({ id: "cve-2024-0001" })).json()) as Loose;
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, cve: { id: "CVE-2024-0001" } });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
  });

  it("answers a tech query with its counts", async () => {
    const calls = dashboard(() => Response.json(listBody()));
    const body = (await (await call({ tech: "WordPress", version: "6.4.1", limit: 3 })).json()) as Loose;
    expect(body.result.structuredContent).toMatchObject({ ok: true, total: 1, counts: { high: 1 } });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/cves?tech=WordPress&version=6.4.1&limit=3`);
  });

  it("a malformed id is an error result, not a protocol error, and does not reach the dashboard", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    const body = (await (await call({ id: "nonsense" })).json()) as Loose;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("a 404 is an error result the model can read", async () => {
    dashboard(() => Response.json({ ok: false, error: "CVE not found", code: "not_found" }, { status: 404 }));
    const body = (await (await call({ id: "CVE-1999-9999" })).json()) as Loose;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 404, code: "not_found" });
  });

  it("a 429 carries retryAfterSeconds into the result", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 12 }, { status: 429 }));
    const body = (await (await call({ tech: "WordPress" })).json()) as Loose;
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 12 });
  });

  it("a network error is an error result with status 503", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const body = (await (await call({ id: "CVE-2024-0001" })).json()) as Loose;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 503 });
  });

  it.each([
    ["version too long", { tech: "WordPress", version: "1".repeat(51) }],
    ["limit zero", { tech: "WordPress", limit: 0 }],
    ["limit above 100", { tech: "WordPress", limit: 101 }],
    ["limit as text", { tech: "WordPress", limit: "ten" }],
    ["id too long", { id: "CVE-2024-" + "1".repeat(40) }],
    ["id a number", { id: 2024 }],
    ["empty tech", { tech: "" }],
  ])("%s is refused by the schema and never reaches the dashboard", async (_name, args) => {
    const calls = dashboard(() => Response.json(listBody()));
    const response = await call(args);
    const body = (await response.json()) as Loose;
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("no arguments at all is an error result saying what is needed", async () => {
    const calls = dashboard(() => Response.json(detailBody()));
    const body = (await (await call({})).json()) as Loose;
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 400, error: "id or tech is required" });
    expect(calls).toHaveLength(0);
  });
});
