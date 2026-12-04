import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD_API_URL } from "../../src/core/dashboardApi.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;

vi.mock("../../src/core/backend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/backend.js")>();
  return {
    ...actual,
    backend: async (method: string, path: string) => {
      throw new Error(`unexpected backend call: ${method} ${path}`);
    },
  };
});

const OWNER = "user:11111111-2222-4333-8444-555555555555";
const STRANGER = "user:99999999-2222-4333-8444-555555555555";
const KEY = "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6";

vi.mock("../../src/mcp/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/auth.js")>()),
  introspect: async (key: string) => {
    if (key === "nfw_mcp_owner") return { active: true, caller: { relayAs: "user:11111111-2222-4333-8444-555555555555", subject: "user:11111111-2222-4333-8444-555555555555", kind: "user" } };
    if (key === "nfw_mcp_stranger") return { active: true, caller: { relayAs: "user:99999999-2222-4333-8444-555555555555", subject: "user:99999999-2222-4333-8444-555555555555", kind: "user" } };
    if (key === "nfw_mcp_key") return { active: true, caller: { relayAs: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", subject: "key:0b7f3c1e-2d4a-4e8b-9f10-a1b2c3d4e5f6", kind: "apiKey" } };
    return { active: false, reason: "unknown", revoked: null };
  },
}));

const { getSecurityReport, securityReportOf } = await import("../../src/mcp/tools.js");
const { MCP_TOOLS } = await import("../../src/mcp/definitions.js");
const { mcpHandler } = await import("../../src/mcp/route.js");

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

const ctx = (relayAs: string) => ({ relayAs }) as never;
const headerOf = (call: Call, name: string) => new Headers(call.init?.headers).get(name);

const report = () => ({
  ok: true,
  audit: { requestId: "req-1", host: "www.example.com", scannedAt: "2026-12-03T10:00:00.000Z" },
  securityScore: {
    score: 71.5,
    rulesVersion: "1.0.0",
    coverage: 0.9,
    groups: [
      { id: "certificate", points: 20, max: 20, findings: [] },
      { id: "headers", points: 8, max: 20, findings: [{ code: "csp-missing", detail: "No CSP" }] },
    ],
    caps: [],
    vulnerabilities: { malus: 0, endOfLifeMalus: 0, perTech: [], dataAsOf: null },
    distrustedCa: null,
  },
  ssl: null,
  headers: null,
  cookies: null,
  emailAuth: null,
});

const fullSsl = () => ({
  httpsEnabled: true,
  httpToHttpsStatus: 301,
  httpToHttpsVerdict: "permanent",
  httpVersion: "h2",
  certificate: {
    subject: "CN=a", issuer: "CN=b", validFrom: "x", validTo: "y", daysToExpiry: 3, expired: false, notYetValid: false, verifyOk: false,
    verifyError: "self signed", hostnameCovered: true, sha256: "ef".repeat(32), alternativeNames: ["secret-alt.example"],
    distrust: { id: "d1", status: "distrusted", reason: "r", since: "2026-01-01" },
    chain: [{ depth: 0 }, { depth: 1, subject: "S", issuer: "I", key: "RSA 2048", signatureAlgorithm: "sha256" }],
  },
  connection: null,
  mixedContent: {
    total: 30, source: "static",
    blockable: Array.from({ length: 15 }, (_, i) => ({ url: `http://x/${i}`, kind: "script" })),
    upgradable: Array.from({ length: 12 }, (_, i) => ({ url: `http://y/${i}`, kind: "img" })),
    insecureForms: Array.from({ length: 11 }, (_, i) => `form${i}`),
  },
});

const rpc = (args: unknown, token = "nfw_mcp_owner", name = "get_security_report") =>
  new Request("https://mcp.crowl.ai/", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });

/** A dashboard that only gives the report of req-1 to its owner, as the backend does. */
function ownershipDashboard(): Call[] {
  return dashboard((url, init) => {
    const who = new Headers(init?.headers).get("X-NFW-Client-IP");
    if (who?.startsWith("key:") || !who) return Response.json({ ok: false, error: "sign in", code: "sign_in_required" }, { status: 403 });
    if (who !== OWNER) return Response.json({ ok: false, error: "verify", code: "domain_not_verified", domain: "example.com", host: "www.example.com", securityScore: { score: 1 } }, { status: 403 });
    return Response.json(report());
  });
}

beforeEach(() => vi.stubEnv("MCP_SERVER_API_TOKEN", "backend-token"));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("get_security_report: definition", () => {
  const def = MCP_TOOLS.get_security_report;
  const schema = (def as Loose).input as Record<string, { safeParse: (v: unknown) => { success: boolean } }>;
  const okAudit = (v: unknown) => schema.audit.safeParse(v).success;

  it("declares audit (required) and token (optional) only", () => {
    expect(Object.keys(schema).sort()).toEqual(["audit", "token"]);
    expect(schema.token.safeParse(undefined).success).toBe(true);
  });

  it("audit accepts 1 to 2048 characters and nothing else", () => {
    expect(okAudit("a")).toBe(true);
    expect(okAudit("a".repeat(2048))).toBe(true);
    expect(okAudit("a".repeat(2049))).toBe(false);
    expect(okAudit("")).toBe(false);
    for (const bad of [undefined, null, 1, {}, [], true]) expect(okAudit(bad)).toBe(false);
  });

  it("token accepts 1 to 200 characters", () => {
    const t = (v: unknown) => schema.token.safeParse(v).success;
    expect(t("a")).toBe(true);
    expect(t("a".repeat(200))).toBe(true);
    expect(t("a".repeat(201))).toBe(false);
    expect(t("")).toBe(false);
    expect(t(5)).toBe(false);
  });

  it("states that it is for the verified owner and needs an account", () => {
    expect((def as Loose).description).toMatch(/verified owner|verified domain/);
    expect((def as Loose).description).toContain("Needs an NFW account");
  });
});

