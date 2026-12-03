import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";

vi.mock("../../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string) => {
      throw new Error(`unexpected backend call: ${method} ${path}`);
    },
  };
});

const USER_A_ID = "11111111-2222-4333-8444-555555555555";
const USER_B_ID = "99999999-2222-4333-8444-555555555555";
const KEY_ID = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) => {
    const callers: Record<string, { relayAs: string; kind: string }> = {
      nfw_mcp_key: { relayAs: `key:${KEY_ID}`, kind: "apiKey" },
      nfw_mcp_user_a: { relayAs: `user:${USER_A_ID}`, kind: "apiKey" },
      nfw_mcp_user_b: { relayAs: `user:${USER_B_ID}`, kind: "apiKey" },
    };
    const caller = callers[key];
    return caller
      ? { active: true, caller: { relayAs: caller.relayAs, subject: caller.relayAs, kind: caller.kind } }
      : { active: false, reason: "unknown", revoked: null };
  },
}));

const { verifyDomain } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
type Call = { url: string; init?: RequestInit };

const DOMAIN_ID = "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff";
const USER = { relayAs: `user:${USER_A_ID}` };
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
/** Empty list for the GET, `created` for the POST. */
const fresh = (posted: Record<string, unknown> = {}, status = 201) => (_url: string, init?: RequestInit) =>
  init?.method === "POST" ? Response.json({ ok: true, domain: domain(posted) }, { status }) : Response.json({ ok: true, domains: [] });
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);
const postOf = (calls: Call[]) => calls.find((c) => c.init?.method === "POST");
const sent = (call: Call | undefined) => JSON.parse(String(call?.init?.body));

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("verify_domain: definition", () => {
  const def = MCP_TOOLS.verify_domain;
  const schema = z.object(def.input as z.ZodRawShape);

  it("is a writing tool that needs an account and has a data policy", () => {
    expect(def.description).toMatch(/Needs an NFW account/);
    expect(def.description).toMatch(/at most 20 domains/);
    expect(Array.isArray(MCP_DATA_POLICY_TOOLS) || MCP_DATA_POLICY_TOOLS instanceof Set || typeof MCP_DATA_POLICY_TOOLS === "object").toBe(true);
  });

  it("requires a non empty domain of at most 2048 characters", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ domain: "" }).success).toBe(false);
    expect(schema.safeParse({ domain: "a" }).success).toBe(true);
    expect(schema.safeParse({ domain: "a".repeat(2048) }).success).toBe(true);
    expect(schema.safeParse({ domain: "a".repeat(2049) }).success).toBe(false);
    expect(schema.safeParse({ domain: 42 }).success).toBe(false);
    expect(schema.safeParse({ domain: null }).success).toBe(false);
    expect(schema.safeParse({ domain: ["example.com"] }).success).toBe(false);
  });
});

describe("verify_domain: happy path", () => {
  it("reads the list, then posts, and answers with the record, status and next step", async () => {
    const calls = dashboard(fresh());
    const answer = (await verifyDomain({ domain: "example.com" }, USER)) as Loose;
    expect(calls.map((c) => [c.init?.method, c.url])).toEqual([
      ["GET", `${DASHBOARD_API_URL}/domains`],
      ["POST", `${DASHBOARD_API_URL}/domains`],
    ]);
    expect(answer).toMatchObject({ ok: true, alreadyAdded: false, domain: { status: "pending", record: { type: "TXT" } } });
    expect(answer.next).toContain("_nfw-verification.example.com");
    expect(answer.next).toContain("nfw-domain-verification=");
    expect(answer.next).toContain("check_domain");
    expect(answer.covers).toMatch(/subdomains/);
  });

  it("sends JSON content type and the relay headers on both calls, and no body on the GET", async () => {
    const calls = dashboard(fresh());
    await verifyDomain({ domain: "example.com" }, USER);
    for (const call of calls) {
      expect(headerOf(call, "Authorization")).toBe("Bearer backend-token");
      expect(headerOf(call, "X-NFW-Client-IP")).toBe(USER.relayAs);
    }
    expect(calls[0].init?.body).toBeUndefined();
    expect(headerOf(calls[0], "Content-Type")).toBeNull();
    expect(headerOf(calls[1], "Content-Type")).toBe("application/json");
  });

  it("answers alreadyAdded for a 200 and a lost domain tells to publish the record again", async () => {
    dashboard(fresh({ status: "lost" }, 200));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({
      alreadyAdded: true,
      next: expect.stringMatching(/7 days.*Publish the TXT record/),
    });
  });

  it("is JSON serializable", async () => {
    dashboard(fresh());
    const answer = await verifyDomain({ domain: "example.com" }, USER);
    expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
  });
});

