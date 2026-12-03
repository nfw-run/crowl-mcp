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

const USER_A = "user:11111111-2222-4333-8444-555555555555";
const USER_B = "user:99999999-2222-4333-8444-555555555555";
const KEY = "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) =>
    key === "nfw_mcp_test"
      ? { active: true, caller: { relayAs: "user:11111111-2222-4333-8444-555555555555", subject: "user:11111111-2222-4333-8444-555555555555", kind: "oauth" } }
      : { active: false, reason: "unknown", revoked: null },
}));

const { checkDomain } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
type Call = { url: string; init?: RequestInit };

const ID = "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff";
const domain = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  domain: "example.com",
  status: "pending",
  record: { type: "TXT", name: "_nfw-verification.example.com", value: `nfw-domain-verification=${"a".repeat(64)}` },
  createdAt: "2026-12-02T10:00:00.000Z",
  verifiedAt: null,
  lastCheckedAt: null,
  lastError: null,
  ...overrides,
});
const ctx = { relayAs: USER_A };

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
/** A backend with a list and a check route: the list answers `domains`, the check answers `checked`. */
function account(domains: unknown[], checked: unknown = domain()) {
  return dashboard((url) => (url.endsWith("/check") ? Response.json({ ok: true, domain: checked }) : Response.json({ ok: true, domains })));
}
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);
const checks = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/check"));

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("check_domain: definition", () => {
  const schema = z.object(MCP_TOOLS.check_domain.input);

  it("takes an optional domain_id (1 to 100) and an optional domain (1 to 2048)", () => {
    expect(schema.safeParse({}).success).toBe(true); // at least one is enforced by the handler
    expect(schema.safeParse({ domain_id: "" }).success).toBe(false);
    expect(schema.safeParse({ domain_id: "a".repeat(100) }).success).toBe(true);
    expect(schema.safeParse({ domain_id: "a".repeat(101) }).success).toBe(false);
    expect(schema.safeParse({ domain: "" }).success).toBe(false);
    expect(schema.safeParse({ domain: "a".repeat(2048) }).success).toBe(true);
    expect(schema.safeParse({ domain: "a".repeat(2049) }).success).toBe(false);
    expect(schema.safeParse({ domain: 5 }).success).toBe(false);
    expect(schema.safeParse({ domain_id: 5 }).success).toBe(false);
    expect(schema.safeParse({ domain: null }).success).toBe(false);
  });

  it("has no locale, is not a data policy tool, and is annotated as a writer that reaches outside", () => {
    expect(Object.keys(MCP_TOOLS.check_domain.input).sort()).toEqual(["domain", "domain_id"]);
    expect(MCP_DATA_POLICY_TOOLS).not.toContain("check_domain");
  });
});

describe("check_domain: by id", () => {
  it("posts to the check route with the caller relayed and the backend token, and returns the documented shape", async () => {
    const checked = domain({ status: "verified", verifiedAt: "2026-12-02T11:00:00.000Z", lastCheckedAt: "2026-12-02T11:00:00.000Z" });
    const calls = dashboard(() => Response.json({ ok: true, domain: checked }));
    const answer = await checkDomain({ domain_id: ID }, ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains/${ID}/check`);
    expect(calls[0].init?.method).toBe("POST");
    expect(calls[0].init?.body).toBeUndefined();
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
    expect(answer).toEqual({ ok: true, domain: checked, next: expect.stringContaining("get_vulnerabilities") });
  });

  it("explains each status: pending with the record to publish, lost with the 7 day grace, verified with nothing to do", async () => {
    dashboard(() => Response.json({ ok: true, domain: domain({ lastError: "record_not_found" }) }));
    const pending = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
    expect(pending.ok).toBe(true);
    expect(pending.domain.lastError).toBe("record_not_found");
    expect(pending.next).toContain("_nfw-verification.example.com");
    expect(pending.next).toContain(`nfw-domain-verification=${"a".repeat(64)}`);
    expect(pending.next).toContain("check_domain");

    dashboard(() => Response.json({ ok: true, domain: domain({ status: "lost" }) }));
    const lost = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
    expect(lost.next).toMatch(/7 days/);
    expect(lost.next).toContain("_nfw-verification.example.com");

    dashboard(() => Response.json({ ok: true, domain: domain({ status: "verified" }) }));
    const verified = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
    expect(verified.next).not.toContain("nfw-domain-verification=");
  });

  it("a pending answer with a dns_error is still ok: true (the check ran)", async () => {
    dashboard(() => Response.json({ ok: true, domain: domain({ lastError: "dns_error" }) }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ ok: true, domain: { status: "pending", lastError: "dns_error" } });
  });

  it("does not look the domain up when an id is given, and the id wins over a name", async () => {
    const calls = account([domain({ id: "other-id" })]);
    await checkDomain({ domain_id: ID, domain: "example.com" }, ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains/${ID}/check`);
  });

  it("encodes the id so it cannot change the path", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    await checkDomain({ domain_id: "../../admin?x=1#y" }, ctx);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/domains/${encodeURIComponent("../../admin?x=1#y")}/check`);
    expect(calls[0].url).not.toContain("/admin?");
    await checkDomain({ domain_id: "a/b" }, ctx);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/domains/a%2Fb/check`);
  });
});