describe("get_security_report: request", () => {
  it("calls /public-scans/<id>/security with the relay headers and no query without a token", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "req-1" }, ctx(OWNER));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/security`);
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.body).toBeUndefined();
    expect(headerOf(calls[0], "Authorization")).toBe("Bearer backend-token");
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(OWNER);
    expect(headerOf(calls[0], "Content-Type")).toBeNull();
  });

  it("percent-encodes an id so it cannot change the path or the query", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "../x?token=1#a/b" }, ctx(OWNER));
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/${encodeURIComponent("../x?token=1#a/b")}/security`);
    expect(new URL(calls[0].url).search).toBe("");
  });

  it("encodes unicode and spaces, and trims surrounding whitespace", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "  è ü 日本  " }, ctx(OWNER));
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/${encodeURIComponent("è ü 日本")}/security`);
  });

  it("keeps the case of an id and of a report address slug", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "ReQ-ABC" }, ctx(OWNER));
    await getSecurityReport({ audit: "HTTPS://WWW.NFW.RUN/en/audit/Example.com-05-10-2026/" }, ctx(OWNER));
    expect(calls[0].url).toMatch(/\/public-scans\/ReQ-ABC\/security$/);
    expect(calls[1].url).toMatch(/\/public-scans\/Example\.com-05-10-2026\/security$/);
  });

  it("takes the last path segment of a report address, with or without a trailing slash, query or fragment", async () => {
    const calls = dashboard(() => Response.json(report()));
    for (const audit of [
      "https://www.nfw.run/it/audit/slug-1",
      "https://www.nfw.run/it/audit/slug-1/",
      "http://www.nfw.run/audit/slug-1?x=1#frag",
    ]) await getSecurityReport({ audit }, ctx(OWNER));
    for (const call of calls) expect(call.url).toBe(`${DASHBOARD_API_URL}/public-scans/slug-1/security`);
  });

  it("an address with no path (a domain passed as a URL) is refused with 400 and no call", async () => {
    const calls = dashboard(() => Response.json(report()));
    for (const audit of ["https://example.com", "https://example.com/", "http://EXAMPLE.com?token=x"]) {
      expect(await getSecurityReport({ audit }, ctx(OWNER))).toEqual({ ok: false, status: 400, error: "audit is required" });
    }
    expect(calls).toHaveLength(0);
  });

  it("answers 400 without a call for an empty or blank audit", async () => {
    const calls = dashboard(() => Response.json(report()));
    for (const audit of ["", "   ", "\n\t"]) expect(await getSecurityReport({ audit }, ctx(OWNER))).toMatchObject({ ok: false, status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("a malformed percent sequence in an address does not throw; the whole text is used as the id, encoded", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "https://www.nfw.run/audit/%E0%A4%A" }, ctx(OWNER));
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/public-scans/https%3A%2F%2F");
  });

  it("decodes an encoded slug of an address and encodes it again for the path", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "https://www.nfw.run/audit/a%2Fb" }, ctx(OWNER));
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/a%2Fb/security`);
  });

  it("sends the hidden token of the address, encoded, and an explicit token wins over it", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "https://www.nfw.run/en/audit/s?token=a%26b%20c" }, ctx(OWNER));
    await getSecurityReport({ audit: "https://www.nfw.run/en/audit/s?token=fromurl", token: "explicit&x=1" }, ctx(OWNER));
    await getSecurityReport({ audit: "req-1", token: "日本" }, ctx(OWNER));
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/s/security?token=a%26b%20c`);
    expect(calls[1].url).toBe(`${DASHBOARD_API_URL}/public-scans/s/security?token=explicit%26x%3D1`);
    expect(calls[2].url).toBe(`${DASHBOARD_API_URL}/public-scans/req-1/security?token=${encodeURIComponent("日本")}`);
    expect(new URL(calls[1].url).searchParams.getAll("token")).toEqual(["explicit&x=1"]);
  });

  it("an empty token in the address sends no token", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "https://www.nfw.run/en/audit/s?token=" }, ctx(OWNER));
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/s/security`);
  });

  it("sends no credential headers without the server token, and is never cached across calls", async () => {
    vi.stubEnv("MCP_SERVER_API_TOKEN", "");
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "req-1" }, ctx(OWNER));
    await getSecurityReport({ audit: "req-1" }, ctx(STRANGER));
    expect(headerOf(calls[0], "Authorization")).toBeNull();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBeNull();
    expect(calls).toHaveLength(2);
  });
});