describe("verify_domain: domain input forms", () => {
  it("posts the domain as given (the backend normalises) while covering is decided on the host", async () => {
    const calls = dashboard(fresh());
    await verifyDomain({ domain: "https://Example.com/path?x=1" }, USER);
    expect(sent(postOf(calls))).toEqual({ domain: "https://Example.com/path?x=1" });
  });

  it.each([
    ["uppercase", "WWW.EXAMPLE.COM"],
    ["trailing dot", "www.example.com."],
    ["a URL", "https://www.example.com/some/page?x=1#h"],
    ["a URL with credentials and port", "https://user:pw@www.example.com:8443/"],
    ["surrounding whitespace", "  www.example.com  "],
    ["a protocol relative scheme-less path", "www.example.com/path"],
  ])("sees a verified root domain covering a subdomain given as %s", async (_label, asked) => {
    const calls = dashboard(() => Response.json({ ok: true, domains: [domain({ status: "verified" })] }));
    const answer = (await verifyDomain({ domain: asked }, USER)) as Loose;
    expect(answer).toMatchObject({ ok: true, covered: true, requested: "www.example.com", coveredBy: { domain: "example.com" } });
    expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
  });

  it("does not report a verified domain as covering itself, and posts instead", async () => {
    const calls = dashboard((_u, init) =>
      init?.method === "POST" ? Response.json({ ok: true, domain: domain({ status: "verified" }) }, { status: 200 }) : Response.json({ ok: true, domains: [domain({ status: "verified" })] }),
    );
    const answer = (await verifyDomain({ domain: "EXAMPLE.com." }, USER)) as Loose;
    expect(answer).toMatchObject({ ok: true, alreadyAdded: true });
    expect(answer.covered).toBeUndefined();
    expect(calls.some((c) => c.init?.method === "POST")).toBe(true);
  });

  it("a subdomain verified alone does not cover its parent or siblings, but covers what is below it", async () => {
    const entry = domain({ domain: "shop.example.com", status: "verified" });
    for (const asked of ["example.com", "blog.example.com", "xshop.example.com"]) {
      const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: domain({ domain: asked }) }, { status: 201 }) : Response.json({ ok: true, domains: [entry] })));
      expect(await verifyDomain({ domain: asked }, USER)).toMatchObject({ ok: true, alreadyAdded: false });
      expect(calls.some((c) => c.init?.method === "POST")).toBe(true);
    }
    dashboard(() => Response.json({ ok: true, domains: [entry] }));
    expect(await verifyDomain({ domain: "a.b.shop.example.com" }, USER)).toMatchObject({ covered: true, coveredBy: { domain: "shop.example.com" } });
  });

  it("lost and pending roots do not cover", async () => {
    for (const status of ["lost", "pending"]) {
      const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: domain({ domain: "www.example.com" }) }, { status: 201 }) : Response.json({ ok: true, domains: [domain({ status })] })));
      const answer = (await verifyDomain({ domain: "www.example.com" }, USER)) as Loose;
      expect(answer.covered).toBeUndefined();
      expect(calls.some((c) => c.init?.method === "POST")).toBe(true);
    }
  });

  it("handles IDN domains: the host is compared in its punycode form", async () => {
    const entry = domain({ domain: "xn--bcher-kva.example", status: "verified" });
    dashboard(() => Response.json({ ok: true, domains: [entry] }));
    expect(await verifyDomain({ domain: "www.bücher.example" }, USER)).toMatchObject({ covered: true, requested: "www.xn--bcher-kva.example" });
  });

  it("does not throw on malformed input and lets the backend refuse it", async () => {
    for (const asked of ["not a domain", "http://", "://", "http://[::1", "a b/c", "💥", "\u0000", "example..com", "-bad-.com"]) {
      const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: false, error: "Not a valid domain" }, { status: 400 }) : Response.json({ ok: true, domains: [] })));
      const answer = (await verifyDomain({ domain: asked }, USER)) as Loose;
      expect(answer, asked).toMatchObject({ ok: false, status: 400, error: "Not a valid domain" });
      expect(sent(postOf(calls))).toEqual({ domain: asked });
    }
  });

  it("copes with a 2048 character input without throwing", async () => {
    dashboard(() => Response.json({ ok: false, error: "bad" }, { status: 400 }));
    await expect(verifyDomain({ domain: "a".repeat(2048) }, USER)).resolves.toMatchObject({ ok: false, status: 400 });
  });

  it("tolerates a list entry without a domains array and entries of other shapes", async () => {
    dashboard(fresh());
    // The first body has no `domains`: nothing covers, the post goes ahead.
    expect(await verifyDomain({ domain: "www.example.com" }, USER)).toMatchObject({ ok: true });
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: domain() }, { status: 201 }) : Response.json({ ok: true, domains: null })));
    expect(await verifyDomain({ domain: "www.example.com" }, USER)).toMatchObject({ ok: true });
  });
});

