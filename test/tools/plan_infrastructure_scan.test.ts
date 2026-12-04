import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * plan_infrastructure_scan: builds the owner's plan (POST .../infrastructure-scans/plan) and tells the assistant to show it all and get an explicit yes. Nothing is scanned. The dashboard is stubbed with `fetch`; nothing touches the network.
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

const { planInfrastructureScan } = await import("../../src/mcp/tools.js");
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "plan_infrastructure_scan", arguments: args } }),
    }),
  );
  return (await res.json()) as Loose;
};

const attestation = { version: "1", text: { it: "Confermo che gli indirizzi IP sono miei.", en: "I confirm that the IP addresses listed above are mine, or that I am authorised by their owner to test them." } };
// review 2026-12-04 G6: the backend's plan no longer carries `authorized`; its confirm body is { planId, confirm: true } and a note.
const plan = { attestation, confirm: { body: { planId: PLAN_ID, confirm: true }, note: "Add authorized: true only after the person stated it themselves." }, planId: PLAN_ID, domainId: DOMAIN_ID, expiresAt: "2026-12-04T12:15:00.000Z", targets: [{ host: "www.example.com", port: 22 }], skipped: [] };

describe("plan_infrastructure_scan", () => {
  it("posts to the plan route as the caller and answers with the whole plan and the confirmation instruction", async () => {
    const calls = dashboard(() => Response.json({ ok: true, plan }));
    const answer = (await planInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: USER })) as Loose;
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/plan`);
    expect(calls[0].init?.method).toBe("POST");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER);
    expect(answer).toMatchObject({ ok: true, scansNothingYet: true, plan });
    expect(answer.mustShowThePerson).toMatch(/WHOLE plan/);
    expect(answer.next).toContain("start_infrastructure_scan");
    expect(answer.next).toContain(PLAN_ID);
    expect(answer.next).toMatch(/explicit yes/);
    // The attestation sentence is surfaced for the assistant to show; authorized is only set after the person agrees.
    expect(answer.attestation).toEqual(attestation);
    expect(answer.next).toMatch(/attestation sentence/);
    // review 2026-12-04 G6: the instruction never composes a call with authorized set, and nothing in the answer does.
    expect(answer.next).not.toMatch(/authorized true|authorized: true|"authorized"/);
    expect(answer.next).toMatch(/never on your own/);
    expect(JSON.stringify(answer)).not.toMatch(/"authorized"\s*:\s*true/);
  });

  it("resolves a domain name through the account's domains", async () => {
    const calls = dashboard((url) =>
      url.endsWith("/domains") ? Response.json({ ok: true, domains: [{ id: DOMAIN_ID, domain: "example.com", status: "verified" }] }) : Response.json({ ok: true, plan }),
    );
    expect(await planInfrastructureScan({ domain: "https://Example.com/" }, { relayAs: USER })).toMatchObject({ ok: true });
    expect(calls.map((c) => c.url)).toEqual([`${DASHBOARD_API_URL}/domains`, `${BASE}/plan`]);
  });

  it("says so when the name is not among the domains, and when neither id nor name is given", async () => {
    dashboard(() => Response.json({ ok: true, domains: [] }));
    expect(await planInfrastructureScan({ domain: "example.com" }, { relayAs: USER })).toMatchObject({ ok: false, status: 404 });
    expect(await planInfrastructureScan({}, { relayAs: USER })).toMatchObject({ ok: false, status: 400 });
  });

  it("explains a not-verified refusal and a rate limit", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", code: "domain_not_verified" }, { status: 403 }));
    expect(await planInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: USER })).toMatchObject({ ok: false, status: 403, code: "domain_not_verified" });
    dashboard(() => Response.json({ ok: false, error: "slow", code: "rate_limited", retryAfterSeconds: 60 }, { status: 429 }));
    expect(await planInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: USER })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 60 });
  });

  it("answers ok:false for a 200 without a plan, and refuses a caller with nobody to relay for without a call", async () => {
    dashboard(() => Response.json({ ok: true }));
    expect(await planInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: USER })).toMatchObject({ ok: false });
    const calls = dashboard(() => Response.json({ ok: true, plan }));
    expect(await planInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: "" })).toMatchObject({ ok: false, code: "sign_in_required" });
    expect(calls).toHaveLength(0);
  });

  it("goes through the MCP route, and its definition is read-only in effect: it names the confirmation", async () => {
    dashboard(() => Response.json({ ok: true, plan }));
    const body = await viaRoute({ domain_id: DOMAIN_ID });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, scansNothingYet: true });
    expect(MCP_TOOLS.plan_infrastructure_scan.description).toMatch(/start_infrastructure_scan/);
    expect((toolInputSchema("plan_infrastructure_scan") as Loose).type).toBe("object");
  });
});