describe("get_security_report: post-quantum readiness (2026-12-04)", () => {
  const pqReport = () => ({
    ...report(),
    emailAuth: {
      domain: "example.com",
      spf: { record: "v=spf1 -all", all: "-all" },
      dmarc: null,
      error: null,
      extras: {
        dkim: { selectors: [{ selector: "default", type: "rsa", bits: 1024, revoked: false, testing: false }], checked: 21, failed: 0, minRsaBits: 1024 },
        mtaSts: { present: false, id: null, mode: null, mx: [], maxAge: null, policyError: null },
        tlsRpt: { present: false, rua: [] },
        mx: ["mx.aruba.it"],
        mailProvider: "Aruba",
      },
    },
    pq: {
      frontDoor: { group: "X25519", hybrid: false, status: "classical", protocol: "TLSv1.3", source: "openssl" },
      splitHello: { result: "fail", classicOk: true, error: "ECONNRESET" },
      client: { main: { lib: "openssl", version: "3.5.1", pqCapable: true }, probe: { lib: "node", version: "3.5.5", pqCapable: true } },
    },
    dns: {
      caa: { present: false, foundAt: null, issue: [], issuewild: [], iodef: [] },
      dnssec: { signed: true, algorithms: [{ id: 7, name: "RSASHA1-NSEC3-SHA1", deprecated: true }], validated: null },
    },
    acn: {
      source: "ACN Linee guida TLS v2.0",
      checks: [{ id: "certificateKey", status: "fail", value: "RSA 2048" }],
      conformant: false,
      automation: { validityDays: 365, acmeIssuer: null, automated: false },
    },
    whoFixes: [
      { finding: "pqFrontDoor", fixer: { kind: "cdn", name: "Akamai" } },
      { finding: "certificateKey", fixer: { kind: "you", name: null } },
      { finding: "pqCertificate", fixer: { kind: "nobodyYet", name: null } },
    ],
    hints: [{ code: "akamai-origin", text: { en: "Akamai PQC to origin is off by default.", it: "Il PQC verso l'origine di Akamai è spento." } }],
  });

  it("carries the post-quantum reading, DNS, the ACN checklist, who fixes each finding and the hints, in one compact shape", async () => {
    dashboard(() => Response.json(pqReport()));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.postQuantum).toMatchObject({
      status: "classical",
      group: "X25519",
      hybrid: false,
      protocol: "TLSv1.3",
      splitHello: { result: "fail", classicOk: true },
      clients: { main: { lib: "openssl", pqCapable: true } },
    });
    expect(answer.postQuantum.meaning).toContain("Harvest now, decrypt later");
    expect(answer.postQuantum.meaning).toContain("never a finding");
    expect(answer.dns.dnssec.algorithms[0]).toMatchObject({ id: 7, deprecated: true });
    expect(answer.acnChecklist).toMatchObject({ conformant: false });
    expect(answer.whoFixes).toEqual([
      "pqFrontDoor: your CDN (Akamai)",
      "certificateKey: you (the site's owner)",
      "pqCertificate: nobody yet (not available in public hierarchies)",
    ]);
    expect(answer.upgradeHints).toEqual([{ code: "akamai-origin", text: "Akamai PQC to origin is off by default." }]);
    expect(answer.emailAuth.extras).toMatchObject({ mailProvider: "Aruba", dkim: { minRsaBits: 1024 } });
  });

  it("a client that could not offer a hybrid group is passed on as unknown, never classical", async () => {
    const body = pqReport();
    body.pq = {
      frontDoor: { group: null, hybrid: null, status: "unknown", protocol: "TLSv1.3", source: null },
      splitHello: { result: "unknown", classicOk: null, error: "client_not_pq_capable" },
      client: { main: { lib: "openssl", version: "3.0.22", pqCapable: false }, probe: null },
    } as never;
    dashboard(() => Response.json(body));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.postQuantum).toMatchObject({ status: "unknown", hybrid: null, splitHello: { result: "unknown" } });
  });

  // Review 2026-12-04: a TLS 1.2-only host has its TLS 1.3 group probes "not_applicable"; the summary says so and
  // the verdicts are passed on as they are, never turned into "refused".
  it("a TLS 1.2-only main host is explained as not applicable, not a finding", async () => {
    const body = {
      ...pqReport(),
      pqSurface: {
        version: 1, generatedAt: "2026-12-04T10:00:00Z", durationMs: 1000, truncated: false,
        client: { lib: "node", openssl: "3.5.5", canOfferHybrid: true },
        main: { host: "old.example.com", matrix: { X25519MLKEM768: "not_applicable" }, classicalFallback: { x25519: "not_applicable", p256: "not_applicable" }, preference: null, tls12Only: true, reason: null },
        hosts: [], mx: { status: "none", reason: "no_mx", hosts: [] }, ct: { source: "cache", total: 0, probed: 0, names: [] }, keyReuse: [], dropped: { own: 0, thirdParty: 0 },
      },
    };
    dashboard(() => Response.json(body));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.pqSurface.main.note).toMatch(/not applicable, which is not a finding|not applicable/);
    expect(answer.pqSurface.main.matrix.X25519MLKEM768).toBe("not_applicable");
    expect(JSON.stringify(answer.pqSurface.main)).not.toContain("refused");
  });

  // review 2026-12-04 C3-1: the backend served `pqCertificate` and `ech`, the tool dropped both while the website's skill
  // text told assistants it returns them.
  it("returns the post-quantum certificate reading and the audited host's ECH, the apex apart", async () => {
    const body = {
      ...pqReport(),
      pqCertificate: {
        status: "none",
        clientOffersPqSignatures: true,
        leaf: null,
        chain: [],
        merkleTreeCertificates: "not_detectable",
        text: { en: "None of the certificates served to our scanner is post-quantum signed.", it: "Nessuno." },
        prepare: { en: ["Automate certificate issuance and renewal (ACME)."], it: ["Automatizza."] },
      },
      ech: {
        names: [
          { name: "www.example.com", lookup: "ok", https: [] },
          {
            name: "example.com",
            lookup: "ok",
            https: [
              { priority: 1, target: ".", via: null, alpn: ["h2"], port: null, ech: { present: true, configs: [{ kem: "MLKEM768-X25519", pq: true, publicName: "cloudflare-ech.com" }] } },
            ],
          },
        ],
        httpsRecord: false,
        echPresent: false,
        echPq: null,
        apex: { name: "example.com", httpsRecord: true, echPresent: true, echPq: true },
        informational: true,
        text: { en: "No ECH configuration is published for the audited host.", it: "Nessuna." },
      },
    };
    dashboard(() => Response.json(body));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.pqCertificate).toMatchObject({ status: "none", clientOffersPqSignatures: true, merkleTreeCertificates: "not_detectable" });
    expect(answer.pqCertificate.text).toContain("post-quantum signed");
    expect(answer.pqCertificate.prepare[0]).toContain("ACME");
    expect(answer.ech).toMatchObject({ httpsRecord: false, echPresent: false, apex: { name: "example.com", echPresent: true } });
    expect(answer.ech.names[1].records[0]).toMatchObject({ echPresent: true, echKems: ["MLKEM768-X25519 (post-quantum)"], echPublicName: "cloudflare-ech.com" });
    expect(answer.ech.text).toContain("audited host");
  });

  it("summarises the active probes and the readiness level compactly: counts, the hosts that are not hybrid, a capped sample of CT names", async () => {
    const host = (name: string, role: string, hybrid: boolean | null, extra: object = {}) => ({
      host: name, role, reachable: hybrid === null ? false : true, protocol: "TLSv1.3", group: hybrid ? "X25519MLKEM768" : hybrid === false ? "X25519" : null, hybrid, reason: hybrid === null ? "timeout" : null, ...extra,
    });
    const body = {
      ...pqReport(),
      pqReadiness: { level: 2, label: "pq_front_door", reasonCode: "front_door_only", reason: "The front door is hybrid, a subdomain is not.", cappedAt: 3, capReason: "SSH not assessed", lagging: ["shop.example.com"], checks: [], basis: "surface" },
      pqSurface: {
        version: 1, generatedAt: "2026-12-04T10:00:00Z", durationMs: 4000, truncated: false,
        client: { lib: "node", openssl: "3.5.5", canOfferHybrid: true },
        main: { host: "www.example.com", matrix: { X25519MLKEM768: "accepted" }, classicalFallback: { x25519: "accepted", p256: "accepted" }, preference: { verdict: "prefers_pq", hrr: "ok", group: "X25519MLKEM768" }, reason: null },
        hosts: [host("shop.example.com", "subdomain", false), host("cdn.vendor.net", "third_party", true), host("old.example.com", "subdomain", null)],
        mx: { status: "off", reason: "mx_probe_disabled", hosts: [] },
        ct: { source: "crt.sh", total: 40, probed: 3, names: Array.from({ length: 40 }, (_, i) => `n${i}.example.com`) },
        keyReuse: [{ spkiSha256: "ab", hosts: ["a.example.com", "b.example.com"] }],
        dropped: { own: 0, thirdParty: 0 },
      },
    };
    dashboard(() => Response.json(body));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.pqReadiness).toMatchObject({ level: 2, cappedAt: 3, capReason: "SSH not assessed", lagging: ["shop.example.com"], basis: "surface" });
    expect(answer.pqReadiness.meaning).toContain("never part of the Security score");
    expect(answer.pqSurface.main.preference).toMatchObject({ verdict: "prefers_pq" });
    expect(answer.pqSurface.hosts).toMatchObject({ total: 3, hybrid: 1, classical: 1, unknown: 1 });
    expect(answer.pqSurface.hosts.notHybrid).toEqual(["shop.example.com (subdomain): classical X25519", "old.example.com (subdomain): handshake refused (timeout)"]);
    expect(answer.pqSurface.hosts.thirdParties).toEqual(["cdn.vendor.net (third_party): hybrid X25519MLKEM768"]);
    expect(answer.pqSurface.ct).toMatchObject({ source: "crt.sh", total: 40, probed: 3 });
    expect(answer.pqSurface.ct.sample).toHaveLength(10);
    expect(answer.pqSurface.mx).toMatchObject({ status: "off", reason: "mx_probe_disabled" });
  });

  // review 2026-12-04 B2-13 / B2-05 / B2-06: `reachable: false` is a server that refused our handshake, not one that is
  // unreachable; takes_classical is informational; a level 3 / 4 lists what is not assessed.
  it("labels a refused handshake as refused, calls takes_classical informational and passes notAssessed on", async () => {
    const body = {
      ...pqReport(),
      pqReadiness: { level: 3, label: "pq_surface", reasonCode: "hybrid_across_surface", reason: "ok", cappedAt: null, capReason: null, notAssessed: ["ssh"], lagging: [], checks: [], basis: "surface" },
      pqSurface: {
        version: 1, generatedAt: "2026-12-04T10:00:00Z", durationMs: 1000, truncated: false,
        client: { lib: "node", openssl: "3.5.5", canOfferHybrid: true },
        main: { host: "www.example.com", matrix: { X25519MLKEM768: "accepted" }, classicalFallback: { x25519: "accepted", p256: "accepted" }, preference: { verdict: "takes_classical", hrr: "not_exercised", group: "X25519" }, reason: null },
        hosts: [{ host: "x.example.com", role: "subdomain", reachable: false, protocol: null, group: null, hybrid: null, reason: "refused" }],
        mx: { status: "none", reason: "no_mx", hosts: [] }, ct: { source: "cache", total: 0, probed: 0, names: [] }, keyReuse: [], dropped: { own: 0, thirdParty: 0 },
      },
    };
    dashboard(() => Response.json(body));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.pqSurface.hosts.notHybrid).toEqual(["x.example.com (subdomain): handshake refused (refused)"]);
    expect(JSON.stringify(answer.pqSurface.hosts)).not.toContain("unreachable");
    expect(answer.pqSurface.main.preferenceNote).toMatch(/not a weakness/);
    expect(answer.pqReadiness.notAssessed).toEqual(["ssh"]);
  });

  it("an answer from a backend that predates the fields gives nulls and empty lists, and does not throw", () => {
    const old = securityReportOf(report() as never) as Loose;
    expect(old.postQuantum).toBeNull();
    expect(old.pqReadiness).toBeNull();
    expect(old.pqSurface).toBeNull();
    expect(old.whoFixes).toEqual([]);
    expect(old.upgradeHints).toEqual([]);
  });

  it("the description names the new sections", () => {
    const text = MCP_TOOLS.get_security_report.description;
    for (const word of ["DKIM", "MTA-STS", "TLS-RPT", "post-quantum", "CAA and DNSSEC", "ACN", "who can fix each finding"]) expect(text).toContain(word);
  });
});

