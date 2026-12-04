import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToolName } from "../src/mcp/definitions.js";
import { fixture, fixtureFetch } from "./helpers/content.js";

/**
 * Ported from tests/mcp-analytics.test.ts of the website, then rewritten for
 * PostHog's MCP analytics SDK (`@posthog/mcp`, `src/mcp/analytics.ts`), which
 * replaced the hand made `mcp_tool_call` event.
 *
 * `posthog-node` is the real client with `capture` replaced (`helpers/posthog.ts`),
 * so the events below are exactly what would be handed to PostHog, after the
 * SDK's own pipeline and our `beforeSend`. The suite calls every tool the server
 * lists through the real `/mcp` route and expects exactly one `$mcp_tool_call`
 * per call (`ARGUMENTS` is typed over every tool name, so a tool added without
 * an entry here does not compile). It pins what an event may carry: never a
 * tool's arguments or answer (`request_quote` takes a person's details), no
 * person, no IP address, no token, key or email address in any string, and the
 * tool list unchanged.
 */

const { capture, tools } = vi.hoisted(() => ({
  capture: vi.fn((...event: [Record<string, unknown>]) => void event),
  tools: { getPricesThrows: false, throwMessage: "boom", recentQuotes: 0 },
}));

vi.mock("posthog-node", async (original) => (await import("./helpers/posthog.js")).fakePostHog(capture, await original()));
vi.mock("../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/mcp/auth.js")>()),
  introspect: async (key: string) =>
    key === "nfw_mcp_test"
      ? {
          active: true,
          caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" },
        }
      : { active: false, reason: "unknown", revoked: null },
}));
// The backend's contact lead route: `tools.recentQuotes` is how many requests the last hour already holds.
vi.mock("../src/core/backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/backend.js")>()),
  backend: async () => {
    const limited = tools.recentQuotes > 0;
    const body = limited
      ? { ok: false, error: "a request from this email was already received in the last hour", retryAfterSeconds: 600 }
      : { ok: true, lead: { id: 1, createdAt: new Date().toISOString() } };
    return { status: limited ? 429 : 201, ok: !limited, body, retryAfterSeconds: limited ? 600 : null, headers: new Headers() };
  },
}));
vi.mock("../src/mcp/tools.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/mcp/tools.js")>();
  return {
    ...original,
    getPrices: (args: Parameters<typeof original.getPrices>[0]) => {
      if (tools.getPricesThrows) throw new Error(tools.throwMessage);
      return original.getPrices(args);
    },
  };
});

const { MCP_TOOL_NAMES } = await import("../src/mcp/definitions.js");
const consentSentence = (locale: "en" | "it") => fixture("contact").consentSentence[locale];
const { mcpHandler: POST } = await import("../src/mcp/route.js");

/** Minimal valid arguments for every tool. Adding a tool to the server fails the build until it is added here. */
const ARGUMENTS: Record<McpToolName, Record<string, unknown>> = {
  start_audit: { url: "example.com" },
  run_check: { check: "ssl", url: "example.com" },
  get_check: { check: "ssl", checkId: "chk-1" },
  get_audit: { requestId: "req-1" },
  get_audit_screenshot: { requestId: "req-1", image: "final" },
  find_audit: { host: "example.com" },
  search_divisions: { term: "verona" },
  find_scan: { place: "Verona" },
  get_scan: { place: "Verona" },
  get_ai_crawlability_score_rules: {},
  get_methodology: {},
  get_scan_breakdown: { kind: "layers", place: "Verona" },
  rank_places: {},
  compare_places: { placeA: "Verona", placeB: "Padova" },
  get_trend: { place: "Verona" },
  get_prices: {},
  verify_domain: { domain: "example.com" },
  check_domain: { domain: "example.com" },
  list_domains: {},
  plan_infrastructure_scan: { domain: "example.com" },
  start_infrastructure_scan: { plan_id: "plan-1", confirm: true, domain: "example.com" },
  get_infrastructure_scan: { domain: "example.com" },
  get_vulnerabilities: { audit: "req-1" },
  get_security_report: { audit: "req-1" },
  get_security_score_rules: {},
  lookup_cve: { id: "CVE-2024-0001" },
  get_notifications: {},
  update_notifications: { email: true },
  connect_telegram: {},
  disconnect_telegram: {},
  send_test_notification: { channel: "email" },
  schedule_audit: { url: "example.com" },
  unschedule_audit: { schedule_id: "sch-1" },
  request_quote: { name: "Ada Rossi", email: "ada@example.com", message: "Please quote the fixes." },
};

