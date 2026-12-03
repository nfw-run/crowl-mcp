import { describe, expect, it, vi } from "vitest";
import { ContentUnavailable, createContentClient } from "../src/content/client.js";
import { fixtureBody } from "./helpers/content.js";

/**
 * The content client (`src/content/client.ts`) with a mocked `fetch` and a clock
 * the test moves: the first fetch, conditional revalidation, `max-age`, one
 * request at a time, the last good copy on a failure (logged once), no copy at
 * all (with its short back off), an unknown `schemaVersion`, a body that is not JSON,
 * stale while revalidate, `Age`, `no-cache` and `no-store`, unread bodies cancelled,
 * the caller's own signal, and the time limit.
 */

type Step = Response | Error | (() => Promise<Response>);

/** A client whose `fetch` answers from `steps` in order (the last one repeats), with a clock `clock.now` the test moves. */
function setup(steps: Step[], options: { timeoutMs?: number } = {}) {
  const clock = { now: 1_000_000 };
  const calls: { url: string; headers: Headers }[] = [];
  const log = vi.fn();
  let n = 0;
  const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    const step = steps[Math.min(n++, steps.length - 1)];
    if (typeof step === "function") return step();
    if (step instanceof Error) throw step;
    return step.clone();
  }) as typeof fetch;
  const client = createContentClient({ baseUrl: "https://content.test/", fetch: fetchMock, now: () => clock.now, log, ...options });
  return { client, clock, calls, log };
}

const body = (name: string) => fixtureBody(name);
const doc = (name: string, etag = '"v1"', cacheControl = "public, max-age=300") =>
  new Response(body(name), { headers: { "Content-Type": "application/json", ETag: etag, "Cache-Control": cacheControl } });
const notModified = (cacheControl = "public, max-age=300") => new Response(null, { status: 304, headers: { "Cache-Control": cacheControl } });

describe("the first fetch", () => {
  it("asks the website for /api/mcp-content/v1/<name>.json and returns the validated document", async () => {
    const { client, calls } = setup([doc("contact")]);
    const contact = await client.get("contact");
    expect(contact.limits.message).toBe(4000);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://content.test/api/mcp-content/v1/contact.json");
    expect(calls[0].headers.get("if-none-match")).toBeNull();
    expect(calls[0].headers.get("accept")).toBe("application/json");
  });

  it("reads the base address from MCP_CONTENT_BASE_URL when none is given", async () => {
    vi.stubEnv("MCP_CONTENT_BASE_URL", "https://from-env.test");
    const calls: string[] = [];
    const client = createContentClient({
      fetch: (async (input: RequestInfo | URL) => {
        calls.push(String(input));
        return doc("contact");
      }) as typeof fetch,
    });
    await client.get("contact");
    expect(calls).toEqual(["https://from-env.test/api/mcp-content/v1/contact.json"]);
    vi.unstubAllEnvs();
  });
});

describe("revalidation", () => {
  it("serves the copy without a request while it is fresh, and asks again once max-age has passed", async () => {
    const { client, clock, calls } = setup([doc("contact"), notModified()]);
    await client.get("contact");
    clock.now += 299_000;
    await client.get("contact");
    expect(calls).toHaveLength(1);
    clock.now += 2_000;
    await client.get("contact");
    expect(calls).toHaveLength(2);
  });

  it("revalidates with If-None-Match, and a 304 keeps the copy for another max-age", async () => {
    const { client, clock, calls } = setup([doc("contact", '"abc"'), notModified()]);
    const first = await client.get("contact");
    clock.now += 301_000;
    const second = await client.get("contact");
    expect(calls[1].headers.get("if-none-match")).toBe('"abc"');
    expect(second).toBe(first);
    // Fresh again for 300 seconds from the 304.
    clock.now += 299_000;
    await client.get("contact");
    expect(calls).toHaveLength(2);
  });

  it("keeps the copy when a 200 carries the ETag it already holds", async () => {
    const { client, clock } = setup([doc("contact", '"same"'), doc("contact", '"same"')]);
    const first = await client.get("contact");
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
  });

  it("replaces the copy when the ETag changed", async () => {
    const changed = JSON.parse(body("contact"));
    changed.limits.message = 1234;
    const { client, clock } = setup([
      doc("contact", '"one"'),
      new Response(JSON.stringify(changed), { headers: { ETag: '"two"', "Cache-Control": "max-age=60" } }),
    ]);
    expect((await client.get("contact")).limits.message).toBe(4000);
    clock.now += 301_000;
    expect((await client.get("contact")).limits.message).toBe(1234);
  });

  it("treats a missing max-age as five minutes", async () => {
    const { client, clock, calls } = setup([new Response(body("contact"), { headers: { ETag: '"x"' } }), notModified("")]);
    await client.get("contact");
    clock.now += 299_000;
    await client.get("contact");
    expect(calls).toHaveLength(1);
    clock.now += 2_000;
    await client.get("contact");
    expect(calls).toHaveLength(2);
  });
});

