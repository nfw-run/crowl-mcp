import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { content } from "./content/index.js";
import { debug, warn } from "./core/diagnostics.js";
import { shutdownAnalytics } from "./mcp/analytics.js";
import { DEADLINE_MS } from "./core/requestContext.js";
import { checkCatalogDrift } from "./core/auditTools.js";
import { authenticate, mcpHandler, needsCredential } from "./mcp/route.js";
import type { McpCaller } from "./mcp/auth.js";
import { PUBLIC_ORIGIN, addressDrift } from "./mcp/keysUrl.js";
import { discoveryResponse } from "./mcp/discovery.js";
import { VERSION } from "./version.js";

/**
 * The server: plain `node:http`, no framework. It answers `/` (the MCP endpoint, the website's
 * route, `mcp/route.ts`), `GET /healthz`, the icons (`/favicon.ico`, `/favicon.svg`, `/apple-touch-icon.png`,
 * `/icon.png`) and the OAuth discovery documents and server card (`mcp/discovery.ts`); everything else is a JSON 404.
 * A request is turned into a web standard `Request` and the answer written
 * back, so the MCP transport is the SDK's own and the behaviour is the
 * website's route's.
 *
 * The credential of a call is checked before its body is read (a call with none,
 * or a bad one, is answered without reading what it sent), and the body is read up
 * to `MAX_BODY_BYTES` (a bigger one is a 413). Every answer carries
 * `Cache-Control: no-store`, except the discovery documents, which are public and
 * carry their own. nginx serves the public address straight to this process. Nothing here prints anything, and nothing reports a header,
 * a query string (`?key=` carries an API key) or a body (see `core/diagnostics.ts`).
 */

/** The largest request body accepted: 1 MB. A JSON-RPC call is a few hundred bytes. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Most connections open at once (`MAX_CONNECTIONS`): a flood is refused at the socket instead of held in memory. */
const DEFAULT_MAX_CONNECTIONS = 1024;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

const notFound = () =>
  json(404, { error: "not_found", error_description: "This server answers its root (the MCP endpoint), /healthz and the OAuth discovery documents only." });

/**
 * The icons clients show beside the server (Claude reads the favicon of the connector's address). The files are
 * `assets/` at the package root, one level above `src` and `dist` alike, and are read once, on first use.
 */
const ICONS: Record<string, { file: string; type: string; svg?: boolean }> = {
  "/favicon.ico": { file: "favicon.ico", type: "image/x-icon" },
  "/favicon.svg": { file: "crowl-icon.svg", type: "image/svg+xml", svg: true },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/icon.png": { file: "icon-512.png", type: "image/png" },
};
const iconCache = new Map<string, Buffer>();

function iconResponse(pathname: string): Response | null {
  const icon = ICONS[pathname];
  if (!icon) return null;
  let bytes = iconCache.get(icon.file);
  if (!bytes) {
    bytes = readFileSync(new URL(`../assets/${icon.file}`, import.meta.url));
    iconCache.set(icon.file, bytes);
  }
  const headers: Record<string, string> = {
    "Content-Type": icon.type,
    "Content-Length": String(bytes.length),
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
  };
  if (icon.svg) headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'";
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

/** `/mcp` is not an endpoint here: this server's address is its host root. No redirect, so a client sees the mistake. */
const movedEndpoint = () =>
  json(404, { ok: false, error: "The MCP endpoint is the host root, not /mcp.", endpoint: PUBLIC_ORIGIN });

const tooLarge = () =>
  json(413, { error: "payload_too_large", error_description: `The request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.` }, { Connection: "close" });

/** Headers that belong to one hop and mean nothing to the handler. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "proxy-connection"]);

/** The body of a request, or `null` when it is over the limit. */
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function requestOf(req: IncomingMessage, url: URL, body: Buffer | undefined, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  return new Request(url, { method: req.method, headers, body: body && body.length > 0 ? new Uint8Array(body) : undefined, signal });
}

/** Writes a web standard `Response` to the socket: status, headers, then the body (streamed only for an event stream). */
async function send(res: ServerResponse, response: Response, withBody: boolean, keepCaching = false): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  // Whatever the handler said: nothing this server answers may be cached, but the public discovery documents (`keepCaching`).
  if (!keepCaching) res.setHeader("Cache-Control", "no-store");
  if (!response.body || !withBody) {
    res.end();
    return;
  }
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    // A stream that fails half way, or a client that leaves, ends the socket instead of leaking either side.
    await pipeline(Readable.fromWeb(response.body as never), res).catch(() => res.destroy());
    return;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  res.setHeader("Content-Length", bytes.length);
  res.end(bytes);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    return send(res, notFound(), true);
  }

  if (url.pathname === "/healthz" && (method === "GET" || method === "HEAD")) {
    return send(res, json(200, { ok: true, version: VERSION }), method === "GET");
  }
  const discovery = discoveryResponse(method, url.pathname);
  if (discovery) {
    // A request that comes with a body (a POST to /register) is not read: answer, close, drop the rest.
    if (Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"] !== undefined) {
      discovery.headers.set("Connection", "close");
      res.once("finish", () => req.destroy());
    }
    return send(res, discovery, method !== "HEAD", true);
  }
  if (url.pathname === "/mcp" || url.pathname === "/mcp/") return send(res, movedEndpoint(), method !== "HEAD");
  if (method === "GET" || method === "HEAD") {
    const icon = iconResponse(url.pathname);
    if (icon) return send(res, icon, method === "GET", true);
  }
  if (url.pathname !== "/") return send(res, notFound(), method !== "HEAD");

  const arrivedAt = Date.now();
  const aborted = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) aborted.abort();
  });

  // The credential first: a call that has none, or a bad one, is answered without its body being read.
  let caller: Awaited<ReturnType<typeof authenticate>> | undefined;
  if (needsCredential(method)) {
    caller = await authenticate(requestOf(req, url, undefined, aborted.signal));
    if (caller instanceof Response) {
      const hasBody = Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"] !== undefined;
      if (hasBody) {
        // The upload is not wanted: answer, close the connection, drop the rest.
        caller.headers.set("Connection", "close");
        res.once("finish", () => req.destroy());
      }
      return send(res, caller, true);
    }
  }

  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const read = await readBody(req);
    if (read === null) {
      // Answer first, then drop the rest of the upload.
      res.once("finish", () => req.destroy());
      return send(res, tooLarge(), true);
    }
    body = read;
  }

  const response = await mcpHandler(requestOf(req, url, body, aborted.signal), { caller: caller as McpCaller | undefined, arrivedAt });
  await send(res, response, method !== "HEAD");
}

