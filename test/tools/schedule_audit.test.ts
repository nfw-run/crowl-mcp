import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * schedule_audit: a weekly audit of a site (POST /notifications/schedules). Everything is mocked: the dashboard is stubbed with `fetch`,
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

const run = tools.scheduleAudit as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.schedule_audit.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "schedule_audit", args, token);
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

describe("schedule_audit: definition", () => {
  it("is a writing tool, not destructive, open world (the scanner fetches the site every week)", () => {
    expect(toolAnnotations("schedule_audit")).toEqual({ title: MCP_TOOLS.schedule_audit.title, readOnlyHint: false, destructiveHint: false, openWorldHint: true });
  });

  it("says in its description that defaults apply only to a new schedule, an update changes only what is sent, and names the refusals", () => {
    const text = MCP_TOOLS.schedule_audit.description;
    expect(text).toContain("apply only to a NEW schedule");
    expect(text).toContain("only the fields you send change");
    for (const word of ["overLimit", "content_policy", "unresolvable", "private_address", "schedule_limit", "rate_limited"]) expect(text, word).toContain(word);
  });

  it("needs a url of 1 to 2048 characters; weekday 1 to 7 (integer), time HH:MM, timezone 1 to 64, enabled boolean", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ url: "" }).success).toBe(false);
    expect(schema.safeParse({ url: "a".repeat(2048) }).success).toBe(true);
    expect(schema.safeParse({ url: "a".repeat(2049) }).success).toBe(false);
    for (const weekday of [0, 8, 1.5, -1, "1", "monday", null]) expect(schema.safeParse({ url: "example.com", weekday }).success, String(weekday)).toBe(false);
    for (const weekday of [1, 4, 7]) expect(schema.safeParse({ url: "example.com", weekday }).success, String(weekday)).toBe(true);
    for (const time of ["00:00", "08:00", "23:59", "07:05"]) expect(schema.safeParse({ url: "example.com", time }).success, time).toBe(true);
    for (const time of ["24:00", "8:00", "08:60", "0800", "08:00:00", "", "ab:cd", " 08:00"]) expect(schema.safeParse({ url: "example.com", time }).success, time).toBe(false);
    expect(schema.safeParse({ url: "example.com", timezone: "" }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", timezone: "a".repeat(65) }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", enabled: "yes" }).success).toBe(false);
    expect(schema.safeParse({ url: "example.com", enabled: false }).success).toBe(true);
  });
});