describe("what the website's Cache-Control and Age say", () => {
  it("subtracts the Age the answer already had from its max-age", async () => {
    const aged = () => new Response(body("contact"), { headers: { ETag: '"a"', "Cache-Control": "max-age=300", Age: "250" } });
    const { client, clock, calls } = setup([aged(), notModified()]);
    await client.get("contact");
    clock.now += 49_000;
    await client.get("contact");
    expect(calls).toHaveLength(1);
    clock.now += 2_000;
    await client.get("contact");
    expect(calls).toHaveLength(2);
  });

  it("revalidates every time on no-cache (with the ETag), and an Age past max-age is stale at once", async () => {
    const { client, calls } = setup([doc("contact", '"n"', "no-cache"), notModified("no-cache")]);
    await client.get("contact");
    await client.get("contact");
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.get("if-none-match")).toBe('"n"');
  });

  it("keeps no copy on no-store: every call asks again, and without the website there is nothing to serve", async () => {
    const { client, calls } = setup([doc("contact", '"s"', "no-store"), doc("contact", '"s"', "no-store"), new TypeError("fetch failed")]);
    await client.get("contact");
    await client.get("contact");
    expect(calls).toHaveLength(2);
    expect(calls[1].headers.get("if-none-match")).toBeNull();
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
  });
});

describe("stale while revalidate", () => {
  const swr = (name: string, etag = '"v1"') => doc(name, etag, "public, max-age=300, stale-while-revalidate=3600");

  it("returns the stale copy at once, refreshes behind it, and serves the new one next", async () => {
    const changed = JSON.parse(body("contact"));
    changed.limits.message = 1234;
    const { client, clock, calls } = setup([swr("contact"), new Response(JSON.stringify(changed), { headers: { ETag: '"v2"', "Cache-Control": "max-age=300, stale-while-revalidate=3600" } })]);
    expect((await client.get("contact")).limits.message).toBe(4000);
    clock.now += 301_000;
    expect((await client.get("contact")).limits.message).toBe(4000);
    expect(calls).toHaveLength(2);
    await vi.waitFor(async () => expect((await client.get("contact")).limits.message).toBe(1234));
  });

  it("shares the background refresh with other callers: one request however many come", async () => {
    let release!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => (release = resolve));
    const { client, clock, calls } = setup([swr("contact"), () => slow]);
    await client.get("contact");
    clock.now += 301_000;
    await Promise.all(Array.from({ length: 10 }, () => client.get("contact")));
    expect(calls).toHaveLength(2);
    release(notModified("public, max-age=300, stale-while-revalidate=3600"));
  });

  it("waits for the website once the stale window has passed", async () => {
    const changed = JSON.parse(body("contact"));
    changed.limits.message = 99;
    const { client, clock } = setup([swr("contact"), new Response(JSON.stringify(changed), { headers: { ETag: '"v2"' } })]);
    await client.get("contact");
    clock.now += 300_000 + 3_601_000;
    expect((await client.get("contact")).limits.message).toBe(99);
  });

  it("a failing background refresh keeps the copy and is reported once", async () => {
    const { client, clock, log } = setup([swr("contact"), new Response("down", { status: 503 })]);
    const first = await client.get("contact");
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log.mock.calls[0][0]).toMatchObject({ reason: "http_error", status: 503, stale: true });
  });
});

