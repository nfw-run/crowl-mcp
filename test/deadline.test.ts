import { describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../src/core/requestContext.js";

/**
 * The hard deadline of `/mcp` (`src/mcp/route.ts`): a request that is still
 * working when its time is up is answered with a JSON-RPC error (an id per
 * request in the body), everything it started is cancelled, and a caller that
 * leaves cancels it too. The server behind the transport is replaced by one that
 * never answers, so only the route's own race can end the call.
 */

const seen: ToolContext[] = [];
vi.mock("../src/mcp/server.js", () => ({
  createMcpServer: (context: ToolContext) => {
    seen.push(context);
    return { connect: async () => {}, close: async () => {} };
  },
}));

const { mcpHandler, DEADLINE_MS } = await import("../src/mcp/route.js");

const caller = { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" as const };
const post = (body: unknown, signal?: AbortSignal) =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_audit", arguments: { requestId: "x" } } };

describe("the deadline", () => {
  it("is 120 seconds, under the 135 nginx waits for a first byte", () => {
    expect(DEADLINE_MS).toBe(120_000);
  });

  it("answers a JSON-RPC error with the request's id when the deadline fires, and cancels what the request started", async () => {
    seen.length = 0;
    const begun = Date.now();
    // The request arrived almost 120 seconds ago: 150 ms are left.
    const res = await mcpHandler(post(call), { caller, arrivedAt: Date.now() - DEADLINE_MS + 150 });
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32001, message: expect.stringContaining("took too long") },
    });
    expect(seen[0].deadline).toBeGreaterThan(Date.now() - 1_000);
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it("answers every request of a batch", async () => {
    const batch = await mcpHandler(post([call, { ...call, id: 8 }, { jsonrpc: "2.0", method: "notifications/initialized" }]), { caller, arrivedAt: Date.now() - DEADLINE_MS + 100 });
    expect((await batch.json()).map((answer: { id: number }) => answer.id)).toEqual([7, 8]);
  });

  it("gives the request's context a signal that aborts when the caller disconnects", async () => {
    seen.length = 0;
    const gone = new AbortController();
    const pending = mcpHandler(post(call, gone.signal), { caller, arrivedAt: Date.now() - DEADLINE_MS + 500 });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].signal?.aborted).toBe(false);
    gone.abort(new Error("client left"));
    expect(seen[0].signal?.aborted).toBe(true);
    await pending;
  });

  it("does not wait at all when the work is already done: the deadline timer never outlives the call", async () => {
    vi.useFakeTimers();
    try {
      const pending = mcpHandler(post(call), { caller });
      await vi.advanceTimersByTimeAsync(DEADLINE_MS + 1);
      const res = await pending;
      expect(res.status).toBe(200);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
