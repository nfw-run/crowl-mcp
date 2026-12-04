import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * unschedule_audit: removes a weekly schedule by id or site (POST /notifications/schedules/{id}/remove). Everything is mocked: the dashboard is stubbed with `fetch`,
 * the backend with `vi.mock`; nothing touches the network.
 */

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
    CALLERS[key]
      ? { active: true, caller: { relayAs: CALLERS[key].relayAs, subject: CALLERS[key].relayAs, kind: CALLERS[key].kind } }
      : { active: false, reason: "unknown", revoked: null },
}));

const tools = await import("../../src/mcp/tools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { MCP_TOOLS, toolAnnotations, toolInputSchema } = await import("../../src/mcp/definitions.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");
const { z } = await import("zod");

const run = tools.unscheduleAudit as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.unschedule_audit.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "unschedule_audit", args, token);
void optOut; void toolInputSchema; void KEY_ANON; void USER_B; void sent; void schedule;

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
  optOut.reset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const ID = "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff";
const withSchedules = (schedules: unknown[], removeStatus = 200) =>
  dashboard((url, init) => (init?.method === "GET" || url.endsWith("/notifications") ? Response.json({ ok: true, notifications: view({ schedules }) }) : Response.json({ ok: true, removed: true }, { status: removeStatus })));

describe("unschedule_audit: definition", () => {
  it("is a writing, destructive, closed world tool", () => {
    expect(toolAnnotations("unschedule_audit")).toEqual({ title: MCP_TOOLS.unschedule_audit.title, readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  });

  it("takes an optional schedule_id (1 to 100) and url (1 to 2048); the exactly one rule is the handler's", () => {
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ schedule_id: "" }).success).toBe(false);
    expect(schema.safeParse({ schedule_id: "a".repeat(101) }).success).toBe(false);
    expect(schema.safeParse({ schedule_id: "a".repeat(100) }).success).toBe(true);
    expect(schema.safeParse({ url: "" }).success).toBe(false);
    expect(schema.safeParse({ url: "a".repeat(2049) }).success).toBe(false);
    expect(schema.safeParse({ schedule_id: 5 }).success).toBe(false);
  });
});

describe("unschedule_audit: output shape", () => {
  it("removes by schedule_id with one POST and no lookup", async () => {
    const calls = dashboard(() => Response.json({ ok: true, removed: true }));
    const answer = await run({ schedule_id: ID }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/schedules/${ID}/remove`);
    expect(calls[0].init?.method).toBe("POST");
    expect(sent(calls[0])).toEqual({});
    expect(answer).toMatchObject({ ok: true, removed: true, scheduleId: ID });
    expect(answer.next).toContain("get_notifications");
    expect(Object.keys(answer).sort()).toEqual(["next", "ok", "removed", "scheduleId"]);
  });

  it("with a url, looks the schedule up in GET /notifications and removes its id", async () => {
    const calls = withSchedules([schedule({ id: "other", website: "https://b.example", websiteKey: "b.example" }), schedule()]);
    const answer = await run({ url: "https://www.Example.com/shop" }, { relayAs: USER_A });
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications`);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/notifications/schedules/${ID}/remove`);
    expect(answer).toMatchObject({ ok: true, removed: true, scheduleId: ID });
  });

  it.each(["example.com", "EXAMPLE.COM", "www.example.com", "https://example.com/", "http://www.example.com/a?b=1", "  example.com "])("matches the url %s to the schedule of example.com", async (input) => {
    withSchedules([schedule()]);
    expect(await run({ url: input }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: ID });
  });

  it("matches a schedule by its website when its websiteKey is not the one we compute", async () => {
    withSchedules([schedule({ websiteKey: "something-else" })]);
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: ID });
  });

  it("matches the exact site first: with example.com and example.com/shop scheduled, example.com/shop removes the shop one, example.com the root one", async () => {
    const shop = schedule({ id: "shop", website: "https://example.com/shop", websiteKey: "example.com/shop" });
    const root = schedule({ id: "root", website: "https://example.com", websiteKey: "example.com" });
    let calls = withSchedules([shop, root]);
    expect(await run({ url: "https://www.Example.com/shop/" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: "shop" });
    expect(calls[1].url).toContain("/schedules/shop/remove");
    calls = withSchedules([shop, root]);
    expect(await run({ url: "EXAMPLE.com" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: "root" });
    expect(calls[1].url).toContain("/schedules/root/remove");
  });

  it("keeps the query in the key: example.com/p?a=1 is not example.com/p?a=2", async () => {
    const one = schedule({ id: "one", website: "https://example.com/p?a=1", websiteKey: "example.com/p?a=1" });
    const two = schedule({ id: "two", website: "https://example.com/p?a=2", websiteKey: "example.com/p?a=2" });
    withSchedules([one, two]);
    expect(await run({ url: "example.com/p?a=2" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: "two" });
  });

  it("falls back to the host alone only when exactly one schedule has that host", async () => {
    const calls = withSchedules([schedule({ id: "shop", website: "https://example.com/shop", websiteKey: "example.com/shop" }), schedule({ id: "other", website: "https://b.example", websiteKey: "b.example" })]);
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: "shop" });
    expect(calls).toHaveLength(2);
  });

  it("refuses to guess when several schedules share the host and none is the exact site: lists their ids, removes nothing", async () => {
    const calls = withSchedules([
      schedule({ id: "shop", website: "https://example.com/shop", websiteKey: "example.com/shop" }),
      schedule({ id: "blog", website: "https://example.com/blog", websiteKey: "example.com/blog" }),
    ]);
    const answer = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 409, code: "ambiguous_schedule" });
    expect(answer.error).toContain("shop");
    expect(answer.error).toContain("blog");
    expect(answer.candidates).toEqual([
      { id: "shop", website: "https://example.com/shop" },
      { id: "blog", website: "https://example.com/blog" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls.every((entry) => !entry.url.endsWith("/remove"))).toBe(true);
  });

  it("an exact match wins even when other schedules share the host (never the wrong one)", async () => {
    const calls = withSchedules([
      schedule({ id: "shop", website: "https://example.com/shop", websiteKey: "example.com/shop" }),
      schedule({ id: "root", website: "https://example.com", websiteKey: "example.com" }),
      schedule({ id: "blog", website: "https://example.com/blog", websiteKey: "example.com/blog" }),
    ]);
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: true, scheduleId: "root" });
    expect(calls[1].url).toContain("/schedules/root/remove");
  });

  it("encodes the id in the path so it cannot change the route", async () => {
    const calls = dashboard(() => Response.json({ ok: true, removed: true }));
    await run({ schedule_id: "../../telegram/unlink" }, { relayAs: USER_A });
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/schedules/..%2F..%2Ftelegram%2Funlink/remove`);
  });
});