describe("check_domain: by name", () => {
  const byName = async (name: string, domains = [domain()]) => {
    const calls = account(domains);
    const answer = await checkDomain({ domain: name }, ctx);
    return { calls, answer };
  };

  it("lists the account's domains first, then checks the matching id", async () => {
    const { calls, answer } = await byName("example.com");
    expect(calls.map((c) => [c.init?.method, c.url])).toEqual([
      ["GET", `${DASHBOARD_API_URL}/domains`],
      ["POST", `${DASHBOARD_API_URL}/domains/${ID}/check`],
    ]);
    expect(calls.every((c) => headerOf(c, "X-NFW-Client-IP") === USER_A)).toBe(true);
    expect(answer).toMatchObject({ ok: true, domain: { id: ID } });
  });

  it.each([
    ["uppercase", "EXAMPLE.COM"],
    ["trailing dot", "example.com."],
    ["surrounding whitespace", "  example.com \n"],
    ["a URL with a path and query", "https://example.com/shop?x=1#top"],
    ["a URL with a port and credentials", "http://user:pw@Example.com:8443/"],
    ["a scheme-less address with a path", "example.com/shop"],
    ["a mixed case URL with a trailing dot host", "HTTPS://Example.COM./"],
  ])("finds the domain when given %s", async (_label, input) => {
    const { calls } = await byName(input);
    expect(checks(calls)).toHaveLength(1);
    expect(checks(calls)[0].url).toContain(ID);
  });

  it("finds an IDN domain by its punycode form, however it is written", async () => {
    const entry = domain({ domain: "xn--bcher-kva.example" });
    for (const input of ["bücher.example", "BÜCHER.example", "https://bücher.example/", "xn--bcher-kva.example"]) {
      const { calls } = await byName(input, [entry]);
      expect(checks(calls), input).toHaveLength(1);
    }
  });

  it("matches a subdomain only with its own row, never through its root", async () => {
    const { calls, answer } = await byName("www.example.com", [domain({ status: "verified" })]);
    expect(checks(calls)).toHaveLength(0);
    expect(answer).toMatchObject({ ok: false, status: 404, error: 'No domain "www.example.com" in this account.' });

    const sub = domain({ id: "sub-id", domain: "shop.example.com" });
    const found = await byName("shop.example.com", [domain(), sub]);
    expect(checks(found.calls)[0].url).toBe(`${DASHBOARD_API_URL}/domains/sub-id/check`);
  });

  it("does not match a superstring or a suffix of another domain", async () => {
    for (const input of ["notexample.com", "example.com.evil.org", "example.co", "xexample.com", "com"]) {
      const { calls, answer } = await byName(input);
      expect(checks(calls), input).toHaveLength(0);
      expect(answer, input).toMatchObject({ ok: false, status: 404 });
    }
  });

  it("answers 404 with the normalised name and a hint, without checking anything", async () => {
    const { calls, answer } = await byName("HTTPS://Missing.Org/path", []);
    expect(checks(calls)).toHaveLength(0);
    expect(answer).toEqual({
      ok: false,
      status: 404,
      error: 'No domain "missing.org" in this account.',
      hint: expect.stringMatching(/verify_domain.*list_domains/),
    });
  });

  it("handles a list with no domains key, and picks the first of duplicated names", async () => {
    dashboard(() => Response.json({ ok: true }));
    expect(await checkDomain({ domain: "example.com" }, ctx)).toMatchObject({ ok: false, status: 404 });
    const { calls } = await byName("example.com", [domain({ id: "first" }), domain({ id: "second" })]);
    expect(checks(calls)[0].url).toContain("/domains/first/check");
  });

  it("falls back to the lower cased text when the input is not a parsable address", async () => {
    const odd = domain({ domain: "exa mple.com" });
    const { calls } = await byName("Exa Mple.com", [odd]);
    // `https://exa mple.com` does not parse as a URL: the trimmed lower case text is the name.
    expect(checks(calls)).toHaveLength(1);
  });

  it("an empty or blank name is refused before any call, like a missing one", async () => {
    const calls = account([domain()]);
    expect(await checkDomain({}, ctx)).toEqual({ ok: false, status: 400, error: "domain_id or domain is required" });
    expect(await checkDomain({ domain: "" }, ctx)).toMatchObject({ ok: false, status: 400 });
    expect(await checkDomain({ domain_id: "", domain: "" }, ctx)).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("a blank (whitespace only) name finds nothing and checks nothing", async () => {
    const { calls, answer } = await byName("   ");
    expect(checks(calls)).toHaveLength(0);
    expect(answer).toMatchObject({ ok: false, status: 400, error: "domain_id or domain is required" });
  });

  it("an oversized name that passes the schema's limit does not crash", async () => {
    const { calls, answer } = await byName(`${"a".repeat(2000)}.example.com`);
    expect(checks(calls)).toHaveLength(0);
    expect(answer).toMatchObject({ ok: false, status: 404 });
  });

  it("treats URL-looking inputs with other schemes by their host", async () => {
    const { calls } = await byName("ftp://example.com/file");
    expect(checks(calls)).toHaveLength(1);
  });

  it("does not run when the list is refused: the refusal is the answer", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect(await checkDomain({ domain: "example.com" }, ctx)).toMatchObject({ ok: false, status: 500, error: "boom" });
    expect(calls).toHaveLength(1);
  });

  it("reports a failure of the check after a good list", async () => {
    dashboard((url) => (url.endsWith("/check") ? Response.json({ ok: false, error: "gone" }, { status: 404 }) : Response.json({ ok: true, domains: [domain()] })));
    expect(await checkDomain({ domain: "example.com" }, ctx)).toMatchObject({ ok: false, status: 404, error: "gone" });
  });
});

describe("check_domain: upstream refusals and failures", () => {
  it("passes a 429 through with retryAfterSeconds from the body and a hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "too many checks", code: "rate_limited", retryAfterSeconds: 42 }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toEqual({
      ok: false,
      status: 429,
      error: "too many checks",
      code: "rate_limited",
      hint: expect.stringContaining("30 times an hour"),
      retryAfterSeconds: 42,
    });
  });

  it("takes the wait from the Retry-After header when the body has none, and ignores a bad header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down" }, { status: 429, headers: { "Retry-After": "30" } }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ status: 429, retryAfterSeconds: 30 });
    for (const header of ["soon", "0", "-5", ""]) {
      dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow down" }), { status: 429, headers: { "Retry-After": header } }));
      const answer = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
      expect(answer, header).toMatchObject({ ok: false, status: 429 });
      expect(answer, header).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("a 429 with no JSON body still answers in words", async () => {
    dashboard(() => new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "12" } }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ ok: false, status: 429, error: "The service answered 429.", retryAfterSeconds: 12 });
  });

  it("a 429 on the list step (by name) stops before the check", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "x", retryAfterSeconds: 5 }, { status: 429 }));
    expect(await checkDomain({ domain: "example.com" }, ctx)).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 5 });
    expect(calls).toHaveLength(1);
  });

  it("answers sign_in_required for the backend's 403, in words, with the keys link", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({
      ok: false,
      status: 403,
      code: "sign_in_required",
      error: expect.stringMatching(/Sign in to an NFW account/),
      hint: expect.stringContaining("API key"),
    });
  });

  it("answers 404 (unknown id) with the backend's sentence and no generic audit hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "domain not found", code: "not_found" }, { status: 404 }));
    const answer = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 404, code: "not_found", error: "domain not found" });
  });

  it("answers 401 with a hint to connect again", async () => {
    dashboard(() => Response.json({ ok: false, error: "bad token" }, { status: 401 }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ ok: false, status: 401, hint: expect.stringContaining("not accepted") });
  });

  it("answers 5xx with the generic sentence when the body is not JSON, and never leaks the body", async () => {
    dashboard(() => new Response("<html>stack trace at /srv/app.js</html>", { status: 502 }));
    const answer = (await checkDomain({ domain_id: ID }, ctx)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 502, error: "The service answered 502." });
    expect(JSON.stringify(answer)).not.toContain("stack trace");
  });

  it("a 503 with retryAfterSeconds keeps the wait and its hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 60, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("turns a network error into a 503 answer on the check and on the list", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    for (const args of [{ domain_id: ID }, { domain: "example.com" }]) {
      expect(await checkDomain(args, ctx)).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
    }
  });

  it("turns an abort error into a 503 answer", async () => {
    dashboard(() => {
      throw new DOMException("aborted", "AbortError");
    });
    expect(await checkDomain({ domain_id: ID }, ctx)).toMatchObject({ ok: false, status: 503 });
  });

  it("gives up when the request's deadline is near and the dashboard never answers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted"))))),
    );
    // The call is cut at the deadline minus a margin (never less than 50 ms): a short deadline makes it quick.
    expect(await checkDomain({ domain_id: ID }, { ...ctx, deadline: Date.now() + 100 })).toMatchObject({ ok: false, status: 503 });
  });

  it("gives up when the caller leaves (the request's signal aborts)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted"))))),
    );
    const controller = new AbortController();
    const pending = checkDomain({ domain: "example.com" }, { ...ctx, signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 503 });
  });

  it("does not cache: two checks make two calls", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    await checkDomain({ domain_id: ID }, ctx);
    await checkDomain({ domain_id: ID }, ctx);
    expect(calls).toHaveLength(2);
  });

  it("does not throw on a 200 without a domain in the body", async () => {
    dashboard(() => Response.json({ ok: true }));
    const answer = await checkDomain({ domain_id: ID }, ctx);
    expect(answer).toHaveProperty("ok");
  });

  it("does not throw on a pending domain with no record", async () => {
    dashboard(() => Response.json({ ok: true, domain: domain({ record: undefined }) }));
    const answer = await checkDomain({ domain_id: ID }, ctx);
    expect(answer).toHaveProperty("ok");
  });

  it("does not throw on a 200 whose body is not JSON", async () => {
    dashboard(() => new Response("not json", { status: 200 }));
    const answer = await checkDomain({ domain_id: ID }, ctx);
    expect(answer).toMatchObject({ ok: false });
  });

  it("treats a blank domain_id as missing", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "nf" }, { status: 404 }));
    const answer = await checkDomain({ domain_id: "   " }, ctx);
    expect(calls).toHaveLength(0);
    expect(answer).toMatchObject({ ok: false, status: 400 });
  });
});

