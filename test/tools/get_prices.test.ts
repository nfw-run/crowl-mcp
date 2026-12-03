import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContentClient } from "../../src/content/client.js";
import { setContentClient } from "../../src/content/index.js";
import { fixture, fixtureBody, fixtureFetch, useContentFixtures } from "../helpers/content.js";

/**
 * get_prices: the pricing page's own tables, read from the website's `prices`
 * content document (no dashboard, no backend). Content `fetch` is faked; nothing
 * touches the network. Adds to the `get_prices` block of mcp-tools.test.ts.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

vi.mock("../../src/core/backend.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/backend.js")>()),
  backend: async (method: string, path: string) => {
    throw new Error(`unexpected backend call: ${method} ${path}`);
  },
}));

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) =>
    key === "nfw_mcp_test"
      ? { active: true, caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" } }
      : { active: false, reason: "unknown", revoked: null },
}));

const { getPrices } = await import("../../src/mcp/tools.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { MCP_TOOLS, toolInputSchema, toolAnnotations } = await import("../../src/mcp/definitions.js");
const { CONTENT_UNAVAILABLE } = await import("../../src/mcp/server.js");

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Installs a content client whose `fetch` is `answer`, and returns the urls it was asked for. */
function contentWith(answer: () => Response | Promise<Response>, options: { timeoutMs?: number } = {}) {
  const urls: string[] = [];
  const client = createContentClient({
    baseUrl: "https://content.test",
    fetch: (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return answer();
    }) as typeof fetch,
    log: () => {},
    ...options,
  });
  setContentClient(client);
  return urls;
}

const pricesDoc = (mutate: (doc: Loose) => void) => () => {
  const doc = JSON.parse(fixtureBody("prices"));
  mutate(doc);
  return new Response(JSON.stringify(doc), { headers: { "Content-Type": "application/json" } });
};

