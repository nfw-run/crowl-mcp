import { readFileSync } from "node:fs";

/**
 * The server's version: the `version` of package.json, the one place it is
 * written. src/ and dist/ both sit one level under the package root, so the
 * same relative path finds it in development, in the tests and in a build.
 */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;
