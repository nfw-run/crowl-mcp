import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture } from "../helpers/content.js";

type Loose = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Reply = { status: number; body: unknown; retryAfterSeconds?: number | null } | "unavailable";

/** What the fake backend answers to `POST /website/v1/contact-leads`, and what it received. */
const leadCalls: { method: string; path: string; body: Loose }[] = [];
let leadReply: Reply = { status: 201, body: { ok: true, lead: { id: 1 } } };

vi.mock("../../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string, options: { body?: unknown } = {}) => {
      if (method !== "POST" || path !== "/website/v1/contact-leads") throw new Error(`unexpected backend call: ${method} ${path}`);
      leadCalls.push({ method, path, body: options.body as Loose });
      if (leadReply === "unavailable") throw new actual.BackendUnavailable("down");
      return {
        status: leadReply.status,
        ok: leadReply.status >= 200 && leadReply.status < 300,
        body: leadReply.body,
        retryAfterSeconds: leadReply.retryAfterSeconds ?? null,
        headers: new Headers(),
      };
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

const { requestQuote } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS, MCP_DATA_POLICY_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");
const { z } = await import("zod");

const sentence = (locale: "en" | "it") => fixture("contact").consentSentence[locale];
const person = { name: "Ada Rossi", email: "ada@example.com", message: "Please quote the fixes." };
const agreed = (extra: Loose = {}): Loose => ({ ...person, locale: "en", consent: true, consentText: sentence("en"), ...extra });

type Tg = { url: string; text: string; init?: RequestInit };
function telegram(answer: () => Response | Promise<Response> = () => Response.json({ ok: true, result: { message_id: 7 } })): Tg[] {
  const sent: Tg[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), text: JSON.parse(String(init?.body)).text, init });
      return answer();
    }),
  );
  return sent;
}

