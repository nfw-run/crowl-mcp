import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";
import { CALLERS, KEY_ANON, USER_A, USER_B, callMcp, dashboard, failed, headerOf, schedule, sent, view, type Loose } from "../helpers/notifications.js";

/**
 * connect_telegram: a single use Telegram deep link (POST /notifications/telegram/link). Everything is mocked: the dashboard is stubbed with `fetch`,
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

const run = tools.connectTelegram as unknown as (args: Loose, context: Loose) => Promise<Loose>;
const schema = z.object(MCP_TOOLS.connect_telegram.input);
const call = (args: unknown, token: string | null = "nfw_mcp_a") => callMcp(mcpHandler, "connect_telegram", args, token);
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

describe("connect_telegram: definition", () => {
  it("is a writing tool, not destructive, closed world, with no input", () => {
    expect(toolAnnotations("connect_telegram")).toEqual({ title: MCP_TOOLS.connect_telegram.title, readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(Object.keys(MCP_TOOLS.connect_telegram.input)).toEqual([]);
  });
});

describe("connect_telegram: output shape", () => {
  it("posts to /notifications/telegram/link and returns the deep link, its expiry and what to do next", async () => {
    const calls = dashboard(() => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }));
    const answer = await run({}, { relayAs: USER_A });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/notifications/telegram/link`);
    expect(calls[0].init?.method).toBe("POST");
    expect(sent(calls[0])).toEqual({});
    expect(answer).toMatchObject({ ok: true, deepLink: "https://t.me/crowl_bot?start=abc123", expiresAt: "2026-12-03T10:15:00.000Z" });
    expect(answer.message).toContain("https://t.me/crowl_bot?start=abc123");
    expect(answer.message).toContain("works once");
    expect(answer.message).toContain("2026-12-03T10:15:00.000Z");
    expect(answer.next).toContain("get_notifications");
  });

  it("does not repeat the bare code as a field of its own", async () => {
    dashboard(() => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }));
    expect(Object.keys(await run({}, { relayAs: USER_A })).sort()).toEqual(["deepLink", "expiresAt", "message", "next", "ok"]);
  });

  it("asks the backend again every time (a new call replaces the old link, nothing is cached)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }));
    await run({}, { relayAs: USER_A });
    await run({}, { relayAs: USER_A });
    expect(calls).toHaveLength(2);
  });
});

describe("connect_telegram: input edge cases", () => {
  it("takes no input and ignores unknown arguments", async () => {
    expect(schema.safeParse({}).success).toBe(true);
    const calls = dashboard(() => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }));
    await run({ extra: "x" }, { relayAs: USER_A });
    expect(sent(calls[0])).toEqual({});
  });

  it("calls an answer without a link or without an expiry unreachable", async () => {
    dashboard(() => Response.json({ ok: true, telegram: { deepLink: "", code: "x", expiresAt: "2026-12-03T10:15:00.000Z" } }));
    expect(await run({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
    dashboard(() => Response.json({ ok: true, telegram: { deepLink: "https://t.me/x", code: "x" } }));
    expect(await run({}, { relayAs: USER_A })).toMatchObject({ ok: false, status: 503 });
  });

  it("keeps retryAfterSeconds of a temporarily unreachable bot (503 body, or Retry-After) and says to try again after it", async () => {
    dashboard(() => Response.json({ ok: false, error: "bot unreachable", code: "telegram_unavailable", retryAfterSeconds: 20 }, { status: 503 }));
    const answer = await run({}, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 503, code: "telegram_unavailable", retryAfterSeconds: 20 });
    expect(answer.hint).toContain("could not be reached just now");
    dashboard(() => Response.json({ ok: false, error: "bot unreachable", code: "telegram_unavailable" }, { status: 503, headers: { "Retry-After": "9" } }));
    expect(await run({}, { relayAs: USER_A })).toMatchObject({ status: 503, retryAfterSeconds: 9 });
  });

  it("words the 429 on link codes (10 an hour) with retryAfterSeconds", async () => {
    dashboard(() => Response.json({ ok: false, error: "too many", code: "rate_limited", retryAfterSeconds: 1200 }, { status: 429 }));
    const answer = await run({}, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 1200 });
    expect(answer.hint).toContain("10 Telegram links");
  });

  it("describes that a chat linked to another account is never taken over, and the 503 and 429 answers", () => {
    const text = MCP_TOOLS.connect_telegram.description;
    expect(text).toContain("never taken over");
    expect(text).toContain("retryAfterSeconds");
    expect(text).toContain("10 links an hour");
  });

  it("explains 503 telegram_unavailable: the bot is not configured, email still works", async () => {
    dashboard(() => Response.json({ ok: false, error: "Telegram is not configured", code: "telegram_unavailable" }, { status: 503 }));
    const answer = await run({}, { relayAs: USER_A });
    expect(answer).toMatchObject({ ok: false, status: 503, code: "telegram_unavailable" });
    expect(answer.hint).toContain("not configured");
    expect(answer.hint).toContain("email");
  });
});

describe("connect_telegram: upstream failures", () => {
  const args = {};
  const ok = () => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }, { status: 200 });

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

describe("connect_telegram: auth and ownership", () => {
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

describe("connect_telegram: through /mcp", () => {
  const okAnswer = () => Response.json({ ok: true, telegram: { deepLink: "https://t.me/crowl_bot?start=abc123", code: "abc123", expiresAt: "2026-12-03T10:15:00.000Z" } }, { status: 200 });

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
