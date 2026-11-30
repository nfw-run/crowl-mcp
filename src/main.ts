import { main } from "./http.js";

/**
 * The program's entry (`npm start`, pm2): starts the server in `http.ts`. Kept
 * apart from it so that importing the server, as the tests do, never starts one.
 */
// The one thing this process may print: a fatal error that stops it at start. In normal operation it writes nothing.
main().catch((err: unknown) => {
  console.error("mcp: could not start:", err instanceof Error ? err.message : "unknown error");
  process.exit(1);
});
