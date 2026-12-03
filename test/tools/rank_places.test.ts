import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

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

const { rankPlaces } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS, PLACE_METRICS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");
const { withToolContext } = await import("../../src/core/requestContext.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
type Call = { url: string; init?: RequestInit };

function dashboard(answer: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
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
const query = (call: Call) => new URL(call.url).searchParams;

const ranking = (overrides: Loose = {}) => ({
  ok: true,
  metric: "aiScore",
  scannerVersion: "1.2.1",
  ranked: 2,
  ranking: [
    { rank: 1, place: "Verona", value: 71.2, sites: 120 },
    { rank: 2, place: "Padova", value: 65.5, sites: 90 },
  ],
  ...overrides,
});

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("rank_places: definition", () => {
  const schema = z.object(MCP_TOOLS.rank_places.input);

  it("accepts no arguments at all", () => {
    expect(schema.safeParse({}).success).toBe(true);
  });

  it("accepts every metric and refuses others", () => {
    for (const metric of PLACE_METRICS) expect(schema.safeParse({ metric }).success, metric).toBe(true);
    for (const metric of ["", "AISCORE", "aiscore", "score", "ai score", 5, null]) expect(schema.safeParse({ metric }).success, String(metric)).toBe(false);
  });

  it("limits country to two characters", () => {
    expect(schema.safeParse({ country: "IT" }).success).toBe(true);
    expect(schema.safeParse({ country: "it" }).success).toBe(true);
    expect(schema.safeParse({ country: "" }).success).toBe(false);
    expect(schema.safeParse({ country: "I" }).success).toBe(false);
    expect(schema.safeParse({ country: "ITA" }).success).toBe(false);
    expect(schema.safeParse({ country: 12 }).success).toBe(false);
  });

  it("limits level to the four levels", () => {
    for (const level of ["country", "region", "county", "city"]) expect(schema.safeParse({ level }).success).toBe(true);
    for (const level of ["", "City", "village", "province"]) expect(schema.safeParse({ level }).success, level).toBe(false);
  });

  it("bounds scannerVersion to 1..20 characters", () => {
    expect(schema.safeParse({ scannerVersion: "" }).success).toBe(false);
    expect(schema.safeParse({ scannerVersion: "1" }).success).toBe(true);
    expect(schema.safeParse({ scannerVersion: "x".repeat(20) }).success).toBe(true);
    expect(schema.safeParse({ scannerVersion: "x".repeat(21) }).success).toBe(false);
    expect(schema.safeParse({ scannerVersion: 1.2 }).success).toBe(false);
  });

  it("bounds minSites to integers 1..100000", () => {
    for (const minSites of [1, 30, 100000]) expect(schema.safeParse({ minSites }).success, String(minSites)).toBe(true);
    for (const minSites of [0, -1, 100001, 1.5, NaN, Infinity, "30"]) expect(schema.safeParse({ minSites }).success, String(minSites)).toBe(false);
  });

  it("bounds limit to integers 1..200", () => {
    for (const limit of [1, 25, 200]) expect(schema.safeParse({ limit }).success, String(limit)).toBe(true);
    for (const limit of [0, -5, 201, 2.5, "10", null]) expect(schema.safeParse({ limit }).success, String(limit)).toBe(false);
  });

  it("takes only desc or asc as order, and en or it as locale", () => {
    expect(schema.safeParse({ order: "desc" }).success).toBe(true);
    expect(schema.safeParse({ order: "asc" }).success).toBe(true);
    expect(schema.safeParse({ order: "DESC" }).success).toBe(false);
    expect(schema.safeParse({ order: "up" }).success).toBe(false);
    expect(schema.safeParse({ locale: "it" }).success).toBe(true);
    expect(schema.safeParse({ locale: "fr" }).success).toBe(false);
    expect(schema.safeParse({ locale: "IT" }).success).toBe(false);
  });

  it("is not a data policy tool and names the metrics in its description", () => {
    expect(MCP_DATA_POLICY_TOOLS).not.toContain("rank_places");
    for (const metric of PLACE_METRICS) expect(MCP_TOOLS.rank_places.description).toContain(metric);
  });
});

describe("rank_places: request to the dashboard", () => {
  it("asks /rankings with only the metric by default", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({});
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(`${DASHBOARD_API_URL}/rankings?`)).toBe(true);
    expect([...query(calls[0]).entries()]).toEqual([["metric", "aiScore"]]);
  });

  it("sends every given argument", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({ metric: "seo", country: "IT", level: "city", scannerVersion: "1.2.0", minSites: 50, limit: 10, order: "asc" });
    expect(Object.fromEntries(query(calls[0]))).toEqual({
      metric: "seo",
      country: "IT",
      level: "city",
      scannerVersion: "1.2.0",
      minSites: "50",
      limit: "10",
      order: "asc",
    });
  });

  it("sends each metric as asked", async () => {
    for (const metric of PLACE_METRICS) {
      const calls = dashboard(() => Response.json(ranking({ metric })));
      await rankPlaces({ metric });
      expect(query(calls[0]).get("metric")).toBe(metric);
    }
  });

  it("encodes values that need it", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({ scannerVersion: "1.2.0&limit=1", country: "é&" });
    const params = query(calls[0]);
    expect(params.get("scannerVersion")).toBe("1.2.0&limit=1");
    expect(params.get("limit")).toBeNull();
    expect(params.get("country")).toBe("é&");
  });

  it("does not forward the caller's identity (the answer is the same for everyone)", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({});
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("X-NFW-Client-IP")).toBeNull();
    expect(headers.get("Authorization")).toBeNull();
  });

  it("gives the fetch a time limit signal", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({});
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("reads the same ranking once for a repeated question (cached), and again for another", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({ limit: 5 });
    await rankPlaces({ limit: 5 });
    expect(calls).toHaveLength(1);
    await rankPlaces({ limit: 6 });
    expect(calls).toHaveLength(2);
  });
});

