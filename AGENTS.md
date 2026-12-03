# AGENTS.md

Rules for anyone (human or agent) changing this MCP server.

## Layout

- `src/mcp/definitions.ts`: each tool's name, description and input schema (`MCP_TOOLS`).
- `src/mcp/tools.ts` (plus `auditExtras.ts`, `auditScreenshots.ts`, `src/core/*`): the handlers.
- `src/mcp/server.ts`: registration. `src/mcp/route.ts`: the `/mcp` route (`mcpHandler`).
- `test/`: vitest. `test/setup.ts` resets caches and fixtures before each test; `test/helpers/` has the fake backend and opt out helpers.

## Every tool has its own test file

Each tool in `MCP_TOOLS` has `test/tools/<tool_name>.test.ts`. `test/tool-coverage.test.ts` fails when one is missing, or when a file is left for a tool that no longer exists.

When you add a tool, add its test file in the same change. When you change a tool, update its file. The file covers:

1. **Expected behavior:** the happy path and the exact output shape (text content and `structuredContent`), each locale.
2. **Input edge cases:** missing, empty, oversized and malformed values, schema boundaries (min/max length, enums, integers), unicode, and for URLs or domains: odd schemes, ports, paths, `www`, uppercase, IDN.
3. **Upstream failures:** dashboard/backend 4xx, 5xx, 429 (with `Retry-After` from the body and the header), 503 maintenance, network errors, a hung upstream past the request deadline, non-JSON or wrong-shaped bodies. Failures are not cached.
4. **Opt out** (tools that touch a site): an opted-out site is refused in every spelling, before any dashboard call.
5. **Auth and ownership** (tools that need them): missing or wrong credentials get 401; owner-only data (domains, vulnerabilities, security report) never reaches anyone else.
6. **Through `/mcp`:** a `tools/call` via `mcpHandler`, invalid arguments rejected before any upstream call.

Everything is mocked: no test reaches the network. A suspected bug you cannot fix in the same change is written as an `it.fails(...)` test asserting the correct behavior, with a `// BUG: <one line>` comment above it. Fixing the bug makes that test fail, so turn it into a plain `it(...)` at that point.

If you work with sub-agents, the usual way to write these files is one agent per tool, each writing only its own `test/tools/<tool>.test.ts`.

## Before pushing

`npm install` installs the git hooks (lefthook, `lefthook.yml`). The pre-push hook runs `npm run typecheck` and `npm test`: if either fails, the push is refused. Do not bypass it (`--no-verify`, `LEFTHOOK=0`); fix the failure instead.

Also keep in step with a tool change: `README.md`, `server.json` and `test/fixtures/website-definitions.json` (checked by `test/definitions-parity.test.ts` and `test/readme.test.ts`).

## Commits

One-line commit messages. No `Co-Authored-By` trailer.
