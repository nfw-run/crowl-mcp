import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerOptOutCheck } from "../helpers/optOut.js";
import { useContentFixtures } from "../helpers/content.js";

/**
 * get_security_score_rules: a static answer (the rules 1.1.0 written out in
 * tools.ts) plus two addresses built from the website's `site` content document.
 * It calls no dashboard and no backend, sends no credential and touches no site.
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

const { getSecurityScoreRules, SECURITY_SCORE_RULES } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, toolAnnotations } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

const rules = SECURITY_SCORE_RULES as Loose;

function stubFetch(answer: () => Response = () => new Response("nope", { status: 500 })) {
  const fn = vi.fn(async () => answer());
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("get_security_score_rules: answer shape", () => {
  it("has exactly the documented top level keys", async () => {
    const answer = (await getSecurityScoreRules({})) as Loose;
    expect(Object.keys(answer).sort()).toEqual(["changelogUrl", "current", "meaning", "methodUrl", "next", "ok", "rules", "visibility"]);
    expect(answer.ok).toBe(true);
    expect(answer.rules).toBe(SECURITY_SCORE_RULES);
  });

  it("is JSON serialisable and round trips unchanged", async () => {
    const answer = await getSecurityScoreRules({});
    expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
  });

  it("current equals the rules' own version, 1.1.0", async () => {
    const answer = (await getSecurityScoreRules({})) as Loose;
    expect(answer.current).toBe("1.1.0");
    expect(answer.rules.version).toBe(answer.current);
  });

  it("1.1.0 (2026-12-04): the post-quantum and DKIM deductions are listed, each saying an unknown reading never deducts", async () => {
    const answer = (await getSecurityScoreRules({})) as Loose;
    const by = Object.fromEntries(answer.rules.groups.map((g: Loose) => [g.id, g.deductions as string[]]));
    expect(by.tls.some((d: string) => /split|two TCP writes/.test(d) && d.endsWith(": 10"))).toBe(true);
    expect(by.tls.some((d: string) => /classical key exchange/.test(d) && /unknown reading never deducts/.test(d))).toBe(true);
    expect(by.email.some((d: string) => /DKIM/.test(d) && /RSA under 2048/.test(d) && /: 3/.test(d))).toBe(true);
    expect(answer.rules.coverage).toContain("from before rules 1.1.0");
    // The group maximums are unchanged: the new findings spend points of the existing groups.
    expect(answer.rules.groups.map((g: Loose) => g.max)).toEqual([20, 15, 15, 10, 20, 5, 10, 5]);
  });

  it("says the score is our own measure, not an industry standard, and where the detail lives", async () => {
    const answer = (await getSecurityScoreRules({})) as Loose;
    expect(answer.meaning).toMatch(/our own and not an industry standard/);
    expect(answer.meaning).toContain("get_security_report");
    expect(answer.visibility).toContain("get_audit");
    expect(answer.visibility).toContain("get_security_report");
    expect(answer.next).toContain("get_audit");
    expect(answer.next).toContain("get_security_report");
  });

  it("an undefined locale, a missing argument object and an explicit en all answer in English", async () => {
    const a = (await getSecurityScoreRules({ locale: undefined })) as Loose;
    const b = (await getSecurityScoreRules()) as Loose;
    const c = (await getSecurityScoreRules({ locale: "en" })) as Loose;
    expect(a).toEqual(b);
    expect(a).toEqual(c);
    expect(a.methodUrl).toBe("https://www.nfw.run/state-of-the-web/method#security-score");
    expect(a.changelogUrl).toBe("https://www.nfw.run/state-of-the-web/security-score/changelog");
  });

  it("links the Italian pages in Italian, with the Italian anchor", async () => {
    const answer = (await getSecurityScoreRules({ locale: "it" })) as Loose;
    expect(answer.methodUrl).toBe("https://www.nfw.run/stato-del-web/metodo#punteggio-sicurezza");
    expect(answer.changelogUrl).toBe("https://www.nfw.run/stato-del-web/punteggio-sicurezza/changelog");
  });

  it("the rules (words) are the same in both locales: only the links change", async () => {
    const en = (await getSecurityScoreRules({ locale: "en" })) as Loose;
    const it = (await getSecurityScoreRules({ locale: "it" })) as Loose;
    expect(it.rules).toEqual(en.rules);
    expect(it.meaning).toBe(en.meaning);
    expect(it.visibility).toBe(en.visibility);
    expect(it.methodUrl).not.toBe(en.methodUrl);
  });

  it("returns the same object content on repeated calls and does not let a caller mutate the next answer's text", async () => {
    const a = (await getSecurityScoreRules({})) as Loose;
    a.meaning = "tampered";
    const b = (await getSecurityScoreRules({})) as Loose;
    expect(b.meaning).not.toBe("tampered");
  });
});

describe("get_security_score_rules: the rules are internally consistent", () => {
  it("has the eight groups, in order, with ids unique and maxima summing to 100", () => {
    const ids = rules.groups.map((g: Loose) => g.id);
    expect(ids).toEqual(["certificate", "tls", "https", "mixedContent", "headers", "cookies", "email", "ipReputation"]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(rules.groups.reduce((n: number, g: Loose) => n + g.max, 0)).toBe(100);
  });

  it("every group has positive integer max and at least one non empty deduction", () => {
    for (const g of rules.groups) {
      expect(Number.isInteger(g.max) && g.max > 0).toBe(true);
      expect(g.deductions.length).toBeGreaterThan(0);
      for (const d of g.deductions) expect(typeof d === "string" && d.trim().length > 0).toBe(true);
    }
  });

  it("no single deduction in a group costs more than the group's maximum", () => {
    for (const g of rules.groups) {
      for (const d of g.deductions as string[]) {
        // Numbers after a colon or semicolon-separated "name: N" pairs; skip "all N" which equals the max by definition.
        for (const m of d.matchAll(/:\s*(\d+)(?=\s*(?:;|\(|$|,))/g)) {
          expect(Number(m[1]), `${g.id}: ${d}`).toBeLessThanOrEqual(g.max);
        }
        for (const m of d.matchAll(/all (\d+)/g)) expect(Number(m[1]), `${g.id}: ${d}`).toBe(g.max);
      }
    }
  });

  it("the 'all N' deductions of the certificate, tls and https groups cost the group's whole maximum", () => {
    const by = Object.fromEntries(rules.groups.map((g: Loose) => [g.id, g]));
    expect(by.certificate.deductions[0]).toBe("no HTTPS: all 20");
    expect(by.tls.deductions[0]).toBe("no HTTPS: all 15");
    expect(by.https.deductions[0]).toContain(": 15");
    expect(by.mixedContent.deductions[0]).toContain(": 10");
    expect(by.ipReputation.deductions[0]).toContain(": 5");
  });

  it("the caps are four, with unique ids, caps between 0 and 100, ordered from the lowest", () => {
    const caps = rules.caps as Loose[];
    expect(caps.map((c) => c.id)).toEqual(["no-https", "invalid-certificate", "compromised-ca", "legacy-protocol-only"]);
    expect(new Set(caps.map((c) => c.id)).size).toBe(4);
    for (const c of caps) {
      expect(c.cap).toBeGreaterThan(0);
      expect(c.cap).toBeLessThan(100);
      expect(c.when.length).toBeGreaterThan(0);
    }
    const values = caps.map((c) => c.cap);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  });

  it("the caps named in the group deductions exist in the caps list", () => {
    const text = JSON.stringify(rules.groups);
    expect(text).toContain("the certificate cap below");
    expect(text).toContain("the legacy protocol cap below");
    const ids = rules.caps.map((c: Loose) => c.id).join(" ");
    expect(ids).toMatch(/invalid-certificate/);
    expect(ids).toMatch(/legacy-protocol-only/);
  });

  it("vulnerability malus: severities descend, totals are coherent", () => {
    const v = rules.vulnerabilities;
    expect(v.perCve.critical).toBeGreaterThan(v.perCve.high);
    expect(v.perCve.high).toBeGreaterThan(v.perCve.medium);
    expect(v.perCve.medium).toBeGreaterThan(v.perCve.low);
    expect(v.perTechnologyCap).toBeLessThanOrEqual(v.totalCap);
    expect(v.totalCap).toBeLessThanOrEqual(100);
    expect(Object.keys(v.perCve).sort()).toEqual(["critical", "high", "low", "medium", "unknown"]);
    expect(v.severityBands).toMatch(/critical 9\.0 to 10[\s\S]*high 7\.0 to 8\.9[\s\S]*medium 4\.0 to 6\.9[\s\S]*low 0\.1 to 3\.9/);
  });

  it("the formula names the cap, the malus and the rescaling", () => {
    expect(rules.formula).toMatch(/min\(caps/);
    expect(rules.formula).toMatch(/max\(0/);
    expect(rules.formula).toMatch(/rescaled to 100/);
    expect(rules.scale).toBe("0 to 100, one decimal");
  });

  it("sources are four absolute https links, unique, each with a name", () => {
    expect(rules.sources).toHaveLength(4);
    const urls = rules.sources.map((s: Loose) => s.url);
    expect(new Set(urls).size).toBe(4);
    for (const s of rules.sources) {
      expect(s.name.length).toBeGreaterThan(0);
      expect(() => new URL(s.url)).not.toThrow();
      expect(new URL(s.url).protocol).toBe("https:");
    }
  });

  it("the tool description quotes the same numbers as the rules", () => {
    const description = MCP_TOOLS.get_security_score_rules.description;
    for (const g of rules.groups) expect(description).toContain(`${g.id} ${g.max}`);
    for (const c of rules.caps.filter((c: Loose) => ["no-https", "legacy-protocol-only"].includes(c.id))) expect(description).toContain(String(c.cap));
    const perCve = rules.vulnerabilities.perCve;
    expect(description).toContain(`critical ${perCve.critical}, high ${perCve.high}, medium ${perCve.medium}, low ${perCve.low}, unknown ${perCve.unknown}`);
    expect(description).toContain(`at most ${rules.vulnerabilities.perTechnologyCap} per technology and ${rules.vulnerabilities.totalCap} in all`);
    expect(description).toContain(`version ${rules.version}`);
  });

  it("the end of life rule matches the description (5 each, up to 10)", () => {
    expect(rules.vulnerabilities.endOfLife).toBe("5 points for each technology on an end-of-life version band, at most 10");
    expect(MCP_TOOLS.get_security_score_rules.description).toContain("5 per end-of-life technology up to 10");
  });
});

describe("get_security_score_rules: no upstream, no credential", () => {
  it("makes no fetch at all (the answer is static plus the content document)", async () => {
    const fetchSpy = stubFetch();
    await getSecurityScoreRules({});
    await getSecurityScoreRules({ locale: "it" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is unaffected by a failing dashboard (5xx, 429, network error): it never asks", async () => {
    stubFetch(() => new Response("x", { status: 429, headers: { "Retry-After": "30" } }));
    expect(await getSecurityScoreRules({})).toMatchObject({ ok: true, current: "1.1.0" });
    vi.stubGlobal("fetch", () => {
      throw new TypeError("fetch failed");
    });
    expect(await getSecurityScoreRules({})).toMatchObject({ ok: true });
  });

  it("ignores a tool context: the answer is the same with or without a caller", async () => {
    const withContext = await (getSecurityScoreRules as (...args: unknown[]) => ReturnType<typeof getSecurityScoreRules>)({}, { relayAs: "key:x" });
    expect(withContext).toEqual(await getSecurityScoreRules({}));
  });

  it("ignores unexpected extra arguments", async () => {
    const answer = await getSecurityScoreRules({ locale: "en", bogus: "x" } as never);
    expect(answer).toEqual(await getSecurityScoreRules({}));
  });
});

describe("get_security_score_rules: the website content", () => {
  it("omits the changelog link (null) when that page is not published, and keeps the method link", async () => {
    useContentFixtures({
      site: (doc) => {
        const { "/state-of-the-web/security-score/changelog": _gone, ...pages } = doc.pages;
        return { ...doc, pages };
      },
    });
    const en = (await getSecurityScoreRules({})) as Loose;
    const it = (await getSecurityScoreRules({ locale: "it" })) as Loose;
    expect(en.changelogUrl).toBeNull();
    expect(it.changelogUrl).toBeNull();
    expect(en.methodUrl).toContain("/state-of-the-web/method#security-score");
    expect(it.methodUrl).toContain("#punteggio-sicurezza");
  });

  it("follows the website's addresses: a renamed method page is linked as published, with the anchor appended", async () => {
    useContentFixtures({
      site: (doc) => ({ ...doc, pages: { ...doc.pages, "/state-of-the-web/method": { en: "https://example.test/en/how", it: "https://example.test/it/come" } } }),
    });
    expect(((await getSecurityScoreRules({})) as Loose).methodUrl).toBe("https://example.test/en/how#security-score");
    expect(((await getSecurityScoreRules({ locale: "it" })) as Loose).methodUrl).toBe("https://example.test/it/come#punteggio-sicurezza");
  });

  it("rejects when the method page itself is missing from the site document (the route reports it as an error)", async () => {
    useContentFixtures({
      site: (doc) => {
        const { "/state-of-the-web/method": _gone, ...pages } = doc.pages;
        return { ...doc, pages };
      },
    });
    await expect(getSecurityScoreRules({})).rejects.toThrow(/no address for the page/);
  });

  it("rejects with ContentUnavailable when the website content cannot be fetched, as the other tools do", async () => {
    const { createContentClient } = await import("../../src/content/client.js");
    const { setContentClient, ContentUnavailable } = await import("../../src/content/index.js");
    setContentClient(createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("down", { status: 503 })) as typeof fetch }));
    await expect(getSecurityScoreRules({})).rejects.toBeInstanceOf(ContentUnavailable);
  });

  it("rejects when the content fetch has a network error", async () => {
    const { createContentClient } = await import("../../src/content/client.js");
    const { setContentClient } = await import("../../src/content/index.js");
    setContentClient(
      createContentClient({
        baseUrl: "https://content.test",
        log: () => {},
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
      }),
    );
    await expect(getSecurityScoreRules({})).rejects.toBeDefined();
  });

  it("a malformed site document is not served as rules", async () => {
    const { createContentClient } = await import("../../src/content/client.js");
    const { setContentClient } = await import("../../src/content/index.js");
    setContentClient(createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("{not json", { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch }));
    await expect(getSecurityScoreRules({})).rejects.toBeDefined();
  });
});

describe("get_security_score_rules: definition and input validation", () => {
  const def = MCP_TOOLS.get_security_score_rules;
  const schema = z.object(def.input);

  it("takes only an optional locale", () => {
    expect(Object.keys(def.input)).toEqual(["locale"]);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ locale: undefined }).success).toBe(true);
    expect(schema.safeParse({ locale: "en" }).success).toBe(true);
    expect(schema.safeParse({ locale: "it" }).success).toBe(true);
  });

  it.each(["fr", "EN", "It", "en-US", "it_IT", "", " en", "en ", "en\n", "🇮🇹", "e".repeat(100_000), null, 0, 1, true, ["en"], {}])("rejects locale %j", (value) => {
    expect(schema.safeParse({ locale: value }).success).toBe(false);
  });

  it("has a title and a description naming the version and the privacy split", () => {
    expect(def.title).toBe("How the Security score is calculated");
    expect(def.description).toContain("not an industry standard");
    expect(def.description).toContain("get_security_report");
  });

  it("is annotated read only, non destructive, closed world, and is not one of the writing tools", () => {
    expect(toolAnnotations("get_security_score_rules")).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  });
});

describe("get_security_score_rules: through the MCP route", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_security_score_rules", arguments: args } }),
      }),
    );
    return { status: res.status, body: (await res.json()) as Loose };
  };

  it("returns the answer as JSON text content, not an error, with no dashboard call", async () => {
    const fetchSpy = stubFetch();
    const { body } = await call({});
    expect(body.result.isError).toBe(false);
    const parsed = JSON.parse(body.result.content[0].text);
    expect(parsed).toMatchObject({ ok: true, current: "1.1.0" });
    expect(parsed.rules.groups).toHaveLength(8);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("works with no arguments at all", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_security_score_rules" } }),
      }),
    );
    const body = (await res.json()) as Loose;
    expect(body.result.isError).toBe(false);
  });

  it("passes the Italian locale through", async () => {
    const { body } = await call({ locale: "it" });
    expect(JSON.parse(body.result.content[0].text).methodUrl).toContain("#punteggio-sicurezza");
  });

  it.each(["de", "EN", "", null, 5])("refuses locale %j at the schema and never answers rules", async (locale) => {
    const { body } = await call({ locale });
    expect(body.result?.isError ?? true).toBe(true);
    expect(JSON.stringify(body)).not.toContain('"current":"1.1.0"');
  });

  it("requires a credential: no or an unknown bearer is refused with 401", async () => {
    expect((await call({}, {})).status).toBe(401);
    expect((await call({}, { Authorization: "Bearer nope" })).status).toBe(401);
    expect((await call({}, { Authorization: "Basic nfw_mcp_test" })).status).toBe(401);
  });

  it("is listed by tools/list with its input schema", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const body = (await res.json()) as Loose;
    const tool = body.result.tools.find((t: Loose) => t.name === "get_security_score_rules");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.properties.locale.enum).toEqual(["en", "it"]);
    expect(tool.inputSchema.required ?? []).toEqual([]);
    expect(tool.annotations).toMatchObject({ readOnlyHint: true });
  });

  it("reports an unavailable website as an error result, not rules", async () => {
    const { createContentClient } = await import("../../src/content/client.js");
    const { setContentClient } = await import("../../src/content/index.js");
    setContentClient(createContentClient({ baseUrl: "https://content.test", log: () => {}, fetch: (async () => new Response("down", { status: 503 })) as typeof fetch }));
    const { body } = await call({});
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ ok: false });
  });
});
