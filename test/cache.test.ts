import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES, MAX_TOTAL_BYTES, cachedBytes, cachedFetch, clearFetchCache } from "../src/core/cache.js";

/**
 * The TTL cache of dashboard reads (`src/core/cache.ts`): bounded in bytes, least
 * recently used first, one fetch at a time per key, and a refusal to share a
 * per caller answer.
 */

type Call = { url: string; init?: RequestInit };

function stub(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return answer(url, init);
    }),
  );
  return calls;
}

beforeEach(() => {
  clearFetchCache();
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => vi.useRealTimers());

describe("a kept answer", () => {
  it("is served again until its time to live is over, to every caller its own Response", async () => {
    vi.useFakeTimers();
    const calls = stub(() => Response.json({ n: 1 }, { headers: { "Retry-After": "7" } }));
    const first = await cachedFetch("https://d.test/a", {}, 60);
    const second = await cachedFetch("https://d.test/a", {}, 60);
    expect(await first.json()).toEqual({ n: 1 });
    expect(await second.json()).toEqual({ n: 1 });
    expect(second.headers.get("retry-after")).toBe("7");
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(61_000);
    await cachedFetch("https://d.test/a", {}, 60);
    expect(calls).toHaveLength(2);
  });

  it("is never kept for a refusal, and a call with no ttl is a plain fetch", async () => {
    const calls = stub(() => Response.json({ ok: false }, { status: 429, headers: { "Retry-After": "30" } }));
    const refused = await cachedFetch("https://d.test/a", {}, 60);
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("30");
    expect(await refused.json()).toEqual({ ok: false });
    await cachedFetch("https://d.test/a", {}, 60);
    await cachedFetch("https://d.test/b");
    await cachedFetch("https://d.test/b");
    expect(calls).toHaveLength(4);
    expect(cachedBytes()).toBe(0);
  });
});

describe("the byte cap", () => {
  it("passes a body over 5 MB on without keeping it", async () => {
    const calls = stub(() => new Response("x".repeat(MAX_BODY_BYTES + 1)));
    expect((await (await cachedFetch("https://d.test/big", {}, 60)).text()).length).toBe(MAX_BODY_BYTES + 1);
    await cachedFetch("https://d.test/big", {}, 60);
    expect(calls).toHaveLength(2);
    expect(cachedBytes()).toBe(0);
  });

  it("keeps the whole cache under 50 MB, dropping the least recently used first", async () => {
    const body = "x".repeat(MAX_BODY_BYTES);
    const calls = stub(() => new Response(body));
    const keys = Array.from({ length: 11 }, (_, i) => `https://d.test/${i}`);
    // Ten bodies of 5 MB fill the cache; reading the first again makes it the most recently used.
    for (const key of keys.slice(0, 10)) await cachedFetch(key, {}, 600);
    expect(cachedBytes()).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
    await cachedFetch(keys[0], {}, 600);
    expect(calls).toHaveLength(10);
    // The eleventh pushes the oldest out: that is the second, not the first.
    await cachedFetch(keys[10], {}, 600);
    expect(cachedBytes()).toBeLessThanOrEqual(MAX_TOTAL_BYTES);
    await cachedFetch(keys[0], {}, 600);
    expect(calls).toHaveLength(11);
    await cachedFetch(keys[1], {}, 600);
    expect(calls).toHaveLength(12);
  });

  it("keeps at most 300 answers, the least recently used going first", async () => {
    const calls = stub(() => new Response("ok"));
    for (let i = 0; i < 300; i++) await cachedFetch(`https://d.test/${i}`, {}, 600);
    await cachedFetch("https://d.test/0", {}, 600);
    await cachedFetch("https://d.test/300", {}, 600);
    expect(calls).toHaveLength(301);
    await cachedFetch("https://d.test/0", {}, 600);
    expect(calls).toHaveLength(301);
    await cachedFetch("https://d.test/1", {}, 600);
    expect(calls).toHaveLength(302);
  });
});

describe("one fetch at a time per key", () => {
  it("shares one fetch between concurrent callers, a refusal included", async () => {
    let release!: (response: Response) => void;
    const calls = stub(() => new Promise<Response>((resolve) => (release = resolve)));
    const all = Promise.all(Array.from({ length: 10 }, () => cachedFetch("https://d.test/a", {}, 60)));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    release(Response.json({ ok: false }, { status: 503 }));
    const answers = await all;
    expect(calls).toHaveLength(1);
    expect(answers.map((answer) => answer.status)).toEqual(Array(10).fill(503));
    for (const answer of answers) expect(await answer.json()).toEqual({ ok: false });
  });

  it("lets a waiting caller leave without cancelling the fetch of the others", async () => {
    let release!: (response: Response) => void;
    const calls = stub(() => new Promise<Response>((resolve) => (release = resolve)));
    const gone = new AbortController();
    const first = cachedFetch("https://d.test/a", {}, 60);
    const staying = cachedFetch("https://d.test/a", {}, 60);
    const leaving = cachedFetch("https://d.test/a", { signal: gone.signal }, 60);
    gone.abort(new Error("left"));
    await expect(leaving).rejects.toThrow("left");
    release(Response.json({ n: 1 }));
    expect(await (await first).json()).toEqual({ n: 1 });
    expect(await (await staying).json()).toEqual({ n: 1 });
    expect(calls).toHaveLength(1);
  });

  it("tries once itself when the fetch it waited on failed", async () => {
    let n = 0;
    const calls = stub(() => {
      if (n++ === 0) return new Promise<Response>((_, reject) => setTimeout(() => reject(new TypeError("fetch failed")), 10));
      return Response.json({ n: 2 });
    });
    const [first, second] = await Promise.allSettled([cachedFetch("https://d.test/a", {}, 60), cachedFetch("https://d.test/a", {}, 60)]);
    expect(first.status).toBe("rejected");
    expect(second.status).toBe("fulfilled");
    expect(calls).toHaveLength(2);
  });
});

describe("answers that are not the same for every caller", () => {
  it("refuses a ttl with X-NFW-Client-IP, whatever the casing", async () => {
    const calls = stub(() => Response.json({}));
    await expect(cachedFetch("https://d.test/a", { headers: { "X-NFW-Client-IP": "key:1" } }, 60)).rejects.toThrow(/per caller/);
    await expect(cachedFetch("https://d.test/a", { headers: { "x-nfw-client-ip": "user:1" } }, 60)).rejects.toThrow(/per caller/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a ttl with any Authorization but the server's own backend token", async () => {
    const calls = stub(() => Response.json({}));
    await expect(cachedFetch("https://d.test/a", { headers: { Authorization: "Bearer someone-elses" } }, 60)).rejects.toThrow(/backend token/);
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    await expect(cachedFetch("https://d.test/a", { headers: { Authorization: "Bearer " } }, 60)).rejects.toThrow(/backend token/);
    vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
    expect((await cachedFetch("https://d.test/a", { headers: { Authorization: "Bearer backend-token" } }, 60)).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it("does not mind them when nothing is cached", async () => {
    const calls = stub(() => Response.json({}));
    await cachedFetch("https://d.test/a", { headers: { "X-NFW-Client-IP": "key:1", Authorization: "Bearer x" } });
    expect(calls).toHaveLength(1);
  });
});


