import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DOCUMENT_NAMES, DOCUMENT_SCHEMAS } from "../src/content/schemas.js";
import { CHECK_TOOL_IDS, checkCatalogDrift } from "../src/core/auditTools.js";
import {
  GET_CHECK_INPUT,
  MCP_DATA_POLICY,
  MCP_SERVER_ABOUT,
  MCP_SERVER_DESCRIPTION,
  MCP_SERVER_GUIDANCE,
  MCP_SERVER_NAME,
  MCP_SERVER_TITLE,
  MCP_SERVER_VERSION,
  MCP_TOOLS,
  toolAnnotations,
  type McpToolName,
} from "../src/mcp/definitions.js";
import { METHODOLOGY_RESOURCES, resourceMarkdown } from "../src/mcp/methodologyMarkdown.js";
import { MCP_PROMPTS, MCP_PROMPT_NAMES } from "../src/mcp/prompts.js";
import { addressDrift } from "../src/mcp/keysUrl.js";
import { fixture, fixtureBody } from "./helpers/content.js";

/**
 * This server must say what the website's code says (version 1.18.0): its
 * definitions are compared with the ones the website's own modules produced
 * (test/fixtures/website-definitions.json), and the content fixtures with their
 * schemas and the index the website published with them.
 */

const website = JSON.parse(readFileSync(new URL("./fixtures/website-definitions.json", import.meta.url), "utf8")) as {
  name: string;
  title: string;
  version: string;
  description: string;
  about: string;
  guidance: string;
  dataPolicy: { en: string; it: string };
  checkToolIds: string[];
  tools: { name: string; title: string; description: string; annotations: Record<string, boolean>; inputSchema: unknown }[];
  prompts: { name: string; title: string; description: string }[];
  resources: { uri: string; name: string; title: string; description: string }[];
  resourceTexts: Record<string, { en: string }>;
};

describe("the definitions", () => {
  it("is version 1.18.0, read from package.json", () => {
    expect(MCP_SERVER_VERSION).toBe("1.18.0");
    expect(MCP_SERVER_VERSION).toBe(website.version);
  });

  it("names the server, describes it and says what it is and what it does with data, as the website does", () => {
    expect(MCP_SERVER_NAME).toBe(website.name);
    expect(MCP_SERVER_TITLE).toBe(website.title);
    expect(MCP_SERVER_DESCRIPTION).toBe(website.description);
    expect(MCP_SERVER_ABOUT).toBe(website.about);
    expect(MCP_SERVER_GUIDANCE).toBe(website.guidance);
    expect(MCP_DATA_POLICY).toEqual(website.dataPolicy);
  });

  it("has the website's tools, in its order, each with its title, description, annotations and input schema", () => {
    const names = Object.keys(MCP_TOOLS) as McpToolName[];
    expect(names).toEqual(website.tools.map((tool) => tool.name));
    for (const expected of website.tools) {
      const tool = MCP_TOOLS[expected.name as McpToolName];
      expect(tool.title, expected.name).toBe(expected.title);
      expect(tool.description, expected.name).toBe(expected.description);
      expect(toolAnnotations(expected.name as McpToolName), expected.name).toEqual(expected.annotations);
      const input = expected.name === "get_check" ? GET_CHECK_INPUT : z.object(tool.input);
      expect(z.toJSONSchema(input as never), expected.name).toEqual(expected.inputSchema);
    }
  });

  it("keeps instructions to the model out of the descriptions of the tools and their inputs", () => {
    // The MCP directory asks that a description says what a tool does, takes and returns; the guidance is in MCP_SERVER_GUIDANCE.
    const instruction =
      /\b(do not (retry|infer|invent|guess|present|quote|use)|don't|always|should|must|offer it|say so|cite that|is the better call)\b|\bnever (infer|invent|present|use)\b|\b(call|use) [a-z_]+ (with|before|to)\b|\bcall it\b|\bcheck scannerVersion\b/i;
    for (const name of Object.keys(MCP_TOOLS) as McpToolName[]) {
      const tool = MCP_TOOLS[name];
      expect(tool.description, name).not.toMatch(instruction);
      for (const [key, schema] of Object.entries(tool.input)) {
        expect((schema as { description?: string }).description ?? "", `${name}.${key}`).not.toMatch(instruction);
      }
    }
    expect(MCP_SERVER_GUIDANCE).toContain("never infer consent");
    expect(MCP_SERVER_GUIDANCE).toContain("citation line");
  });

  it("has the website's prompts and methodology resources", () => {
    expect(MCP_PROMPT_NAMES.map((name) => ({ name, title: MCP_PROMPTS[name].title, description: MCP_PROMPTS[name].description }))).toEqual(website.prompts);
    expect(METHODOLOGY_RESOURCES.map(({ uri, name, title, description }) => ({ uri, name, title, description }))).toEqual(website.resources);
  });

  it("serializes each methodology resource to the markdown the website's serializer writes", () => {
    const methodology = fixture("methodology");
    for (const resource of METHODOLOGY_RESOURCES) {
      expect(resourceMarkdown(methodology, resource.topic, "en"), resource.uri).toBe(website.resourceTexts[resource.uri].en);
    }
  });

  it("accepts the check tools the website runs, and the document says the same", () => {
    expect([...CHECK_TOOL_IDS]).toEqual(website.checkToolIds);
    expect(checkCatalogDrift(fixture("audit-checks"))).toBeNull();
    expect(checkCatalogDrift({ availableToolIds: [...CHECK_TOOL_IDS, "new-check"] })).toContain("new-check");
    expect(checkCatalogDrift({ availableToolIds: CHECK_TOOL_IDS.slice(1) as unknown as string[] })).toContain(CHECK_TOOL_IDS[0]);
  });

  it("writes the public addresses as the site document gives them", () => {
    expect(addressDrift(fixture("site"))).toBeNull();
    expect(addressDrift({ ...fixture("site"), mcp: { ...fixture("site").mcp, keysUrl: "https://example.test/keys" } })).toContain("keysUrl");
    expect(addressDrift({ ...fixture("site"), site: { ...fixture("site").site, auditsEmail: "other@example.test" } })).toContain("auditsEmail");
  });
});

describe("the content fixtures", () => {
  it.each(DOCUMENT_NAMES)("%s matches its schema, and its hash and ETag are the ones the website's index lists", (name) => {
    const body = fixtureBody(name);
    expect(DOCUMENT_SCHEMAS[name].safeParse(JSON.parse(body)).success).toBe(true);
    const entry = (JSON.parse(fixtureBody("index")) as { documents: { name: string; sha256: string; etag: string; bytes: number }[] }).documents.find((d) => d.name === name)!;
    const sha256 = createHash("sha256").update(body).digest("hex");
    expect(sha256).toBe(entry.sha256);
    expect(`"${sha256.slice(0, 32)}"`).toBe(entry.etag);
    expect(Buffer.byteLength(body)).toBe(entry.bytes);
  });

  it("lists exactly the documents this server reads", () => {
    const listed = (JSON.parse(fixtureBody("index")) as { documents: { name: string }[] }).documents.map((d) => d.name).sort();
    expect(listed).toEqual([...DOCUMENT_NAMES].sort());
  });
});
