import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_PUBLIC_ORIGIN } from "../src/mcp/keysUrl.js";
import { MCP_SERVER_NAME, MCP_SERVER_TITLE } from "../src/mcp/definitions.js";

/** `server.json` is what the MCP Registry lists: it must name the server as the server names itself, at its version. */
const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const serverJson = read("../server.json") as {
  name: string;
  title: string;
  description: string;
  version: string;
  repository: { url: string };
  remotes: { type: string; url: string }[];
};
const pkg = read("../package.json") as { version: string; repository: { url: string } };

describe("server.json", () => {
  it("has the server's own name, title and the version of package.json", () => {
    expect(serverJson.name).toBe(MCP_SERVER_NAME);
    expect(serverJson.title).toBe(MCP_SERVER_TITLE);
    expect(serverJson.version).toBe(pkg.version);
  });

  it("keeps the description within the registry's 100 characters", () => {
    expect(serverJson.description.length).toBeGreaterThan(0);
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
  });

  it("points to the public endpoint and to the same repository as package.json", () => {
    expect(serverJson.remotes).toEqual([expect.objectContaining({ type: "streamable-http", url: DEFAULT_PUBLIC_ORIGIN })]);
    expect(pkg.repository.url).toContain(serverJson.repository.url.replace(/^https:\/\//, ""));
  });
});