beforeEach(() => {
  leadCalls.length = 0;
  leadReply = { status: 201, body: { ok: true, lead: { id: 1 } } };
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:TEST");
  vi.stubEnv("TELEGRAM_CHANNEL_ID", "-100123");
  vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("request_quote: consent gate", () => {
  it("answers the consent request without touching the backend or Telegram, in both languages", async () => {
    const tg = telegram();
    for (const locale of ["en", "it"] as const) {
      const answer = await requestQuote({ locale });
      expect(answer).toMatchObject({ ok: false, consentRequired: true, consentText: sentence(locale), privacyPolicyUrl: fixture("contact").privacyPolicyUrl[locale] });
      expect(answer).toHaveProperty("instruction");
    }
    expect(leadCalls).toHaveLength(0);
    expect(tg).toHaveLength(0);
  });

  it("does not validate details before consent: a bad email on the first call is still just a consent request", async () => {
    expect(await requestQuote({ email: "nope", name: "", message: "" })).toMatchObject({ consentRequired: true });
    expect(leadCalls).toHaveLength(0);
  });

  it("distinguishes consent:true with a wrong text from no consent", async () => {
    const wrong = await requestQuote({ ...person, consent: true, consentText: "ok" });
    const none = await requestQuote({ ...person, consentText: sentence("en") });
    expect(wrong).toMatchObject({ consentRequired: true, error: expect.stringMatching(/not the exact consent sentence/) });
    expect(none).toMatchObject({ consentRequired: true, error: expect.stringMatching(/not consented/) });
    expect(leadCalls).toHaveLength(0);
  });

  it("accepts the sentence with surrounding whitespace, but not with altered inner text or case", async () => {
    telegram();
    expect(await requestQuote(agreed({ consentText: `  ${sentence("en")}\n` }))).toMatchObject({ ok: true });
    leadCalls.length = 0;
    for (const consentText of [sentence("en").toUpperCase(), sentence("en").replace("only", "also"), sentence("en").slice(0, -1), `${sentence("en")} Yes.`, sentence("en").replace(/ /g, "  ")]) {
      expect(await requestQuote(agreed({ consentText }))).toMatchObject({ consentRequired: true });
    }
    expect(leadCalls).toHaveLength(0);
  });

  it("does not take a truthy non-boolean as consent (direct call)", async () => {
    for (const consent of ["true", 1, "yes", null, {}]) {
      expect(await requestQuote(agreed({ consent }))).toMatchObject({ consentRequired: true });
    }
    expect(leadCalls).toHaveLength(0);
  });

  it("falls back to English for an unknown locale at call level only through the schema (direct call with unknown locale does not store)", async () => {
    // An unknown locale has no sentence: the English text cannot stand for it.
    const answer = await requestQuote(agreed({ locale: "fr" }));
    expect(answer.ok).toBe(false);
    expect(leadCalls).toHaveLength(0);
  });

  it("Italian consent needs the Italian sentence", async () => {
    telegram();
    expect(await requestQuote(agreed({ locale: "it", consentText: sentence("en") }))).toMatchObject({ consentRequired: true });
    expect(await requestQuote(agreed({ locale: "it", consentText: sentence("it") }))).toMatchObject({ ok: true, message: expect.stringMatching(/Richiesta ricevuta/) });
    expect(leadCalls).toHaveLength(1);
  });
});

describe("request_quote: what is sent to the backend", () => {
  it("posts one lead with consent: true, source mcp and empty priority, trimmed", async () => {
    telegram();
    const answer = await requestQuote(agreed({ name: "  Ada Rossi  ", email: " ada@example.com ", message: "  hello  ", service: " SEO " }));
    expect(answer).toEqual({ ok: true, message: "Request received: NFW Web Studio will reply by email within 24 hours." });
    expect(leadCalls).toEqual([
      { method: "POST", path: "/website/v1/contact-leads", body: { name: "Ada Rossi", email: "ada@example.com", service: "SEO", priority: "", message: "hello", consent: true, source: "mcp" } },
    ]);
  });

  it("never forwards the consentText or locale to the backend", async () => {
    telegram();
    await requestQuote(agreed());
    expect(Object.keys(leadCalls[0].body).sort()).toEqual(["consent", "email", "message", "name", "priority", "service", "source"]);
  });

  it("stores an empty service when none is given", async () => {
    telegram();
    await requestQuote(agreed());
    expect(leadCalls[0].body.service).toBe("");
  });

  it("keeps unicode, emoji and newlines in name and message", async () => {
    telegram();
    await requestQuote(agreed({ name: "José Müller-Łukasiewicz 山田", message: "Ciao 👋\nvorrei un preventivo\ttesto — «ok»", service: "Sito è più" }));
    expect(leadCalls[0].body).toMatchObject({ name: "José Müller-Łukasiewicz 山田", message: "Ciao 👋\nvorrei un preventivo\ttesto — «ok»", service: "Sito è più" });
  });

  it("passes HTML, markdown and SQL-looking text through unchanged to the backend (storage is not the place to escape)", async () => {
    telegram();
    const evil = `<script>alert(1)</script> *bold* _it_ [x](http://evil) \`code\` '; DROP TABLE contact_submissions;--`;
    await requestQuote(agreed({ name: evil.slice(0, 100), message: evil }));
    expect(leadCalls[0].body.message).toBe(evil);
  });
});

describe("request_quote: Telegram ping and injection", () => {
  it("sends one anonymous HTML-mode ping carrying no personal data, even for hostile input", async () => {
    const tg = telegram();
    const evil = "<b>x</b> & <a href=\"http://evil\">click</a> @everyone";
    await requestQuote(agreed({ name: evil, message: evil, service: evil, email: "ada@example.com" }));
    expect(tg).toHaveLength(1);
    const body = JSON.parse(String(tg[0].init?.body));
    expect(body.parse_mode).toBe("HTML");
    for (const leak of ["evil", "click", "@everyone", "ada@example.com", "Ada", "<b>x</b>"]) expect(tg[0].text).not.toContain(leak);
    // The only HTML in the ping is the template's own heading tag.
    expect(tg[0].text.match(/<[^>]+>/g)).toEqual(["<b>", "</b>"]);
  });

  it("pings after the insert, not before: a failed insert sends nothing", async () => {
    const tg = telegram();
    leadReply = { status: 500, body: { ok: false } };
    await requestQuote(agreed());
    leadReply = { status: 429, body: { ok: false }, retryAfterSeconds: 5 };
    await requestQuote(agreed());
    leadReply = "unavailable";
    await requestQuote(agreed());
    expect(tg).toHaveLength(0);
  });

  it("answers ok when the Telegram fetch throws (network error)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    expect(leadCalls).toHaveLength(1);
  });

  it("answers ok when Telegram answers 429, 500 or malformed JSON", async () => {
    for (const answer of [() => new Response("slow down", { status: 429, headers: { "retry-after": "30" } }), () => new Response("boom", { status: 500 }), () => new Response("<html>", { status: 200 })]) {
      telegram(answer);
      expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    }
    expect(leadCalls).toHaveLength(3);
  });

  it("answers ok when Telegram is not configured", async () => {
    vi.stubEnv("TELEGRAM_CHANNEL_ID", "");
    const tg = telegram();
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
    expect(tg).toHaveLength(0);
  });
});

describe("request_quote: email validation", () => {
  const rejected = ["plain", "no-at.example.com", "@example.com", "ada@", "ada@example", "ada@@example.com", "a da@example.com", "ada@exa mple.com", "ada@example.com\nBcc: x@y.z", "ada@\texample.com", "ada @example.com", "ada@example.", ""];
  it.each(rejected)("refuses %j without storing", async (email) => {
    const tg = telegram();
    const answer = await requestQuote(agreed({ email }));
    expect(answer.ok).toBe(false);
    expect(leadCalls).toHaveLength(0);
    expect(tg).toHaveLength(0);
  });

  it("tells an invalid email apart from missing fields", async () => {
    expect(await requestQuote(agreed({ email: "bad" }))).toEqual({ ok: false, error: "The email address is not valid. Ask the person for it again." });
    expect(await requestQuote(agreed({ email: "" }))).toEqual({ ok: false, error: "Name, email and message are all required. Ask the person for what is missing." });
  });

  it.each(["ada+tag@example.com", "a.b-c_d@sub.example.co.uk", "ADA@EXAMPLE.COM", "ada@xn--bcher-kva.example", "üser@exämple.com", "ada@example.c"])("accepts %j", async (email) => {
    telegram();
    expect(await requestQuote(agreed({ email }))).toMatchObject({ ok: true });
    expect(leadCalls[0].body.email).toBe(email);
  });

  it("reports missing name, email and message each as required, also when only whitespace", async () => {
    for (const field of ["name", "email", "message"]) {
      for (const value of [undefined, "", "   ", "\n\t"]) {
        const answer = await requestQuote(agreed({ [field]: value }));
        expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/required|not valid/) });
      }
    }
    expect(leadCalls).toHaveLength(0);
  });

  it("does not store non-string details (direct call)", async () => {
    for (const bad of [123, true, null, ["a"], { a: 1 }]) {
      expect((await requestQuote(agreed({ name: bad }))).ok).toBe(false);
      expect((await requestQuote(agreed({ message: bad }))).ok).toBe(false);
    }
    expect(leadCalls).toHaveLength(0);
  });
});