describe("get_security_report: output shape", () => {
  it("answers the compact shape with every top level key, nulls for what the audit lacks", async () => {
    dashboard(() => Response.json(report()));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(Object.keys(answer).sort()).toEqual(
      [
        "acnChecklist", "audit", "caveat", "certificate", "cookies", "distrustedCa", "dns", "ech", "emailAuth", "groups", "headers", "mixedContent",
        "ok", "pqCertificate", "pqReadiness", "pqSurface", "postQuantum", "securityScore", "transport", "upgradeHints", "vulnerabilities", "whoFixes",
      ].sort(),
    );
    expect(answer).toMatchObject({
      ok: true,
      audit: { requestId: "req-1", host: "www.example.com" },
      securityScore: { score: 71.5, rulesVersion: "1.0.0", coverage: 0.9, caps: [] },
      certificate: null,
      transport: null,
      mixedContent: null,
      cookies: null,
      emailAuth: null,
      postQuantum: null,
      pqReadiness: null,
      pqSurface: null,
      pqCertificate: null,
      ech: null,
      dns: null,
      acnChecklist: null,
      whoFixes: [],
      upgradeHints: [],
      headers: { present: [], missing: [], values: null },
    });
    expect(answer.groups[1]).toEqual({ id: "headers", points: 8, max: 20, findings: ["csp-missing: No CSP"] });
    expect(answer.caveat).toContain("never as a penetration test");
  });

  it("is JSON serializable and its structured content equals its text through the route", async () => {
    dashboard(() => Response.json(report()));
    const body = await (await mcpHandler(rpc({ audit: "req-1" }))).json();
    expect(body.result.isError).toBe(false);
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(body.result.structuredContent).toMatchObject({ ok: true, securityScore: { score: 71.5 } });
  });

  it("keeps the score as is: 0, 100, fractions and null", () => {
    for (const score of [0, 100, 33.3333, null]) {
      const data = report();
      (data.securityScore as Loose).score = score;
      expect(securityReportOf(data as never).securityScore.score).toBe(score);
    }
  });

  it("passes the caps and a distrusted authority through", () => {
    const data = report();
    Object.assign(data.securityScore, { caps: ["no-https", "compromised-ca"], distrustedCa: { id: "x" } });
    const out = securityReportOf(data as never);
    expect(out.securityScore.caps).toEqual(["no-https", "compromised-ca"]);
    expect(out.distrustedCa).toEqual({ id: "x" });
  });

  it("a group with no findings gives an empty list, and many findings keep their order", () => {
    const data = report();
    data.securityScore.groups = [{ id: "cookies", points: 0, max: 5, findings: [{ code: "b", detail: "2" }, { code: "a", detail: "1" }] }];
    expect(securityReportOf(data as never).groups).toEqual([{ id: "cookies", points: 0, max: 5, findings: ["b: 2", "a: 1"] }]);
  });

  it("an audit with no groups answers an empty list", () => {
    const data = report();
    data.securityScore.groups = [];
    expect(securityReportOf(data as never).groups).toEqual([]);
  });

  it("shapes the certificate and the transport, defaulting absent optional fields to null", () => {
    const data = report() as Loose;
    data.ssl = fullSsl();
    const out = securityReportOf(data as never) as Loose;
    expect(out.certificate).toMatchObject({
      subject: "CN=a", verifyOk: false, verifyError: "self signed", key: null, signatureAlgorithm: null, chainComplete: null, trustAnchor: null,
      distrust: { id: "d1", status: "distrusted", reason: "r", since: "2026-01-01" },
    });
    expect(out.certificate.chain).toEqual(["0: ? (issuer ?; ?; ?)", "1: S (issuer I; RSA 2048; sha256)"]);
    expect(out.transport).toMatchObject({ https: true, protocol: null, cipher: null, keyExchangeGroup: null, legacyProtocols: null, httpToHttps: { verdict: "permanent", status: 301 } });
    // The fingerprint and the alternative names are not relayed.
    expect(JSON.stringify(out)).not.toContain("efef");
    expect(JSON.stringify(out)).not.toContain("secret-alt");
  });

  it("cuts mixed content lists at 10 entries but keeps the full total", () => {
    const data = report() as Loose;
    data.ssl = fullSsl();
    const out = securityReportOf(data as never) as Loose;
    expect(out.mixedContent.total).toBe(30);
    expect(out.mixedContent.blockable).toHaveLength(10);
    expect(out.mixedContent.upgradable).toHaveLength(10);
    expect(out.mixedContent.insecureForms).toHaveLength(10);
    expect(out.mixedContent.blockable[0]).toBe("script: http://x/0");
  });

  it("splits header presence in order, and drops null header values but keeps empty strings", () => {
    const data = report() as Loose;
    data.headers = {
      presence: { strictTransportSecurity: true, contentSecurityPolicy: false, xFrameOptions: false, xContentTypeOptions: true, referrerPolicy: true, permissionsPolicy: false, contentSecurityPolicyReportOnly: true },
      values: { a: null, b: "", c: "v" },
    };
    const out = securityReportOf(data as never) as Loose;
    expect(out.headers.present).toEqual(["strictTransportSecurity", "xContentTypeOptions", "referrerPolicy", "contentSecurityPolicyReportOnly"]);
    expect(out.headers.missing).toEqual(["contentSecurityPolicy", "xFrameOptions", "permissionsPolicy"]);
    expect(out.headers.values).toEqual({ b: "", c: "v" });
  });

  it("cuts the cookies at 50, keeps an empty list as an empty list, and treats undefined as null", () => {
    const cookie = (i: number) => ({ name: `c${i}`, domain: "d", path: "/", secure: true, httpOnly: true, sameSite: "Lax", session: false });
    const data = report() as Loose;
    data.cookies = Array.from({ length: 80 }, (_, i) => cookie(i));
    expect((securityReportOf(data as never) as Loose).cookies).toHaveLength(50);
    data.cookies = [];
    expect((securityReportOf(data as never) as Loose).cookies).toEqual([]);
    delete data.cookies;
    expect((securityReportOf(data as never) as Loose).cookies).toBeNull();
  });

  it("passes SPF and DMARC records through, including a DNS error", () => {
    const data = report() as Loose;
    data.emailAuth = { domain: "example.com", spf: null, dmarc: null, error: "SERVFAIL" };
    expect((securityReportOf(data as never) as Loose).emailAuth).toEqual({ domain: "example.com", spf: null, dmarc: null, error: "SERVFAIL" });
  });

  it("never carries cookie values even if the backend sent them under a value field only for the listed flags", async () => {
    // The backend never sends values; the tool relays cookies as they come, so this pins that it adds none.
    const data = report() as Loose;
    data.cookies = [{ name: "sid", domain: "d", path: "/", secure: true, httpOnly: true, sameSite: "Lax", session: true }];
    expect(Object.keys((securityReportOf(data as never) as Loose).cookies[0]).sort()).toEqual(["domain", "httpOnly", "name", "path", "sameSite", "secure", "session"]);
  });

  it("does not leak fields the tool does not list (scannedAt is kept inside audit only, unknown top level keys are dropped)", () => {
    const data = { ...report(), internalNote: "do not show", ssl: null } as Loose;
    const out = securityReportOf(data as never);
    expect(JSON.stringify(out)).not.toContain("do not show");
  });
});