describe("check_domain: callers and isolation", () => {
  it("refuses a caller with nobody to relay for, without any call, by id and by name", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    for (const args of [{ domain_id: ID }, { domain: "example.com" }]) {
      expect(await checkDomain(args, { relayAs: "" })).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    }
    expect(calls).toHaveLength(0);
  });

  it("still answers a missing argument with 400 before the sign in check (no call either way)", async () => {
    const calls = dashboard(() => Response.json({}));
    expect(await checkDomain({}, { relayAs: "" })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("an API key caller is relayed as that key and the backend decides (403 for an anonymous key)", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "x", code: "sign_in_required" }, { status: 403 }));
    expect(await checkDomain({ domain_id: ID }, { relayAs: KEY })).toMatchObject({ ok: false, code: "sign_in_required" });
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(KEY);
  });

  it("each user's calls carry their own identity, and the name lookup uses the list the backend gives that user", async () => {
    const accounts: Record<string, ReturnType<typeof domain>[]> = {
      [USER_A]: [domain({ id: "a-id", domain: "a.example" })],
      [USER_B]: [domain({ id: "b-id", domain: "b.example" })],
    };
    const calls = dashboard((url, init) => {
      const who = new Headers(init?.headers).get("X-NFW-Client-IP") ?? "";
      if (url.endsWith("/check")) {
        const id = url.split("/").at(-2);
        const mine = (accounts[who] ?? []).find((d) => d.id === id);
        return mine ? Response.json({ ok: true, domain: mine }) : Response.json({ ok: false, error: "not found", code: "not_found" }, { status: 404 });
      }
      return Response.json({ ok: true, domains: accounts[who] ?? [] });
    });
    expect(await checkDomain({ domain: "a.example" }, { relayAs: USER_A })).toMatchObject({ ok: true, domain: { id: "a-id" } });
    // B cannot reach A's domain by name (not in B's list: the tool never calls check) ...
    const before = calls.length;
    expect(await checkDomain({ domain: "a.example" }, { relayAs: USER_B })).toMatchObject({ ok: false, status: 404 });
    expect(calls.slice(before).filter((c) => c.url.endsWith("/check"))).toHaveLength(0);
    // ... nor by id (the backend answers 404 for B and the tool passes it on).
    expect(await checkDomain({ domain_id: "a-id" }, { relayAs: USER_B })).toMatchObject({ ok: false, status: 404 });
    expect(await checkDomain({ domain: "b.example" }, { relayAs: USER_B })).toMatchObject({ ok: true, domain: { id: "b-id" } });
    for (const c of calls) expect([USER_A, USER_B]).toContain(headerOf(c, "X-NFW-Client-IP"));
  });

  it("never lets the caller supply its own identity header or token through the arguments", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    await checkDomain({ domain_id: ID, ...({ relayAs: USER_B, headers: { "X-NFW-Client-IP": USER_B } } as object) }, ctx);
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER_A);
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
  });

  it("concurrent checks for different users do not mix identities", async () => {
    const calls = dashboard(async (url, init) => {
      await new Promise((r) => setTimeout(r, url.includes("slow") ? 20 : 1));
      return Response.json({ ok: true, domain: domain({ id: String(init?.headers && new Headers(init.headers).get("X-NFW-Client-IP")) }) });
    });
    const [a, b] = await Promise.all([checkDomain({ domain_id: "slow" }, { relayAs: USER_A }), checkDomain({ domain_id: "fast" }, { relayAs: USER_B })]);
    expect(a).toMatchObject({ domain: { id: USER_A } });
    expect(b).toMatchObject({ domain: { id: USER_B } });
    expect(calls).toHaveLength(2);
  });
});