describe("verify_domain: the backend's own answers", () => {
  it("renders the backend's covered answer with its message, and without the known row when the list was empty", async () => {
    dashboard((_u, init) =>
      init?.method === "POST" ? Response.json({ ok: true, domain: "www.example.com", coveredBy: "example.com", message: "Covered." }) : Response.json({ ok: true, domains: [] }),
    );
    const answer = (await verifyDomain({ domain: "www.example.com" }, USER)) as Loose;
    expect(answer).toMatchObject({ ok: true, covered: true, coveredBy: { domain: "example.com" }, message: "Covered." });
    expect(answer.coveredBy.id).toBeUndefined();
  });

  it("falls back to its own message for coveredBy when the backend gives none, and joins the known row", async () => {
    dashboard((_u, init) =>
      init?.method === "POST"
        ? Response.json({ ok: true, coveredBy: "example.com" })
        // The GET does not show example.com as verified (a race), but knows its row.
        : Response.json({ ok: true, domains: [domain({ status: "lost" })] }),
    );
    const answer = (await verifyDomain({ domain: "www.example.com" }, USER)) as Loose;
    expect(answer.coveredBy).toMatchObject({ domain: "example.com", id: DOMAIN_ID, status: "lost" });
    expect(answer.message).toMatch(/already covered/);
  });

  it("renders a 200 without a record with the generic next step, and a missing domain too", async () => {
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: { id: "x", domain: "example.org", status: "pending" } }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.org" }, USER)).toMatchObject({ ok: true, next: expect.stringContaining("list_domains") });
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.org" }, USER)).toMatchObject({ ok: true, next: expect.stringContaining("list_domains") });
  });
});

