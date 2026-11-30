import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_NAMES } from "../src/mcp/definitions.js";
import { MCP_PROMPT_NAMES } from "../src/mcp/prompts.js";
import { METHODOLOGY_RESOURCE_URIS } from "../src/mcp/methodologyMarkdown.js";
import { DOCUMENT_NAMES } from "../src/content/schemas.js";

/** The README lists what the server offers: it must name every tool, prompt, resource and document, and the version. */
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

describe("README.md", () => {
  it.each(MCP_TOOL_NAMES)("lists the tool %s", (name) => {
    expect(readme).toContain(`| \`${name}\` |`);
  });

  it("names every prompt, resource and content document", () => {
    for (const name of MCP_PROMPT_NAMES) expect(readme, name).toContain(`\`${name}\``);
    for (const uri of METHODOLOGY_RESOURCE_URIS) expect(readme, uri).toContain(`\`${uri}\``);
    for (const name of DOCUMENT_NAMES) expect(readme, name).toContain(`| \`${name}\` |`);
  });

  it("says the version of package.json", () => {
    expect(readme).toContain(`Version:** ${version}`);
    expect(readme).toContain(`"version":"${version}"`);
  });

  it("states the MIT licence, with the licence file and the package field to match", () => {
    expect(readme).toContain("[MIT](LICENSE), copyright 2026 NFW Web Studio.");
    expect(readFileSync(new URL("../LICENSE", import.meta.url), "utf8")).toContain("Copyright (c) 2026 NFW Web Studio");
    expect((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { license: string }).license).toBe("MIT");
  });
});
