import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * get_notifications: the notification settings of the signed in account (GET /notifications). Everything is mocked: the dashboard is stubbed with `fetch`,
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

const run = tools.getNotifications as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.get_notifications.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "get_notifications", args, token);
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

describe("get_notifications: definition", () => {
  it("is read only, closed world, takes no input and needs an account", () => {
    expect(toolAnnotations("get_notifications")).toEqual({ title: MCP_TOOLS.get_notifications.title, readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(Object.keys(MCP_TOOLS.get_notifications.input)).toEqual([]);
    expect(MCP_TOOLS.get_notifications.description).toContain("Needs an NFW account");
    expect(MCP_TOOLS.get_notifications.description).toContain("nothing is checked between audits");
  });
});

describe("get_notifications: output shape", () => {
  it("returns the view's fields beside ok, a summary and the next step", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    const answer = await run({}, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications`);
    expect(calls[0].init?.method).toBe("GET");
    expect(Object.keys(answer).sort()).toEqual(["email", "eventSource", "limits", "next", "ok", "ownsDomains", "rules", "schedules", "summary", "telegram", "timezone"]);
    expect(answer).toMatchObject({ ok: true, rules: view().rules, email: view().email, telegram: view().telegram, timezone: "Europe/Rome", eventSource: "audits" });
  });

  it("says in the summary the channels, the six rules, the audit only source and the certificate rule's need", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view({ telegram: { connected: true, linkedAt: "2026-12-01T10:00:00.000Z", botUsername: "crowl_bot" }, email: { enabled: true, address: "ada@example.com" } }) }));
    const { summary } = await run({}, { relayAs: USER_A });
    expect(summary).toContain("Telegram connected");
    expect(summary).toContain("email on (ada@example.com)");
    for (const rule of ["auditFinished on", "scoreDrop on", "certificateExpiring on", "blacklisted on", "classificationChanged off", "rankChanged off"]) expect(summary).toContain(rule);
    expect(summary).toContain("triggered only by audits");
    expect(summary).toContain("Nothing is checked between audits");
    expect(summary).toContain("needs a verified domain");
  });

  it("says the certificate rule can fire when the account owns a domain", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view({ ownsDomains: true }) }));
    const { summary } = await run({}, { relayAs: USER_A });
    expect(summary).not.toContain("needs a verified domain");
    expect(summary).toContain("can fire");
  });

  it("lists each schedule with its weekday name, time, timezone and next run, and used of max", async () => {
    dashboard(() =>
      Response.json({
        ok: true,
        notifications: view({ schedules: [schedule(), schedule({ id: "2", website: "https://b.example", websiteKey: "b.example", weekday: 7, time: "21:30", timezone: "UTC", enabled: false, nextRunAt: null, lastError: "timeout" })], limits: { maxSchedules: 3, used: 2 } }),
      }),
    );
    const { summary, schedules } = await run({}, { relayAs: USER_A });
    expect(schedules).toHaveLength(2);
    expect(summary).toContain("https://example.com: every Monday at 08:00 (Europe/Rome), enabled, next run 2026-12-07T07:00:00.000Z");
    expect(summary).toContain("https://b.example: every Sunday at 21:30 (UTC), paused (enabled: false, no audit runs), last error: timeout");
    expect(summary).toContain("Enabled schedules used: 2 of 3");
    expect(summary).toContain("grows with the account's priority");
  });

  it("says there are no schedules and points to a channel when none is on", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view() }));
    const answer = await run({}, { relayAs: USER_A });
    expect(answer.summary).toContain("Weekly scheduled audits: none");
    expect(answer.next).toContain("connect_telegram");
  });

  it("says an over-limit schedule will not run, keeps overLimit in the structure, and explains used above the maximum", async () => {
    dashboard(() =>
      Response.json({
        ok: true,
        notifications: view({
          schedules: [schedule({ overLimit: false }), schedule({ id: "2", website: "https://b.example", websiteKey: "b.example", overLimit: true, lastError: "over your limit" })],
          limits: { maxSchedules: 1, used: 2 },
        }),
      }),
    );
    const answer = await run({}, { relayAs: USER_A });
    expect(answer.schedules[1].overLimit).toBe(true);
    expect(answer.summary).toContain("https://b.example: every Monday at 08:00 (Europe/Rome), enabled but will not run: over your limit");
    expect(answer.summary).not.toContain("https://b.example: every Monday at 08:00 (Europe/Rome), enabled, next run");
    expect(answer.summary).toContain("Enabled schedules used: 2 of 1");
    expect(answer.summary).toContain("1 enabled schedule is over the limit and will not run");
  });

  it("says that the timezone is every schedule's and that changing it moves all of them", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view() }));
    expect((await run({}, { relayAs: USER_A })).summary).toContain("changing it moves all of them");
  });

  it("does not suggest connect_telegram when the bot is unavailable (botUsername null): it points to email and says the bot is unavailable", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view({ telegram: { connected: false, linkedAt: null, botUsername: null } }) }));
    const answer = await run({}, { relayAs: USER_A });
    expect(answer.next).not.toContain("connect_telegram");
    expect(answer.next).toContain("bot is unavailable");
    expect(answer.next).toContain("email: true");
  });

  it("still suggests connect_telegram when the bot is there (botUsername set) and no channel is on", async () => {
    dashboard(() => Response.json({ ok: true, notifications: view({ telegram: { connected: false, linkedAt: null, botUsername: "crowl_bot" } }) }));
    expect((await run({}, { relayAs: USER_A })).next).toContain("connect_telegram");
  });

  it("reads the dashboard every time (nothing is cached)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    await run({}, { relayAs: USER_A });
    await run({}, { relayAs: USER_A });
    expect(calls).toHaveLength(2);
  });
});

describe("get_notifications: input edge cases", () => {
  it("takes no input: the schema accepts an empty object", () => {
    expect(schema.safeParse({}).success).toBe(true);
    expect(toolInputSchema("get_notifications")).toMatchObject({ type: "object", properties: {} });
  });

  it("ignores unknown arguments and still asks only for the notifications", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    await run({ unexpected: "ünï 🌍" }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.body).toBeUndefined();
  });

  it("calls a view without schedules unreachable, not a crash", async () => {
    dashboard(() => Response.json({ ok: true, notifications: { rules: {} } }));
    expect(await run({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
  });
}); 

describe("get_notifications: upstream failures", () => {
  const args = {};
  const ok = () => Response.json({ ok: true, notifications: view() }, { status: 200 });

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

describe("get_notifications: auth and ownership", () => {
  const args = {};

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

describe("get_notifications: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, notifications: view() }, { status: 200 });

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(okAnswer);
    const { body } = await call({});
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(okAnswer);
    await call({}, "nfw_mcp_b");
    expect(headerOf(calls[calls.length - 1], "X-NFW-Client-IP")).toBe(USER_B);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({}, "nfw_mcp_anon");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard(okAnswer);
    for (const args of ["text", 5]) {
      const { body } = await call(args);
      expect(failed(body), JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing key without a dashboard call", async () => {
    const calls = dashboard(okAnswer);
    expect((await call({}, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({}, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