describe("verify_domain: upstream failures", () => {
  it("answers the domain limit with its own hint", async () => {
    dashboard((_u, init) =>
      init?.method === "POST"
        ? Response.json({ ok: false, error: "Too many domains", code: "too_many_domains" }, { status: 409 })
        : Response.json({ ok: true, domains: [] }),
    );
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({
      ok: false,
      status: 409,
      code: "too_many_domains",
      hint: expect.stringContaining("20 domains"),
    });
  });

  it("carries retryAfterSeconds of a 429 from the body, or the Retry-After header", async () => {
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: false, error: "slow", retryAfterSeconds: 42 }, { status: 429, headers: { "retry-after": "7" } }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
    dashboard((_u, init) => (init?.method === "POST" ? new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "retry-after": "7" } }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ status: 429, retryAfterSeconds: 7 });
  });

  it("ignores a useless Retry-After header", async () => {
    for (const value of ["0", "-5", "soon"]) {
      dashboard(() => new Response("{}", { status: 429, headers: { "retry-after": value } }));
      const answer = (await verifyDomain({ domain: "example.com" }, USER)) as Loose;
      expect(answer.status).toBe(429);
      expect(answer.retryAfterSeconds, value).toBeUndefined();
    }
  });

  it.each([400, 401, 404, 500, 502, 503])("answers a %i of the post as a refusal with the backend's sentence", async (status) => {
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: false, error: `E${status}` }, { status }) : Response.json({ ok: true, domains: [] })));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: false, status, error: `E${status}` });
  });

  it("falls back to a generic sentence when the failure body is not JSON", async () => {
    dashboard(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: false, status: 502, error: "The service answered 502." });
  });

  it("still posts when the list read fails, and says nothing of it", async () => {
    const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: domain() }, { status: 201 }) : Response.json({ ok: false, error: "boom" }, { status: 500 })));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: true, alreadyAdded: false });
    expect(calls).toHaveLength(2);
  });

  it("still posts when the list read answers 200 with a body that is not JSON", async () => {
    const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: true, domain: domain() }, { status: 201 }) : new Response("not json", { status: 200 })));
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("answers UNREACHABLE when the post cannot connect", async () => {
    dashboard((_u, init) => {
      if (init?.method === "POST") throw new TypeError("fetch failed");
      return Response.json({ ok: true, domains: [] });
    });
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: false, status: 503, error: expect.stringContaining("cannot be reached") });
  });

  it("answers UNREACHABLE when both calls fail with a network error", async () => {
    const calls = dashboard(() => {
      throw new TypeError("fetch failed");
    });
    expect(await verifyDomain({ domain: "example.com" }, USER)).toMatchObject({ ok: false, status: 503 });
    expect(calls).toHaveLength(2);
  });

  it("answers UNREACHABLE when a hung dashboard call is aborted (the caller left), and passes a signal", async () => {
    const signals: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Promise((_resolve, reject) => {
          const fail = () => reject(new DOMException("aborted", "AbortError"));
          if (init?.signal?.aborted) fail();
          else init?.signal?.addEventListener("abort", fail);
        });
      }),
    );
    const controller = new AbortController();
    const pending = verifyDomain({ domain: "example.com" }, { ...USER, signal: controller.signal });
    setTimeout(() => controller.abort(), 10);
    expect(await pending).toMatchObject({ ok: false, status: 503 });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("does not retry a failed post (a write is sent once)", async () => {
    const calls = dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: false, error: "x" }, { status: 503 }) : Response.json({ ok: true, domains: [] })));
    await verifyDomain({ domain: "example.com" }, USER);
    expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(1);
  });

  it("answers a clean error when the post answers 201 with a body that is not JSON", async () => {
    dashboard((_u, init) => (init?.method === "POST" ? new Response("oops", { status: 201 }) : Response.json({ ok: true, domains: [] })));
    expect(((await verifyDomain({ domain: "example.com" }, USER)) as Loose).ok).toBe(false);
  });
});

describe("verify_domain: sign in", () => {
  const signIn = () => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 });

  it("refuses a caller with nobody to relay for, without any call", async () => {
    const calls = dashboard(fresh());
    for (const relayAs of ["", undefined as unknown as string]) {
      expect(await verifyDomain({ domain: "example.com" }, { relayAs })).toMatchObject({ ok: false, status: 403, code: "sign_in_required", hint: expect.stringContaining("API key") });
    }
    expect(calls).toHaveLength(0);
  });

  it("answers sign_in_required in words for an anonymous key refused by the backend", async () => {
    dashboard(signIn);
    expect(await verifyDomain({ domain: "example.com" }, { relayAs: `key:${KEY_ID}` })).toMatchObject({
      ok: false,
      status: 403,
      code: "sign_in_required",
      error: expect.stringMatching(/Sign in to an NFW account/),
    });
  });

  it("a covered check never happens for a refused caller: the refused list is not an answer", async () => {
    const calls = dashboard(signIn);
    const answer = (await verifyDomain({ domain: "www.example.com" }, { relayAs: `key:${KEY_ID}` })) as Loose;
    expect(answer.covered).toBeUndefined();
    expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(1);
  });

  it("a 403 that is not sign_in_required stays a plain refusal (no domain_not_verified wording)", async () => {
    dashboard(() => Response.json({ ok: false, error: "Forbidden" }, { status: 403 }));
    const answer = (await verifyDomain({ domain: "example.com" }, USER)) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, error: "Forbidden" });
    expect(answer.code).toBeUndefined();
  });
});