describe("get_security_report: auth and ownership", () => {
  it("refuses a call with no caller to relay, without any request", async () => {
    const calls = ownershipDashboard();
    for (const relayAs of ["", undefined]) {
      expect(await getSecurityReport({ audit: "req-1" }, { relayAs } as never)).toMatchObject({ ok: false, status: 403, code: "sign_in_required" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses the call that has no context at all", async () => {
    const calls = ownershipDashboard();
    // @ts-expect-error a missing context is a programming error, but must not leak a report
    const answer = (await getSecurityReport({ audit: "req-1" }, undefined).catch(() => ({ ok: false }))) as Loose;
    expect(answer.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("gives the owner the report, and a stranger domain_not_verified without any of the report", async () => {
    ownershipDashboard();
    const mine = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(mine.ok).toBe(true);
    const theirs = (await getSecurityReport({ audit: "req-1" }, ctx(STRANGER))) as Loose;
    expect(theirs).toMatchObject({ ok: false, status: 403, code: "domain_not_verified", domain: "example.com", next: expect.stringContaining("get_security_report again") });
    expect(Object.keys(theirs).sort()).toEqual(["code", "domain", "error", "hint", "next", "ok", "status"]);
    expect(JSON.stringify(theirs)).not.toMatch(/www\.example\.com|"score"|securityScore|groups/);
  });

  it("an API key caller (no account) is told to sign in, and nothing of the report shows", async () => {
    ownershipDashboard();
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(KEY))) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 403, code: "sign_in_required", hint: expect.stringContaining("API key") });
    expect(JSON.stringify(answer)).not.toContain("securityScore");
  });

  it("a refusal of the backend that carries extra data relays only error, code, domain and hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "no", code: "domain_not_verified", domain: "example.com", securityScore: { score: 9 }, ssl: { secret: 1 }, cookies: [1] }, { status: 403 }));
    const answer = await getSecurityReport({ audit: "req-1" }, ctx(STRANGER));
    expect(JSON.stringify(answer)).not.toMatch(/secret|securityScore|cookies/);
  });

  it("a stranger's refusal is not served from a cache to the owner, nor the owner's report to a stranger", async () => {
    ownershipDashboard();
    expect(((await getSecurityReport({ audit: "req-1" }, ctx(STRANGER))) as Loose).ok).toBe(false);
    expect(((await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose).ok).toBe(true);
    expect(((await getSecurityReport({ audit: "req-1" }, ctx(STRANGER))) as Loose).ok).toBe(false);
  });

  it("a 401 from the backend is relayed with the reconnect hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "bad token" }, { status: 401 }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ ok: false, status: 401, hint: expect.stringContaining("Connect again") });
  });

  it("a 403 without a known code is relayed as a refusal and not as a report", async () => {
    dashboard(() => Response.json({ ok: false, error: "forbidden" }, { status: 403 }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ ok: false, status: 403, error: "forbidden" });
  });

  it("through the route: the owner reads the report, the stranger gets an error result, an API key is told to sign in, and no credential is a 401", async () => {
    const calls = ownershipDashboard();
    const owner = await (await mcpHandler(rpc({ audit: "req-1" }, "nfw_mcp_owner"))).json();
    expect(owner.result.isError).toBe(false);
    expect(owner.result.structuredContent.ok).toBe(true);
    expect(calls[0] && headerOf(calls[0], "X-NFW-Client-IP")).toBe(OWNER);

    const stranger = await (await mcpHandler(rpc({ audit: "req-1" }, "nfw_mcp_stranger"))).json();
    expect(stranger.result.isError).toBe(true);
    expect(stranger.result.structuredContent).toMatchObject({ status: 403, code: "domain_not_verified" });
    expect(JSON.stringify(stranger)).not.toContain("www.example.com");

    const key = await (await mcpHandler(rpc({ audit: "req-1" }, "nfw_mcp_key"))).json();
    expect(key.result.isError).toBe(true);
    expect(key.result.structuredContent).toMatchObject({ code: "sign_in_required" });

    const before = calls.length;
    expect((await mcpHandler(rpc({ audit: "req-1" }, ""))).status).toBe(401);
    expect((await mcpHandler(rpc({ audit: "req-1" }, "nfw_mcp_bogus"))).status).toBe(401);
    expect(calls).toHaveLength(before);
  });

  it("a caller cannot choose who it is relayed as through the arguments", async () => {
    const calls = ownershipDashboard();
    const body = await (await mcpHandler(rpc({ audit: "req-1", relayAs: OWNER, user: OWNER }, "nfw_mcp_stranger"))).json();
    expect(headerOf(calls[0], "X-NFW-Client-IP")).toBe(STRANGER);
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    expect(JSON.stringify(body)).not.toContain("securityScore");
  });
});

describe("get_security_report: upstream refusals and failures", () => {
  it("passes not_ready (409) through with the get_audit hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "not finished", code: "not_ready" }, { status: 409 }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ ok: false, status: 409, code: "not_ready", hint: expect.stringContaining("get_audit") });
  });

  it("passes a 404 through, with the backend's sentence", async () => {
    dashboard(() => Response.json({ ok: false, error: "No such audit" }, { status: 404 }));
    expect(await getSecurityReport({ audit: "nope" }, ctx(OWNER))).toEqual({ ok: false, status: 404, error: "No such audit" });
  });

  it("a 429 relays retryAfterSeconds from the body, else from the Retry-After header", async () => {
    dashboard(() => Response.json({ ok: false, error: "slow", retryAfterSeconds: 42 }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ status: 429, retryAfterSeconds: 42, hint: expect.stringContaining("retryAfterSeconds") });
    dashboard(() => Response.json({ ok: false, error: "slow" }, { status: 429, headers: { "Retry-After": "7" } }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ status: 429, retryAfterSeconds: 7 });
  });

  it("ignores a Retry-After that is not a positive number", async () => {
    for (const value of ["abc", "0", "-5"]) {
      dashboard(() => Response.json({ ok: false, error: "slow" }, { status: 429, headers: { "Retry-After": value } }));
      const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
      expect(answer.status).toBe(429);
      expect(answer).not.toHaveProperty("retryAfterSeconds");
    }
  });

  it("a 503 carries its retry delay and the paused hint", async () => {
    dashboard(() => Response.json({ ok: false, error: "paused", retryAfterSeconds: 60 }, { status: 503 }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ status: 503, retryAfterSeconds: 60, hint: expect.stringContaining("paused or busy") });
  });

  it("a 500 with an HTML body still answers a refusal with a generic sentence and no throw", async () => {
    dashboard(() => new Response("<html>boom</html>", { status: 500 }));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer).toMatchObject({ ok: false, status: 500, error: "The service answered 500." });
    expect(JSON.stringify(answer)).not.toContain("boom");
  });

  it("a network error answers 503 unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toEqual({ ok: false, status: 503, error: "The audit service cannot be reached right now." });
  });

  it("a request aborted by the time limit (AbortError or TimeoutError) answers 503 unreachable", async () => {
    for (const name of ["AbortError", "TimeoutError"]) {
      vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("limit", name); }));
      expect(await getSecurityReport({ audit: "req-1" }, ctx(OWNER))).toMatchObject({ ok: false, status: 503 });
    }
  });

  it("the request carries an abort signal, so it is never left open", async () => {
    const calls = dashboard(() => Response.json(report()));
    await getSecurityReport({ audit: "req-1" }, ctx(OWNER));
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("a 200 with malformed JSON does not hang; through the route it is a protocol error", async () => {
    dashboard(() => new Response("<html>not json", { status: 200 }));
    const body = await (await mcpHandler(rpc({ audit: "req-1" }))).json();
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
  });

  it("a 200 without a securityScore does not leak and is an error through the route", async () => {
    dashboard(() => Response.json({ ok: true, audit: { requestId: "r", host: "h" } }));
    const body = await (await mcpHandler(rpc({ audit: "req-1" }))).json();
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
  });

  it("a 200 without a securityScore answers an error object instead of throwing", async () => {
    dashboard(() => Response.json({ ok: true, audit: { requestId: "r", host: "h" } }));
    const answer = (await getSecurityReport({ audit: "req-1" }, ctx(OWNER))) as Loose;
    expect(answer.ok).toBe(false);
  });

  it("a 200 with groups missing from the score is the same kind of malformed answer: an error through the route", async () => {
    const data = report() as Loose;
    delete data.securityScore.groups;
    dashboard(() => Response.json(data));
    const body = await (await mcpHandler(rpc({ audit: "req-1" }))).json();
    expect(body.result?.isError === true || body.error !== undefined).toBe(true);
  });
});

