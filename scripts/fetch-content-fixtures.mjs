#!/usr/bin/env node
/**
 * Refetches the content fixtures (test/fixtures/content/<name>.json) from the
 * website: `npm run fixtures:content`, or `npm run fixtures:content -- --base
 * http://localhost:3000` for a local build (`--out <folder>` writes somewhere else, for the tests). It reads the index first and checks
 * every document against the SHA 256 the index lists, so a half published
 * deploy is refused instead of saved. Everything is fetched and checked first and
 * written once at the end, so a failure leaves the fixtures as they were; a fixture
 * the index no longer lists is deleted.
 *
 * The file test/fixtures/website-definitions.json (what the website's own code
 * says the tools, prompts and resources are) is not fetched: the website does
 * not publish it. Rewrite it from the website's `src/lib/mcp/definitions.ts`
 * when the version changes.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = args.indexOf("--base");
const base = (flag >= 0 ? args[flag + 1] : process.env.MCP_CONTENT_BASE_URL || "https://www.nfw.run").replace(/\/+$/, "");
const outFlag = args.indexOf("--out");
const out = outFlag >= 0 ? pathToFileURL(`${resolve(args[outFlag + 1])}/`) : new URL("../test/fixtures/content/", import.meta.url);

const get = async (path) => {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${base}${path} answered ${response.status}`);
  return response.text();
};

const indexBody = await get("/api/mcp-content/v1/index.json");
const index = JSON.parse(indexBody);
if (index.schemaVersion !== 1) throw new Error(`the index has schemaVersion ${index.schemaVersion}: this script reads 1`);
if (typeof index.contentVersion !== "string" || index.contentVersion === "") throw new Error("the index has no contentVersion");
if (!Array.isArray(index.documents)) throw new Error("the index lists no documents");

// What the index may name: a plain file name, and a path under the content prefix. Nothing else is fetched or written.
const NAME = /^[a-z0-9-]+$/;
const PATH_PREFIX = "/api/mcp-content/v1/";

const fetched = [];
for (const entry of index.documents) {
  if (typeof entry?.name !== "string" || !NAME.test(entry.name)) throw new Error(`the index names a document "${entry?.name}": names are lower case letters, digits and hyphens`);
  if (typeof entry.path !== "string" || !entry.path.startsWith(PATH_PREFIX) || entry.path.includes("..")) throw new Error(`${entry.name}: the path "${entry.path}" does not start with ${PATH_PREFIX}`);
  const body = await get(entry.path);
  const sha256 = createHash("sha256").update(body).digest("hex");
  if (sha256 !== entry.sha256) throw new Error(`${entry.name}: the body's SHA 256 is not the index's (a deploy in progress?): try again`);
  fetched.push({ name: entry.name, body, bytes: entry.bytes });
}

// Everything checked: now write, and drop the fixtures the index does not list.
const dir = fileURLToPath(out);
mkdirSync(dir, { recursive: true });
const keep = new Set(["index.json", ...fetched.map((document) => `${document.name}.json`)]);
for (const file of readdirSync(dir)) if (file.endsWith(".json") && !keep.has(file)) {
  rmSync(new URL(file, out));
  console.log(`${file}  removed (not in the index)`);
}
writeFileSync(new URL("index.json", out), indexBody);
for (const document of fetched) {
  writeFileSync(new URL(`${document.name}.json`, out), document.body);
  console.log(`${document.name}.json  ${document.bytes} bytes`);
}
console.log(`index.json  from ${base}, contentVersion ${index.contentVersion.slice(0, 12)}`);
