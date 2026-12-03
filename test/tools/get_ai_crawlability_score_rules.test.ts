import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

/**
 * get_ai_crawlability_score_rules: the dashboard's `GET /ai-score/rules`, passed
 * on with a plain definition and the method page's address. Public tool: no
 * credential is sent upstream, no site is touched (so no opt out applies).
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

const { getAiCrawlabilityScoreRules, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

const URL_RULES = `${DASHBOARD_API_URL}/ai-score/rules`;

const RULES = {
  ok: true,
  current: "2.0.0",
  rulesets: [
    { version: "2.0.0", deployedAt: "2026-10-01T00:00:00.000Z", weights: { serverRendered: 20, llmsTxt: 10, robotsAllowsAi: 15, structuredData: 15, sitemap: 10, title: 5, metaDescription: 5, canonical: 5, https: 5, lighthouseSeo: 5, ardManifest: 5 } },
    { version: "1.0.0", deployedAt: "2026-05-01T00:00:00.000Z", weights: { serverRendered: 30, llmsTxt: 20, robotsAllowsAi: 20, structuredData: 30 } },
  ],
};

type Call = { url: string; init?: RequestInit };

function stub(answer: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return answer(String(url), init);
    }),
  );
  return calls;
}

const UNREACHABLE = { ok: false, status: 503, error: "The audit service cannot be reached right now." };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("get_ai_crawlability_score_rules: answer", () => {
  it("passes the rulesets through, newest first, with current, meaning and the method page", async () => {
    stub(() => Response.json(RULES));
    const answer = (await getAiCrawlabilityScoreRules({})) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer.current).toBe("2.0.0");
    expect(answer.rulesets).toEqual(RULES.rulesets);
    expect(answer.meaning).toContain("0 to 100");
    expect(answer.meaning).toContain("same rules version");
    expect(answer.methodUrl).toBe("https://www.nfw.run/state-of-the-web/ai-crawlability-score");
    expect(Object.keys(answer).sort()).toEqual(["current", "meaning", "methodUrl", "ok", "rulesets"]);
  });

  it("keeps unknown check keys and an empty ruleset list as the dashboard sent them", async () => {
    stub(() => Response.json({ ok: true, current: "3.0.0", rulesets: [{ version: "3.0.0", deployedAt: "2027-01-01T00:00:00Z", weights: { brandNewCheck: 100 } }] }));
    const answer = (await getAiCrawlabilityScoreRules({})) as Loose;
    expect(answer.rulesets[0].weights).toEqual({ brandNewCheck: 100 });
    stub(() => Response.json({ ok: true, current: "x", rulesets: [] }));
    expect(await getAiCrawlabilityScoreRules({})).toMatchObject({ ok: true, rulesets: [] });
  });

  it("the weights of the shipped current ruleset sum to 100 in the fixture (shape sanity)", () => {
    for (const set of RULES.rulesets) {
      expect(Object.values(set.weights).reduce((a, b) => a + b, 0)).toBe(100);
    }
  });

  it("answers in Italian with Italian words and links", async () => {
    stub(() => Response.json(RULES));
    const answer = (await getAiCrawlabilityScoreRules({ locale: "it" })) as Loose;
    expect(answer.meaning).toContain("Un punteggio da 0 a 100");
    expect(answer.methodUrl).toBe("https://www.nfw.run/stato-del-web/punteggio-leggibilita-ai");
    expect(answer.rulesets).toEqual(RULES.rulesets);
  });

  it("an undefined locale defaults to English", async () => {
    stub(() => Response.json(RULES));
    const answer = (await getAiCrawlabilityScoreRules({ locale: undefined })) as Loose;
    expect(answer.methodUrl).toBe("https://www.nfw.run/state-of-the-web/ai-crawlability-score");
  });
});

describe("get_ai_crawlability_score_rules: what is sent upstream", () => {
  it("makes one GET to /ai-score/rules with no credential and no caller identity", async () => {
    const calls = stub(() => Response.json(RULES));
    await getAiCrawlabilityScoreRules({}, { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(URL_RULES);
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-nfw-client-ip")).toBe(false);
    expect(calls[0].init?.method ?? "GET").toBe("GET");
  });

  it("carries an abort signal so a hung dashboard cannot hold the request", async () => {
    const calls = stub(() => Response.json(RULES));
    await getAiCrawlabilityScoreRules({}, { relayAs: "key:x", deadline: Date.now() + 5_000 });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("is cached: a second call within the hour does not hit the dashboard again, in either locale", async () => {
    const calls = stub(() => Response.json(RULES));
    await getAiCrawlabilityScoreRules({});
    await getAiCrawlabilityScoreRules({ locale: "it" });
    expect(calls).toHaveLength(1);
  });

  it("does not cache a failure: the next call asks again and can succeed", async () => {
    let n = 0;
    const calls = stub(() => (n++ === 0 ? new Response("x", { status: 500 }) : Response.json(RULES)));
    expect(await getAiCrawlabilityScoreRules({})).toEqual(UNREACHABLE);
    expect(await getAiCrawlabilityScoreRules({})).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("answers concurrent callers from one upstream fetch", async () => {
    const calls = stub(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return Response.json(RULES);
    });
    const answers = (await Promise.all([getAiCrawlabilityScoreRules({}), getAiCrawlabilityScoreRules({ locale: "it" }), getAiCrawlabilityScoreRules({})])) as Loose[];
    expect(calls).toHaveLength(1);
    for (const a of answers) expect(a.ok).toBe(true);
  });
});

describe("get_ai_crawlability_score_rules: upstream failures", () => {
  it.each([400, 401, 403, 404, 500, 502, 503])("a %i from the dashboard is answered as unreachable", async (status) => {
    stub(() => Response.json({ ok: false, error: "nope" }, { status }));
    expect(await getAiCrawlabilityScoreRules({})).toEqual(UNREACHABLE);
  });

  it("a 429 with Retry-After is answered as unreachable (the wait is not passed on) and never cached", async () => {
    let n = 0;
    const calls = stub(() => (n++ === 0 ? new Response("slow down", { status: 429, headers: { "Retry-After": "30" } }) : Response.json(RULES)));
    expect(await getAiCrawlabilityScoreRules({})).toEqual(UNREACHABLE);
    expect(await getAiCrawlabilityScoreRules({})).toMatchObject({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("a network error is answered as unreachable", async () => {
    stub(() => {
      throw new TypeError("fetch failed");
    });
    expect(await getAiCrawlabilityScoreRules({})).toEqual(UNREACHABLE);
  });

  it.each([
    ["malformed JSON", () => new Response("{not json", { status: 200 })],
    ["an empty body", () => new Response("", { status: 200 })],
    ["an HTML page", () => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["ok false", () => Response.json({ ok: false, error: "x" })],
    ["no ok field", () => Response.json({ current: "2.0.0", rulesets: RULES.rulesets })],
    ["rulesets missing", () => Response.json({ ok: true, current: "2.0.0" })],
    ["rulesets not an array", () => Response.json({ ok: true, current: "2.0.0", rulesets: { a: 1 } })],
    ["a JSON null", () => Response.json(null)],
  ])("%s from the dashboard is answered as unreachable", async (_name, make) => {
    stub(make);
    expect(await getAiCrawlabilityScoreRules({})).toEqual(UNREACHABLE);
  });

  it("a hung dashboard is cut at the request's deadline, not left open", async () => {
    stub(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const context = { relayAs: "key:x", deadline: Date.now() + 400 };
    const begun = Date.now();
    const answer = await withToolContext(context, () => getAiCrawlabilityScoreRules({}, context));
    expect(answer).toEqual(UNREACHABLE);
    expect(Date.now() - begun).toBeLessThan(1_500);
  });

  it("answers unreachable at once when the caller has already left", async () => {
    stub(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const gone = new AbortController();
    const context = { relayAs: "key:x", deadline: Date.now() + 60_000, signal: gone.signal };
    setTimeout(() => gone.abort(new Error("client left")), 30);
    const begun = Date.now();
    expect(await withToolContext(context, () => getAiCrawlabilityScoreRules({}, context))).toEqual(UNREACHABLE);
    expect(Date.now() - begun).toBeLessThan(1_000);
  });

  it("the rules still come back when the dashboard answers with extra top level fields", async () => {
    stub(() => Response.json({ ...RULES, generatedAt: "2026-12-03", extra: { a: 1 } }));
    const answer = (await getAiCrawlabilityScoreRules({})) as Loose;
    expect(answer.ok).toBe(true);
    expect(answer).not.toHaveProperty("extra");
  });
});

describe("get_ai_crawlability_score_rules: when the website content is down", () => {
  it("rejects with ContentUnavailable (the route turns it into temporarily unavailable); it cannot build the method link", async () => {
    const { createContentClient } = await import("../../src/content/client.js");
    const { setContentClient } = await import("../../src/content/index.js");
    setContentClient(createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("down", { status: 503 })) as typeof fetch }));
    stub(() => Response.json(RULES));
    const { ContentUnavailable } = await import("../../src/content/index.js");
    await expect(getAiCrawlabilityScoreRules({})).rejects.toBeInstanceOf(ContentUnavailable);
    const { body } = await (async () => {
      const res = await mcpHandler(new Request("https://mcp.crowl.ai/", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_ai_crawlability_score_rules", arguments: {} } }) }));
      return { body: (await res.json()) as Loose };
    })();
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ ok: false });
  });
});

describe("get_ai_crawlability_score_rules: definition and input validation", () => {
  const schema = z.object(MCP_TOOLS.get_ai_crawlability_score_rules.input);

  it("takes only an optional locale, en or it", () => {
    expect(Object.keys(MCP_TOOLS.get_ai_crawlability_score_rules.input)).toEqual(["locale"]);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ locale: "en" }).success).toBe(true);
    expect(schema.safeParse({ locale: "it" }).success).toBe(true);
  });

  it.each(["fr", "EN", "en-US", "it_IT", "", " en", "🇮🇹", "e".repeat(100_000), null, 1, ["en"], {}])("rejects locale %j", (value) => {
    expect(schema.safeParse({ locale: value }).success).toBe(false);
  });

  it("is described as a read of the rulesets, newest first, summing to 100", () => {
    const def = MCP_TOOLS.get_ai_crawlability_score_rules;
    expect(def.description).toContain("newest first");
    expect(def.description).toContain("sum to 100");
  });
});

describe("get_ai_crawlability_score_rules: through the MCP route", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_ai_crawlability_score_rules", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };

  it("returns the answer as JSON text content, not an error", async () => {
    stub(() => Response.json(RULES));
    const { body } = await call({});
    expect(body.result.isError).toBe(false);
    const parsed = JSON.parse(body.result.content[0].text);
    expect(parsed).toMatchObject({ ok: true, current: "2.0.0" });
    expect(parsed.rulesets).toHaveLength(2);
  });

  it("passes a locale through", async () => {
    stub(() => Response.json(RULES));
    const { body } = await call({ locale: "it" });
    expect(JSON.parse(body.result.content[0].text).methodUrl).toContain("punteggio-leggibilita-ai");
  });

  it("an unreachable dashboard is reported as an error result with the 503 body", async () => {
    stub(() => new Response("x", { status: 500 }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toEqual(UNREACHABLE);
  });

  it("an unsupported locale is refused by input validation without calling the dashboard", async () => {
    const calls = stub(() => Response.json(RULES));
    const { body } = await call({ locale: "de" });
    expect(body.result?.isError ?? true).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("requires a credential: no or an unknown bearer is refused and the dashboard is not called", async () => {
    const calls = stub(() => Response.json(RULES));
    expect((await call({}, {})).status).toBe(401);
    expect((await call({}, { Authorization: "Bearer nope" })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});

beforeEach(() => {
  vi.unstubAllGlobals();
});