const call = async (name: string, args: Record<string, unknown>) => {
  const response = await POST(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return response.json();
};

/** After `vi.resetModules()` the content client is a new one: give it the fixtures again. */
const freshContent = async () => {
  const { createContentClient } = await import("../src/content/client.js");
  const { setContentClient } = await import("../src/content/index.js");
  setContentClient(createContentClient({ baseUrl: "https://content.test", fetch: fixtureFetch() }));
};

type Sent = { event: string; distinctId?: string; properties: Record<string, unknown>; options?: Record<string, unknown> };
const sentEvents = () => capture.mock.calls.map(([event]) => event as unknown as Sent);
const toolCalls = () => sentEvents().filter((sent) => sent.event === "$mcp_tool_call");
const everythingSent = () => JSON.stringify(capture.mock.calls);

/** The SDK hands its events over after the answer is built: wait for as many tool calls as were made. */
const sentToolCalls = async (count: number) => {
  await vi.waitFor(() => expect(toolCalls()).toHaveLength(count));
  return toolCalls();
};

/** What an event may carry besides the SDK's own `$` properties. */
const OUR_PROPERTIES = ["outcome", "status"];

const INITIALIZE = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "9.9" } } };
const rawPost = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test", ...headers },
      body: JSON.stringify(body),
    }),
  );

const agreed = () => ({ ...ARGUMENTS.request_quote, service: "SEO", consent: true, consentText: consentSentence("en") });

beforeEach(async () => {
  capture.mockClear();
  tools.getPricesThrows = false;
  tools.throwMessage = "boom";
  tools.recentQuotes = 0;
  (await import("../src/core/diagnostics.js")).resetWarnings();
  vi.stubEnv("POSTHOG_PROJECT_TOKEN", "phc_test");
  vi.stubEnv("POSTHOG_HOST", "https://eu.i.posthog.com");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:TEST");
  vi.stubEnv("TELEGRAM_CHANNEL_ID", "-100123");
  // The dashboard and Telegram both answer through fetch.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, result: { message_id: 1 } }, { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const post = (body: unknown) =>
  POST(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
      body: JSON.stringify(body),
    }),
  ).then((response) => response.json());

