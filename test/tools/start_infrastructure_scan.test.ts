import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * start_infrastructure_scan: queues the scan of a confirmed plan (POST .../infrastructure-scans). It needs confirm true; the backend refuses an expired or used plan. The dashboard is stubbed with `fetch`; nothing touches the network.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

const USER = "user:11111111-2222-4333-8444-555555555555";
const DOMAIN_ID = "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff";
const PLAN_ID = "7a1d2c3b-4a59-4e8b-9c10-aabbccddee01";

vi.mock("../../src/core/backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/backend.js")>()),
  backend: async (method: string, path: string) => {
    throw new Error(`unexpected backend call: ${method} ${path}`);
  },
}));
vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async () => ({ active: true, caller: { relayAs: USER, subject: USER, kind: "apiKey" } }),
}));

const { startInfrastructureScan } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, toolInputSchema } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");

type Call = { url: string; init?: RequestInit };
function dashboard(answer: (url: string, init?: RequestInit) => Response): Call[] {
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
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);
const BASE = `${DASHBOARD_API_URL}/domains/${DOMAIN_ID}/infrastructure-scans`;

beforeEach(() => {
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const viaRoute = async (args: Record<string, unknown>) => {
  const res = await mcpHandler(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_a" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_infrastructure_scan", arguments: args } }),
    }),
  );
  return (await res.json()) as Loose;
};

const scan = { id: "scan-1", status: "queued", domainId: DOMAIN_ID };

describe("start_infrastructure_scan", () => {
  it("posts the plan id with confirm true and answers with the scan and how to read it", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scan }, { status: 202 }));
    const answer = (await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: USER })) as Loose;
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(BASE);
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ planId: PLAN_ID, confirm: true, authorized: true });
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER);
    expect(answer).toMatchObject({ ok: true, scan });
    expect(answer.next).toContain("get_infrastructure_scan");
  });

  it("never calls the dashboard without confirm true", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scan }));
    for (const confirm of [false, undefined, "true", 1]) {
      const answer = await startInfrastructureScan({ plan_id: PLAN_ID, confirm, domain_id: DOMAIN_ID } as never, { relayAs: USER });
      expect(answer).toMatchObject({ ok: false, status: 400, code: "confirmation_required" });
    }
    expect(calls).toHaveLength(0);
  });

  it("never calls the dashboard without authorized true: the assistant must not set it on its own (G, 2026-12-04)", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scan }));
    for (const authorized of [false, undefined, "true", 1]) {
      const answer = await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized, domain_id: DOMAIN_ID } as never, { relayAs: USER });
      expect(answer).toMatchObject({ ok: false, status: 400, code: "authorization_required" });
    }
    expect(calls).toHaveLength(0);
    const tool = MCP_TOOLS.start_infrastructure_scan;
    expect(tool.description).toMatch(/authorized: true/);
    expect(tool.description).toMatch(/never sets authorized on its own/);
    expect(tool.description).toMatch(/attestation sentence/);
  });

  it("relays the backend's authorization_required with a hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", code: "authorization_required" }, { status: 400 }));
    const answer = (await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: USER })) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 400, code: "authorization_required" });
    expect(answer.hint).toEqual(expect.any(String));
  });

  it("explains expired, used and in-progress refusals and a rate limit", async () => {
    for (const [status, code] of [[410, "plan_expired"], [409, "plan_used"], [409, "scan_in_progress"], [404, "plan_not_found"]] as const) {
      dashboard(() => Response.json({ ok: false, error: "x", code }, { status }));
      const answer = (await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: USER })) as Loose;
      expect(answer, code).toMatchObject({ ok: false, status, code });
      expect(answer.hint, code).toEqual(expect.any(String));
    }
    dashboard(() => Response.json({ ok: false, error: "slow", code: "rate_limited", retryAfterSeconds: 90 }, { status: 429 }));
    expect(await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: USER })).toMatchObject({ status: 429, retryAfterSeconds: 90 });
  });

  it("answers ok:false for a 200 without a scan, and refuses an unsigned caller without a call", async () => {
    dashboard(() => Response.json({ ok: true }));
    expect(await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: USER })).toMatchObject({ ok: false });
    const calls = dashboard(() => Response.json({ ok: true, scan }));
    expect(await startInfrastructureScan({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID }, { relayAs: "" })).toMatchObject({ ok: false, code: "sign_in_required" });
    expect(calls).toHaveLength(0);
  });

  it("goes through the MCP route, and the schema requires plan_id and confirm", async () => {
    dashboard(() => Response.json({ ok: true, scan }, { status: 202 }));
    const body = await viaRoute({ plan_id: PLAN_ID, confirm: true, authorized: true, domain_id: DOMAIN_ID });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true });
    const schema = toolInputSchema("start_infrastructure_scan") as Loose;
    expect(schema.required).toEqual(expect.arrayContaining(["plan_id", "confirm", "authorized"]));
  });
});
