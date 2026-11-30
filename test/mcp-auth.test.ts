import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ported from tests/mcp-auth.test.ts of the website, adapted: the imports, the
 * route called as `mcpHandler`, the slim fake backend (`test/helpers/fakeBackend.ts`)
 * and API keys seeded in it (this server makes none).
 *
 * How `/mcp` checks who is calling (`src/mcp/auth.ts`, `src/mcp/route.ts`):
 * every bearer, an OAuth access token or an API key, goes through the backend's
 * introspection (the backend's contract for `POST /website/v1/mcp-auth/introspect`), here an in memory
 * stand in. Pinned: the exact 401 challenges,
 * what a revocation by the user and by the admin says, that a backend that
 * cannot answer is a 503 and never a 401 (with `Retry-After: 5`), the 60 second cache,
 * the 5 second memory of a refusal, one question for concurrent calls with the same bearer, that an access token never travels in the query
 * string, and that `relayAs` reaches the audit service verbatim.
 */

vi.mock("../src/core/backend.js", async (importOriginal) => (await import("./helpers/fakeBackend.js")).mockBackendModule(await importOriginal()));
const { fake } = await import("./helpers/fakeBackend.js");

vi.mock("posthog-node", async (original) => (await import("./helpers/posthog.js")).fakePostHog(() => {}, await original()));

const { mcpHandler: POST } = await import("../src/mcp/route.js");
const { clearCredentialCache, introspect, presentedCredential } = await import("../src/mcp/auth.js");

const METADATA = "https://mcp.crowl.ai/.well-known/oauth-protected-resource";
const USER = "5b3c0f0e-0000-4000-8000-000000000002";
const KEY = "0b1c2d3e-0000-4000-8000-000000000001";
const TOKEN = "nfw_at_testtoken0123456789";

const rpc = (init: { headers?: Record<string, string>; query?: string } = {}) =>
  new Request(`https://mcp.crowl.ai/${init.query ?? ""}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...init.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_audit", arguments: { url: "example.com" } } }),
  });

/** Stubs the audit service, recording the calls. */
function dashboard() {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({ ok: true, created: true, requestId: "req-1", website: "https://example.com", status: "queued", pollAfterMs: 5000 });
    }),
  );
  return calls;
}
const audits = <T extends { url: string }>(calls: T[]) => calls.filter((call) => call.url.endsWith("/public-scans"));
const sentAs = (call: { init?: RequestInit }) => new Headers(call.init?.headers).get("X-NFW-Client-IP");
const introspections = () => fake.calls.filter((c) => c.path === "/website/v1/mcp-auth/introspect");

beforeEach(() => {
  fake.reset();
  clearCredentialCache();
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
  fake.oauthTokens.push({ token: TOKEN, userId: USER, clientName: "Claude" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("what a request presents", () => {
  const at = (headers: Record<string, string>, query = "") => presentedCredential(new Request(`https://mcp.crowl.ai/${query}`, { headers }));

  it("reads X-API-Key, else the Authorization bearer, else ?key=", () => {
    expect(at({ "x-api-key": " nfw_mcp_hdr " })).toEqual({ value: "nfw_mcp_hdr", source: "x-api-key" });
    expect(at({ "x-api-key": "nfw_mcp_hdr", authorization: "Bearer nfw_at_abc" })).toEqual({ value: "nfw_mcp_hdr", source: "x-api-key" });
    expect(at({ authorization: "bearer   nfw_at_abc  " })).toEqual({ value: "nfw_at_abc", source: "authorization" });
    expect(at({}, "?key=nfw_mcp_xyz")).toEqual({ value: "nfw_mcp_xyz", source: "query" });
    expect(at({})).toBeNull();
    expect(at({ authorization: "Basic abc" })).toBeNull();
    expect(at({}, "?key=")).toBeNull();
  });
});

describe("a call with no credential", () => {
  it("is a 401 whose challenge points to the protected resource metadata, and nothing runs", async () => {
    const calls = dashboard();
    const res = await POST(rpc());
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}", scope="mcp"`);
    const body = await res.json();
    expect(body.error).toBe("unauthorized");
    expect(body.error_description).toContain(METADATA);
    expect(body.error_description).toContain("https://www.nfw.run/account#keys");
    expect(calls).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("keeps every method behind it, initialize and tools/list included (owner, 26 November 2026)", async () => {
    for (const method of ["initialize", "tools/list"]) {
      const res = await POST(
        new Request("https://mcp.crowl.ai/", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
        }),
      );
      expect(res.status, method).toBe(401);
    }
  });
});

