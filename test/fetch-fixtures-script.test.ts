import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * `scripts/fetch-content-fixtures.mjs` against a local server: it checks names,
 * paths and hashes, collects everything in memory and writes once, removes the
 * fixtures the index no longer lists, and refuses an index with no contentVersion.
 */

const sha = (body: string) => createHash("sha256").update(body).digest("hex");
let served: Record<string, string> = {};
let server: Server;
let base: string;
let out: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = served[req.url ?? ""];
    res.statusCode = body === undefined ? 404 : 200;
    res.end(body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "nfw-fixtures-"));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "old.json"), "{}");
  writeFileSync(join(out, "keep.txt"), "not a fixture");
  served = {};
});

const run = () =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile("node", [new URL("../scripts/fetch-content-fixtures.mjs", import.meta.url).pathname, "--base", base, "--out", out], (error, stdout, stderr) =>
      resolve({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );

function publish(documents: { name: string; path?: string; body: string; sha256?: string }[], index: Record<string, unknown> = {}) {
  for (const document of documents) served[document.path ?? `/api/mcp-content/v1/${document.name}.json`] = document.body;
  served["/api/mcp-content/v1/index.json"] = JSON.stringify({
    schemaVersion: 1,
    contentVersion: "abc123",
    documents: documents.map((document) => ({ name: document.name, path: document.path ?? `/api/mcp-content/v1/${document.name}.json`, sha256: document.sha256 ?? sha(document.body), bytes: document.body.length })),
    ...index,
  });
}

describe("fetch-content-fixtures", () => {
  it("writes the documents and the index, and removes a fixture the index no longer lists (and only .json ones)", async () => {
    publish([{ name: "site", body: '{"a":1}' }, { name: "contact", body: '{"b":2}' }]);
    const result = await run();
    expect(result.code, result.stderr).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["contact.json", "index.json", "keep.txt", "site.json"]);
    expect(readFileSync(join(out, "site.json"), "utf8")).toBe('{"a":1}');
    expect(result.stdout).toContain("old.json  removed");
  });

  it.each([
    ["a name with a path in it", "../escape"],
    ["a name with upper case or a dot", "Site.v1"],
    ["an empty name", ""],
  ])("refuses %s, and writes and removes nothing", async (_label, name) => {
    publish([{ name: "site", body: "{}" }, { name, path: "/api/mcp-content/v1/x.json", body: "{}" }]);
    const result = await run();
    expect(result.code).not.toBe(0);
    expect(readdirSync(out).sort()).toEqual(["keep.txt", "old.json"]);
  });

  it.each(["/etc/passwd", "/api/other/v1/site.json", "/api/mcp-content/v1/../../secret.json", "http://evil.example/api/mcp-content/v1/site.json"])("refuses the path %s", async (path) => {
    publish([{ name: "site", path, body: "{}" }]);
    const result = await run();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/path/);
    expect(readdirSync(out).sort()).toEqual(["keep.txt", "old.json"]);
  });

  it("writes nothing when a later document fails its hash: all or nothing", async () => {
    publish([{ name: "site", body: '{"a":1}' }, { name: "contact", body: '{"b":2}', sha256: "0".repeat(64) }]);
    const result = await run();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/SHA 256/);
    expect(readdirSync(out).sort()).toEqual(["keep.txt", "old.json"]);
  });

  it("refuses an index with no contentVersion", async () => {
    publish([{ name: "site", body: "{}" }], { contentVersion: undefined });
    const result = await run();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/contentVersion/);
    expect(readdirSync(out).sort()).toEqual(["keep.txt", "old.json"]);
    rmSync(out, { recursive: true, force: true });
  });
});