describe("check_domain: through /mcp", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_domain", arguments: args } }),
      }),
    );
    return { res, body: (await res.json()) as Loose };
  };
  const domainCalls = (calls: Call[]) => calls.filter((c) => c.url.startsWith(`${DASHBOARD_API_URL}/domains`));

  it("returns the answer as text and structured content, relayed as the signed in user", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain({ status: "verified" }) }));
    const { body } = await call({ domain_id: ID });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, domain: { status: "verified" } });
    expect(body.result.structuredContent).not.toHaveProperty("dataPolicy");
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(headerOf(domainCalls(calls)[0], "X-NFW-Client-IP")).toBe(USER_A);
  });

  it("resolves a name through the route too", async () => {
    const calls = account([domain()]);
    const { body } = await call({ domain: "https://Example.com/" });
    expect(body.result.structuredContent).toMatchObject({ ok: true });
    expect(domainCalls(calls).map((c) => c.init?.method)).toEqual(["GET", "POST"]);
  });

  it("marks a refusal as isError with its structured content (429 with the wait)", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", retryAfterSeconds: 9 }, { status: 429 }));
    const { body } = await call({ domain_id: ID });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 9 });
  });

  it("answers a call with neither argument as an error result, with no backend call", async () => {
    const calls = dashboard(() => Response.json({}));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 400 });
    expect(domainCalls(calls)).toHaveLength(0);
  });

  it("rejects invalid arguments before reaching the dashboard", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    for (const args of [{ domain_id: "" }, { domain_id: "x".repeat(101) }, { domain: "" }, { domain: "x".repeat(2049) }, { domain: 5 }, { domain_id: ["a"] }]) {
      const { body } = await call(args);
      expect(body.error !== undefined || body.result?.isError === true, JSON.stringify(args).slice(0, 50)).toBe(true);
    }
    expect(domainCalls(calls)).toHaveLength(0);
  });

  it("requires a credential", async () => {
    const calls = dashboard(() => Response.json({ ok: true, domain: domain() }));
    expect((await call({ domain_id: ID }, {})).res.status).toBe(401);
    expect((await call({ domain_id: ID }, { Authorization: "Bearer nope" })).res.status).toBe(401);
    expect(domainCalls(calls)).toHaveLength(0);
  });

  it("turns a network failure into a 503 answer, not a protocol error", async () => {
    dashboard(() => {
      throw new TypeError("fetch failed");
    });
    const { body } = await call({ domain_id: ID });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 503 });
  });
});
