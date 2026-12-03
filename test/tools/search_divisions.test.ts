import { afterEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";
import { answerOptOutCheck } from "../helpers/optOut.js";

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

const { searchDivisions, withToolContext } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

const verona = { id: "div-1", nameNorm: "verona", name: "Verona", level: "city" as const };
const SEARCH = `${DASHBOARD_API_URL}/divisions/search-norm`;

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
const ok = (divisions: { id: string; nameNorm: string; name: string; level: string }[] = [verona], term = "verona") => () => Response.json({ ok: true, term, count: divisions.length, divisions });

afterEach(() => vi.unstubAllGlobals());

/** The route: a JSON-RPC tools/call as an MCP client sends it. */
async function viaRoute(args: Record<string, unknown>, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) {
  const response = await mcpHandler(
    new Request("https://mcp.crowl.ai/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_divisions", arguments: args } }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Loose };
}

describe("search_divisions: answer", () => {
  it("returns term, count, divisions and a next step", async () => {
    dashboard(ok());
    expect(await searchDivisions({ term: "verona" })).toEqual({
      ok: true,
      term: "verona",
      count: 1,
      divisions: [verona],
      next: "Call get_scan or find_scan with a division's id to read its scans.",
    });
  });

  it("passes an empty result through as ok with count 0", async () => {
    dashboard(ok([], "zzz"));
    expect(await searchDivisions({ term: "zzz" })).toMatchObject({ ok: true, count: 0, divisions: [] });
  });

  it("keeps the dashboard's order (largest population first)", async () => {
    const list = [verona, { ...verona, id: "d2", name: "Verona Province", level: "county" as const }, { ...verona, id: "d3", name: "Veronella" }];
    dashboard(ok(list));
    const answer = (await searchDivisions({ term: "ver" })) as Loose;
    expect(answer.divisions.map((d: Loose) => d.id)).toEqual(["d1", "d2", "d3"].map((_, i) => list[i].id));
  });

  it("passes unicode names through untouched", async () => {
    const munchen = { id: "d9", nameNorm: "munchen", name: "München", level: "city" as const };
    dashboard(ok([munchen], "munchen"));
    expect(((await searchDivisions({ term: "münchen" })) as Loose).divisions[0].name).toBe("München");
  });

  it("ignores extra fields of the dashboard's envelope", async () => {
    dashboard(() => Response.json({ ok: true, term: "v", count: 0, divisions: [], secret: "x" }));
    expect(await searchDivisions({ term: "v" })).not.toHaveProperty("secret");
  });
});

