import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * update_notifications: changes rules, email and timezone (POST /notifications/settings). Everything is mocked: the dashboard is stubbed with `fetch`,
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

const run = tools.updateNotifications as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.update_notifications.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "update_notifications", args, token);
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

describe("update_notifications: definition", () => {
  it("is a writing tool: not read only, not destructive, closed world", () => {
    expect(toolAnnotations("update_notifications")).toEqual({ title: MCP_TOOLS.update_notifications.title, readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  });

  it("takes optional rules (the six booleans, nothing else), email and a timezone of 1 to 64 characters", () => {
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ rules: { scoreDrop: false } }).success).toBe(true);
    expect(schema.safeParse({ rules: { auditFinished: true, scoreDrop: true, certificateExpiring: true, blacklisted: true, classificationChanged: true, rankChanged: true } }).success).toBe(true);
    expect(schema.safeParse({ rules: { unknownRule: true } }).success).toBe(false);
    expect(schema.safeParse({ rules: { scoreDrop: "yes" } }).success).toBe(false);
    expect(schema.safeParse({ email: "true" }).success).toBe(false);
    expect(schema.safeParse({ timezone: "" }).success).toBe(false);
    expect(schema.safeParse({ timezone: "a".repeat(64) }).success).toBe(true);
    expect(schema.safeParse({ timezone: "a".repeat(65) }).success).toBe(false);
    expect(schema.safeParse({ timezone: 5 }).success).toBe(false);
  });
});

describe("update_notifications: output shape", () => {
  it("posts rules, emailEnabled and timezone to /notifications/settings and returns the new view with a summary", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view({ email: { enabled: true, address: "ada@example.com" }, timezone: "Europe/London" }) }));
    const answer = await run({ rules: { scoreDrop: false }, email: true, timezone: "Europe/London" }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/settings`);
    expect(calls[0].init?.method).toBe("POST");
    expect(sent(calls[0])).toEqual({ rules: { scoreDrop: false }, emailEnabled: true, timezone: "Europe/London" });
    expect(answer).toMatchObject({ ok: true, timezone: "Europe/London", email: { enabled: true } });
    expect(answer.summary).toContain("email on");
    expect(Object.keys(answer)).toEqual(expect.arrayContaining(["rules", "email", "telegram", "schedules", "limits", "summary"]));
  });

  it("sends only what was given", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    await run({ email: false }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ emailEnabled: false });
    await run({ rules: { rankChanged: true } }, { relayAs: USER_A });
    expect(sent(calls[1])).toEqual({ rules: { rankChanged: true } });
  });

  it("does not send undefined rules, and trims the timezone", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    await run({ rules: { scoreDrop: undefined, blacklisted: false }, timezone: " Europe/Rome " }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ rules: { scoreDrop: undefined, blacklisted: false }, timezone: "Europe/Rome" });
    expect(calls[0].init?.body).not.toContain("scoreDrop");
  });
});

describe("update_notifications: timezone", () => {
  it("refuses a blank timezone with a clear error, before any upstream call, alone or beside other fields", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    for (const args of [{ timezone: "" }, { timezone: "   " }, { email: true, timezone: "\t" }]) {
      expect(await run(args, { relayAs: USER_A }), JSON.stringify(args)).toMatchObject({ ok: false, status: 400, code: "invalid_input", error: expect.stringContaining("must not be blank") });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses a blank timezone at the schema and accepts a padded one", () => {
    for (const timezone of ["", " ", "   "]) expect(schema.safeParse({ timezone }).success, JSON.stringify(timezone)).toBe(false);
    const parsed = schema.safeParse({ timezone: "  Europe/Rome " });
    expect(parsed.success && parsed.data.timezone).toBe("Europe/Rome");
  });

  it("through /mcp a blank timezone is rejected before any upstream call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    const { body } = await call({ timezone: "  " });
    expect(failed(body)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("sends the trimmed timezone and says that every schedule moved with it", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view({ timezone: "UTC" }) }));
    const answer = await run({ timezone: " UTC " }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ timezone: "UTC" });
    expect(answer.next).toContain("every schedule");
  });

  it("explains a 400 for an offset timezone: IANA names only", async () => {
    dashboard(() => Response.json({ ok: false, error: "unknown timezone", code: "invalid_input" }, { status: 400 }));
    expect((await run({ timezone: "+03:00" }, { relayAs: USER_A })).hint).toContain("an offset such as +03:00 is not accepted");
  });

  it("explains 429 rate_limited for settings writes with retryAfterSeconds, and 413", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", code: "rate_limited", retryAfterSeconds: 900 }, { status: 429 }));
    const limited = await run({ email: true }, { relayAs: USER_A });
    expect(limited).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 900 });
    expect(limited.hint).toContain("60 settings or schedule changes an hour");
    dashboard(() => Response.json({ ok: false, error: "big", code: "payload_too_large" }, { status: 413 }));
    expect(await run({ email: true }, { relayAs: USER_A })).toMatchObject({ status: 413, code: "payload_too_large" });
  });

  it("says in its description that changing the timezone moves all schedules", () => {
    expect(MCP_TOOLS.update_notifications.description).toContain("moves EVERY schedule");
  });
});

describe("update_notifications: input edge cases", () => {
  it("refuses an empty call before any upstream call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    for (const args of [{}, { rules: {} }, { rules: { scoreDrop: undefined } }]) {
      expect(await run(args, { relayAs: USER_A }), JSON.stringify(args)).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("Nothing to change") });
    }
    expect(calls).toHaveLength(0);
  });

  it("an empty call is refused even with nobody to relay for (no upstream call either way)", async () => {
    const calls = dashboard(() => Response.json({ ok: true }));
    expect(await run({}, {})).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("passes unicode and odd timezone text through for the backend to refuse (invalid_input 400)", async () => {
    dashboard(() => Response.json({ ok: false, error: "bad timezone", code: "invalid_input" }, { status: 400 }));
    const answer = await run({ timezone: "Mars/Olympus 🌍" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 400, code: "invalid_input" });
    expect(answer.hint).toContain("IANA");
  });

  it("false values count as a change (email false, a rule false)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    expect((await run({ email: false }, { relayAs: USER_A })).ok).toBe(true);
    expect((await run({ rules: { scoreDrop: false } }, { relayAs: USER_A })).ok).toBe(true);
    expect(calls).toHaveLength(2);
  });
});

describe("update_notifications: upstream failures", () => {
  const args = { email: true };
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

describe("update_notifications: auth and ownership", () => {
  const args = { email: true };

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

describe("update_notifications: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, notifications: view() }, { status: 200 });

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(okAnswer);
    const { body } = await call({ email: true });
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(okAnswer);
    await call({ email: true }, "nfw_mcp_b");
    expect(headerOf(calls[calls.length - 1], "X-NFW-Client-IP")).toBe(USER_B);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({ email: true }, "nfw_mcp_anon");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const { body } = await call({ email: true });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard(okAnswer);
    for (const args of [{ rules: { nope: true } }, { rules: { scoreDrop: "yes" } }, { email: "true" }, { timezone: "" }, { timezone: "a".repeat(65) }, { timezone: 5 }, { rules: "all" }]) {
      const { body } = await call(args);
      expect(failed(body), JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing key without a dashboard call", async () => {
    const calls = dashboard(okAnswer);
    expect((await call({ email: true }, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({ email: true }, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

describe("update_notifications: through /mcp (empty call)", () => {
  it("answers an empty call as an error result without a dashboard call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, notifications: view() }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});