describe("request_quote: limits", () => {
  it("clamps to the contact document's limits at their boundaries", async () => {
    telegram();
    const { limits } = fixture("contact");
    await requestQuote(agreed({ name: "n".repeat(limits.name), message: "m".repeat(limits.message), service: "s".repeat(limits.service) }));
    expect(leadCalls[0].body.name).toHaveLength(limits.name);
    expect(leadCalls[0].body.message).toHaveLength(limits.message);
    leadCalls.length = 0;
    await requestQuote(agreed({ email: "e2@example.com", name: "n".repeat(limits.name + 1), message: "m".repeat(limits.message + 1), service: "s".repeat(limits.service + 1) }));
    expect(leadCalls[0].body.name).toHaveLength(limits.name);
    expect(leadCalls[0].body.message).toHaveLength(limits.message);
    expect(leadCalls[0].body.service).toHaveLength(limits.service);
  });

  it("never stores a silently truncated email", async () => {
    telegram();
    const email = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(55)}.com`;
    expect(email.length).toBeGreaterThan(160);
    const answer = await requestQuote(agreed({ email }));
    // Either refused, or stored exactly as given.
    if (answer.ok) expect(leadCalls[0].body.email).toBe(email);
    else expect(leadCalls).toHaveLength(0);
  });

  it("stores a 254-character email whole once the contact document allows it, and refuses 255", async () => {
    const { useContentFixtures } = await import("../helpers/content.js");
    useContentFixtures({ contact: (doc) => ({ ...doc, limits: { ...doc.limits, email: 254 } }) });
    telegram();
    const longest = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(57)}.com`;
    expect(longest).toHaveLength(254);
    expect(await requestQuote(agreed({ email: longest }))).toMatchObject({ ok: true });
    expect(leadCalls[0].body.email).toBe(longest);
    leadCalls.length = 0;
    expect(await requestQuote(agreed({ email: `x${longest}` }))).toMatchObject({ ok: false });
    expect(leadCalls).toHaveLength(0);
  });

  it("uses limits from the content document when they change", async () => {
    const { useContentFixtures } = await import("../helpers/content.js");
    useContentFixtures({ contact: (doc) => ({ ...doc, limits: { ...doc.limits, message: 10 } }) });
    telegram();
    await requestQuote(agreed({ message: "x".repeat(50) }));
    expect(leadCalls[0].body.message).toHaveLength(10);
  });

  it("does not split a surrogate pair into a lone surrogate when clamping", async () => {
    telegram();
    await requestQuote(agreed({ name: "😀".repeat(100) }));
    const name: string = leadCalls[0].body.name;
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});

describe("request_quote: backend failures and rate limits", () => {
  it("maps a per-email 429 to the email message with retryAfterSeconds from the backend", async () => {
    telegram();
    leadReply = { status: 429, body: { ok: false, error: "a request from this email was already received" }, retryAfterSeconds: 1234 };
    expect(await requestQuote(agreed())).toEqual({
      ok: false,
      status: 429,
      error: "A request from this email was already received in the last hour.",
      retryAfterSeconds: 1234,
    });
  });

  it("maps any other 429 to the overall cap message", async () => {
    leadReply = { status: 429, body: { ok: false, error: "too many requests" }, retryAfterSeconds: 60 };
    expect(await requestQuote(agreed())).toMatchObject({ status: 429, retryAfterSeconds: 60, error: expect.stringMatching(/Too many requests/) });
  });

  it("defaults the wait to an hour when the backend gives none, and never below 1 second", async () => {
    leadReply = { status: 429, body: { ok: false } };
    expect(await requestQuote(agreed())).toMatchObject({ retryAfterSeconds: 3600 });
    leadReply = { status: 429, body: { ok: false }, retryAfterSeconds: 0 };
    expect(await requestQuote(agreed())).toMatchObject({ retryAfterSeconds: 1 });
    leadReply = { status: 429, body: { ok: false }, retryAfterSeconds: -5 };
    expect(await requestQuote(agreed())).toMatchObject({ retryAfterSeconds: 1 });
  });

  it("does not crash when a 429 body has no error string", async () => {
    leadReply = { status: 429, body: {} };
    expect(await requestQuote(agreed())).toMatchObject({ ok: false, status: 429 });
    leadReply = { status: 429, body: null };
    expect(await requestQuote(agreed())).toMatchObject({ ok: false });
  });

  it.each([400, 401, 403, 404, 409, 422, 500, 502, 503])("answers a retryable 503 and sends no ping for backend %i", async (status) => {
    const tg = telegram();
    vi.spyOn(console, "error").mockImplementation(() => {});
    leadReply = { status, body: { ok: false, error: "internal detail that must not leak" } };
    const answer = await requestQuote(agreed());
    expect(answer).toEqual({ ok: false, status: 503, error: "The request could not be stored right now. Try again later." });
    expect(JSON.stringify(answer)).not.toContain("internal detail");
    expect(tg).toHaveLength(0);
  });

  it("answers 503 when the backend is unreachable or the token is missing", async () => {
    leadReply = "unavailable";
    expect(await requestQuote(agreed())).toMatchObject({ ok: false, status: 503 });
  });

  it("answers 503 for a 200 whose body was not JSON (the backend layer turns it into 502)", async () => {
    leadReply = { status: 502, body: { ok: false, error: "not JSON" } };
    expect(await requestQuote(agreed())).toMatchObject({ ok: false, status: 503 });
  });

  it("does not retry a failed insert (one backend call only), so a lead cannot be stored twice", async () => {
    leadReply = { status: 500, body: {} };
    await requestQuote(agreed());
    expect(leadCalls).toHaveLength(1);
  });

  it("answers ok again after a refusal once the backend accepts", async () => {
    telegram();
    leadReply = { status: 429, body: {}, retryAfterSeconds: 3 };
    expect(await requestQuote(agreed())).toMatchObject({ ok: false });
    leadReply = { status: 201, body: { ok: true } };
    expect(await requestQuote(agreed())).toMatchObject({ ok: true });
  });
});

describe("request_quote: definition", () => {
  it("is registered as a writing, data-policy tool with no required input", () => {
    const def = (MCP_TOOLS as Loose).request_quote;
    expect(def).toBeDefined();
    expect(MCP_DATA_POLICY_TOOLS).toContain("request_quote");
    expect(Object.keys(def.input).sort()).toEqual(["consent", "consentText", "email", "locale", "message", "name", "service"]);
    const schema = z.object(def.input);
    expect(schema.safeParse({}).success).toBe(true);
  });

  it("rejects over-long and wrongly typed values at the schema", () => {
    const schema = z.object((MCP_TOOLS as Loose).request_quote.input);
    expect(schema.safeParse({ name: "n".repeat(201) }).success).toBe(false);
    expect(schema.safeParse({ name: "n".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ email: "e".repeat(255) }).success).toBe(false);
    expect(schema.safeParse({ message: "m".repeat(4001) }).success).toBe(false);
    expect(schema.safeParse({ message: "m".repeat(4000) }).success).toBe(true);
    expect(schema.safeParse({ service: "s".repeat(121) }).success).toBe(false);
    expect(schema.safeParse({ consentText: "c".repeat(2001) }).success).toBe(false);
    expect(schema.safeParse({ consent: "true" }).success).toBe(false);
    expect(schema.safeParse({ consent: 1 }).success).toBe(false);
    expect(schema.safeParse({ locale: "fr" }).success).toBe(false);
    expect(schema.safeParse({ name: 5 }).success).toBe(false);
  });
});

describe("request_quote: through /mcp", () => {
  const call = async (args: unknown, headers: Record<string, string> = { Authorization: "Bearer nfw_mcp_test" }) => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_quote", arguments: args } }),
      }),
    );
    return { res, body: (await res.json()) as Loose };
  };

  it("first call: consentRequired, isError true, data policy attached, nothing stored", async () => {
    telegram();
    const { body } = await call({ locale: "it" });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, consentRequired: true, consentText: sentence("it"), dataPolicy: expect.anything() });
    expect(leadCalls).toHaveLength(0);
  });

  it("stored request: isError false, text equals structured content", async () => {
    telegram();
    const { body } = await call({ ...person, consent: true, consentText: sentence("en") });
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toMatchObject({ ok: true, dataPolicy: expect.anything() });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(leadCalls).toHaveLength(1);
  });

  it("works without an Authorization header (public tool) or with an unknown key, storing at most once", async () => {
    telegram();
    const anon = await call({ ...person, consent: true, consentText: sentence("en") }, {});
    expect([200, 401]).toContain(anon.res.status);
    if (anon.res.status === 200) expect(anon.body.result.structuredContent).toMatchObject({ ok: true });
    expect(leadCalls.length).toBeLessThanOrEqual(1);
  });

  it("a 429 is an error answer carrying status and retryAfterSeconds", async () => {
    telegram();
    leadReply = { status: 429, body: { ok: false, error: "a request from this email x" }, retryAfterSeconds: 99 };
    const { body } = await call({ ...person, consent: true, consentText: sentence("en") });
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ ok: false, status: 429, retryAfterSeconds: 99 });
  });

  it("schema violations (oversized name, string consent) never reach the handler or the backend", async () => {
    telegram();
    const big = await call({ ...person, name: "n".repeat(201), consent: true, consentText: sentence("en") });
    const str = await call({ ...person, consent: "true", consentText: sentence("en") });
    for (const { body } of [big, str]) expect(body.error || body.result?.isError).toBeTruthy();
    expect(leadCalls).toHaveLength(0);
  });

  it("does not echo the person's details back in the answer", async () => {
    telegram();
    const { body } = await call({ ...person, consent: true, consentText: sentence("en") });
    const text = JSON.stringify(body);
    expect(text).not.toContain("ada@example.com");
    expect(text).not.toContain("Ada Rossi");
  });
});