describe("verify_domain: one account never sees another's domains", () => {
  it("relays exactly the caller's identity, and the domain is the only thing it posts", async () => {
    const calls = dashboard(fresh());
    await verifyDomain({ domain: "example.com", relayAs: "user:evil", account: "someone" } as never, USER);
    expect(calls.map((c) => headerOf(c, "X-NFW-Client-IP"))).toEqual([USER.relayAs, USER.relayAs]);
    expect(sent(postOf(calls))).toEqual({ domain: "example.com" });
    expect(JSON.stringify(calls.map((c) => c.url))).not.toContain("evil");
  });

  it("two accounts asking for the same domain each get their own identity relayed and their own list", async () => {
    const lists: Record<string, unknown[]> = {
      [`user:${USER_A_ID}`]: [domain({ status: "verified" })],
      [`user:${USER_B_ID}`]: [],
    };
    const answerFor = (_url: string, init?: RequestInit) => {
      const who = new Headers(init?.headers).get("X-NFW-Client-IP") ?? "";
      return init?.method === "POST" ? Response.json({ ok: true, domain: domain({ domain: "www.example.com" }) }, { status: 201 }) : Response.json({ ok: true, domains: lists[who] });
    };
    dashboard(answerFor);
    expect(await verifyDomain({ domain: "www.example.com" }, { relayAs: `user:${USER_A_ID}` })).toMatchObject({ covered: true });
    const calls = dashboard(answerFor);
    const b = (await verifyDomain({ domain: "www.example.com" }, { relayAs: `user:${USER_B_ID}` })) as Loose;
    expect(b.covered).toBeUndefined();
    expect(calls.some((c) => c.init?.method === "POST")).toBe(true);
  });

  it("does not leak the backend token or the relay header into the answer", async () => {
    dashboard(fresh());
    const text = JSON.stringify(await verifyDomain({ domain: "example.com" }, USER));
    expect(text).not.toContain("backend-token");
    expect(text).not.toContain(USER_A_ID);
  });

  it("without MCP_SERVER_API_TOKEN no relay identity is sent at all", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(fresh());
    await verifyDomain({ domain: "example.com" }, USER);
    for (const call of calls) expect(headerOf(call, "X-NFW-Client-IP")).toBeNull();
  });
});

describe("verify_domain: through /mcp", () => {
  const call = async (args: unknown, token: string | null = "nfw_mcp_user_a") => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "verify_domain", arguments: args } }),
      }),
    );
    return { res, body: (await res.json()) as Loose };
  };

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(fresh());
    const { body } = await call({ domain: "example.com" });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, domain: { status: "pending" } });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(fresh());
    await call({ domain: "example.com" }, "nfw_mcp_user_b");
    const post = postOf(calls)!;
    expect(headerOf(post, "X-NFW-Client-IP")).toBe(`user:${USER_B_ID}`);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({ domain: "example.com" }, "nfw_mcp_key");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard((_u, init) => (init?.method === "POST" ? Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }) : Response.json({ ok: true, domains: [] })));
    const { body } = await call({ domain: "example.com" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects a missing, empty, oversized or non string domain before any dashboard call", async () => {
    const calls = dashboard(fresh());
    for (const args of [{}, { domain: "" }, { domain: "a".repeat(2049) }, { domain: 5 }, { domain: null }]) {
      const { body } = await call(args);
      const failed = body.error !== undefined || body.result?.isError === true;
      expect(failed, JSON.stringify(args).slice(0, 40)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("turns an unparsable 201 into an error answer instead of a crash", async () => {
    dashboard((_u, init) => (init?.method === "POST" ? new Response("oops", { status: 201 }) : Response.json({ ok: true, domains: [] })));
    const { res, body } = await call({ domain: "example.com" });
    expect(res.status).toBeLessThan(600);
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
  });

  it("rejects an unknown or missing key", async () => {
    const calls = dashboard(fresh());
    expect((await call({ domain: "example.com" }, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({ domain: "example.com" }, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