describe("MCP tool call tracking", () => {
  it("has arguments for exactly the tools the server has", () => {
    expect(Object.keys(ARGUMENTS).sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });

  it.each(MCP_TOOL_NAMES)("counts one $mcp_tool_call for %s", async (name) => {
    await call(name, ARGUMENTS[name]);
    const [sent] = await sentToolCalls(1);
    expect(sent.properties).toMatchObject({
      $mcp_tool_name: name,
      $mcp_is_error: expect.any(Boolean),
      $mcp_duration_ms: expect.any(Number),
      outcome: expect.any(String),
      $ip: null,
    });
    expect(sent.options).toMatchObject({ process_person_profile: false });
  });

  it("counts every tool exactly once when all of them are called in turn", async () => {
    for (const name of MCP_TOOL_NAMES) await call(name, ARGUMENTS[name]);
    const sent = await sentToolCalls(MCP_TOOL_NAMES.length);
    expect(sent.map((event) => event.properties.$mcp_tool_name)).toEqual(MCP_TOOL_NAMES);
  });

  it("counts a tool that throws, as an error, and still lets the SDK answer", async () => {
    tools.getPricesThrows = true;
    const body = await call("get_prices", {});
    expect(body.result.isError).toBe(true);
    const [sent] = await sentToolCalls(1);
    expect(sent.properties).toMatchObject({ $mcp_tool_name: "get_prices", $mcp_is_error: true, outcome: "error" });
    await vi.waitFor(() => expect(sentEvents().some((event) => event.event === "$exception")).toBe(true));
  });

  it("keeps a token, a key or an email address out of an exception, whatever the error says", async () => {
    tools.getPricesThrows = true;
    tools.throwMessage = "failed for ada@example.com with nfw_mcp_secret123 and Bearer nfw_at_other456";
    await call("get_prices", {});
    await vi.waitFor(() => expect(sentEvents().some((event) => event.event === "$exception")).toBe(true));
    const everything = everythingSent();
    for (const secret of ["ada@example.com", "nfw_mcp_secret123", "nfw_at_other456"]) expect(everything).not.toContain(secret);
  });

  it("sends no error message: an exception that echoes a URL and an email reaches PostHog without either", async () => {
    tools.getPricesThrows = true;
    tools.throwMessage = "bad input https://www.nfw.run/x from ada@example.com";
    await call("get_prices", {});
    await vi.waitFor(() => expect(sentEvents().some((event) => event.event === "$exception")).toBe(true));
    const everything = everythingSent();
    for (const leaked of ["https://www.nfw.run/x", "ada@example.com", "bad input"]) expect(everything).not.toContain(leaked);
    const exception = sentEvents().find((event) => event.event === "$exception")!;
    const list = exception.properties.$exception_list as { value: string }[];
    expect(list.every((entry) => entry.value === "[message removed]")).toBe(true);
  });

  it("sends no $exception for a refusal: it is an answer, counted in the tool call", async () => {
    await call("request_quote", ARGUMENTS.request_quote);
    const [sent] = await sentToolCalls(1);
    expect(sent.properties).toMatchObject({ $mcp_is_error: true, outcome: "consent_required" });
    // Give a late event the time to arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sentEvents().filter((event) => event.event === "$exception")).toEqual([]);
  });

  it("sends no host and no argument value of a call, only the argument names", async () => {
    await call("find_audit", { host: "https://www.NFW.run/page?x=1", extra: "secret-value" });
    const [sent] = await sentToolCalls(1);
    expect(sent.properties).not.toHaveProperty("host");
    expect(sent.properties.$mcp_input_keys).toEqual(["host", "[redacted]"]);
    const everything = everythingSent();
    for (const value of ["nfw.run/page", "x=1", "secret-value", "NFW.run"]) expect(everything).not.toContain(value);
  });

  it("never sends a tool's arguments or answer, nor anything a person typed into request_quote", async () => {
    await call("request_quote", agreed());
    await sentToolCalls(1);
    const sent = sentEvents();
    for (const event of sent) {
      expect(Object.keys(event.properties).filter((key) => !key.startsWith("$") && !OUR_PROPERTIES.includes(key))).toEqual([]);
      for (const forbidden of ["$mcp_parameters", "$mcp_response", "$mcp_intent", "$mcp_conversation_id", "$mcp_llm_model", "$set", "$set_once"]) {
        expect(event.properties).not.toHaveProperty(forbidden);
      }
    }
    const everything = everythingSent();
    for (const personal of ["Ada", "ada@example.com", "quote the fixes", "SEO"]) expect(everything).not.toContain(personal);
  });

  it("creates no person and sends no IP address, on any event", async () => {
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "9.9" } } });
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await call("get_prices", {});
    await sentToolCalls(1);
    const sent = sentEvents();
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (const event of sent) {
      expect(event.options).toMatchObject({ process_person_profile: false });
      expect(event.properties.$ip).toBeNull();
      expect(event.properties.$geoip_disable).toBe(true);
    }
  });

  it("sends the handshake and the tool listing, with the client's name and version, and the listing carries tool names only", async () => {
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "9.9" } } });
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await vi.waitFor(() => expect(sentEvents().map((event) => event.event)).toEqual(expect.arrayContaining(["$mcp_initialize", "$mcp_tools_list"])));
    const names = sentEvents().find((event) => event.event === "$mcp_tools_list")!.properties.$mcp_listed_tool_names;
    expect(names).toEqual(MCP_TOOL_NAMES);
    expect(sentEvents().find((event) => event.event === "$mcp_initialize")!.properties).toMatchObject({ $mcp_client_name: "test-client", $mcp_client_version: "9.9" });
  });

  it("adds no argument to any tool: the list is the one without analytics", async () => {
    const body = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    for (const tool of body.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[]) {
      for (const injected of ["context", "llm_model", "conversation_id"]) expect(tool.inputSchema.properties ?? {}).not.toHaveProperty(injected);
    }
    expect((body.result.tools as { name: string }[]).map((tool) => tool.name)).toEqual(MCP_TOOL_NAMES);
  });

  it("tells the outcomes of request_quote apart", async () => {
    await call("request_quote", ARGUMENTS.request_quote);
    await call("request_quote", { ...agreed(), email: "not-an-email" });
    await call("request_quote", agreed());
    const sent = await sentToolCalls(3);
    expect(sent.map((event) => event.properties.outcome)).toEqual(["consent_required", "refused", "stored"]);
  });

  it("counts a rate limited request as rate_limited, with its status", async () => {
    tools.recentQuotes = 1;
    const body = await call("request_quote", agreed());
    expect(body.result.structuredContent).toMatchObject({ status: 429 });
    const [sent] = await sentToolCalls(1);
    expect(sent.properties).toMatchObject({ $mcp_tool_name: "request_quote", $mcp_is_error: true, status: 429, outcome: "rate_limited" });
  });

  it("counts an input the schema refuses as invalid_input", async () => {
    await call("find_audit", {});
    const [sent] = await sentToolCalls(1);
    expect(sent.properties.outcome).toBe("invalid_input");
  });

  it("does nothing, and breaks nothing, when PostHog is not configured", async () => {
    vi.resetModules();
    await freshContent();
    vi.stubEnv("POSTHOG_PROJECT_TOKEN", "");
    const { mcpHandler: unconfigured } = await import("../src/mcp/route.js");
    const response = await unconfigured(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_prices", arguments: {} } }),
      }),
    );
    expect((await response.json()).result.isError).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(capture).not.toHaveBeenCalled();
  });

  it("sends nothing in development", async () => {
    vi.resetModules();
    await freshContent();
    vi.stubEnv("NODE_ENV", "development");
    const { mcpHandler: dev } = await import("../src/mcp/route.js");
    await dev(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_prices", arguments: {} } }),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(capture).not.toHaveBeenCalled();
  });

  it("does not let a failing PostHog break the call", async () => {
    capture.mockImplementationOnce(() => {
      throw new Error("posthog down");
    });
    const body = await call("get_prices", {});
    expect(body.result.isError).toBe(false);
  });
});