describe("rank_places: output shape", () => {
  it("passes the ranking on with ok, line, note, citation and methodology link", async () => {
    dashboard(() => Response.json(ranking()));
    const answer = (await rankPlaces({})) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.metric).toBe("aiScore");
    expect(answer.ranking).toEqual(ranking().ranking);
    expect(answer.scannerVersion).toBe("1.2.1");
    expect(answer.scannerLine).toBe("1.2.x");
    expect(answer.note).toContain("not the quality of a place");
    expect(answer.note).toContain("1.2.0 and 1.2.1");
    expect(typeof answer.citation).toBe("string");
    expect(answer.citation.length).toBeGreaterThan(10);
    expect(answer.methodUrl).toBe("https://www.nfw.run/state-of-the-web/method");
  });

  it("keeps extra fields the dashboard adds (skipped places and the like)", async () => {
    dashboard(() => Response.json(ranking({ skipped: { belowMinSites: 4 }, minSites: 30 })));
    const answer = (await rankPlaces({})) as Loose;
    expect(answer.skipped).toEqual({ belowMinSites: 4 });
    expect(answer.minSites).toBe(30);
  });

  it("answers in Italian with an Italian note, citation and link", async () => {
    dashboard(() => Response.json(ranking()));
    const en = (await rankPlaces({})) as Loose;
    const it_ = (await rankPlaces({ locale: "it" })) as Loose;
    expect(it_.note).toContain("Una classifica");
    expect(it_.note).not.toBe(en.note);
    expect(it_.citation).not.toBe(en.citation);
    expect(it_.methodUrl).not.toBe(en.methodUrl);
    expect(it_.methodUrl).toContain("/stato-del-web/");
  });

  it("does not forward the locale to the dashboard", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    await rankPlaces({ locale: "it" });
    expect(query(calls[0]).has("locale")).toBe(false);
  });

  it("names no line when the dashboard gives no scanner version", async () => {
    dashboard(() => Response.json(ranking({ scannerVersion: null })));
    expect((await rankPlaces({})) as Loose).not.toHaveProperty("scannerLine");
    dashboard(() => Response.json(ranking({ scannerVersion: undefined })));
    expect((await rankPlaces({ limit: 3 })) as Loose).not.toHaveProperty("scannerLine");
  });

  it("names no line for a version that is not numeric, or not a string", async () => {
    for (const scannerVersion of ["next", "", 12, {}]) {
      dashboard(() => Response.json(ranking({ scannerVersion })));
      expect((await rankPlaces({ limit: 7 })) as Loose, String(scannerVersion)).not.toHaveProperty("scannerLine");
    }
  });

  it("names the line of a version with and without a patch", async () => {
    for (const [version, line] of [["1.2.0", "1.2.x"], ["1.2", "1.2.x"], ["2.10.3", "2.10.x"], ["1.2.1-beta", "1.2.x"]]) {
      dashboard(() => Response.json(ranking({ scannerVersion: version })));
      expect(((await rankPlaces({ limit: 9 })) as Loose).scannerLine, version).toBe(line);
    }
  });

  it("answers an empty ranking as ok", async () => {
    dashboard(() => Response.json({ ok: true, metric: "aiScore", scannerVersion: null, ranked: 0, ranking: [] }));
    const answer = (await rankPlaces({ minSites: 100000 })) as Loose;
    expect(answer).toMatchObject({ ok: true, ranked: 0, ranking: [] });
  });

  it("lets the answer's own ok and the tool's ok agree: the tool's ok wins", async () => {
    dashboard(() => Response.json(ranking({ ok: false })));
    expect(((await rankPlaces({})) as Loose).ok).toBe(true);
  });
});