describe("get_security_report: through the route, input validation", () => {
  it("rejects missing, empty, oversized and mistyped arguments before calling the dashboard", async () => {
    const calls = dashboard(() => Response.json(report()));
    for (const args of [{}, { audit: "" }, { audit: "a".repeat(2049) }, { audit: 5 }, { audit: "x", token: "" }, { audit: "x", token: "t".repeat(201) }, { token: "x" }]) {
      const body = await (await mcpHandler(rpc(args))).json();
      expect(body.result?.isError === true || body.error !== undefined).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("accepts the boundary lengths", async () => {
    const calls = dashboard(() => Response.json(report()));
    const body = await (await mcpHandler(rpc({ audit: "a".repeat(2048), token: "t".repeat(200) }))).json();
    expect(body.result.isError).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("a blank audit that passes the schema (spaces) is a 400 error result without a call", async () => {
    const calls = dashboard(() => Response.json(report()));
    const body = await (await mcpHandler(rpc({ audit: "   " }))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("a domain passed in place of an audit is looked up as an id, never as a host", async () => {
    const calls = dashboard(() => Response.json({ ok: false, error: "not found" }, { status: 404 }));
    const body = await (await mcpHandler(rpc({ audit: "EXAMPLE.COM" }))).json();
    expect(body.result.isError).toBe(true);
    expect(calls[0].url).toBe(`${DASHBOARD_API_URL}/public-scans/EXAMPLE.COM/security`);
  });

  it("the hidden token is not echoed in the answer", async () => {
    dashboard(() => Response.json(report()));
    const body = await (await mcpHandler(rpc({ audit: "req-1", token: "very-secret-token" }))).json();
    expect(JSON.stringify(body)).not.toContain("very-secret-token");
  });

  it("is registered, listed with its title and a read only annotation", async () => {
    const res = await mcpHandler(
      new Request("https://mcp.crowl.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer nfw_mcp_owner" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const tool = (await res.json()).result.tools.find((t: Loose) => t.name === "get_security_report");
    expect(tool).toBeDefined();
    expect(tool.inputSchema.required).toEqual(["audit"]);
    expect(tool.annotations?.readOnlyHint).toBe(true);
  });
});