describe("search_divisions: request sent", () => {
  it("sends only the term when no filter is given, with an empty query string", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "verona" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${SEARCH}/verona?`);
  });

  it("is a GET without credentials or caller identity (public data)", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "verona" });
    const headers = new Headers(calls[0].init?.headers);
    expect(calls[0].init?.method ?? "GET").toBe("GET");
    expect(headers.has("x-nfw-client-ip")).toBe(false);
  });

  it("trims the term and percent-encodes it", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "  Vérona  " });
    expect(calls[0].url).toBe(`${SEARCH}/V%C3%A9rona?`);
  });

  it("encodes slashes, question marks, hashes and spaces so the term stays one path segment", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "a/b?c#d e%f" });
    expect(calls[0].url).toBe(`${SEARCH}/a%2Fb%3Fc%23d%20e%25f?`);
  });

  it("encodes astral unicode and emoji", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "東京 😀" });
    expect(calls[0].url).toBe(`${SEARCH}/${encodeURIComponent("東京 😀")}?`);
  });

  it("passes country, level and limit as query parameters", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "x", country: "DE", level: "region", limit: 200 });
    const url = new URL(calls[0].url);
    expect(url.searchParams.get("country")).toBe("DE");
    expect(url.searchParams.get("level")).toBe("region");
    expect(url.searchParams.get("limit")).toBe("200");
  });

  it("passes each level through", async () => {
    for (const level of ["country", "region", "county", "city"] as const) {
      const calls = dashboard(ok());
      await searchDivisions({ term: "x", level });
      expect(new URL(calls[0].url).searchParams.get("level")).toBe(level);
    }
  });

  it("sends limit 1 (the lower bound)", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "x", limit: 1 });
    expect(new URL(calls[0].url).searchParams.get("limit")).toBe("1");
  });

  it("does not forward an empty country", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "x", country: "" });
    expect(new URL(calls[0].url).searchParams.has("country")).toBe(false);
  });

  it("does not cache: the same search twice calls the dashboard twice", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "verona" });
    await searchDivisions({ term: "verona" });
    expect(calls).toHaveLength(2);
  });

  it("gives the fetch a time limit (abort signal)", async () => {
    const calls = dashboard(ok());
    await searchDivisions({ term: "verona" });
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not look up opt outs (it names places, not sites)", async () => {
    const { optOut } = await import("../helpers/optOut.js");
    dashboard(ok());
    await searchDivisions({ term: "optout.example" });
    expect(optOut.calls).toEqual([]);
  });
});

describe("search_divisions: upstream failures", () => {
  it("passes a 400 of the dashboard through with its message", async () => {
    dashboard(() => Response.json({ ok: false, error: "invalid term" }, { status: 400 }));
    expect(await searchDivisions({ term: "x" })).toEqual({ ok: false, status: 400, error: "invalid term" });
  });

  it("passes a 404 through", async () => {
    dashboard(() => Response.json({ ok: false, error: "not found" }, { status: 404 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ ok: false, status: 404, error: "not found" });
  });

  it("gives a 429 its hint and the wait from the body", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow down", retryAfterSeconds: 42 }, { status: 429 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({
      ok: false,
      status: 429,
      error: "slow down",
      retryAfterSeconds: 42,
      hint: expect.stringContaining("retryAfterSeconds"),
    });
  });

  it("reads the wait of a 429 from the Retry-After header when the body has none", async () => {
    dashboard(() => new Response(JSON.stringify({ ok: false, error: "slow" }), { status: 429, headers: { "retry-after": "17", "content-type": "application/json" } }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ status: 429, retryAfterSeconds: 17 });
  });

  it("ignores a non-numeric or non-positive Retry-After", async () => {
    for (const value of ["soon", "0", "-5"]) {
      dashboard(() => new Response("{}", { status: 429, headers: { "retry-after": value } }));
      expect(await searchDivisions({ term: "x" })).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("says the service answered N when a 500 has no JSON body", async () => {
    dashboard(() => new Response("<html>boom</html>", { status: 500 }));
    expect(await searchDivisions({ term: "x" })).toEqual({ ok: false, status: 500, error: "The audit service answered 500." });
  });

  it("gives a 503 its hint and wait", async () => {
    dashboard(() => Response.json({ ok: false, error: "busy", retryAfterSeconds: 30 }, { status: 503 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ status: 503, retryAfterSeconds: 30, hint: expect.stringContaining("paused or busy") });
  });

  it("gives a 401 the key hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "no" }, { status: 401 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ status: 401, hint: expect.stringContaining("API key") });
  });

  it("answers an unreachable service on a network error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await searchDivisions({ term: "x" })).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("answers an unreachable service when the call is aborted (timeout)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("The operation was aborted", "TimeoutError"); }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ ok: false, status: 503 });
  });

  const hang = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))),
    );

  it("cuts a hung dashboard short at the request's deadline", async () => {
    hang();
    const context = { relayAs: "key:k", deadline: Date.now() + 400 };
    const answer = await withToolContext(context, () => searchDivisions({ term: "x" }));
    expect(answer).toMatchObject({ ok: false, status: 503 });
  });

  it("stops when the caller leaves", async () => {
    hang();
    const controller = new AbortController();
    const pending = withToolContext({ relayAs: "key:k", signal: controller.signal }, () => searchDivisions({ term: "x" }));
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 503 });
  });

  it("does not turn a 403 about opt out into a place answer (generic opt-out sentence)", async () => {
    dashboard(() => Response.json({ ok: false, error: "x", reason: "opted_out" }, { status: 403 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("asked not to appear") });
  });

  it("does not report a 'maintenance' 503 as an audit pause (it starts no work)", async () => {
    dashboard(() => Response.json({ ok: false, code: "maintenance", error: "down" }, { status: 503 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ status: 503, error: "down" });
  });

  it("answers a refusal when a 200 has malformed JSON", async () => {
    dashboard(() => new Response("<html>not json", { status: 200 }));
    expect(await searchDivisions({ term: "x" })).toMatchObject({ ok: false });
  });

  it("does not answer ok with undefined fields when the body lacks divisions", async () => {
    dashboard(() => Response.json({ ok: false, error: "weird" }));
    const answer = (await searchDivisions({ term: "x" })) as Loose;
    expect(answer.ok === true && answer.divisions === undefined).toBe(false);
  });
});

describe("search_divisions: input validation", () => {
  const schema = MCP_TOOLS.search_divisions.input;
  const parse = (value: Record<string, unknown>) => {
    const shape = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, v]));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (Object.values(shape)[0] as any).constructor && import("zod").then(({ z }) => z.object(shape as never).safeParse(value));
  };

  it("requires a term", async () => {
    expect((await parse({}))?.success).toBe(false);
  });

  it("rejects an empty term and accepts one character", async () => {
    expect((await parse({ term: "" }))?.success).toBe(false);
    expect((await parse({ term: "a" }))?.success).toBe(true);
  });

  it("accepts 200 characters and rejects 201", async () => {
    expect((await parse({ term: "a".repeat(200) }))?.success).toBe(true);
    expect((await parse({ term: "a".repeat(201) }))?.success).toBe(false);
  });

  it("rejects a non-string term", async () => {
    expect((await parse({ term: 5 }))?.success).toBe(false);
    expect((await parse({ term: null }))?.success).toBe(false);
  });

  it("requires a country of exactly two characters", async () => {
    expect((await parse({ term: "x", country: "I" }))?.success).toBe(false);
    expect((await parse({ term: "x", country: "ITA" }))?.success).toBe(false);
    expect((await parse({ term: "x", country: "IT" }))?.success).toBe(true);
  });

  it("rejects a level outside the four", async () => {
    expect((await parse({ term: "x", level: "village" }))?.success).toBe(false);
    expect((await parse({ term: "x", level: "City" }))?.success).toBe(false);
  });

  it("bounds limit to 1..200 integers", async () => {
    for (const limit of [0, -1, 201, 1.5, Number.NaN, "5"]) expect((await parse({ term: "x", limit }))?.success).toBe(false);
    for (const limit of [1, 25, 200]) expect((await parse({ term: "x", limit }))?.success).toBe(true);
  });

  it("is rejected at the route for an invalid call, without calling the dashboard", async () => {
    const calls = dashboard(ok());
    const { body } = await viaRoute({ term: "" });
    expect(body.result.isError).toBe(true);
    const { body: big } = await viaRoute({ term: "x", limit: 500 });
    expect(big.result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("does not call the dashboard with an empty path segment for a blank term", async () => {
    const calls = dashboard(ok([], ""));
    await searchDivisions({ term: "   " });
    expect(calls.every((c) => !new URL(c.url).pathname.endsWith("/search-norm/"))).toBe(true);
  });

  it("refuses a dot-segment term, which would leave the search endpoint", async () => {
    const calls = dashboard(ok());
    for (const term of [".", "..", " ... "]) expect(await searchDivisions({ term })).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe("search_divisions: through /mcp", () => {
  it("is listed with a title, description and annotated read-only in tools/list", async () => {
    const response = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
    );
    const tool = ((await response.json()) as Loose).result.tools.find((t: Loose) => t.name === "search_divisions");
    expect(tool.title).toBe("Search places by name");
    expect(tool.inputSchema.required).toEqual(["term"]);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("returns the answer as structured content", async () => {
    dashboard(ok());
    const { body } = await viaRoute({ term: "verona", country: "IT" });
    expect(body.result.isError).toBeFalsy();
    expect(body.result.structuredContent).toMatchObject({ ok: true, count: 1, divisions: [verona] });
  });

  it("marks an upstream refusal as an error", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 5 }, { status: 429 }));
    const { body } = await viaRoute({ term: "verona" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 5 });
  });

  it("requires a credential", async () => {
    const calls = dashboard(ok());
    const { status } = await viaRoute({ term: "verona" }, {});
    expect(status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("rejects an unknown credential", async () => {
    const calls = dashboard(ok());
    const { status } = await viaRoute({ term: "verona" }, { Authorization: "Bearer nope" });
    expect(status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("answers as an error (not a crash) when the dashboard returns malformed JSON on 200", async () => {
    dashboard(() => new Response("not json", { status: 200 }));
    const { body } = await viaRoute({ term: "verona" });
    expect(body.result.isError).toBe(true);
  });
});
