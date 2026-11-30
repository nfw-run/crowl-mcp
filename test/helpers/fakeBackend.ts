import { randomBytes, randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { BackendOptions, BackendResponse } from "../../src/core/backend.js";
import { answerOptOutCheck } from "./optOut.js";

// The real module, not the mocked one this file is the mock of (importing it
// the usual way would wait for the mock, which waits for this file).
const { BackendUnavailable } = await vi.importActual<typeof import("../../src/core/backend.js")>("../../src/core/backend.js");

/**
 * An in memory stand in for the backend's `POST /website/v1/mcp-auth/introspect`
 * (the backend's contract), the call `/mcp` makes about a credential (and the opt out check, see `optOut.ts`).
 * A slim version of the website's tests/helpers/fakeBackend.ts, which also
 * stands in for routes this server never calls. Install it with
 * `vi.mock("../src/core/backend.js", ...)` and `mockBackendModule`.
 */

const DAY = 86_400_000;

type Json = Record<string, unknown>;
type Result = { status: number; body: Json };

const ok = (body: Json = {}): Result => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string): Result => ({ status, body: { ok: false, error } });

/** An API key as introspection knows it. */
export type KeyRow = {
  keyId: string;
  key: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Set when the key was revoked: when, by whom, and the admin's notes. */
  revokedAt?: string;
  revokedFrom?: "user" | "admin";
  revokeNotes?: string | null;
};

/** An OAuth access token as introspection knows it: the user, the app, and what ended it. */
export type OauthRow = {
  token: string;
  userId: string;
  clientName: string;
  /** The key the user flagged "use for MCP", if any: introspection relays as it. */
  mcpKeyId?: string;
  /** The resource the token was issued for, when the backend names it in the answer. */
  resource?: string;
  reason?: "unknown" | "expired" | "revoked" | "session_ended" | "wrong_resource" | "client_disabled";
  revokedFrom?: "user" | "admin";
  revokeNotes?: string | null;
};

export class FakeBackend {
  keys: KeyRow[] = [];
  oauthTokens: OauthRow[] = [];
  /** When set, introspection answers this status instead (the backend's own 401 or 503, a 500). */
  introspectStatus: number | null = null;
  /** Every call made, in order. */
  calls: { method: string; path: string; timeoutMs?: number }[] = [];
  /** `down`: no answer at all. `hang`: no answer until the call's own `timeoutMs` passes, then the same failure as `down`. */
  mode: "ok" | "down" | "hang" = "ok";

  reset(): void {
    Object.assign(this, new FakeBackend());
  }

  async handle<T>(method: string, path: string, options: BackendOptions = {}): Promise<BackendResponse<T>> {
    this.calls.push({ method, path, timeoutMs: options.timeoutMs });
    if (this.mode === "down") throw new BackendUnavailable("the fake backend is down");
    if (this.mode === "hang") {
      await new Promise((resolve) => setTimeout(resolve, options.timeoutMs ?? 30_000));
      throw new BackendUnavailable("the fake backend timed out");
    }
    // The opt out check has its own stand in (`optOut.ts`), shared with the suites that mock the backend themselves.
    if (method === "POST" && path === "/website/v1/opt-outs/check") return answerOptOutCheck(options.body, () => new BackendUnavailable("the fake backend is down")) as BackendResponse<T>;
    const result = method === "POST" && path === "/website/v1/mcp-auth/introspect" ? this.introspect(options.body as Json) : fail(404, `unexpected backend call: ${method} ${path}`);
    return {
      status: result.status,
      ok: result.status >= 200 && result.status < 300,
      body: result.body as BackendResponse<T>["body"],
      retryAfterSeconds: null,
      headers: new Headers(),
    };
  }

  /** An API key, as the account makes one. */
  seedKey(): KeyRow {
    const key: KeyRow = {
      keyId: randomUUID(),
      key: `nfw_mcp_${randomBytes(32).toString("base64url")}`,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    this.keys.push(key);
    return key;
  }

  private introspect(body: Json | undefined): Result {
    if (this.introspectStatus) return fail(this.introspectStatus, "the fake backend was told to fail");
    const token = body?.token;
    if (typeof token !== "string") return fail(400, "invalid token: expected a string");
    const inactive = (kind: string | null, reason: string, revoked: Json | null = null): Result => ok({ active: false, kind, reason, revoked });
    if (token.startsWith("nfw_at_")) {
      const row = this.oauthTokens.find((t) => t.token === token);
      if (!row) return inactive("oauth", "unknown");
      if (row.reason) {
        const revoked = row.revokedFrom ? { from: row.revokedFrom, at: new Date().toISOString(), revokeNotes: row.revokedFrom === "admin" ? (row.revokeNotes ?? null) : null } : null;
        return inactive("oauth", row.reason, revoked);
      }
      const relay = row.mcpKeyId ? `key:${row.mcpKeyId}` : `user:${row.userId}`;
      return ok({ active: true, kind: "oauth", subject: `user:${row.userId}`, relayAs: relay, mcpKeyId: row.mcpKeyId ?? null, clientName: row.clientName, priority: 1, scopes: ["mcp"], ...(row.resource ? { resource: row.resource } : {}), revoked: null });
    }
    if (token.startsWith("nfw_mcp_")) {
      const found = this.keys.find((k) => k.key === token);
      if (!found) return inactive("apiKey", "unknown");
      const expired = new Date(found.lastUsedAt ?? found.createdAt).getTime() < Date.now() - 365 * DAY;
      if (expired) return inactive("apiKey", "expired");
      if (found.revokedAt) {
        return inactive("apiKey", "revoked", { from: found.revokedFrom ?? "user", at: found.revokedAt, revokeNotes: found.revokedFrom === "admin" ? (found.revokeNotes ?? null) : null });
      }
      if (!found.lastUsedAt || new Date(found.lastUsedAt).getTime() < Date.now() - DAY) found.lastUsedAt = new Date().toISOString();
      return ok({ active: true, kind: "apiKey", subject: `key:${found.keyId}`, relayAs: `key:${found.keyId}`, priority: 1, revoked: null });
    }
    return inactive(null, "unknown");
  }
}

/** The one fake the suites share. Reset it in `beforeEach`. */
export const fake = new FakeBackend();

/** For `vi.mock("../src/core/backend.js", ...)`: the real module with `backend` answered by the fake. */
export function mockBackendModule(actual: typeof import("../../src/core/backend.js")): typeof import("../../src/core/backend.js") {
  return { ...actual, backend: ((method, path, options) => fake.handle(method, path, options)) as typeof actual.backend };
}