describe("anonymous events", () => {
  const allSdkEvents = async () => {
    const resources = (await post({ jsonrpc: "2.0", id: 20, method: "resources/list" })).result.resources as { uri: string }[];
    await rawPost(INITIALIZE, { "User-Agent": "Claude-Test/1.0 (ada@example.com)" });
    await post({ jsonrpc: "2.0", id: 21, method: "tools/list" });
    await post({ jsonrpc: "2.0", id: 22, method: "resources/read", params: { uri: resources[0].uri } });
    await post({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "not_a_tool", arguments: { q: "typed by a person" } } });
    await call("find_audit", { host: "example.com" });
    tools.getPricesThrows = true;
    await call("get_prices", {});
    await vi.waitFor(() => expect(sentEvents().some((event) => event.event === "$exception")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    return sentEvents().filter((event) => event.event !== "mcp_server_warning");
  };

  it("keeps every captured event inside the allow list: event name and property names", async () => {
    const { ALLOWED_PROPERTIES } = await import("../src/mcp/analytics.js");
    const sent = await allSdkEvents();
    expect(new Set(sent.map((event) => event.event))).toEqual(new Set(["$mcp_initialize", "$mcp_tools_list", "$mcp_resources_list", "$mcp_resource_read", "$mcp_tool_call", "$exception"]));
    for (const event of sent) {
      expect(Object.keys(ALLOWED_PROPERTIES)).toContain(event.event);
      const extra = Object.keys(event.properties).filter((name) => !ALLOWED_PROPERTIES[event.event].includes(name));
      expect(extra, event.event).toEqual([]);
    }
  });

  it("has no session, window, conversation, user agent or header value anywhere, and one constant distinct id", async () => {
    const sent = await allSdkEvents();
    for (const event of sent) {
      expect(event.distinctId).toBe("mcp-server");
      expect(Object.keys(event.properties).filter((name) => /session|window|conversation|user_agent/i.test(name))).toEqual([]);
      expect(event.options).toEqual({ process_person_profile: false });
      expect(event).not.toHaveProperty("$set");
    }
    const everything = everythingSent();
    for (const raw of ["Claude-Test", "ses_", "typed by a person", "not_a_tool"]) expect(everything).not.toContain(raw);
  });

  it("sends a resource read only for our own methodology addresses", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    const read = (name: unknown) => sanitizeEvent({ event: "$mcp_resource_read", properties: { $mcp_resource_name: name } });
    expect(read("nfw://methodology/layers")).not.toBeNull();
    expect(read("nfw://methodology/whatever-a-caller-typed")).toBeNull();
  });
});

