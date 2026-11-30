import { beforeEach, vi } from "vitest";
import { clearFetchCache } from "../src/core/cache.js";
import { useContentFixtures } from "./helpers/content.js";
import { optOut } from "./helpers/optOut.js";

/**
 * Every test starts from the same ground: the content documents are the
 * fixtures, and nothing the previous test kept in memory (dashboard reads,
 * recognised credentials, opt out answers) is still there. The one opted out
 * site of the suites, `optout.example`, is the backend's (see `helpers/optOut.ts`). A suite that needs other documents calls `useContentFixtures`.
 */
beforeEach(async () => {
  clearFetchCache();
  optOut.reset();
  // Imported here, not at the top: a suite mocks `core/backend.js` for `auth.js`, and a module this file loaded first would keep the real one.
  (await import("../src/mcp/auth.js")).clearCredentialCache();
  (await import("../src/core/optOut.js")).clearOptOutCache();
  useContentFixtures();
});

/**
 * A suite stubs the dashboard with `vi.stubGlobal("fetch", ...)`, often several
 * times in one test with other answers. The server keeps scan reads for an hour
 * (`core/cache.ts`), so a new stub must start from an empty cache, or the test
 * would read what the previous stub answered.
 */
const stubGlobal = vi.stubGlobal.bind(vi);
vi.stubGlobal = ((name: string, value: unknown) => {
  if (name === "fetch") clearFetchCache();
  return stubGlobal(name, value);
}) as typeof vi.stubGlobal;