/** The HTTP server, not yet listening. */
export function createHttpServer(): Server {
  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      warn("request_failed", {}, err instanceof Error ? err.message : "unknown error");
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "internal_error" }));
      } else {
        res.destroy();
      }
    });
  });
  // Behind a reverse proxy: keep idle connections open longer than the proxy does, so it never reuses a closed one.
  server.keepAliveTimeout = 65_000;
  // A request's headers must arrive in 20 seconds, and the whole request (its body too) in 140: a client that drips bytes holds
  // a socket for that long at most. 140 is above the call's own deadline (`DEADLINE_MS`) plus the time to read the body.
  server.headersTimeout = 20_000;
  server.requestTimeout = DEADLINE_MS + 20_000;
  server.maxConnections = Number(process.env.MAX_CONNECTIONS) > 0 ? Number(process.env.MAX_CONNECTIONS) : DEFAULT_MAX_CONNECTIONS;
  return server;
}

/** Listens, and resolves once it does. `port: 0` takes a free port (the tests). */
export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Fetches every content document once and says what is off, without ever failing the start. */
async function warmContent(): Promise<void> {
  try {
    const missing = await content.warm();
    // Not loaded: fetched on first use. The names stay local; the event carries how many.
    if (missing.length > 0) warn("content_not_loaded_at_start", { count: missing.length }, missing.join(", "));
    else {
      const catalog = checkCatalogDrift(await content.get("audit-checks"));
      if (catalog) warn("content_catalog_drift", {}, catalog);
      const addresses = addressDrift(await content.get("site"));
      if (addresses) warn("content_address_drift", {}, addresses);
    }
  } catch (err) {
    warn("content_check_failed", {}, err instanceof Error ? err.message : "unknown error");
  }
}

/** Starts the server from the environment (`HOST`, `PORT`) and keeps it up until SIGTERM or SIGINT. `main.ts` calls it. */
export async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || "127.0.0.1";
  const port = Number(process.env.PORT) || 3100;
  if (!process.env.MCP_SERVER_API_TOKEN) warn("backend_token_missing");
  const server = createHttpServer();
  await listen(server, port, host);
  debug(`crowl-mcp ${VERSION} listening on http://${host}:${port}`);
  void warmContent();
  // Send what PostHog still holds, then go.
  const stop = () => server.close(() => void shutdownAnalytics().finally(() => process.exit(0)));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  watchForFaults();
}

/**
 * A promise nobody handled is reported (`unhandled_rejection`, a code and nothing
 * else: never the reason, which may hold what a caller typed) and the process
 * carries on: it holds no state a stray rejection can corrupt. An exception
 * nobody caught may leave it in an unknown state, so it is reported, what is
 * queued is sent, and the process exits for pm2 to start it again.
 */
export function watchForFaults(): void {
  process.on("unhandledRejection", (reason) => warn("unhandled_rejection", {}, reason));
  process.on("uncaughtException", (err) => {
    warn("uncaught_exception", {}, err);
    // Never wait on the analytics for more than a moment: the process is already unsure of itself.
    setTimeout(() => process.exit(1), 3_000).unref();
    void shutdownAnalytics().finally(() => process.exit(1));
  });
}