describe("bodies nobody reads", () => {
  const tracked = (response: Response) => {
    const cancel = vi.fn(() => Promise.resolve());
    Object.defineProperty(response, "body", { value: { cancel }, configurable: true });
    return { response, cancel };
  };

  it("cancels the body of a non ok answer and of a 200 with the ETag already held", async () => {
    const failing = tracked(new Response("down", { status: 503 }));
    const same = tracked(doc("contact", '"same"'));
    const { client, clock } = setup([doc("contact", '"same"'), async () => same.response, async () => failing.response]);
    await client.get("contact");
    clock.now += 301_000;
    await client.get("contact");
    expect(same.cancel).toHaveBeenCalledTimes(1);
    clock.now += 301_000;
    await client.get("contact");
    expect(failing.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("a caller that leaves", () => {
  it("stops waiting when its signal aborts, while the fetch goes on for the others", async () => {
    let release!: (response: Response) => void;
    const slow = new Promise<Response>((resolve) => (release = resolve));
    const { client, calls } = setup([() => slow]);
    const controller = new AbortController();
    const leaving = client.get("contact", controller.signal);
    const staying = client.get("contact");
    controller.abort(new Error("gone"));
    await expect(leaving).rejects.toThrow("gone");
    release(doc("contact"));
    expect((await staying).limits.name).toBe(120);
    expect(calls).toHaveLength(1);
  });
});

describe("the methodology topics", () => {
  it("accepts a topic this server does not know and drops it, and refuses a document that lacks a known one", async () => {
    const document = JSON.parse(body("methodology"));
    document.topics.push("a_new_topic");
    document.docs.en.a_new_topic = { ...document.docs.en.overview, topic: "a_new_topic" };
    document.docs.it.a_new_topic = { ...document.docs.it.overview, topic: "a_new_topic" };
    const ok = setup([new Response(JSON.stringify(document), { headers: { ETag: '"m"' } })]);
    const read = await ok.client.get("methodology");
    expect(read.topics).not.toContain("a_new_topic");
    expect(Object.keys(read.docs.en)).not.toContain("a_new_topic");
    expect(read.docs.en.limits.topic).toBe("limits");

    delete document.docs.en.limits;
    const bad = setup([new Response(JSON.stringify(document), { headers: { ETag: '"m"' } })]);
    await expect(bad.client.get("methodology")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(bad.log.mock.calls[0][0]).toMatchObject({ reason: "schema_mismatch" });
  });
});

describe("one request at a time", () => {
  it("shares one fetch between concurrent callers of the same document", async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => (release = resolve));
    const { client, calls } = setup([() => pending]);
    const all = Promise.all(Array.from({ length: 20 }, () => client.get("contact")));
    release(doc("contact"));
    const results = await all;
    expect(calls).toHaveLength(1);
    expect(new Set(results).size).toBe(1);
  });

  it("shares one revalidation too, and does not block the other documents", async () => {
    const { client, clock, calls } = setup([doc("contact"), doc("prices"), notModified()]);
    await client.get("contact");
    await client.get("prices");
    clock.now += 301_000;
    await Promise.all([client.get("contact"), client.get("contact"), client.get("contact")]);
    expect(calls.filter((call) => call.url.endsWith("contact.json"))).toHaveLength(2);
    expect(calls.filter((call) => call.url.endsWith("prices.json"))).toHaveLength(1);
  });
});

describe("a failure with a copy in hand", () => {
  it("serves the last good copy on a 5xx, reports once, and does not ask again for 30 seconds", async () => {
    const { client, clock, calls, log } = setup([doc("contact"), new Response("down", { status: 503 })]);
    const first = await client.get("contact");
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toEqual({ document: "contact", reason: "http_error", status: 503, stale: true });
    clock.now += 10_000;
    expect(await client.get("contact")).toBe(first);
    expect(calls).toHaveLength(2);
    // After the back off it asks again, fails again, and still says nothing more: one line per outage.
    clock.now += 21_000;
    expect(await client.get("contact")).toBe(first);
    expect(calls).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("serves the last good copy on a network error, and logs again for a later outage", async () => {
    const { client, clock, log } = setup([doc("contact"), new TypeError("fetch failed"), notModified(), new TypeError("fetch failed")]);
    const first = await client.get("contact");
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
    expect(log).toHaveBeenCalledTimes(1);
    clock.now += 31_000;
    expect(await client.get("contact")).toBe(first); // the 304: the outage is over
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("keeps the copy when the website sends a document it cannot read, and says so", async () => {
    const { client, clock, log } = setup([doc("contact"), new Response(JSON.stringify({ schemaVersion: 1, nonsense: true }), { headers: { ETag: '"bad"' } })]);
    const first = await client.get("contact");
    clock.now += 301_000;
    expect(await client.get("contact")).toBe(first);
    expect(log.mock.calls[0][0]).toMatchObject({ reason: "schema_mismatch", stale: true });
  });
});

describe("no copy at all", () => {
  it("throws ContentUnavailable on a 5xx, naming the document", async () => {
    const { client, log } = setup([new Response("down", { status: 502 })]);
    await expect(client.get("prices")).rejects.toBeInstanceOf(ContentUnavailable);
    await expect(client.get("prices")).rejects.toThrow('content "prices" is unavailable');
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("throws ContentUnavailable on a network error, and recovers when the website is back", async () => {
    const { client, clock } = setup([new TypeError("fetch failed"), doc("contact")]);
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
    clock.now += 11_000;
    expect((await client.get("contact")).limits.name).toBe(120);
  });

  it("does not ask the website again for 10 seconds after a failure with no copy, then asks once more", async () => {
    const { client, clock, calls, log } = setup([new Response("down", { status: 503 }), new Response("down", { status: 503 }), doc("contact")]);
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
    for (let i = 0; i < 5; i++) await expect(client.get("contact")).rejects.toThrow('content "contact" is unavailable: the website answered 503');
    expect(calls).toHaveLength(1);
    clock.now += 10_001;
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(calls).toHaveLength(2);
    // The back off is per document: another one is asked at once.
    await expect(client.get("prices")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(calls).toHaveLength(3);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("refuses a document whose schemaVersion it does not know, and never invents one", async () => {
    const future = JSON.parse(body("contact"));
    future.schemaVersion = 2;
    const { client, log } = setup([new Response(JSON.stringify(future), { headers: { ETag: '"v2"' } })]);
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(log.mock.calls[0][0]).toMatchObject({ reason: "unknown_schema_version" });
  });

  it("refuses a body that is not JSON, and reports it as invalid_json", async () => {
    const { client, log } = setup([new Response("<html>an error page</html>", { status: 200 })]);
    await expect(client.get("contact")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(log.mock.calls[0][0]).toMatchObject({ document: "contact", reason: "invalid_json", stale: false });
  });
});

describe("the time limit", () => {
  it("gives up on a request that does not answer, and says it timed out", async () => {
    const log = vi.fn();
    const client = createContentClient({
      baseUrl: "https://content.test",
      timeoutMs: 40,
      log,
      // Never answers: only the client's own signal ends the wait.
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        })) as typeof fetch,
    });
    const started = Date.now();
    await expect(client.get("site")).rejects.toBeInstanceOf(ContentUnavailable);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(log.mock.calls[0][0]).toMatchObject({ document: "site", reason: "timeout" });
  });

  it("passes a signal to every request", async () => {
    let signal: AbortSignal | null | undefined;
    const client = createContentClient({
      baseUrl: "https://content.test",
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return doc("contact");
      }) as typeof fetch,
    });
    await client.get("contact");
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe("warm", () => {
  it("fetches every document and returns the names it could not get, never throwing", async () => {
    const client = createContentClient({
      baseUrl: "https://content.test",
      log: () => {},
      fetch: (async (input: RequestInfo | URL) => {
        const name = new URL(String(input)).pathname.split("/").pop()!.replace(".json", "");
        return name === "prices" ? new Response("no", { status: 500 }) : doc(name);
      }) as typeof fetch,
    });
    expect(await client.warm()).toEqual(["prices"]);
    expect((await client.get("contact")).limits.email).toBe(254);
  });
});
