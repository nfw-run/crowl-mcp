import { AwsClient } from "aws4fetch";
import type { PublicScanScreenshot } from "./dashboardApi.js";
import { readCapped, screenshotKey } from "../mcp/auditScreenshots.js";

/**
 * Where a public audit's screenshots live: a PRIVATE Cloudflare R2 bucket, read
 * over its S3 API with a read-only token (`R2_CROWL_AUDIT_SCREENSHOTS_*`). The
 * object key is `screenshots/<sha256>.<ext>`. Unset, `screenshotSource`
 * is null and the tool says screenshots are not available on this server.
 * Requests are signed with `aws4fetch` (region `auto`, path style).
 */
export function screenshotConfig() {
  const endpoint = process.env.R2_CROWL_AUDIT_SCREENSHOTS_URL?.trim().replace(/\/+$/, "") ?? "";
  const bucket = process.env.R2_CROWL_AUDIT_SCREENSHOTS_BUCKET?.trim() || "crowl-audit-screenshots";
  const accessKeyId = process.env.R2_CROWL_AUDIT_SCREENSHOTS_R_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = process.env.R2_CROWL_AUDIT_SCREENSHOTS_R_SECRET_ACCESS_KEY?.trim() ?? "";
  if (!endpoint || !accessKeyId || !secretAccessKey) return null;
  return { endpoint, bucket, accessKeyId, secretAccessKey };
}

/** Reads one image from the bucket; null when the bucket is not configured. */
export function screenshotSource(signal?: AbortSignal) {
  const config = screenshotConfig();
  if (!config) return null;
  // One retry, soon: aws4fetch's default (10, backing off) would hold a refused read until the tool's deadline.
  const client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: "s3", region: "auto", retries: 1, initRetryMs: 200 });
  return async (shot: PublicScanScreenshot): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string; status?: number }> => {
    const key = screenshotKey(shot);
    if (!key) return { ok: false, status: 404, error: "This image is not available." };
    let response: Response;
    try {
      response = await client.fetch(`${config.endpoint}/${config.bucket}/${key}`, { method: "GET", signal });
    } catch {
      return { ok: false, status: 503, error: "The screenshot store cannot be reached right now." };
    }
    if (response.status === 404) return { ok: false, status: 404, error: "The image is no longer in the store." };
    if (!response.ok) return { ok: false, status: 502, error: "The screenshot store refused the read." };
    try {
      const bytes = await readCapped(response);
      if (!bytes) return { ok: false, status: 413, error: "The stored image is too large to return." };
      return { ok: true, bytes };
    } catch {
      return { ok: false, status: 503, error: "The screenshot store cannot be reached right now." };
    }
  };
}
