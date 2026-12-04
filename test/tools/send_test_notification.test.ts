import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * send_test_notification: a test message to one channel (POST /notifications/test). Everything is mocked: the dashboard is stubbed with `fetch`,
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

const run = tools.sendTestNotification as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.send_test_notification.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "send_test_notification", args, token);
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

describe("send_test_notification: definition", () => {
  it("is a writing tool, not destructive, open world (a real message leaves our systems)", () => {
    expect(toolAnnotations("send_test_notification")).toEqual({ title: MCP_TOOLS.send_test_notification.title, readOnlyHint: false, destructiveHint: false, openWorldHint: true });
  });

  it("says an email test works with email off, that channel_not_connected is Telegram only, the 503 variants, and that a failed send keeps the allowance", () => {
    const text = MCP_TOOLS.send_test_notification.description;
    expect(text).toContain("works even while email notifications are off");
    expect(text).toContain("channel_not_connected (409, Telegram only)");
    expect(text).toContain("telegram_unavailable or email_unavailable (503)");
    expect(text).toContain("does not use up the allowance");
  });

  it("needs a channel that is telegram or email, nothing else", () => {
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ channel: "telegram" }).success).toBe(true);
    expect(schema.safeParse({ channel: "email" }).success).toBe(true);
    for (const channel of ["sms", "", "EMAIL", "Telegram", 5, null, ["email"]]) expect(schema.safeParse({ channel }).success, String(channel)).toBe(false);
  });
});

