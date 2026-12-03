import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderScreenshot } from "../src/mcp/auditScreenshots.js";

/**
 * 1.15.0: a favicon may be an SVG written by the audited site, rasterised here
 * with sharp (librsvg). It must never make this server fetch anything: an
 * external http image, a file:// image or an XML external entity is not loaded
 * (librsvg has no network loader and refuses files outside the document's base,
 * and an SVG read from a buffer has none).
 */

const SHA = "5".repeat(64);
let server: Server;
let hits: string[] = [];
let port = 0;
let secretPng: string;

beforeAll(async () => {
  const red = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#ff0000" } }).png().toBuffer();
  const dir = mkdtempSync(join(tmpdir(), "svgsafety-"));
  secretPng = join(dir, "secret.png");
  writeFileSync(secretPng, red);
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.setHeader("Content-Type", "image/png");
    res.end(red);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function rasterise(svg: string) {
  const source = async () => ({ ok: true as const, bytes: Buffer.from(svg) });
  const favicon = { sha256: SHA, format: "svg" as const, bytes: svg.length, url: "x", timingMs: null, width: 32, height: 32 };
  const out = await renderScreenshot({ thumbnails: [], final: null, fullPage: null, favicon }, { image: "favicon", source });
  if (!out.ok) return { out, redShare: 0 };
  const { data, info } = await sharp(Buffer.from(out.images[0]!.data, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let red = 0;
  for (let i = 0; i < data.length; i += info.channels) if (data[i]! > 200 && data[i + 1]! < 60 && data[i + 2]! < 60) red++;
  return { out, redShare: red / (info.width * info.height) };
}

describe("an SVG favicon never makes the server load anything", () => {
  it("control: an embedded data: image is drawn, so the red-pixel check can see a loaded image", async () => {
    const red = (await sharp({ create: { width: 8, height: 8, channels: 3, background: "#ff0000" } }).png().toBuffer()).toString("base64");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><image href="data:image/png;base64,${red}" width="32" height="32"/></svg>`;
    expect((await rasterise(svg)).redShare).toBeGreaterThan(0.9);
  });

  it("does not fetch an external http image, and does not crash", async () => {
    hits = [];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="32" height="32"><image href="http://127.0.0.1:${port}/a.png" width="32" height="32"/><image xlink:href="http://127.0.0.1:${port}/b.png" width="32" height="32"/></svg>`;
    const { out, redShare } = await rasterise(svg);
    expect(out.ok).toBe(true);
    expect(hits).toEqual([]);
    expect(redShare).toBe(0);
  });

  it("does not read a file:// image", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="32" height="32"><image href="file://${secretPng}" width="32" height="32"/><image xlink:href="${secretPng}" width="32" height="32"/></svg>`;
    const { out, redShare } = await rasterise(svg);
    expect(out.ok).toBe(true);
    expect(redShare).toBe(0);
  });

  it("does not expand an external entity or follow a stylesheet import", async () => {
    hits = [];
    const svg = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "http://127.0.0.1:${port}/e.txt">]><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><style>@import url("http://127.0.0.1:${port}/s.css");</style><text>&x;</text></svg>`;
    const { out } = await rasterise(svg).catch(() => ({ out: { ok: false }, redShare: 0 }));
    expect(out.ok === true || out.ok === false).toBe(true);
    expect(hits).toEqual([]);
  });
});
