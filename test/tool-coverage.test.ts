import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MCP_TOOL_NAMES } from "../src/mcp/definitions.js";

/**
 * Every tool has its own test file, `test/tools/<tool>.test.ts`, covering its
 * expected behavior, edge cases and upstream failures (see AGENTS.md). A new
 * tool without one fails here, so the pre-push hook refuses the push.
 */

const dir = new URL("./tools/", import.meta.url);

describe("each tool has its own test file", () => {
  it.each(MCP_TOOL_NAMES)("%s", (name) => {
    expect(existsSync(new URL(`${name}.test.ts`, dir)), `missing test/tools/${name}.test.ts`).toBe(true);
  });

  it("no test file is left for a tool that is gone", () => {
    const files = readdirSync(dir).filter((file) => file.endsWith(".test.ts"));
    const orphans = files.map((file) => file.replace(/\.test\.ts$/, "")).filter((name) => !(MCP_TOOL_NAMES as string[]).includes(name));
    expect(orphans).toEqual([]);
  });
});