describe("schedule_audit: output shape", () => {
  it("posts the site's root and the given fields to /notifications/schedules and returns the schedule", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    const answer = await run({ url: "example.com", weekday: 3, time: "09:30", timezone: "Europe/London", enabled: true }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/schedules`);
    expect(calls[0].init?.method).toBe("POST");
    expect(sent(calls[0])).toEqual({ url: "https://example.com", weekday: 3, time: "09:30", timezone: "Europe/London", enabled: true });
    expect(answer).toMatchObject({ ok: true, created: true, schedule: schedule() });
    expect(answer.summary).toContain("Scheduled: https://example.com: every Monday at 08:00 (Europe/Rome), enabled, next run");
    expect(answer.summary).toContain("It is enabled.");
    expect(Object.keys(answer).sort()).toEqual(["created", "next", "ok", "schedule", "summary"]);
  });

  it("sends only the url when nothing else is given (the backend's defaults: Monday 08:00 in the account's timezone)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    await run({ url: "example.com" }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ url: "https://example.com" });
  });

  it("says updated, created false, when the site already had a schedule (200)", async () => {
    dashboard(() => Response.json({ ok: true, schedule: schedule({ weekday: 5 }), created: false }, { status: 200 }));
    const answer = await run({ url: "example.com", weekday: 5 }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: true, created: false });
    expect(answer.summary).toContain("already scheduled, so its existing schedule was updated");
    expect(answer.summary).toContain("the same values again change nothing");
    expect(answer.summary).toContain("every Friday");
  });

  it("derives created from the status when the body omits it", async () => {
    dashboard(() => Response.json({ ok: true, schedule: schedule() }, { status: 201 }));
    expect((await run({ url: "example.com" }, { relayAs: USER_A })).created).toBe(true);
    dashboard(() => Response.json({ ok: true, schedule: schedule() }, { status: 200 }));
    expect((await run({ url: "example.com" }, { relayAs: USER_A })).created).toBe(false);
  });

  it("mentions a paused schedule as paused", async () => {
    dashboard(() => Response.json({ ok: true, schedule: schedule({ enabled: false, nextRunAt: null }), created: true }, { status: 201 }));
    expect((await run({ url: "example.com", enabled: false }, { relayAs: USER_A })).summary).toContain("paused");
  });
});

describe("schedule_audit: input edge cases", () => {
  it.each([
    ["https://www.Example.com/shop?x=1#top", "https://www.example.com"],
    ["EXAMPLE.COM", "https://example.com"],
    ["http://example.com:8080/a", "http://example.com:8080"],
    ["  example.com  ", "https://example.com"],
    ["https://bücher.example/", "https://xn--bcher-kva.example"],
  ])("reduces %s to the site's root %s", async (input, expected) => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    await run({ url: input }, { relayAs: USER_A });
    expect(sent(calls[0]).url).toBe(expected);
  });

  it("passes what is not a URL at all on to the backend, which refuses it (400 invalid_input)", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "Not a valid website", code: "invalid_input" }, { status: 400 }));
    const answer = await run({ url: "not a url !!" }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(answer).toMatchObject({ ok: false, status: 400, code: "invalid_input" });
    expect(answer.hint).toContain("weekday");
  });

  it("trims the timezone it sends", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    await run({ url: "example.com", timezone: "  Europe/Rome " }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ url: "https://example.com", timezone: "Europe/Rome" });
  });

  it("refuses a blank timezone with a clear error before any upstream call (it is not silently dropped)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    for (const timezone of ["", "  ", "\t"]) {
      expect(await run({ url: "example.com", timezone }, { relayAs: USER_A }), JSON.stringify(timezone)).toMatchObject({ ok: false, status: 400, code: "invalid_input", error: expect.stringContaining("must not be blank") });
    }
    expect(calls).toHaveLength(0);
    expect(schema.safeParse({ url: "example.com", timezone: "   " }).success).toBe(false);
    const parsed = schema.safeParse({ url: "example.com", timezone: " UTC " });
    expect(parsed.success && parsed.data.timezone).toBe("UTC");
  });

  it("through /mcp a blank timezone is rejected before any upstream call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    expect(failed((await call({ url: "example.com", timezone: " " })).body)).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("schedule_audit: dedicated refusals", () => {
  it("explains 409 schedule_limit: the limit equals the account's priority, and keeps the limit", async () => {
    dashboard(() => Response.json({ ok: false, error: "Schedule limit reached", code: "schedule_limit", limit: 2 }, { status: 409 }));
    const answer = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 409, code: "schedule_limit", limit: 2 });
    expect(answer.hint).toContain("priority");
    expect(answer.hint).toContain("unschedule_audit");
  });
});

describe("schedule_audit: new refusals and states", () => {
  it.each([
    [403, "content_policy", "content policy"],
    [400, "unresolvable", "does not resolve"],
    [400, "private_address", "private address"],
    [413, "payload_too_large", "16 KiB"],
    [503, "email_unavailable", undefined],
  ])("words the %d %s refusal with its code and a hint", async (status, code, word) => {
    dashboard(() => Response.json({ ok: false, error: "x", code }, { status }));
    const answer = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status, code });
    if (word) expect(answer.hint).toContain(word);
  });

  it("keeps retryAfterSeconds and words a 429 rate_limited for schedule writes", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", code: "rate_limited", retryAfterSeconds: 600 }, { status: 429 }));
    const answer = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ status: 429, retryAfterSeconds: 600 });
    expect(answer.hint).toContain("60 settings or schedule changes an hour");
  });

  it("explains schedule_limit as enabled schedules only, with pausing as a way out", async () => {
    dashboard(() => Response.json({ ok: false, error: "limit", code: "schedule_limit", limit: 3 }, { status: 409 }));
    const answer = await run({ url: "example.com", enabled: true }, { relayAs: USER_A });
    expect(answer.hint).toContain("ENABLED");
    expect(answer.hint).toContain("enabled: false");
  });

  it("says an over-limit schedule is enabled but will not run, and a paused one is paused", async () => {
    dashboard(() => Response.json({ ok: true, schedule: schedule({ overLimit: true }), created: true }, { status: 201 }));
    const over = await run({ url: "example.com" }, { relayAs: USER_A });
    expect(over.summary).toContain("enabled but will not run: over your limit");
    expect(over.summary).toContain("It is enabled but will not run");
    dashboard(() => Response.json({ ok: true, schedule: schedule({ enabled: false, nextRunAt: null }), created: false }, { status: 200 }));
    const paused = await run({ url: "example.com", enabled: false }, { relayAs: USER_A });
    expect(paused.summary).toContain("paused (enabled: false, no audit runs)");
    expect(paused.summary).toContain("It is paused");
  });

  it("an update sends only the fields given: no defaults are added", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule({ weekday: 5 }), created: false }, { status: 200 }));
    await run({ url: "example.com", weekday: 5 }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ url: "https://example.com", weekday: 5 });
  });
});

describe("schedule_audit: opt out", () => {
  it.each(["optout.example", "https://optout.example", "https://www.OPTOUT.example/shop?x=1", "HTTP://optout.example:8080/", "  optout.example  "])(
    "refuses %s before any dashboard call",
    async (input) => {
      const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
      expect(await run({ url: input }, { relayAs: USER_A })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
      expect(calls).toHaveLength(0);
    },
  );

  it("asks the backend's opt out check once for the site's root", async () => {
    dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    await run({ url: "https://example.com/deep/page" }, { relayAs: USER_A });
    expect(optOut.calls).toEqual([["example.com"]]);
  });

  it("refuses a site the backend's own 403 opted_out names, with the same answer", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", code: "opted_out" }, { status: 403 }));
    expect(await run({ url: "example.com" }, { relayAs: USER_A })).toEqual({
      ok: false,
      error: "The owner of this site asked not to appear in the public audit, so it cannot be audited or shown here.",
    });
  });

  it.each(["down", "error", "short"] as const)("goes ahead when the opt out check fails (%s), leaving it to the backend, which enforces the opt out too", async (mode) => {
    optOut.mode = mode;
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    expect(await run({ url: "optout.example" }, { relayAs: USER_A })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it("does not refuse a sibling host of an opted out domain", async () => {
    const calls = dashboard(() => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 }));
    expect(await run({ url: "notoptout.example" }, { relayAs: USER_A })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });
});

describe("schedule_audit: upstream failures", () => {
  const args = { url: "example.com" };
  const ok = () => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 });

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
    for (const body of [new Response("<html>bad gateway</html>", { status: 201 }), Response.json([], { status: 201 }), Response.json({ ok: true }, { status: 201 })]) {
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

describe("schedule_audit: auth and ownership", () => {
  const args = { url: "example.com" };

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

describe("schedule_audit: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, schedule: schedule(), created: true }, { status: 201 });

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(okAnswer);
    const { body } = await call({ url: "example.com" });
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(okAnswer);
    await call({ url: "example.com" }, "nfw_mcp_b");
    expect(headerOf(calls[calls.length - 1], "X-NFW-Client-IP")).toBe(USER_B);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({ url: "example.com" }, "nfw_mcp_anon");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const { body } = await call({ url: "example.com" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard(okAnswer);
    for (const args of [{}, { url: "" }, { url: "a".repeat(2049) }, { url: 5 }, { url: "example.com", weekday: 0 }, { url: "example.com", weekday: 8 }, { url: "example.com", weekday: 1.5 }, { url: "example.com", time: "24:00" }, { url: "example.com", time: "8:00" }, { url: "example.com", enabled: "yes" }]) {
      const { body } = await call(args);
      expect(failed(body), JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing key without a dashboard call", async () => {
    const calls = dashboard(okAnswer);
    expect((await call({ url: "example.com" }, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({ url: "example.com" }, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