describe("no session header", () => {
  it("is never on a response, the initialize included, and a request that sends one is answered as before", async () => {
    const plain = await rawPost(INITIALIZE);
    expect(plain.headers.has("mcp-session-id")).toBe(false);
    const sentOne = await rawPost(INITIALIZE, { "Mcp-Session-Id": "caller-made-id" });
    expect(sentOne.headers.has("mcp-session-id")).toBe(false);
    expect(sentOne.status).toBe(plain.status);
    expect(await sentOne.json()).toEqual(await plain.json());
    for (const body of [{ jsonrpc: "2.0", id: 2, method: "tools/list" }, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_prices", arguments: {} } }]) {
      const withHeader = await rawPost(body, { "Mcp-Session-Id": "caller-made-id" });
      expect(withHeader.status).toBe(200);
      expect(withHeader.headers.has("mcp-session-id")).toBe(false);
    }
  });

  it("is stripped from a response the transport gave one", async () => {
    const { withoutSessionHeader } = await import("../src/mcp/route.js");
    const out = withoutSessionHeader(new Response("{}", { status: 200, headers: { "Mcp-Session-Id": "x", "Content-Type": "application/json" } }));
    expect(out.headers.has("mcp-session-id")).toBe(false);
    expect(out.headers.get("content-type")).toBe("application/json");
  });
});

describe("sanitizeEvent", () => {
  const event = (properties: Record<string, unknown>, name = "$mcp_tool_call") => ({ event: name, distinct_id: "ses_1", properties });

  it("deletes the arguments, the answer, the session and the person, and keeps outcome and status", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    const out = sanitizeEvent(
      event({
        $mcp_tool_name: "find_audit",
        $mcp_parameters: { request: { method: "tools/call", params: { name: "find_audit", arguments: { host: "https://www.nfw.run/x?key=nfw_mcp_abc" } } } },
        $mcp_response: { structuredContent: { ok: false, status: 429 }, isError: true },
        $mcp_is_error: true,
        $mcp_client_user_agent: "UA/1.0",
        $session_id: "ses_1",
        $mcp_session_source: "generated",
        $window_id: "w",
        $set: { email: "ada@example.com" },
      }),
    )!;
    expect(out.properties).toEqual({
      $mcp_tool_name: "find_audit",
      $mcp_is_error: true,
      outcome: "rate_limited",
      status: 429,
      $ip: null,
      $geoip_disable: true,
      $process_person_profile: false,
    });
    expect(out.distinct_id).toBe("mcp-server");
    expect(out.options).toEqual({ process_person_profile: false });
  });

  it("drops an event that is not on the list", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    for (const name of ["$mcp_unknown_tool", "$mcp_prompt_get", "$mcp_feedback", "$identify", "$pageview"]) expect(sanitizeEvent(event({}, name))).toBeNull();
  });

  it("redacts tokens, keys and emails in any string, deep, and cuts long ones", async () => {
    const { scrub, sanitizeEvent } = await import("../src/mcp/analytics.js");
    expect(scrub("a nfw_mcp_abc-123 b nfw_at_x.y c ada@example.com d")).toBe("a [redacted] b [redacted] c [redacted] d");
    expect(scrub("x".repeat(500))).toHaveLength(303);
    const out = sanitizeEvent(event({ $exception_list: [{ value: "bad ada@example.com", stacktrace: { frames: [{ filename: "a.js" }] } }] }, "$exception"))!;
    expect(JSON.stringify(out)).not.toContain("ada@example.com");
  });

  it("keeps only type and frame locations of an exception", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    const out = sanitizeEvent(
      event(
        {
          $exception_list: [
            { type: "TypeError", value: "see https://www.nfw.run/x ada@example.com", stacktrace: { type: "raw", frames: [{ filename: "a.js", function: "f", lineno: 3, colno: 4, in_app: true, context_line: "const k = secret", pre_context: ["a"], post_context: ["b"], vars: { u: "v" } }] } },
          ],
        },
        "$exception",
      ),
    )!;
    expect(out.properties.$exception_list).toEqual([{ value: "[message removed]", type: "TypeError", stacktrace: { type: "raw", frames: [{ filename: "a.js", function: "f", lineno: 3, colno: 4, in_app: true }] } }]);
  });

  it("drops the $exception of a refusal and keeps one of a fault", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    expect(sanitizeEvent(event({ $exception_list: [{ value: '{\n  "ok": false,\n  "status": 429\n}' }] }, "$exception"))).toBeNull();
    expect(sanitizeEvent(event({ $exception_list: [{ value: "TypeError: x is undefined" }] }, "$exception"))).not.toBeNull();
  });

  it("keeps the client's name and version only when they look like a name, else `other`", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    const sent = (name: unknown, version: unknown) => sanitizeEvent(event({ $mcp_client_name: name, $mcp_client_version: version }, "$mcp_initialize"))!.properties;
    expect(sent("claude-ai", "0.1.0")).toMatchObject({ $mcp_client_name: "claude-ai", $mcp_client_version: "0.1.0" });
    expect(sent("Claude Code (VS Code)", "2.1.4+build/7")).toMatchObject({ $mcp_client_name: "Claude Code (VS Code)", $mcp_client_version: "2.1.4+build/7" });
    for (const bad of ["ada@example.com says hi", "x".repeat(61), "", "a;b", "<script>", "line\nbreak", 42, null]) {
      expect(sent(bad, "1.0"), String(bad)).toMatchObject({ $mcp_client_name: "other" });
      expect(sent("ok", bad), String(bad)).toMatchObject({ $mcp_client_version: "other" });
    }
    expect(sent("x".repeat(60), "1")).toMatchObject({ $mcp_client_name: "x".repeat(60) });
  });

  it("sends a stack frame as a path inside the app, never an absolute path, and no abs_path", async () => {
    const { sanitizeEvent, relativeFilename } = await import("../src/mcp/analytics.js");
    const frame = (filename: string) => ({ filename, abs_path: `/home/nfwmcp/${filename}`, function: "f", lineno: 1, colno: 2, in_app: true });
    const out = sanitizeEvent(
      event(
        {
          $exception_list: [
            {
              type: "TypeError",
              stacktrace: {
                frames: [
                  frame("/opt/nfw-audit-mcp/dist/mcp/tools.js"),
                  frame("/opt/nfw-audit-mcp/src/mcp/tools.ts"),
                  frame("file:///opt/nfw-audit-mcp/node_modules/zod/v4/core/parse.js"),
                  frame("C:\\Users\\someone\\app\\node_modules\\@posthog\\mcp\\dist\\index.js"),
                  frame("node:internal/process/task_queues"),
                  frame("/var/lib/nfwmcp/elsewhere/helper.js"),
                ],
              },
            },
          ],
        },
        "$exception",
      ),
    )!;
    const frames = (out.properties.$exception_list as { stacktrace: { frames: Record<string, unknown>[] } }[])[0].stacktrace.frames;
    expect(frames.map((f) => f.filename)).toEqual([
      "src/mcp/tools.js",
      "src/mcp/tools.ts",
      "node_modules/zod/v4/core/parse.js",
      "node_modules/@posthog/mcp/dist/index.js",
      "node:internal/process/task_queues",
      "helper.js",
    ]);
    for (const f of frames) expect(f).not.toHaveProperty("abs_path");
    expect(JSON.stringify(out)).not.toMatch(/\/home|\/opt|\/var|Users|someone/);
    expect(relativeFilename(undefined)).toBeUndefined();
    expect(relativeFilename("")).toBeUndefined();
  });

  it("sends no $exception for input that failed validation: it is counted as invalid_input on the tool call", async () => {
    const { sanitizeEvent } = await import("../src/mcp/analytics.js");
    for (const value of ["MCP error -32602: Input validation error: Invalid arguments for tool get_audit", "Input validation error: url is required", "Invalid arguments for tool start_audit: ..."]) {
      expect(sanitizeEvent(event({ $exception_list: [{ value }] }, "$exception")), value).toBeNull();
    }
    expect(sanitizeEvent(event({ $exception_list: [{ value: "TypeError: validation of x failed in our code" }] }, "$exception"))).not.toBeNull();
    const call = sanitizeEvent(event({ $mcp_tool_name: "start_audit", $mcp_is_error: true, $mcp_error_type: "validation" }, "$mcp_tool_call"))!;
    expect(call.properties.outcome).toBe("invalid_input");
  });
});

describe("server warnings", () => {
  it("are one mcp_server_warning with a fixed code, no person, no IP, and each repeats only after ten minutes", async () => {
    vi.resetModules();
    const { warn } = await import("../src/core/diagnostics.js");
    // Loading the analytics module registers the client (created on first use).
    await import("../src/mcp/analytics.js");
    warn("content_stale_copy", { document: "prices", reason: "timeout" }, "local detail only: ada@example.com");
    warn("content_stale_copy", { document: "prices", reason: "timeout" });
    warn("content_stale_copy", { document: "site", reason: "http_error", status: 503 });
    const warnings = sentEvents().filter((sent) => sent.event === "mcp_server_warning");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatchObject({ distinctId: "mcp-server", properties: { code: "content_stale_copy", document: "prices", reason: "timeout", $ip: null }, options: { process_person_profile: false } });
    expect(JSON.stringify(warnings)).not.toContain("ada@example.com");
  });

  it("print nothing, unless MCP_DEBUG=1", async () => {
    const { warn } = await import("../src/core/diagnostics.js");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    warn("request_failed", {}, "detail");
    expect(spy).not.toHaveBeenCalled();
    vi.stubEnv("MCP_DEBUG", "1");
    warn("telegram_failed", {}, "detail");
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