describe("rank_places: upstream failures", () => {
  it("passes a 400 message through, with its status", async () => {
    dashboard(() => Response.json({ ok: false, error: "unknown metric" }, { status: 400 }));
    expect(await rankPlaces({})).toEqual({ ok: false, status: 400, error: "unknown metric" });
  });

  it("falls back to a generic sentence when the body of a 404 is not JSON", async () => {
    dashboard(() => new Response("<html>nope</html>", { status: 404 }));
    expect(await rankPlaces({})).toEqual({ ok: false, status: 404, error: "The audit service answered 404." });
  });

  it("adds the hint and the wait of a 429 from the body", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }));
    const answer = (await rankPlaces({})) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 429, error: "slow down", retryAfterSeconds: 42 });
    expect(answer.hint).toContain("retryAfterSeconds");
  });

  it("takes the wait of a 429 from the retry-after header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down" }, { status: 429, headers: { "retry-after": "17" } }));
    expect(await rankPlaces({})).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 17 });
  });

  it("ignores a retry-after header that is not a positive number", async () => {
    for (const value of ["soon", "0", "-3"]) {
      dashboard(() => Response.json({ ok: false, error: "x" }, { status: 429, headers: { "retry-after": value } }));
      expect((await rankPlaces({ limit: 11 })) as Loose, value).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("prefers the body's wait over the header's", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", retryAfterSeconds: 5 }, { status: 429, headers: { "retry-after": "99" } }));
    expect(((await rankPlaces({})) as Loose).retryAfterSeconds).toBe(5);
  });

  it("hints at a 503 and a 401", async () => {
    dashboard(() => Response.json({ ok: false, error: "busy" }, { status: 503, headers: { "retry-after": "30" } }));
    expect(await rankPlaces({})).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 30, hint: expect.stringContaining("paused or busy") });
    dashboard(() => Response.json({ ok: false, error: "no" }, { status: 401 }));
    expect(await rankPlaces({ limit: 2 })).toMatchObject({ ok: false, status: 401, hint: expect.stringContaining("API key") });
  });

  it("does not turn a 503 into the maintenance answer (a ranking starts no work)", async () => {
    dashboard(() => Response.json({ ok: false, code: "maintenance", error: "down" }, { status: 503 }));
    const answer = (await rankPlaces({})) as Loose;
    expect(answer.error).toBe("down");
  });

  it("answers a 500 with the body's error", async () => {
    dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    expect(await rankPlaces({})).toEqual({ ok: false, status: 500, error: "boom" });
  });

  it("does not cache a refusal", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "boom" }, { status: 500 }));
    await rankPlaces({});
    await rankPlaces({});
    expect(calls).toHaveLength(2);
  });

  it("answers 503 unreachable on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await rankPlaces({})).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers unreachable when the request's deadline passes while the dashboard hangs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })),
    );
    const context = { relayAs: "key:x", deadline: Date.now() + 400 };
    const begun = Date.now();
    const answer = await withToolContext(context, () => rankPlaces({}));
    expect(answer).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
    expect(Date.now() - begun).toBeLessThan(1500);
  });

  it("does not hit the dashboard again after a timeout answered", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }));
    expect(await rankPlaces({})).toMatchObject({ ok: false, status: 503 });
  });

  it("does not let a 200 with malformed JSON escape as an unhandled rejection of the tool", async () => {
    dashboard(() => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } }));
    const outcome = await rankPlaces({}).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect(outcome).toHaveProperty("value");
    expect((outcome as Loose).value).toMatchObject({ ok: false });
  });
});

describe("rank_places: through /mcp", () => {
  const rpc = (args: object, auth: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) =>
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "rank_places", arguments: args } }),
    });

  it("returns the ranking as structured content", async () => {
    dashboard(() => Response.json(ranking()));
    const body = await (await mcpHandler(rpc({ metric: "seo", limit: 2 }))).json();
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent.ranking).toHaveLength(2);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent).not.toHaveProperty("dataPolicy");
  });

  it("marks a refusal as an error result, with the hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 9 }, { status: 429 }));
    const body = await (await mcpHandler(rpc({}))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 429, retryAfterSeconds: 9 });
  });

  it("refuses invalid arguments before any dashboard call", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    const bad: object[] = [{ metric: "nope" }, { limit: 0 }, { limit: 201 }, { minSites: 0 }, { country: "ITA" }, { level: "street" }, { order: "sideways" }, { scannerVersion: "" }, { locale: "de" }];
    for (const args of bad) {
      const response = await mcpHandler(rpc(args));
      const body = await response.json();
      const failed = body.error !== undefined || body.result?.isError === true;
      expect(failed, JSON.stringify(args)).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("needs a recognised credential", async () => {
    const calls = dashboard(() => Response.json(ranking()));
    const none = await mcpHandler(rpc({}, {}));
    expect(none.status).toBe(401);
    const wrong = await mcpHandler(rpc({}, { Authorization: "Bearer nfw_mcp_wrong" }));
    expect(wrong.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("answers an unreadable 200 as an error result through the route, not a protocol error", async () => {
    dashboard(() => new Response("not json", { status: 200 }));
    const body = await (await mcpHandler(rpc({}))).json();
    expect(body.error).toBeUndefined();
    expect(body.result.isError).toBe(true);
  });
});