describe("unschedule_audit: input edge cases", () => {
  it("refuses none or both of schedule_id and url before any upstream call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, removed: true }));
    for (const args of [{}, { schedule_id: ID, url: "example.com" }, { schedule_id: " ", url: " " }, { schedule_id: "  " }]) {
      expect(await run(args, { relayAs: USER_A }), JSON.stringify(args)).toMatchObject({ ok: false, status: 400, error: "Give exactly one of schedule_id or url." });
    }
    expect(calls).toHaveLength(0);
  });

  it("answers 404 schedule_not_found when no schedule matches the url, without a remove call", async () => {
    const calls = withSchedules([schedule({ website: "https://b.example", websiteKey: "b.example" })]);
    const answer = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 404, code: "schedule_not_found" });
    expect(answer.hint).toContain("get_notifications");
    expect(calls).toHaveLength(1);
  });

  it("does not match a sibling or a suffix host (evilexample.com, shop.example.com)", async () => {
    const calls = withSchedules([schedule({ website: "https://evilexample.com", websiteKey: "evilexample.com" }), schedule({ id: "2", website: "https://shop.example.com", websiteKey: "shop.example.com" })]);
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: false, status: 404 });
    expect(calls).toHaveLength(1);
  });

  it("answers 404 for an empty list of schedules", async () => {
    withSchedules([]);
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: false, status: 404 });
  });

  it("matches an IDN host and a port as the site key does", async () => {
    withSchedules([schedule({ website: "https://xn--bcher-kva.example", websiteKey: "xn--bcher-kva.example" })]);
    expect(await run({ url: "https://Bücher.example/" }, { relayAs: USER_A })).toMatchObject({ ok: true });
  });

  it("explains a backend 404 schedule_not_found for an id (also another user's id)", async () => {
    dashboard(() => Response.json({ ok: false, error: "No such schedule", code: "schedule_not_found" }, { status: 404 }));
    const answer = await run({ schedule_id: "someone-elses" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 404, code: "schedule_not_found" });
    expect(answer.hint).toContain("get_notifications");
  });

  it("does not need the opt out check: a schedule of a site that opted out can still be removed", async () => {
    withSchedules([schedule({ website: "https://optout.example", websiteKey: "optout.example" })]);
    expect(await run({ url: "optout.example" }, { relayAs: USER_A })).toMatchObject({ ok: true });
    expect(optOut.calls).toHaveLength(0);
  });

  it("stops at a failed lookup (a 500 from GET /notifications) without a remove call", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toMatchObject({ ok: false, status: 500 });
    expect(calls).toHaveLength(1);
  });
});

