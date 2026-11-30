/**
 * The backend's `POST /website/v1/opt-outs/check` as the suites stand it in: the
 * one site they treat as opted out, and a way to make the call fail. `answerOptOutCheck`
 * is what a mocked `backend` returns for that path; `optOutCalls` records every body sent.
 */
import type { BackendResponse } from "../../src/core/backend.js";

export const OPTED_OUT_DOMAIN = "optout.example";

export const optOut = {
  /** Site keys the backend says are opted out. */
  sites: new Set<string>([OPTED_OUT_DOMAIN]),
  /** `down`: no answer at all; `error`: a 500; `short`: an answer with fewer results than sites. */
  mode: "ok" as "ok" | "down" | "error" | "short",
  /** The `sites` array of every call, in order. */
  calls: [] as string[][],
  reset() {
    this.sites = new Set([OPTED_OUT_DOMAIN]);
    this.mode = "ok";
    this.calls = [];
  },
};

/** The answer of the backend's opt out check to `body`, or a thrown failure when `optOut.mode` says so. */
export function answerOptOutCheck(body: unknown, fail: () => Error): BackendResponse<Record<string, unknown>> {
  const sites = (body as { sites: string[] }).sites;
  optOut.calls.push(sites);
  if (optOut.mode === "down") throw fail();
  if (optOut.mode === "error") return { status: 500, ok: false, body: { ok: false, error: "boom" }, retryAfterSeconds: null, headers: new Headers() };
  const results = sites.map((site) => ({ site, optedOut: optOut.sites.has(site) }));
  return { status: 200, ok: true, body: { ok: true, results: optOut.mode === "short" ? results.slice(1) : results }, retryAfterSeconds: null, headers: new Headers() };
}
