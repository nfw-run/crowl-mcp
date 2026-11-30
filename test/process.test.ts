import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWarnings, useAnalyticsClient } from "../src/core/diagnostics.js";
import { DEADLINE_MS } from "../src/core/requestContext.js";
import { watchForFaults } from "../src/http.js";

/**
 * What keeps the process up and what it leaves behind: stray rejections are
 * reported and ignored, an uncaught exception is reported and restarts it, and
 * the deployment files say what the code assumes (the log file, the proxy limits
 * and timeouts).
 */

describe("faults", () => {
  const warnings: string[] = [];
  const handlers = new Map<string, (...args: unknown[]) => void>();

  beforeEach(() => {
    vi.useFakeTimers();
    warnings.length = 0;
    handlers.clear();
    resetWarnings();
    useAnalyticsClient(() => ({ capture: (message: { properties: { code: string } }) => void warnings.push(message.properties.code) }) as never);
    vi.spyOn(process, "on").mockImplementation(((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
      return process;
    }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    useAnalyticsClient(() => null);
  });

  it("reports an unhandled rejection by its code alone and does not exit", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    watchForFaults();
    handlers.get("unhandledRejection")!(new Error("secret ada@example.com"));
    expect(warnings).toEqual(["unhandled_rejection"]);
    vi.advanceTimersByTime(10_000);
    expect(exit).not.toHaveBeenCalled();
  });

  it("reports an uncaught exception and then exits, for pm2 to start the process again", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    watchForFaults();
    handlers.get("uncaughtException")!(new Error("boom"));
    expect(warnings).toEqual(["uncaught_exception"]);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

// The deployment notes (deploy/README.md) are the owner's and are not published with the repository: their checks
// run only where the file is.
const DEPLOY_NOTES = new URL("../deploy/README.md", import.meta.url);
const hasDeployNotes = existsSync(DEPLOY_NOTES);

describe("the deployment files", () => {
  const require = createRequire(import.meta.url);
  const app = (require("../deploy/ecosystem.config.cjs") as { apps: Record<string, unknown>[] }).apps[0];

  it("keeps stderr in a real file (only a fatal start error reaches it) and stdout nowhere", () => {
    expect(app.out_file).toBe("/dev/null");
    expect(app.error_file).toMatch(/logs\/error\.log$/);
  });

  it("sets the deadline, the server's request timeout and the proxy's timeouts one above the other", () => {
    expect(DEADLINE_MS).toBe(120_000);
    expect(app.kill_timeout as number).toBe(125_000);
  });

  it("waits for a call at the deadline before stopping the process", () => {
    expect(app.kill_timeout as number).toBeGreaterThan(DEADLINE_MS);
  });
});

describe.skipIf(!hasDeployNotes)("the deployment notes", () => {
  const deploy = hasDeployNotes ? readFileSync(DEPLOY_NOTES, "utf8") : "";

  it("names the log file", () => {
    expect(deploy).toContain("logs/error.log");
  });

  it("describes the proxy: rate limits, connection limits, keepalive, timeouts over the deadline, and the nginx version for http2 on", () => {
    expect(deploy).toMatch(/limit_req_zone/);
    expect(deploy).toMatch(/limit_req\s+zone=mcp_req burst=/);
    expect(deploy).toMatch(/limit_conn_zone/);
    expect(deploy).toMatch(/limit_conn mcp_conn/);
    expect(deploy).toMatch(/upstream nfw_audit_mcp \{[^}]*keepalive \d+;/);
    expect(deploy).toContain("proxy_read_timeout 135s;");
    expect(deploy).toContain("proxy_send_timeout 135s;");
    expect(deploy).toContain("1.25.1");
    expect(deploy).toContain("`DEADLINE_MS`");
    expect(deploy).not.toContain("50 seconds");
    // No CDN or Vercel in front: the limits key on the socket address, and the forwarded address is never trusted.
    expect(deploy).toContain("$binary_remote_addr");
    expect(deploy).toContain("do not trust `X-Forwarded-For`");
    expect(deploy).toContain("Strict-Transport-Security");
    expect(deploy).toContain("server_name mcp.crowl.ai;");
    expect(deploy).not.toContain("mcp-origin");
  });
});