describe("get_prices: answer shape", () => {
  it("answers exactly ok plus the locale's document, nothing else", async () => {
    const answer = (await getPrices({})) as Loose;
    expect(Object.keys(answer).sort()).toEqual(["currency", "ok", "pricingUrl", "tables", "vatNote"]);
    expect(answer.ok).toBe(true);
    expect(answer.currency).toBe("EUR");
    expect(answer).toEqual({ ok: true, ...fixture("prices").prices.en });
  });

  it("defaults to English, and an explicit en equals the default", async () => {
    expect(await getPrices({ locale: "en" })).toEqual(await getPrices({}));
    expect(await getPrices({ locale: undefined })).toEqual(await getPrices({}));
  });

  it("gives the Italian tables for it, with Italian words and links", async () => {
    const it_ = (await getPrices({ locale: "it" })) as Loose;
    const en = (await getPrices({ locale: "en" })) as Loose;
    expect(it_).toEqual({ ok: true, ...fixture("prices").prices.it });
    expect(it_.pricingUrl).toBe("https://www.nfw.run/prezzi");
    expect(it_.vatNote).not.toBe(en.vatNote);
    expect(it_.tables[0].heading).not.toBe(en.tables[0].heading);
  });

  it("every row has the documented typed fields, in both locales", async () => {
    for (const locale of ["en", "it"] as const) {
      const answer = (await getPrices({ locale })) as Loose;
      expect(answer.tables.length).toBeGreaterThan(0);
      for (const table of answer.tables) {
        expect(typeof table.heading).toBe("string");
        expect(table.rows.length).toBeGreaterThan(0);
        for (const row of table.rows) {
          expect(Object.keys(row).sort()).toEqual(["note", "perMonth", "price", "service", "startingPriceEur", "url"]);
          expect(typeof row.service).toBe("string");
          expect(typeof row.price).toBe("string");
          expect(typeof row.perMonth).toBe("boolean");
          expect(row.startingPriceEur === null || (typeof row.startingPriceEur === "number" && row.startingPriceEur > 0)).toBe(true);
          expect(row.url === null || /^https:\/\/www\.nfw\.run\//.test(row.url)).toBe(true);
        }
      }
    }
  });

  it("a row quoted on scope has no number, a priced row has one, and perMonth rows are priced", async () => {
    const rows = ((await getPrices({})) as Loose).tables.flatMap((t: Loose) => t.rows) as Loose[];
    const quoted = rows.filter((r) => r.startingPriceEur === null);
    expect(quoted.length).toBeGreaterThan(0);
    for (const row of quoted) expect(row.price).not.toMatch(/\d/);
    for (const row of rows.filter((r) => r.startingPriceEur !== null)) expect(row.price.replace(/[.,\s]/g, "")).toContain(String(row.startingPriceEur));
    for (const row of rows.filter((r) => r.perMonth)) expect(row.startingPriceEur).not.toBeNull();
  });

  it("both locales list the same number of tables and rows, with the same figures", async () => {
    const en = ((await getPrices({ locale: "en" })) as Loose).tables as Loose[];
    const it_ = ((await getPrices({ locale: "it" })) as Loose).tables as Loose[];
    expect(it_.map((t) => t.rows.length)).toEqual(en.map((t) => t.rows.length));
    const figures = (tables: Loose[]) => tables.flatMap((t) => t.rows.map((r: Loose) => [r.startingPriceEur, r.perMonth]));
    expect(figures(it_)).toEqual(figures(en));
  });

  it("quotes only what the page publishes: a changed document is relayed verbatim", async () => {
    contentWith(
      pricesDoc((doc) => {
        doc.prices.en.vatNote = "VAT 0% test";
        doc.prices.en.tables = [{ heading: "Only", rows: [{ service: "S", price: "€1", startingPriceEur: 1, perMonth: false, note: "", url: null }] }];
      }),
    );
    expect(await getPrices({})).toEqual({
      ok: true,
      currency: "EUR",
      vatNote: "VAT 0% test",
      pricingUrl: "https://www.nfw.run/pricing",
      tables: [{ heading: "Only", rows: [{ service: "S", price: "€1", startingPriceEur: 1, perMonth: false, note: "", url: null }] }],
    });
  });

  it("returns an empty table list as is (a page with no tables is not an error)", async () => {
    contentWith(pricesDoc((doc) => (doc.prices.en.tables = [])));
    expect(await getPrices({})).toMatchObject({ ok: true, tables: [] });
  });

  it("adds ok on a copy: changing a top level field of one answer does not change the next", async () => {
    const first = (await getPrices({})) as Loose;
    first.vatNote = "mutated";
    const second = (await getPrices({})) as Loose;
    expect(second.vatNote).not.toBe("mutated");
  });

  it("asks only the website's prices document, once for repeated calls within max-age", async () => {
    const urls = contentWith(() => new Response(fixtureBody("prices"), { headers: { "Cache-Control": "public, max-age=300" } }));
    await getPrices({});
    await getPrices({ locale: "it" });
    await getPrices({});
    expect(urls).toEqual(["https://content.test/api/mcp-content/v1/prices.json"]);
  });

  it("makes no dashboard call", async () => {
    const dash = vi.fn();
    vi.stubGlobal("fetch", dash);
    await getPrices({ locale: "it" });
    expect(dash).not.toHaveBeenCalled();
  });
});

describe("get_prices: input schema", () => {
  const schema = z.object(MCP_TOOLS.get_prices.input);
  const parse = (value: unknown) => schema.safeParse(value);

  it("accepts no arguments, en and it", () => {
    expect(parse({}).success).toBe(true);
    expect(parse({ locale: "en" }).success).toBe(true);
    expect(parse({ locale: "it" }).success).toBe(true);
  });

  it("rejects other locales, case variants, regional tags, empty and non strings", () => {
    for (const locale of ["fr", "EN", "It", "en-US", "it-IT", "", " en", "en ", "italiano", 1, null, true, ["en"], { a: 1 }]) {
      expect(parse({ locale }).success, JSON.stringify(locale)).toBe(false);
    }
  });

  it("publishes a JSON schema with an optional en/it locale and no required field", () => {
    const json = toolInputSchema("get_prices") as Loose;
    expect(json.required ?? []).toEqual([]);
    expect(json.properties.locale.enum).toEqual(["en", "it"]);
  });

  it("declares only a locale input, read only and closed world", () => {
    expect(Object.keys(MCP_TOOLS.get_prices.input)).toEqual(["locale"]);
    const annotations = toolAnnotations("get_prices");
    expect(annotations.readOnlyHint).toBe(true);
    expect(annotations.destructiveHint).toBe(false);
    expect(annotations.openWorldHint).toBe(false);
  });

  it("describes itself as starting prices only, in euros", () => {
    expect(MCP_TOOLS.get_prices.description).toMatch(/starting prices/i);
    expect(MCP_TOOLS.get_prices.description).toMatch(/euros/i);
  });
});

describe("get_prices: content failures", () => {
  it("throws ContentUnavailable when the website answers 500 and no copy is held", async () => {
    contentWith(() => new Response("boom", { status: 500 }));
    await expect(getPrices({})).rejects.toMatchObject({ name: "ContentUnavailable", document: "prices" });
  });

  it.each([
    ["404", () => new Response("nope", { status: 404 })],
    ["429 with retry-after", () => new Response("slow down", { status: 429, headers: { "Retry-After": "30" } })],
    ["503", () => new Response("down", { status: 503 })],
    ["malformed JSON", () => new Response("{not json", { status: 200 })],
    ["an HTML body", () => new Response("<html>oops</html>", { status: 200, headers: { "Content-Type": "text/html" } })],
    ["an empty body", () => new Response("", { status: 200 })],
    ["an unknown schemaVersion", () => new Response(JSON.stringify({ ...fixture("prices"), schemaVersion: 99 }))],
    ["a document without the it locale", () => new Response(JSON.stringify({ schemaVersion: 1, prices: { en: fixture("prices").prices.en } }))],
    ["a non euro currency", pricesDoc((doc) => (doc.prices.en.currency = "USD"))],
    ["a string price figure", pricesDoc((doc) => (doc.prices.en.tables[0].rows[0].startingPriceEur = "400"))],
    ["a row without a service", pricesDoc((doc) => delete doc.prices.en.tables[0].rows[0].service)],
  ])("is unavailable on %s, never invented", async (_name, answer) => {
    contentWith(answer);
    await expect(getPrices({})).rejects.toMatchObject({ name: "ContentUnavailable" });
  });

  it("is unavailable on a network error", async () => {
    contentWith(() => {
      throw new TypeError("fetch failed");
    });
    await expect(getPrices({})).rejects.toMatchObject({ name: "ContentUnavailable" });
  });

  it("is unavailable when the request times out", async () => {
    const client = createContentClient({
      baseUrl: "https://content.test",
      timeoutMs: 20,
      log: () => {},
      // Like the real fetch: rejects when the request's signal fires.
      fetch: ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch,
    });
    setContentClient(client);
    const outcome = await Promise.race([
      getPrices({}).then(() => "answered", (e) => (e as Error).name),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 2000)),
    ]);
    expect(outcome).toBe("ContentUnavailable");
  });

  it("does not hit the website on every call while it is down (short back off)", async () => {
    const urls = contentWith(() => new Response("down", { status: 502 }));
    await expect(getPrices({})).rejects.toBeTruthy();
    await expect(getPrices({})).rejects.toBeTruthy();
    await expect(getPrices({ locale: "it" })).rejects.toBeTruthy();
    expect(urls).toHaveLength(1);
  });

  it("serves the last good copy when the website fails later", async () => {
    let now = 1_000_000;
    let healthy = true;
    const client = createContentClient({
      baseUrl: "https://content.test",
      now: () => now,
      log: () => {},
      fetch: (async () =>
        healthy
          ? new Response(fixtureBody("prices"), { headers: { "Cache-Control": "max-age=1" } })
          : new Response("down", { status: 500 })) as typeof fetch,
    });
    setContentClient(client);
    const good = await getPrices({});
    healthy = false;
    now += 10 * 60_000;
    expect(await getPrices({})).toEqual(good);
  });

  it("recovers once the website is back after the back off", async () => {
    let now = 1_000_000;
    let healthy = false;
    const client = createContentClient({
      baseUrl: "https://content.test",
      now: () => now,
      log: () => {},
      fetch: (async () => (healthy ? new Response(fixtureBody("prices")) : new Response("down", { status: 500 }))) as typeof fetch,
    });
    setContentClient(client);
    await expect(getPrices({})).rejects.toBeTruthy();
    healthy = true;
    now += 10 * 60_000;
    expect(await getPrices({})).toMatchObject({ ok: true });
  });
});