describe("an OAuth access token", () => {
  it("is accepted from the Authorization header and relayed to the audit service exactly as the backend said", async () => {
    const calls = dashboard();
    const res = await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(200);
    expect(sentAs(audits(calls)[0])).toBe(`user:${USER}`);
  });

  it("is refused like an invalid one when the backend says it was issued for another resource", async () => {
    fake.oauthTokens[0].resource = "https://mcp.crowl.ai/mcp";
    const calls = dashboard();
    const res = await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", resource_metadata="${METADATA}"`);
    expect(await res.json()).toMatchObject({ error: "invalid_token", reason: "wrong_resource" });
    expect(calls).toEqual([]);
  });

  it("is accepted when the backend names this server's resource, and when it names none", async () => {
    dashboard();
    for (const resource of ["https://mcp.crowl.ai", "https://mcp.crowl.ai/"]) {
      fake.oauthTokens[0].resource = resource;
      expect((await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }))).status).toBe(200);
      clearCredentialCache();
    }
    delete fake.oauthTokens[0].resource;
    expect((await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }))).status).toBe(200);
  });

  it("is relayed as the user's flagged key when the backend says so", async () => {
    fake.oauthTokens[0].mcpKeyId = KEY;
    const calls = dashboard();
    await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(sentAs(audits(calls)[0])).toBe(`key:${KEY}`);
  });

  it("is refused in the query string without asking the backend", async () => {
    const calls = dashboard();
    const res = await POST(rpc({ query: `?key=${TOKEN}` }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(introspections()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("is refused in X-API-Key without asking the backend, and the 401 says to send a Bearer", async () => {
    const calls = dashboard();
    const res = await POST(rpc({ headers: { "x-api-key": TOKEN } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    const body = await res.json();
    expect(body).toMatchObject({ error: "invalid_token", reason: "bearer_required" });
    expect(body.error_description).toContain("Authorization: Bearer");
    expect(introspections()).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("is never remembered from a refused place: the same token still works as a Bearer", async () => {
    dashboard();
    expect((await POST(rpc({ headers: { "x-api-key": TOKEN } }))).status).toBe(401);
    expect((await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }))).status).toBe(200);
    expect((await POST(rpc({ headers: { "x-api-key": TOKEN } }))).status).toBe(401);
  });

  it("is refused when unknown: 401 with invalid_token and the metadata address", async () => {
    const calls = dashboard();
    const res = await POST(rpc({ headers: { authorization: "Bearer nfw_at_unknown" } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(`Bearer error="invalid_token", resource_metadata="${METADATA}"`);
    const body = await res.json();
    expect(body).toMatchObject({ error: "invalid_token", reason: "unknown" });
    expect(body.revoked).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("says it was revoked by its user, without notes", async () => {
    fake.oauthTokens[0].reason = "revoked";
    fake.oauthTokens[0].revokedFrom = "user";
    const res = await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.reason).toBe("revoked");
    expect(body.revoked).toMatchObject({ from: "user" });
    expect(body.revoked).not.toHaveProperty("revokeNotes");
  });

  it("carries the admin's notes when the admin revoked it", async () => {
    fake.oauthTokens[0].reason = "revoked";
    fake.oauthTokens[0].revokedFrom = "admin";
    fake.oauthTokens[0].revokeNotes = "Abuse reported";
    const res = await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(401);
    expect((await res.json()).revoked).toMatchObject({ from: "admin", revokeNotes: "Abuse reported" });
  });

  it("is refused after the session ended", async () => {
    fake.oauthTokens[0].reason = "session_ended";
    const res = await POST(rpc({ headers: { authorization: `Bearer ${TOKEN}` } }));
    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe("session_ended");
  });
});

describe("an API key keeps working as it did", () => {
  async function makeKey() {
    const { keyId, key } = fake.seedKey();
    return { keyId, key };
  }

  it("is accepted from X-API-Key, from Authorization and from ?key=, and relayed as key:<id> byte for byte", async () => {
    const { keyId, key } = await makeKey();
    const variants: { headers?: Record<string, string>; query?: string }[] = [{ headers: { "x-api-key": key } }, { headers: { authorization: `Bearer ${key}` } }, { query: `?key=${key}` }];
    for (const init of variants) {
      const calls = dashboard();
      const res = await POST(rpc(init));
      expect(res.status).toBe(200);
      expect(sentAs(audits(calls)[0])).toBe(`key:${keyId}`);
      const headers = new Headers(audits(calls)[0].init?.headers);
      // The identity and the backend token, the body's own type: nothing else about the caller.
      expect([...headers.keys()].sort()).toEqual(["authorization", "content-type", "x-nfw-client-ip"]);
    }
  });

  it("is refused once revoked by its owner, and the admin's notes show when the admin did it", async () => {
    const { keyId, key } = await makeKey();
    // The owner revokes it in the account: the backend then answers it as revoked by the user.
    fake.keys[0].revokedAt = new Date().toISOString();
    fake.keys[0].revokedFrom = "user";
    let body = await (await POST(rpc({ headers: { "x-api-key": key } }))).json();
    expect(body).toMatchObject({ error: "invalid_token", reason: "revoked", revoked: { from: "user" } });
    fake.keys[0].revokedFrom = "admin";
    fake.keys[0].revokeNotes = "Quota abuse";
    // A refusal is remembered for 5 seconds: the change shows once that has passed.
    clearCredentialCache();
    body = await (await POST(rpc({ headers: { "x-api-key": key } }))).json();
    expect(body.revoked).toMatchObject({ from: "admin", revokeNotes: "Quota abuse" });
  });
});

describe("a backend that cannot answer", () => {
  const credentials = { headers: { authorization: `Bearer ${TOKEN}` } };

  it("is a 503 with no challenge when it is down", async () => {
    fake.mode = "down";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await POST(rpc(credentials));
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("retry-after")).toBe("5");
    spy.mockRestore();
  });

  it("asks the backend for 5 seconds at most, and a timeout is a 503 with no challenge", async () => {
    vi.useFakeTimers();
    fake.mode = "hang";
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pending = POST(rpc(credentials));
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(introspections()).toEqual([expect.objectContaining({ timeoutMs: 5_000 })]);
    spy.mockRestore();
  });

  it.each([401, 500, 503])("is a 503, never a 401, when it answers %s", async (status) => {
    fake.introspectStatus = status;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await POST(rpc(credentials));
    expect(res.status).toBe(503);
    expect(res.headers.get("www-authenticate")).toBeNull();
    spy.mockRestore();
  });

  it("is a 503 when the answer is not the contract's: no `active`, or a relayAs that is not key:<id> or user:<id>", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const answer of [{ ok: true }, { ok: true, active: true, kind: "oauth", subject: `user:${USER}`, relayAs: "10.0.0.1" }, { ok: true, active: true, kind: "oauth", subject: `user:${USER}`, relayAs: `key:${KEY}; DROP` }]) {
      const real = fake.handle.bind(fake);
      fake.handle = (async () => ({ status: 200, ok: true, body: answer, retryAfterSeconds: null, headers: new Headers() })) as typeof fake.handle;
      try {
        const res = await POST(rpc(credentials));
        expect(res.status, JSON.stringify(answer)).toBe(503);
      } finally {
        fake.handle = real;
        delete (fake as { handle?: unknown }).handle;
      }
    }
    spy.mockRestore();
  });
});

describe("the cache", () => {
  it("remembers an active answer for a minute, keyed by a hash, and asks again after it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    expect(await introspect(TOKEN)).toMatchObject({ active: true });
    expect(await introspect(TOKEN)).toMatchObject({ active: true });
    expect(introspections()).toHaveLength(1);
    vi.setSystemTime(new Date("2026-11-26T10:00:59Z"));
    await introspect(TOKEN);
    expect(introspections()).toHaveLength(1);
    vi.setSystemTime(new Date("2026-11-26T10:01:01Z"));
    await introspect(TOKEN);
    expect(introspections()).toHaveLength(2);
  });

  it("takes a revocation into account within a minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    expect(await introspect(TOKEN)).toMatchObject({ active: true });
    fake.oauthTokens[0].reason = "revoked";
    fake.oauthTokens[0].revokedFrom = "user";
    vi.setSystemTime(new Date("2026-11-26T10:01:01Z"));
    expect(await introspect(TOKEN)).toMatchObject({ active: false, reason: "revoked" });
  });

  it("remembers a refusal for 5 seconds only, so a flood of one bad token is one question and a token made meanwhile works soon", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    const later = "nfw_at_madeasecondlater";
    expect(await introspect(later)).toMatchObject({ active: false });
    for (let i = 0; i < 20; i++) expect(await introspect(later)).toMatchObject({ active: false });
    expect(introspections()).toHaveLength(1);
    fake.oauthTokens.push({ token: later, userId: USER, clientName: "Claude" });
    vi.setSystemTime(new Date("2026-11-26T10:00:04Z"));
    expect(await introspect(later)).toMatchObject({ active: false });
    vi.setSystemTime(new Date("2026-11-26T10:00:06Z"));
    expect(await introspect(later)).toMatchObject({ active: true });
    expect(introspections()).toHaveLength(2);
  });

  it("never remembers a backend that could not answer", async () => {
    fake.mode = "down";
    await expect(introspect(TOKEN)).rejects.toThrow();
    fake.mode = "ok";
    expect(await introspect(TOKEN)).toMatchObject({ active: true });
  });

  it("asks once when many calls with the same bearer arrive together", async () => {
    const answers = await Promise.all(Array.from({ length: 25 }, () => introspect(TOKEN)));
    expect(answers.every((answer) => answer.active)).toBe(true);
    expect(introspections()).toHaveLength(1);
  });

  it("keeps its memory bounded", async () => {
    for (let i = 0; i < 700; i++) await introspect(`nfw_at_unknown${i}`);
    // The oldest refusals were forgotten: asking again is a new question.
    const before = introspections().length;
    await introspect("nfw_at_unknown0");
    expect(introspections().length).toBe(before + 1);
  });

  it("does not ask the backend about text that is not a key or a token, or is too long", async () => {
    for (const value of ["something else", "nfw_rt_refreshtoken", `nfw_mcp_${"x".repeat(300)}`]) {
      expect(await introspect(value)).toMatchObject({ active: false, reason: "unknown" });
    }
    expect(introspections()).toEqual([]);
  });
});
