import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * get_infrastructure_scan: reads one infrastructure scan (GET .../infrastructure-scans/{id}) or lists the domain's scans. Owner only. The dashboard is stubbed with `fetch`; nothing touches the network.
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

const { getInfrastructureScan } = await import("../../src/mcp/tools.js");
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_infrastructure_scan", arguments: args } }),
    }),
  );
  return (await res.json()) as Loose;
};

describe("get_infrastructure_scan", () => {
  it("reads one scan and says to ask again while it runs", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scan: { id: "scan-1", status: "running", progress: { done: 1, total: 4 } } }));
    const answer = (await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "scan-1" }, { relayAs: USER })) as Loose;
    expect(calls[0].url).toBe(`${BASE}/scan-1`);
    expect(calls[0].init?.method).toBe("GET");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(USER);
    expect(answer).toMatchObject({ ok: true, scan: { status: "running" } });
    expect(answer.next).toMatch(/ask again/);
  });

  it("tells the assistant how to report a finished scan, and that a failed one needs a new plan", async () => {
    dashboard(() => Response.json({ ok: true, scan: { id: "scan-1", status: "succeeded", findings: [] } }));
    expect(((await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "scan-1" }, { relayAs: USER })) as Loose).next).toMatch(/not part of any score/);
    dashboard(() => Response.json({ ok: true, scan: { id: "scan-1", status: "failed", error: "x" } }));
    expect(((await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "scan-1" }, { relayAs: USER })) as Loose).next).toMatch(/new plan/);
  });

  // owner decision 2026-12-04: the answer shows each VPN portal's identification strength and markers compactly.
  it("shows the VPN detection confidence and evidence of each portal, strong, weak and insufficient", async () => {
    const results = [
      { protocol: "https_vpn", host: "vpn.x.test", ip: "1.2.3.4", port: 443, facts: { vendor: "Fortinet FortiGate (SSL-VPN)", confidence: "weak", possibleVendor: null, evidence: [{ marker: "FortiGate name", strength: "weak", path: "/" }, { marker: "FortiOS name", strength: "weak", path: "/" }] } },
      { protocol: "https_vpn", host: "remote.x.test", ip: "1.2.3.5", port: 443, facts: { vendor: null, confidence: "insufficient", possibleVendor: "Fortinet FortiGate (SSL-VPN)", evidence: [{ marker: "FortiGate name", strength: "weak", path: "/" }] } },
      { protocol: "https_vpn", host: "gw.x.test", ip: "1.2.3.6", port: 443, facts: { vendor: "Palo Alto GlobalProtect", confidence: "strong", evidence: [{ marker: "GlobalProtect Portal title", strength: "strong", path: "/global-protect/login.esp" }] } },
      { protocol: "ssh", host: "x.test", ip: "1.2.3.4", port: 22, facts: {} },
    ];
    dashboard(() => Response.json({ ok: true, scan: { id: "s1", status: "succeeded", results } }));
    const answer = (await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "s1" }, { relayAs: USER })) as { vpnDetections: Record<string, unknown>[] };
    expect(answer.vpnDetections).toEqual([
      { target: "vpn.x.test 1.2.3.4:443", vendor: "Fortinet FortiGate (SSL-VPN)", possibleVendor: null, confidence: "weak", evidence: ["FortiGate name (weak, /)", "FortiOS name (weak, /)"] },
      { target: "remote.x.test 1.2.3.5:443", vendor: null, possibleVendor: "Fortinet FortiGate (SSL-VPN)", confidence: "insufficient", evidence: ["FortiGate name (weak, /)"] },
      { target: "gw.x.test 1.2.3.6:443", vendor: "Palo Alto GlobalProtect", possibleVendor: null, confidence: "strong", evidence: ["GlobalProtect Portal title (strong, /global-protect/login.esp)"] },
    ]);
    expect(MCP_TOOLS.get_infrastructure_scan.description).toMatch(/strong.*weak.*insufficient/s);
  });

  it("lists the domain's scans when no scan id is given", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scans: [{ id: "a", status: "succeeded" }] }));
    const answer = (await getInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: USER })) as Loose;
    expect(calls[0].url).toBe(BASE);
    expect(answer).toMatchObject({ ok: true });
    expect(JSON.stringify(answer)).toContain('"a"');
  });

  it("passes a refusal through with its code, and answers ok:false for a body without a scan", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", code: "domain_not_verified" }, { status: 403 }));
    expect(await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "s" }, { relayAs: USER })).toMatchObject({ ok: false, status: 403, code: "domain_not_verified" });
    dashboard(() => Response.json({ ok: true }));
    expect(await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "s" }, { relayAs: USER })).toMatchObject({ ok: false });
  });

  it("encodes the scan id in the path and refuses an unsigned caller without a call", async () => {
    const calls = dashboard(() => Response.json({ ok: true, scan: { id: "x", status: "queued" } }));
    await getInfrastructureScan({ domain_id: DOMAIN_ID, scan_id: "../a b" }, { relayAs: USER });
    expect(calls[0].url).toBe(`${BASE}/..%2Fa%20b`);
    const none = dashboard(() => Response.json({ ok: true }));
    expect(await getInfrastructureScan({ domain_id: DOMAIN_ID }, { relayAs: "" })).toMatchObject({ ok: false, code: "sign_in_required" });
    expect(none).toHaveLength(0);
  });

  it("goes through the MCP route and has an object schema", async () => {
    dashboard(() => Response.json({ ok: true, scan: { id: "scan-1", status: "queued" } }));
    const body = await viaRoute({ domain_id: DOMAIN_ID, scan_id: "scan-1" });
    expect(body.result.isError).toBe(false);
    expect((toolInputSchema("get_infrastructure_scan") as Loose).type).toBe("object");
    expect(MCP_TOOLS.get_infrastructure_scan.description).toBeTruthy();
  });
});