describe("send_test_notification: output shape", () => {
  it("posts the channel to /notifications/test and says the test was sent", async () => {
    const calls = dashboard(() => Response.json({ ok: true, sent: { channel: "telegram" } }));
    const answer = await run({ channel: "telegram" }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/test`);
    expect(calls[0].init?.method).toBe("POST");
    expect(sent(calls[0])).toEqual({ channel: "telegram" });
    expect(answer).toEqual({ ok: true, sent: { channel: "telegram" }, message: "A test notification was sent to telegram.", next: "Ask the person to confirm it arrived." });
  });

  it("names the email channel in the answer", async () => {
    dashboard(() => Response.json({ ok: true, sent: { channel: "email" } }));
    expect((await run({ channel: "email" }, { relayAs: USER_A })).message).toContain("email");
  });

  it("sends a test every time it is asked (nothing is cached)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, sent: { channel: "telegram" } }));
    await run({ channel: "telegram" }, { relayAs: USER_A });
    await run({ channel: "telegram" }, { relayAs: USER_A });
    expect(calls).toHaveLength(2);
  });
});

describe("send_test_notification: dedicated refusals", () => {
  it("explains 409 channel_not_connected as Telegram only: connect Telegram, an email test needs no setup", async () => {
    dashboard(() => Response.json({ ok: false, error: "Telegram is not connected", code: "channel_not_connected" }, { status: 409 }));
    const answer = await run({ channel: "telegram" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 409, code: "channel_not_connected" });
    expect(answer.hint).toContain("connect_telegram");
    expect(answer.hint).toContain("Telegram only");
    expect(answer.hint).not.toContain("turn email on");
  });

  it("sends an email test while email notifications are off: the request is the same, nothing is asked first", async () => {
    const calls = dashboard(() => Response.json({ ok: true, sent: { channel: "email" } }));
    const answer = await run({ channel: "email" }, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(answer.ok).toBe(true);
    expect(answer.message).toContain("works even while email notifications are off");
  });

  it("explains 503 email_unavailable (no mailer): Telegram still works, no retry loop", async () => {
    dashboard(() => Response.json({ ok: false, error: "no mailer", code: "email_unavailable" }, { status: 503 }));
    const answer = await run({ channel: "email" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 503, code: "email_unavailable" });
    expect(answer.hint).toContain("cannot send email");
    expect(answer.hint).toContain("Telegram still works");
  });

  it("explains 503 telegram_unavailable with retryAfterSeconds from the body, and from Retry-After", async () => {
    dashboard(() => Response.json({ ok: false, error: "bot down", code: "telegram_unavailable", retryAfterSeconds: 30 }, { status: 503 }));
    const answer = await run({ channel: "telegram" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 503, code: "telegram_unavailable", retryAfterSeconds: 30 });
    expect(answer.hint).toContain("email");
    dashboard(() => Response.json({ ok: false, error: "bot down", code: "telegram_unavailable" }, { status: 503, headers: { "Retry-After": "12" } }));
    expect(await run({ channel: "telegram" }, { relayAs: USER_A })).toMatchObject({ status: 503, code: "telegram_unavailable", retryAfterSeconds: 12 });
  });

  it("says in the 502 hint that a failed send does not use up the hourly allowance", async () => {
    dashboard(() => Response.json({ ok: false, error: "refused", code: "send_failed" }, { status: 502 }));
    expect((await run({ channel: "telegram" }, { relayAs: USER_A })).hint).toContain("did not use up the hourly allowance");
  });

  it("passes a 413 payload_too_large with its code and a hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "too big", code: "payload_too_large" }, { status: 413 }));
    expect(await run({ channel: "telegram" }, { relayAs: USER_A })).toMatchObject({ ok: false, status: 413, code: "payload_too_large", hint: expect.stringContaining("16 KiB") });
  });

  it("explains 429 rate_limited with 5 tests an hour and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "Too many tests", code: "rate_limited", retryAfterSeconds: 1800 }, { status: 429 }));
    const answer = await run({ channel: "email" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 1800 });
    expect(answer.hint).toContain("5 test notifications");
  });

  it("explains 502 send_failed", async () => {
    dashboard(() => Response.json({ ok: false, error: "Telegram refused", code: "send_failed" }, { status: 502 }));
    const answer = await run({ channel: "telegram" }, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 502, code: "send_failed" });
    expect(answer.hint).toContain("could not be delivered");
  });
});

describe("send_test_notification: input edge cases", () => {
  it("does not call the dashboard from the schema check alone: the handler passes the channel as given", async () => {
    const calls = dashboard(() => Response.json({ ok: true, sent: { channel: "email" } }));
    await run({ channel: "email" }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({ channel: "email" });
  });

  it("calls an answer without the sent channel unreachable", async () => {
    dashboard(() => Response.json({ ok: true, sent: {} }));
    expect(await run({ channel: "email" }, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
  });
});

describe("send_test_notification: upstream failures", () => {
  const args = { channel: "telegram" };
  const ok = () => Response.json({ ok: true, sent: { channel: "telegram" } }, { status: 200 });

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

describe("send_test_notification: auth and ownership", () => {
  const args = { channel: "telegram" };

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

describe("send_test_notification: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, sent: { channel: "telegram" } }, { status: 200 });

  it("returns text and structured content that agree, with isError false", async () => {
    dashboard(okAnswer);
    const { body } = await call({ channel: "telegram" });
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("relays the signed in caller from the key", async () => {
    const calls = dashboard(okAnswer);
    await call({ channel: "telegram" }, "nfw_mcp_b");
    expect(headerOf(calls[calls.length - 1], "X-NFW-Client-IP")).toBe(USER_B);
  });

  it("marks sign_in_required as an error for an anonymous key", async () => {
    dashboard(() => Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 }));
    const { body } = await call({ channel: "telegram" }, "nfw_mcp_anon");
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, code: "sign_in_required" });
  });

  it("marks a 429 as an error and keeps retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 30 }, { status: 429 }));
    const { body } = await call({ channel: "telegram" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 30 });
  });

  it("rejects invalid arguments before any dashboard call", async () => {
    const calls = dashboard(okAnswer);
    for (const args of [{}, { channel: "sms" }, { channel: "" }, { channel: "EMAIL" }, { channel: 5 }, { channel: null }]) {
      const { body } = await call(args);
      expect(failed(body), JSON.stringify(args).slice(0, 60)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown or missing key without a dashboard call", async () => {
    const calls = dashboard(okAnswer);
    expect((await call({ channel: "telegram" }, "nfw_mcp_unknown")).res.status).toBe(401);
    expect((await call({ channel: "telegram" }, null)).res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
