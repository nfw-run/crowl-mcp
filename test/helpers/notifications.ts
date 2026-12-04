/** Shared stand-ins for the notification tools' tests: the dashboard's `fetch`, a view, a schedule, and a `/mcp` call. */
import { vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = Record<string, any>;
export type Call = { url: string; init?: RequestInit };

export const USER_A = "user:11111111-2222-4333-8444-555555555555";
export const USER_B = "user:66666666-7777-4888-8999-000000000000";
export const KEY_ANON = "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

/** The callers `introspect` knows, by key. */
export const CALLERS: Record<string, { relayAs: string; kind: "oauth" | "apiKey" }> = {
  nfw_mcp_a: { relayAs: USER_A, kind: "apiKey" },
  nfw_mcp_b: { relayAs: USER_B, kind: "apiKey" },
  nfw_mcp_anon: { relayAs: KEY_ANON, kind: "apiKey" },
};

export function dashboard(answer: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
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

export const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);
export const sent = (call: Call) => JSON.parse(String(call.init?.body));

export const schedule = (overrides: Loose = {}) => ({
  id: "6f1d2c3b-4a59-4e8b-9c10-aabbccddeeff",
  website: "https://example.com",
  websiteKey: "example.com",
  weekday: 1,
  time: "08:00",
  timezone: "Europe/Rome",
  enabled: true,
  nextRunAt: "2026-12-07T07:00:00.000Z",
  lastRunAt: null,
  lastRequestId: null,
  lastError: null,
  createdAt: "2026-12-03T10:00:00.000Z",
  overLimit: false,
  ...overrides,
});

export const view = (overrides: Loose = {}) => ({
  rules: { auditFinished: true, scoreDrop: true, certificateExpiring: true, blacklisted: true, classificationChanged: false, rankChanged: false },
  email: { enabled: false, address: "ada@example.com" },
  telegram: { connected: false, linkedAt: null, botUsername: "crowl_bot" },
  timezone: "Europe/Rome",
  ownsDomains: false,
  schedules: [] as unknown[],
  limits: { maxSchedules: 1, used: 0 },
  eventSource: "audits",
  ...overrides,
});

/** A `tools/call` through the real handler. */
export async function callMcp(mcpHandler: (r: Request) => Promise<Response>, name: string, args: unknown, token: string | null = "nfw_mcp_a") {
  const res = await mcpHandler(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  return { res, body: (await res.json()) as Loose };
}

export const failed = (body: Loose) => body.error !== undefined || body.result?.isError === true;
