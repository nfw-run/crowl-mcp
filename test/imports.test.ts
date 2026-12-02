import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The server is its own project: nothing under src/ may import the website, or
 * anything but its own files, `node:` modules and the packages it is built
 * on (the MCP SDK, zod, and posthog-node and @posthog/mcp for the analytics).
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });

const IMPORT = /(?:^|\n)\s*(?:import|export)\s[^"';]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

const specifiersOf = (text: string): string[] => [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]);

const ALLOWED_PACKAGES = [/^@modelcontextprotocol\/sdk(\/|$)/, /^zod$/, /^posthog-node$/, /^@posthog\/mcp$/, /^sharp$/, /^aws4fetch$/];

describe("src/ imports", () => {
  const sources = files(SRC);

  it("finds the sources", () => {
    expect(sources.length).toBeGreaterThan(20);
  });

  it.each(sources.map((file) => [relative(SRC, file), file]))("%s imports only src/, node:, the SDK, zod, sharp, aws4fetch and the PostHog packages", (_name, file) => {
    for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        expect(relative(SRC, target).startsWith(".."), `${specifier} leaves src/`).toBe(false);
        continue;
      }
      expect(ALLOWED_PACKAGES.some((pattern) => pattern.test(specifier)), `${specifier} is not an allowed import`).toBe(true);
    }
  });

  it("never refers to the website's alias paths or its repository", () => {
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      expect(text, relative(SRC, file)).not.toMatch(/from\s*["'](?:@\/|@configs\/|next\/)/);
      expect(text, relative(SRC, file)).not.toMatch(/agency-nfw-website/);
    }
  });

  it("the import pattern sees what it should", () => {
    expect(specifiersOf('import { a } from "x";\nimport type { B } from "../y.js";\nexport { c } from "z";\nconst m = await import("w");')).toEqual(["x", "../y.js", "z", "w"]);
  });
});