describe("get_prices: through the MCP route", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_prices", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };
  const rejected = (body: Loose) => body.error !== undefined || body.result?.isError === true;

  it("returns the answer as JSON text and structured content, not an error", async () => {
    const { status, body } = await call({});
    expect(status).toBe(200);
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toEqual({ ok: true, ...fixture("prices").prices.en });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
  });

  it("carries no data policy block (that is for tools that take a site)", async () => {
    const { body } = await call({ locale: "it" });
    expect(body.result.structuredContent.dataPolicy).toBeUndefined();
    expect(body.result.structuredContent.pricingUrl).toBe("https://www.nfw.run/prezzi");
  });

  it("works with the arguments omitted altogether", async () => {
    const { body } = await call(undefined);
    expect(body.result?.isError).toBe(false);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("requires a credential: none or a wrong key is a 401 and reads no content", async () => {
    const urls = contentWith(() => new Response(fixtureBody("prices")));
    expect((await call({}, {})).status).toBe(401);
    expect((await call({}, { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(urls).toHaveLength(0);
  });

  it("rejects a bad locale before reading any content", async () => {
    const urls = contentWith(() => new Response(fixtureBody("prices")));
    for (const locale of ["fr", "", "EN", 5, null]) {
      expect(rejected((await call({ locale })).body), JSON.stringify(locale)).toBe(true);
    }
    expect(urls).toHaveLength(0);
  });

  it("ignores an unknown extra argument", async () => {
    const { body } = await call({ locale: "en", url: "https://optout.example", junk: 1 });
    expect(rejected(body)).toBe(false);
    expect(body.result.structuredContent.ok).toBe(true);
  });

  it("answers the unavailable refusal as an error result (503), not a protocol error", async () => {
    contentWith(() => new Response("down", { status: 500 }));
    const { status, body } = await call({});
    expect(status).toBe(200);
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toEqual(CONTENT_UNAVAILABLE);
    expect(body.result.structuredContent.status).toBe(503);
    expect(body.result.structuredContent.error).not.toMatch(/prices|content\.test|500/);
  });

  it("answers the unavailable refusal on malformed JSON without leaking the body", async () => {
    contentWith(() => new Response("{secret-token-123", { status: 200 }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret-token-123");
  });

  it("is served again after the website recovers", async () => {
    contentWith(() => new Response("down", { status: 500 }));
    expect((await call({})).body.result.isError).toBe(true);
    useContentFixtures();
    expect((await call({})).body.result.isError).toBe(false);
  });

  it("does not leak the server token or relay identity in the answer", async () => {
    const { body } = await call({});
    const text = JSON.stringify(body);
    expect(text).not.toContain("backend-token");
    expect(text).not.toContain("0b7f3c1e");
  });
});

// keep the unused-helper import honest
void fixtureFetch;