describe("unschedule_audit: upstream failures", () => {
  const args = { schedule_id: "6f1d2c3b" };
  const ok = () => Response.json({ ok: true, removed: true }, { status: 200 });

  it.each([400, 404, 409, 500, 502])("turns a %d into an error answer with its status", async (status) => {
    dashboard(() => Response.json({ ok: false, error: "nope" }, { status }));
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status, error: "nope" });
  });

  it("passes retryAfterSeconds from the body, and from the Retry-After header when the body has none", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", code: "rate_limited", retryAfterSeconds: 42 }, { status: 429 }));
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 42, code: "rate_limited" });
    dashboard(() => Response.json({ ok: false, error: "slow" }, { status: 429, headers: { "Retry-After": "17" } }));
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 17 });
  });

  it("answers a 503 maintenance as an error with its wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 60 });
  });

  it("says the service cannot be reached on a network error", async () => {
    dashboard(() => {
      throw new Error("ECONNRESET");
    });
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
  });

  it("says the service cannot be reached on a non JSON or wrong shaped 2xx body", async () => {
    for (const body of [new Response("<html>bad gateway</html>", { status: 200 }), Response.json([], { status: 200 }), Response.json({ ok: true }, { status: 200 })]) {
      dashboard(() => body.clone());
      expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
    }
  });

  it("gives up on a hung upstream at the request deadline instead of waiting", async () => {
    dashboard((_url, init) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    expect(await run(args, { relayAs: USER_A, deadline: Date.now() + 300 })).toMatchObject({ ok: false, status: 503 });
  });

  it("does not cache a failure: the next call asks again and succeeds", async () => {
    dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect((await run(args, { relayAs: USER_A })).ok).toBe(false);
    const calls = dashboard(ok);
    const again = await run(args, { relayAs: USER_A });
    expect(calls.length).toBeGreaterThan(0);
    expect(again.ok).toBe(true);
  });
});

describe("unschedule_audit: auth and ownership", () => {
  const args = { schedule_id: "6f1d2c3b" };

  it("refuses a caller with nobody to relay for, before any dashboard call", async () => {
    const calls = dashboard(() => Response.json({ ok: true }));
    expect(await run(args, {})).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    expect(calls).toHaveLength(0);
  });

  it("passes on the backend's sign_in_required for an anonymous key, with the way to sign in", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const answer = await run(args, { relayAs: KEY_ANON });
    expect(answer).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    expect(answer.hint).toContain("API key");
  });

  it("relays the backend token and the caller on every call", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "x" }, { status: 500 }));
    await run(args, { relayAs: USER_B });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(headerOf(c, "X-NFW-Client-IP")).toBe(USER_B);
      expect(headerOf(c, "Authorization")).toBe("Bearer backend-token");
    }
  });

  it("a 401 or 403 from the backend never reaches the person as data", async () => {
    dashboard(() => Response.json({ ok: false, error: "no" }, { status: 401 }));
    expect(await run(args, { relayAs: USER_A })).toMatchObject({ ok: false, status: 401 });
  });
});

describe("unschedule_audit: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, removed: true }, { status: 200 });

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(okAnswer);
    const { body } = await call({ schedule_id: "6f1d2c3b" });
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(okAnswer);
    await call({ schedule_id: "6f1d2c3b" }, "nfw_mcp_b");
    expect(headerOf(calls[calls.length - 1], "X-NFW-Client-IP")).toBe(USER_B);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({ schedule_id: "6f1d2c3b" }, "nfw_mcp_anon");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const { body } = await call({ schedule_id: "6f1d2c3b" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard(okAnswer);
    for (const args of [{ schedule_id: "" }, { url: "" }, { schedule_id: 5 }, { url: "a".repeat(2049) }, { schedule_id: "a".repeat(101) }]) {
      const { body } = await call(args);
      expect(failed(body), JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing key without a dashboard call", async () => {
    const calls = dashboard(okAnswer);
    expect((await call({ schedule_id: "6f1d2c3b" }, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({ schedule_id: "6f1d2c3b" }, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe("unschedule_audit: through /mcp (exactly one)", () => {
  it("refuses none and both as an error result without a dashboard call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, removed: true }));
    for (const args of [{}, { schedule_id: "x", url: "example.com" }]) {
      const { body } = await call(args);
      expect(body.result.isError).toBe(true);
      expect(body.result.structuredContent).toMatchObject({ ok: false, status: 400 });
    }
    expect(calls).toHaveLength(0);
  });

  it("removes by url through the lookup", async () => {
    withSchedules([schedule()]);
    const { body } = await call({ url: "example.com" });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, removed: true, scheduleId: ID });
  });
});
