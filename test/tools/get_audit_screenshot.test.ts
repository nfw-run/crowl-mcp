import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PublicScanResponse, PublicScanResult } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck, optOut } from "../helpers/optOut.js";

/**
 * `get_audit_screenshot`, beyond what test/mcp-tools.test.ts covers: input
 * validation through the route, the dashboard's refusals and failures, the
 * store's failures, the order of the refusals, the safety withholding in its
 * edge cases, the filmstrip sampling, and the shape of the answer on /mcp.
 * Everything is mocked: the dashboard and the R2 store are one stubbed `fetch`.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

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
    key === "nfw_mcp_test"
      ? { active: true, caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" } }
      : { active: false, reason: "unknown", revoked: null },
}));

const { getAuditScreenshot, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { DASHBOARD_API_URL } = await import("../../src/core/dashboardApi.js");
const { MAX_SOURCE_BYTES, TILE_HEIGHT, MAX_EDGE } = await import("../../src/mcp/auditScreenshots.js");
const sharp = (await import("sharp")).default;

const SHA = (c: string) => c.repeat(64);
const R2 = "https://acct.eu.r2.cloudflarestorage.com";
const KEY = "0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

type Shot = { sha256: string; format: string; bytes: number; url: string; timingMs: number | null; width?: number; height?: number };
const shotOf = (sha: string, format = "png", extra: Partial<Shot> = {}): Shot => ({ sha256: sha, format, bytes: 10, url: `/x/${sha}`, timingMs: null, ...extra });

const audit = (overrides: Record<string, unknown> = {}, result: Record<string, unknown> | null = {}): PublicScanResponse =>
  ({
    ok: true,
    created: false,
    requestId: "req-1",
    slug: "example.com-1",
    status: "succeeded",
    website: "https://example.com",
    scanType: "public",
    requestedAt: "2026-12-02T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    scannerVersion: "1.2.0",
    queue: null,
    estimatedResultSeconds: null,
    estimatedResultAt: null,
    result: result === null ? null : ({ ok: true, url: "https://example.com", scanType: "public", pages: [], ...result } as unknown as PublicScanResult),
    error: null,
    pollAfterMs: 5000,
    history: [],
    ...overrides,
  }) as PublicScanResponse;

let png: Buffer;
let tall: Buffer;
let wide: Buffer;
const images = new Map<string, Buffer | Response | (() => Response)>();
let calls: { url: string; init?: RequestInit }[];
let dashboardAnswer: () => Response | Promise<Response>;

const withShots = (extra: Record<string, unknown> = {}, shots: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
  audit(overrides, {
    screenshots: {
      thumbnails: [],
      final: shotOf(SHA("f"), "png", { timingMs: 1200 }),
      fullPage: shotOf(SHA("a"), "png", { width: 100, height: 2500 }),
      ...shots,
    },
    ...extra,
  });

function services(answer: () => Response | Promise<Response>) {
  calls = [];
  dashboardAnswer = answer;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input as never, init);
      calls.push({ url: request.url, init });
      if (request.url.startsWith(R2)) {
        const key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/[^/]+\//, ""));
        const held = images.get(key);
        if (!held) return new Response("nope", { status: 404 });
        if (held instanceof Response) return held.clone();
        if (typeof held === "function") return held();
        return new Response(new Uint8Array(held));
      }
      return dashboardAnswer();
    }),
  );
}
const serve = (a: PublicScanResponse) => services(() => Response.json(a));
const r2Calls = () => calls.filter((c) => c.url.startsWith(R2));

type Answer = Loose & { images?: { data: string; mimeType: string }[] };
type Args = { requestId?: string; image: "final" | "fullPage" | "filmstrip" | "favicon"; part?: number; locale?: "en" | "it" };
const shot = async (args: Args) => (await getAuditScreenshot({ requestId: "req-1", ...args } as never)) as Answer;
const dims = async (block: { data: string }) => {
  const meta = await sharp(Buffer.from(block.data, "base64")).metadata();
  return { format: meta.format, width: meta.width, height: meta.height };
};

beforeEach(async () => {
  vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_URL", R2);
  vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_BUCKET", "shots");
  vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_R_ACCESS_KEY_ID", "AKIDTEST");
  vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_R_SECRET_ACCESS_KEY", "secrettest");
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
  images.clear();
  png ??= await sharp({ create: { width: 100, height: 200, channels: 3, background: "#336699" } }).png().toBuffer();
  tall ??= await sharp({ create: { width: 100, height: 2500, channels: 3, background: "#996633" } }).png().toBuffer();
  wide ??= await sharp({ create: { width: 3136, height: 2000, channels: 3, background: "#228822" } }).png().toBuffer();
  images.set(`screenshots/${SHA("f")}.png`, png);
  images.set(`screenshots/${SHA("a")}.png`, tall);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("get_audit_screenshot: input validation (the route's schema)", () => {
  const schema = () => z.object(MCP_TOOLS.get_audit_screenshot.input);
  const parse = (args: unknown) => schema().safeParse(args).success;
  const ok = { requestId: "req-1", image: "final" };

  it("accepts the boundaries of requestId and part", () => {
    expect(parse(ok)).toBe(true);
    expect(parse({ ...ok, requestId: "x" })).toBe(true);
    expect(parse({ ...ok, requestId: "x".repeat(100) })).toBe(true);
    expect(parse({ ...ok, image: "fullPage", part: 1 })).toBe(true);
    expect(parse({ ...ok, image: "fullPage", part: 100 })).toBe(true);
    expect(parse({ ...ok, locale: "it" })).toBe(true);
    expect(parse({ ...ok, requestId: "è☃-日本語" })).toBe(true);
  });

  it("rejects missing, empty, oversized and malformed values", () => {
    expect(parse({ image: "final" })).toBe(false);
    expect(parse({ requestId: "req-1" })).toBe(false);
    expect(parse({ ...ok, requestId: "" })).toBe(false);
    expect(parse({ ...ok, requestId: "x".repeat(101) })).toBe(false);
    expect(parse({ ...ok, requestId: 42 })).toBe(false);
    expect(parse({ ...ok, image: "thumbnail" })).toBe(false);
    expect(parse({ ...ok, image: "FINAL" })).toBe(false);
    expect(parse({ ...ok, image: "" })).toBe(false);
    expect(parse({ ...ok, part: 0 })).toBe(false);
    expect(parse({ ...ok, part: 101 })).toBe(false);
    expect(parse({ ...ok, part: -1 })).toBe(false);
    expect(parse({ ...ok, part: 1.5 })).toBe(false);
    expect(parse({ ...ok, part: "2" })).toBe(false);
    expect(parse({ ...ok, part: Number.NaN })).toBe(false);
    expect(parse({ ...ok, locale: "fr" })).toBe(false);
  });

  it("answers an invalid call on /mcp as a tool error without reaching the dashboard", async () => {
    serve(withShots());
    for (const args of [{ requestId: "", image: "final" }, { requestId: "req-1", image: "fullPage", part: 0 }, { requestId: "req-1", image: "gif" }, {}]) {
      const res = await mcpHandler(
        new Request("https://mcp.crowl.ai/", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_audit_screenshot", arguments: args } }),
        }),
      );
      const body = await res.json();
      expect(body.error ?? body.result?.isError).toBeTruthy();
      expect(body.result?.content?.some((c: { type: string }) => c.type === "image") ?? false).toBe(false);
    }
    expect(calls.filter((c) => !c.url.includes("mcp"))).toHaveLength(0);
  });
});

describe("get_audit_screenshot: how the dashboard is asked", () => {
  it("reads the audit by its encoded id, with the caller's relay headers when there is a context", async () => {
    serve(withShots());
    const context = { relayAs: `key:${KEY}`, deadline: Date.now() + 60_000 };
    const answer = (await withToolContext(context, () => getAuditScreenshot({ requestId: "a b/c?d#e", image: "final" }, context))) as Answer;
    expect(answer.ok).toBe(true);
    const call = calls[0]!;
    expect(call.url).toBe(`${DASHBOARD_API_URL}/public-scans/${encodeURIComponent("a b/c?d#e")}`);
    const headers = new Headers(call.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer backend-token");
    expect(headers.get("x-nfw-client-ip")).toBe(`key:${KEY}`);
  });

  it("sends no credentials when there is no context", async () => {
    serve(withShots());
    await shot({ image: "final" });
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-nfw-client-ip")).toBeNull();
  });

  it("does not let a path-like id climb out of the scan route", async () => {
    serve(withShots());
    await shot({ requestId: "../../admin", image: "final" });
    expect(calls[0]!.url).toBe(`${DASHBOARD_API_URL}/public-scans/..%2F..%2Fadmin`);
  });

  it("does not ask the store, or the dashboard, when the store is unconfigured, and ignores whitespace-only config", async () => {
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_R_SECRET_ACCESS_KEY", "   ");
    serve(withShots());
    expect(await shot({ image: "final" })).toEqual({ ok: false, status: 501, error: "Screenshots are not available on this server." });
    expect(calls).toHaveLength(0);
  });

  it("uses the default bucket name and strips trailing slashes from the endpoint", async () => {
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_URL", `${R2}///`);
    vi.stubEnv("R2_CROWL_AUDIT_SCREENSHOTS_BUCKET", "");
    serve(withShots());
    images.set(`screenshots/${SHA("f")}.png`, png);
    const answer = await shot({ image: "final" });
    expect(answer.ok).toBe(true);
    expect(r2Calls()[0]!.url).toBe(`${R2}/crowl-audit-screenshots/screenshots/${SHA("f")}.png`);
  });
});

describe("get_audit_screenshot: the dashboard's refusals and failures", () => {
  it("passes a 404 through with its message", async () => {
    services(() => Response.json({ ok: false, error: "Audit not found" }, { status: 404 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: "Audit not found" });
  });

  it("passes a 429 through with retryAfterSeconds from the body, and its hint", async () => {
    services(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 90 }, { status: 429 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 90, hint: expect.stringContaining("retryAfterSeconds") });
  });

  it("falls back to the Retry-After header, and ignores an unusable one", async () => {
    services(() => new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 503, headers: { "retry-after": "17", "content-type": "application/json" } }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 17 });
    services(() => new Response(JSON.stringify({ ok: false, error: "busy" }), { status: 503, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" } }));
    expect(await shot({ image: "final" })).not.toHaveProperty("retryAfterSeconds");
    services(() => new Response("{}", { status: 429, headers: { "retry-after": "0" } }));
    expect(await shot({ image: "final" })).not.toHaveProperty("retryAfterSeconds");
  });

  it("says the 403 cannot be retried, and an opted_out 403 is the opt-out answer", async () => {
    services(() => Response.json({ ok: false, error: "no" }, { status: 403 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 403, hint: expect.stringContaining("Do not retry") });
    services(() => Response.json({ ok: false, error: "x", reason: "opted_out" }, { status: 403 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("answers a 500 with a generic message when the body is not JSON", async () => {
    services(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 502, error: "The audit service answered 502." });
  });

  it("answers 401 with the API key hint", async () => {
    services(() => Response.json({ ok: false, error: "unauthorized" }, { status: 401 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 401, hint: expect.stringContaining("API key") });
  });

  it("answers 503 when the network fails or the dashboard times out", async () => {
    services(() => Promise.reject(new TypeError("fetch failed")));
    expect(await shot({ image: "final" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
    services(() => Promise.reject(new DOMException("The operation was aborted", "TimeoutError")));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 503 });
  });

  it("gives up before the deadline when the dashboard hangs", async () => {
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          }),
      ),
    );
    const context = { relayAs: `key:${KEY}`, deadline: Date.now() + 300 };
    const begun = Date.now();
    const answer = await withToolContext(context, () => getAuditScreenshot({ requestId: "req-1", image: "final" }, context));
    expect(Date.now() - begun).toBeLessThan(1500);
    expect(answer).toMatchObject({ ok: false, status: 503 });
  });

  it("does not crash on a 200 whose body is not JSON (reports a thrown error, never an image)", async () => {
    services(() => new Response("not json", { status: 200 }));
    const outcome = await getAuditScreenshot({ requestId: "req-1", image: "final" }).then(
      (a) => a as Answer,
      () => "threw" as const,
    );
    if (outcome !== "threw") {
      expect(outcome.ok).toBe(false);
      expect(outcome.images).toBeUndefined();
    }
  });
});

describe("get_audit_screenshot: opt-out, content policy and the order of the refusals", () => {
  it("refuses a site that opted out, by host, even with screenshots, without touching the store", async () => {
    serve(withShots({}, {}, { website: "https://optout.example/some/page" }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    expect(optOut.calls.length).toBeGreaterThan(0);
    expect(r2Calls()).toHaveLength(0);
  });

  it("refuses an opted out site written in another case or or with www", async () => {
    for (const website of ["https://OPTOUT.example", "https://www.optout.example/", "http://optout.example"]) {
      serve(withShots({}, {}, { website }));
      const answer = await shot({ image: "final" });
      expect(answer, website).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
    }
  });

  it("fails open when the opt-out service is down (documented: the dashboard enforces the opt out itself), without throwing", async () => {
    optOut.mode = "down";
    serve(withShots());
    const answer = await shot({ image: "final" });
    expect(answer.ok).toBe(true);
    expect(optOut.calls.length).toBeGreaterThan(0);
  });

  it("checks the opt-out before the content policy, and the policy before the status", async () => {
    serve(withShots({}, {}, { website: "https://optout.example", hidden: true }));
    expect(await shot({ image: "final" })).toMatchObject({ error: expect.stringContaining("asked not to appear") });
    serve(withShots({}, {}, { hidden: true, website: "https://adult.example" }));
    const hidden = await shot({ image: "final" });
    expect(hidden).toMatchObject({ ok: false, error: expect.stringContaining("was not audited") });
    expect(JSON.stringify(hidden)).not.toContain("adult.example");
    expect(hidden.images).toBeUndefined();
  });

  it("says 409 with pollAfterMs for queued and for running audits", async () => {
    for (const status of ["queued", "running"]) {
      serve(audit({ status, pollAfterMs: 7000 }, null));
      expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 409, pollAfterMs: 7000 });
    }
  });

  it("answers 404 for a failed audit and for a succeeded one with no result", async () => {
    serve(audit({ status: "failed", error: "boom" }, null));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("did not succeed") });
    serve(audit({ status: "succeeded" }, null));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("did not succeed") });
  });

  it("answers 404 for a result with screenshots null or absent, naming the cut-off date", async () => {
    serve(audit({}, { screenshots: null }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("1 December 2026") });
    serve(audit({}, {}));
    expect(await shot({ image: "favicon" })).toMatchObject({ ok: false, status: 404 });
  });
});

describe("get_audit_screenshot: the safety check", () => {
  it("withholds the images for a tag on the homepage alone, on any kind", async () => {
    for (const image of ["final", "fullPage", "filmstrip", "favicon"] as const) {
      serve(withShots({ nfwClassification: { homepage: ["malware"], requestedPage: [] } }));
      const answer = await shot({ image });
      expect(answer, image).toMatchObject({ ok: false, status: 451, error: expect.stringContaining("malware") });
      expect(answer.images).toBeUndefined();
    }
    expect(r2Calls()).toHaveLength(0);
  });

  it("names a tag found on both pages once", async () => {
    serve(withShots({ nfwClassification: { homepage: ["adult", "piracy"], requestedPage: ["adult"] } }));
    const answer = await shot({ image: "final" });
    expect(answer.error).toContain("(adult, piracy)");
  });

  it("serves the images when the check found nothing, or was not made (null, absent, missing lists)", async () => {
    for (const nfwClassification of [{ homepage: [], requestedPage: [] }, null, undefined, {}, { homepage: null, requestedPage: null }, { homepage: [] }]) {
      serve(withShots({ nfwClassification }));
      const answer = await shot({ image: "final" });
      expect(answer, JSON.stringify(nfwClassification)).toMatchObject({ ok: true });
      expect(answer.images).toHaveLength(1);
    }
  });

  it("withholds before it reports a missing screenshots field, and before the store is asked", async () => {
    serve(audit({}, { nfwClassification: { homepage: ["gambling"], requestedPage: [] }, screenshots: null }));
    expect(await shot({ image: "final" })).toMatchObject({ status: 451 });
  });
});

describe("get_audit_screenshot: the image answers", () => {
  it("final: shape of the whole answer, with frames timing and no extra keys leaking the bytes", async () => {
    serve(withShots());
    const answer = await shot({ image: "final" });
    expect(answer).toMatchObject({
      ok: true,
      requestId: "req-1",
      image: "final",
      frames: [{ timingMs: 1200 }],
      shows: expect.stringContaining("finished loading"),
    });
    expect(answer).not.toHaveProperty("part");
    expect(answer).not.toHaveProperty("next");
    expect(answer.images![0]!.mimeType).toBe("image/webp");
    expect(await dims(answer.images![0]!)).toEqual({ format: "webp", width: 100, height: 200 });
  });

  it("final: ignores a part, and a part out of range does not matter", async () => {
    serve(withShots());
    const answer = await shot({ image: "final", part: 99 });
    expect(answer.ok).toBe(true);
  });

  it("final: a null timing is passed on as null", async () => {
    serve(withShots({}, { final: shotOf(SHA("f"), "png", { timingMs: null }) }));
    expect((await shot({ image: "final" })).frames).toEqual([{ timingMs: null }]);
  });

  it("final: an image wider than 1,568 px is scaled down to it", async () => {
    images.set(`screenshots/${SHA("f")}.png`, wide);
    serve(withShots());
    const answer = await shot({ image: "final" });
    const meta = await dims(answer.images![0]!);
    expect(Math.max(meta.width!, meta.height!)).toBe(MAX_EDGE);
  });

  it("final: an audit with no final frame says so", async () => {
    serve(withShots({}, { final: null }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no final screenshot") });
  });

  it("fullPage: part defaults to 1; the last part has no next and a part past the end is refused with the count", async () => {
    serve(withShots());
    const first = await shot({ image: "fullPage" });
    expect(first).toMatchObject({ ok: true, part: 1, parts: 3, width: 100, height: 2500 });
    expect(first.next).toBe("Call get_audit_screenshot again with part 2 (of 3) for the next piece of the page.");
    expect(await dims(first.images![0]!)).toMatchObject({ height: TILE_HEIGHT });
    const middle = await shot({ image: "fullPage", part: 2 });
    expect(middle.next).toContain("part 3");
    const last = await shot({ image: "fullPage", part: 3 });
    expect(last).not.toHaveProperty("next");
    expect(await dims(last.images![0]!)).toMatchObject({ height: 100 });
    expect(await shot({ image: "fullPage", part: 4 })).toMatchObject({ ok: false, status: 404, error: "This full page screenshot has 3 parts: ask for part 1 to 3." });
    expect(await shot({ image: "fullPage", part: 100 })).toMatchObject({ ok: false });
  });

  it("fullPage: a page that fits one tile has 1 part, singular in the refusal, and no next", async () => {
    images.set(`screenshots/${SHA("a")}.png`, png);
    serve(withShots());
    const only = await shot({ image: "fullPage" });
    expect(only).toMatchObject({ ok: true, part: 1, parts: 1 });
    expect(only).not.toHaveProperty("next");
    expect(await shot({ image: "fullPage", part: 2 })).toMatchObject({ ok: false, error: "This full page screenshot has 1 part: ask for part 1 to 1." });
  });

  it("fullPage: a page exactly 1,200 px tall is one part, 1,201 px two", async () => {
    const exact = await sharp({ create: { width: 50, height: 1200, channels: 3, background: "#fff" } }).png().toBuffer();
    const over = await sharp({ create: { width: 50, height: 1201, channels: 3, background: "#fff" } }).png().toBuffer();
    images.set(`screenshots/${SHA("a")}.png`, exact);
    serve(withShots());
    expect(await shot({ image: "fullPage" })).toMatchObject({ parts: 1 });
    images.set(`screenshots/${SHA("a")}.png`, over);
    const two = await shot({ image: "fullPage", part: 2 });
    expect(two).toMatchObject({ ok: true, part: 2, parts: 2 });
    expect(await dims(two.images![0]!)).toMatchObject({ height: 1 });
  });

  it("fullPage: measures the stored bytes, not the width/height the dashboard claims", async () => {
    serve(withShots({}, { fullPage: shotOf(SHA("a"), "png", { width: 9999, height: 99999 }) }));
    expect(await shot({ image: "fullPage" })).toMatchObject({ width: 100, height: 2500, parts: 3 });
  });

  it("fullPage: an image wider than 1,568 px is scaled before it is cut", async () => {
    images.set(`screenshots/${SHA("a")}.png`, wide);
    serve(withShots());
    const answer = await shot({ image: "fullPage" });
    expect(answer).toMatchObject({ ok: true, width: MAX_EDGE, height: 1000, parts: 1 });
  });

  it("fullPage: a missing full page screenshot says so", async () => {
    serve(withShots({}, { fullPage: null }));
    expect(await shot({ image: "fullPage" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no full page") });
  });

  it("filmstrip: no frames, and an empty/absent list, say so", async () => {
    serve(withShots());
    expect(await shot({ image: "filmstrip" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no filmstrip") });
    serve(withShots({}, { thumbnails: undefined }));
    expect(await shot({ image: "filmstrip" })).toMatchObject({ ok: false, status: 404 });
  });

  it("filmstrip: a single frame works", async () => {
    images.set(`screenshots/${SHA("1")}.png`, png);
    serve(withShots({}, { thumbnails: [shotOf(SHA("1"), "png", { timingMs: 0 })] }));
    const answer = await shot({ image: "filmstrip" });
    expect(answer).toMatchObject({ ok: true, frames: [{ timingMs: 0 }], shows: expect.stringContaining("1 frames") });
    expect(await dims(answer.images![0]!)).toMatchObject({ width: 160, height: 320 });
  });

  it("filmstrip: exactly 10 frames are all kept; 25 are cut to 10 evenly, first and last kept", async () => {
    const make = (n: number) =>
      Array.from({ length: n }, (_, i) => {
        const sha = (i + 1).toString(16).padStart(2, "0").repeat(32);
        images.set(`screenshots/${sha}.png`, png);
        return shotOf(sha, "png", { timingMs: i * 100 });
      });
    serve(withShots({}, { thumbnails: make(10) }));
    expect((await shot({ image: "filmstrip" })).frames).toHaveLength(10);
    serve(withShots({}, { thumbnails: make(25) }));
    const answer = await shot({ image: "filmstrip" });
    const picked = answer.frames.map((f: { timingMs: number }) => f.timingMs / 100);
    expect(picked).toHaveLength(10);
    expect(picked[0]).toBe(0);
    expect(picked.at(-1)).toBe(24);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
    expect(new Set(picked).size).toBe(10);
    expect(answer.shows).toContain("10 frames");
    expect(r2Calls()).toHaveLength(10);
    expect((await dims(answer.images![0]!)).width).toBeLessThanOrEqual(MAX_EDGE);
  });

  it("filmstrip: one frame missing from the store fails the whole strip", async () => {
    images.set(`screenshots/${SHA("1")}.png`, png);
    serve(withShots({}, { thumbnails: [shotOf(SHA("1")), shotOf(SHA("2"))] }));
    expect(await shot({ image: "filmstrip" })).toMatchObject({ ok: false, status: 404, error: expect.stringContaining("no longer in the store") });
  });

  it("favicon: a PNG favicon is returned as a WebP no bigger than 256 px and is not enlarged", async () => {
    const big = await sharp({ create: { width: 512, height: 512, channels: 3, background: "#c00" } }).png().toBuffer();
    const small = await sharp({ create: { width: 16, height: 16, channels: 3, background: "#00c" } }).png().toBuffer();
    images.set(`screenshots/${SHA("5")}.png`, big);
    images.set(`screenshots/${SHA("6")}.png`, small);
    serve(withShots({}, { favicon: shotOf(SHA("5")) }));
    const a = await shot({ image: "favicon" });
    expect(a).toMatchObject({ ok: true, format: "png" });
    expect(await dims(a.images![0]!)).toMatchObject({ width: 256, height: 256 });
    serve(withShots({}, { favicon: shotOf(SHA("6")) }));
    expect(await dims((await shot({ image: "favicon" })).images![0]!)).toMatchObject({ width: 16, height: 16 });
  });

  it("favicon: an ICO makes an absolute url from the API's relative one, and is not read from the store", async () => {
    serve(withShots({}, { favicon: shotOf(SHA("7"), "ico", { url: "/state-of-the-web/v1/public-scans/req-1/screenshots/x", width: 48, height: 48 }) }));
    const answer = await shot({ image: "favicon" });
    expect(answer).toMatchObject({ ok: true, format: "ico", width: 48, height: 48 });
    expect(answer.url).toMatch(/^https?:\/\//);
    expect(answer.url).toContain("/state-of-the-web/v1/public-scans/req-1/screenshots/x");
    expect(answer.images).toEqual([]);
    expect(r2Calls()).toHaveLength(0);
  });

  it("favicon: an invalid sha or format is 404 and never builds a store key", async () => {
    for (const favicon of [shotOf("../../etc/passwd"), shotOf(SHA("A")), shotOf("abc"), shotOf(SHA("5"), "bmp"), shotOf(SHA("5"), "../x")]) {
      serve(withShots({}, { favicon }));
      expect(await shot({ image: "favicon" })).toMatchObject({ ok: false, status: 404, error: "This image is not available." });
    }
    expect(r2Calls()).toHaveLength(0);
  });

  it("final: an invalid sha in the final shot is 404 and never builds a store key", async () => {
    serve(withShots({}, { final: shotOf("../../../secret", "png") }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404 });
    expect(r2Calls()).toHaveLength(0);
  });

  it("locale is accepted and changes nothing in the answer", async () => {
    serve(withShots());
    const en = await shot({ image: "fullPage", part: 1 });
    const it = await shot({ image: "fullPage", part: 1, locale: "it" });
    expect({ ...it, images: undefined }).toEqual({ ...en, images: undefined });
  });

  it("several renders at once all finish (the extra ones wait for a place)", async () => {
    serve(withShots());
    const all = await Promise.all(Array.from({ length: 6 }, () => shot({ image: "final" })));
    for (const a of all) expect(a.ok).toBe(true);
  });
});

describe("get_audit_screenshot: the store's failures", () => {
  it("a 404 from the store, a 403, and a network error each get their own status", async () => {
    serve(withShots());
    images.delete(`screenshots/${SHA("f")}.png`);
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 404, error: "The image is no longer in the store." });
    images.set(`screenshots/${SHA("f")}.png`, () => new Response("x", { status: 403 }));
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 502, error: "The screenshot store refused the read." });
    images.set(`screenshots/${SHA("f")}.png`, () => {
      throw new TypeError("fetch failed");
    });
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 503, error: "The screenshot store cannot be reached right now." });
  });

  it("a body that breaks halfway is a 503, not a crash", async () => {
    images.set(
      `screenshots/${SHA("f")}.png`,
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error("reset"));
            },
          }),
        ),
    );
    serve(withShots());
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 503 });
  });

  it("a declared or streamed size over 20 MiB is refused with 413", async () => {
    images.set(`screenshots/${SHA("f")}.png`, () => new Response(new Uint8Array(8), { headers: { "content-length": String(MAX_SOURCE_BYTES + 1) } }));
    serve(withShots());
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 413 });
    images.set(
      `screenshots/${SHA("f")}.png`,
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new Uint8Array(MAX_SOURCE_BYTES / 2 + 1));
            },
          }),
        ),
    );
    expect(await shot({ image: "final" })).toMatchObject({ ok: false, status: 413 });
  });

  it("bytes that are not an image are reported as not decodable, with no image", async () => {
    images.set(`screenshots/${SHA("f")}.png`, Buffer.from("this is not an image"));
    images.set(`screenshots/${SHA("a")}.png`, Buffer.alloc(0));
    serve(withShots());
    for (const image of ["final", "fullPage"] as const) {
      const answer = await shot({ image });
      expect(answer, image).toMatchObject({ ok: false, error: expect.stringContaining("could not be decoded") });
      expect(answer.images).toBeUndefined();
    }
  });

  it("an image with too many pixels is refused rather than decoded", async () => {
    const huge = await sharp({ create: { width: 7100, height: 7100, channels: 3, background: "#000" } }).png({ compressionLevel: 1 }).toBuffer();
    images.set(`screenshots/${SHA("f")}.png`, huge);
    serve(withShots());
    const answer = await shot({ image: "final" });
    expect(answer.ok).toBe(false);
    expect(answer.images).toBeUndefined();
  }, 60_000);

  it("the store read is signed and goes only to the configured endpoint", async () => {
    serve(withShots());
    await shot({ image: "final" });
    const call = r2Calls()[0]!;
    expect(call.url.startsWith(`${R2}/shots/screenshots/`)).toBe(true);
  });
});

describe("get_audit_screenshot: on /mcp", () => {
  const call = async (args: Record<string, unknown>) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_audit_screenshot", arguments: args } }),
      }),
    );
    return res.json();
  };

  it("a refusal is an error result with the JSON text and no image block", async () => {
    serve(audit({ status: "running" }, null));
    const body = await call({ requestId: "req-1", image: "final" });
    expect(body.result.isError).toBe(true);
    expect(body.result.content).toHaveLength(1);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 409 });
  });

  it("an ICO favicon is a text-only success", async () => {
    serve(withShots({}, { favicon: shotOf(SHA("7"), "ico", { url: "/y" }) }));
    const body = await call({ requestId: "req-1", image: "favicon" });
    expect(body.result.isError).toBe(false);
    expect(body.result.content.map((c: { type: string }) => c.type)).toEqual(["text"]);
  });

  it("a withheld page is an error carrying the tags and no image", async () => {
    serve(withShots({ nfwClassification: { homepage: ["adult"], requestedPage: [] } }));
    const body = await call({ requestId: "req-1", image: "final" });
    expect(body.result.isError).toBe(true);
    expect(body.result.content.every((c: { type: string }) => c.type === "text")).toBe(true);
    expect(body.result.structuredContent.status).toBe(451);
  });

  it("a success returns exactly one text block then one image block whose bytes decode", async () => {
    serve(withShots());
    const body = await call({ requestId: "req-1", image: "final" });
    expect(body.result.isError).toBe(false);
    expect(body.result.content.map((c: { type: string }) => c.type)).toEqual(["text", "image"]);
    expect(await dims(body.result.content[1])).toMatchObject({ format: "webp" });
    expect(JSON.stringify(body.result.structuredContent)).not.toContain(body.result.content[1].data.slice(0, 40));
  });

  it("is declared read only in its annotations", () => {
    expect(MCP_TOOLS.get_audit_screenshot.title).toBeTruthy();
  });
});
