import { readFileSync } from "node:fs";
import { createContentClient, type ContentClient } from "../../src/content/client.js";
import { setContentClient } from "../../src/content/index.js";
import type { DocumentName, Documents } from "../../src/content/schemas.js";

/**
 * The content documents as the website's builders produced them
 * (test/fixtures/content/, refreshed with `npm run fixtures:content`), served to
 * the content client through a fake `fetch`, so no test reaches the network.
 */

const FIXTURES = new URL("../fixtures/content/", import.meta.url);

/** The raw body of a fixture. */
export const fixtureBody = (name: string): string => readFileSync(new URL(`${name}.json`, FIXTURES), "utf8");

/** A fixture parsed, typed as the client hands it out. */
export const fixture = <N extends DocumentName>(name: N): Documents[N] => JSON.parse(fixtureBody(name)) as Documents[N];

/** Changes to a document, as a function of the fixture: `{ contact: (doc) => ({ ...doc, limits: { ...doc.limits, message: 10 } }) }`. */
export type Overrides = { [N in DocumentName]?: (document: Documents[N]) => unknown };

/** A `fetch` that serves the fixtures at `/api/mcp-content/v1/<name>.json`, with an ETag and a `max-age` of 300. */
export function fixtureFetch(overrides: Overrides = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const name = new URL(String(input)).pathname.split("/").pop()!.replace(/\.json$/, "") as DocumentName;
    const modify = overrides[name] as ((document: unknown) => unknown) | undefined;
    const body = modify ? JSON.stringify(modify(fixture(name))) : fixtureBody(name);
    return new Response(body, {
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300", ETag: `"fixture-${name}"` },
    });
  }) as typeof fetch;
}

/** Installs a content client that reads the fixtures (with `overrides`), and returns it. */
export function useContentFixtures(overrides: Overrides = {}): ContentClient {
  const client = createContentClient({ baseUrl: "https://content.test", fetch: fixtureFetch(overrides) });
  setContentClient(client);
  return client;
}
