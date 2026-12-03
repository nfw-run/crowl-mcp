import sharp, { type Sharp } from "sharp";
import type { PublicScanScreenshot, PublicScanScreenshots } from "../core/dashboardApi.js";

/**
 * The images of `get_audit_screenshot`. A model reads WebP and JPEG, not the AVIF
 * the store usually holds, and a phone-width page can be thousands of pixels
 * tall: every image is decoded, resized to at most `MAX_EDGE` px on its long
 * side and answered as WebP, and a full page is cut into tiles of at most
 * `TILE_HEIGHT` px, one per call. Where the bytes come from (the private R2
 * bucket, or the dashboard) is the caller's `ImageSource`; the rendering is the
 * same in both copies of the server.
 */

export type ScreenshotKind = "final" | "fullPage" | "filmstrip" | "favicon";
export type ImageBlock = { data: string; mimeType: "image/webp" };
export type ImageSource = (shot: PublicScanScreenshot) => Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string; status?: number }>;

export const MAX_EDGE = 1568;
export const TILE_HEIGHT = 1200;
export const FILMSTRIP_MAX_FRAMES = 10;
const FRAME_HEIGHT = 320;
const QUALITY = 80;
/** A stored image bigger than this is not decoded. */
export const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
/** Decoded pixels a stored image may have (a 412 px wide page of 30,000 px is 12 MP): sharp's default is 268 MP. */
export const MAX_INPUT_PIXELS = 50_000_000;
/** An answer's image, base64 encoded, is re-encoded smaller above this many characters. */
export const MAX_BASE64_CHARS = 900 * 1024;
/** Renders at once in this process; the others wait up to `RENDER_WAIT_MS`, then are told to retry. */
export const MAX_CONCURRENT_RENDERS = 2;
export const RENDER_WAIT_MS = 5000;

// A page's pixels are decoded once per call: no cache of decoded files between calls (memory of a small VPS process).
sharp.cache(false);

const INPUT = { limitInputPixels: MAX_INPUT_PIXELS, sequentialRead: true } as const;
const SHA256 = /^[0-9a-f]{64}$/;
const FORMATS = new Set(["avif", "webp", "jpeg", "png", "ico", "gif", "svg"]);
/** The longest side of a rendered favicon. */
export const FAVICON_MAX_EDGE = 256;

/** True when the id and the format of a stored image are well formed: only then is a key or a URL built from them. */
export function isValidShot(shot: { sha256?: unknown; format?: unknown } | null | undefined): shot is Pick<PublicScanScreenshot, "sha256" | "format"> {
  return !!shot && typeof shot.sha256 === "string" && SHA256.test(shot.sha256) && typeof shot.format === "string" && FORMATS.has(shot.format);
}

/** The object key of an image in the bucket: `screenshots/<sha256>.<ext>`; `null` for an id or format that is not valid. */
export function screenshotKey(shot: Pick<PublicScanScreenshot, "sha256" | "format">): string | null {
  if (!isValidShot(shot)) return null;
  const ext = shot.format === "jpeg" ? "jpg" : shot.format;
  return `screenshots/${shot.sha256}.${ext}`;
}

/**
 * The body of a response, read with a cap on what is really downloaded (the
 * API's `bytes` is not trusted): `null` when it is over `cap`.
 */
export async function readCapped(response: Response, cap = MAX_SOURCE_BYTES): Promise<Buffer | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

/** WebP of a pipeline whose base64 stays under `MAX_BASE64_CHARS`: lower quality first, then smaller. */
async function toWebp(pipeline: Sharp): Promise<ImageBlock> {
  let buffer = await pipeline.clone().webp({ quality: QUALITY }).toBuffer();
  for (const quality of [60, 40, 25]) {
    if (Math.ceil((buffer.length * 4) / 3) <= MAX_BASE64_CHARS) break;
    buffer = await pipeline.clone().webp({ quality }).toBuffer();
  }
  while (Math.ceil((buffer.length * 4) / 3) > MAX_BASE64_CHARS) {
    const meta = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!meta.width || meta.width < 200) throw new Error("image cannot be made small enough");
    buffer = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS }).resize({ width: Math.floor(meta.width * 0.75) }).webp({ quality: 40 }).toBuffer();
  }
  return { data: buffer.toString("base64"), mimeType: "image/webp" };
}

/** At most `MAX_CONCURRENT_RENDERS` renders run at once; a caller waits `waitMs` for a place, else gets `null`. */
let running = 0;
const waiting: (() => void)[] = [];
async function acquire(waitMs: number): Promise<boolean> {
  if (running < MAX_CONCURRENT_RENDERS) {
    running++;
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      running++;
      resolve(true);
    };
    const timer = setTimeout(() => {
      const at = waiting.indexOf(wake);
      if (at >= 0) waiting.splice(at, 1);
      resolve(false);
    }, waitMs);
    waiting.push(wake);
  });
}
function release() {
  running--;
  waiting.shift()?.();
}

type Rendered =
  | {
      ok: true;
      images: ImageBlock[];
      shows: string;
      part?: number;
      parts?: number;
      width?: number;
      height?: number;
      frames?: { timingMs: number | null }[];
      /** A favicon stored as ICO is not rendered (sharp cannot decode it): its format and the API's relative `url`. */
      format?: string;
      url?: string;
    }
  | { ok: false; error: string; status?: number };

async function load(source: ImageSource, shot: PublicScanScreenshot) {
  if (!isValidShot(shot)) return { ok: false as const, error: "This image is not available.", status: 404 };
  const got = await source(shot);
  if (!got.ok) return got;
  if (got.bytes.length > MAX_SOURCE_BYTES) return { ok: false as const, error: "The stored image is too large to return.", status: 413 };
  return got;
}

export async function renderScreenshot(
  screenshots: PublicScanScreenshots,
  { image, part, source, waitMs = RENDER_WAIT_MS }: { image: ScreenshotKind; part?: number; source: ImageSource; waitMs?: number },
): Promise<Rendered> {
  if (!(await acquire(waitMs))) return { ok: false, status: 503, error: "Busy rendering other screenshots: try again in a few seconds." };
  try {
    return await render(screenshots, { image, part, source });
  } catch {
    return { ok: false, error: "The image could not be decoded." };
  } finally {
    release();
  }
}

async function render(screenshots: PublicScanScreenshots, { image, part, source }: { image: ScreenshotKind; part?: number; source: ImageSource }): Promise<Rendered> {
  {
    if (image === "favicon") {
      const shot = screenshots.favicon;
      if (!shot) return { ok: false, error: "This audit has no favicon." };
      if (!isValidShot(shot)) return { ok: false, error: "This image is not available.", status: 404 };
      if (shot.format === "ico") {
        return {
          ok: true,
          images: [],
          shows: "The page's favicon is stored as ICO, a format this server cannot render: it is not returned as an image. Open the url to see it.",
          format: "ico",
          url: shot.url,
          width: shot.width ?? undefined,
          height: shot.height ?? undefined,
        };
      }
      const got = await load(source, shot);
      if (!got.ok) return got;
      // An SVG is rasterised at a density that gives a sharp 256 px, then scaled down to fit.
      const input = shot.format === "svg" ? { ...INPUT, density: 384 } : INPUT;
      const out = await toWebp(sharp(got.bytes, input).rotate().resize({ width: FAVICON_MAX_EDGE, height: FAVICON_MAX_EDGE, fit: "inside", withoutEnlargement: shot.format !== "svg" }));
      return { ok: true, images: [out], shows: "The page's favicon (the small icon browsers show on the tab), at most 256 px.", format: shot.format };
    }

    if (image === "final") {
      const shot = screenshots.final;
      if (!shot) return { ok: false, error: "This audit has no final screenshot." };
      const got = await load(source, shot);
      if (!got.ok) return got;
      const out = await toWebp(sharp(got.bytes, INPUT).rotate().resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside", withoutEnlargement: true }));
      return { ok: true, images: [out], shows: "The page as it looked when it finished loading (the last frame of the load).", frames: [{ timingMs: shot.timingMs }] };
    }

    if (image === "filmstrip") {
      const all = screenshots.thumbnails ?? [];
      if (all.length === 0) return { ok: false, error: "This audit has no filmstrip frames." };
      // At most 10 frames, evenly spread, the first and the last kept.
      const picked =
        all.length <= FILMSTRIP_MAX_FRAMES
          ? all
          : Array.from({ length: FILMSTRIP_MAX_FRAMES }, (_, i) => all[Math.round((i * (all.length - 1)) / (FILMSTRIP_MAX_FRAMES - 1))]!);
      const frames: { input: Buffer; width: number }[] = [];
      for (const shot of picked) {
        const got = await load(source, shot);
        if (!got.ok) return got;
        const buffer = await sharp(got.bytes, INPUT).rotate().resize({ height: FRAME_HEIGHT, withoutEnlargement: false }).png().toBuffer();
        frames.push({ input: buffer, width: (await sharp(buffer, INPUT).metadata()).width ?? 0 });
      }
      const width = frames.reduce((sum, f) => sum + f.width, 0);
      let left = 0;
      const sheet = sharp({ create: { width, height: FRAME_HEIGHT, channels: 3, background: "#ffffff" } }).composite(
        frames.map((f) => {
          const placed = { input: f.input, left, top: 0 };
          left += f.width;
          return placed;
        }),
      );
      const flat = await sheet.png().toBuffer();
      const out = await toWebp(sharp(flat, INPUT).resize({ width: MAX_EDGE, withoutEnlargement: true }));
      return {
        ok: true,
        images: [out],
        shows: `The load of the page as ${picked.length} frames side by side, left to right, in the order they were captured (timingMs of each is in frames).`,
        frames: picked.map((s) => ({ timingMs: s.timingMs })),
      };
    }

    const shot = screenshots.fullPage;
    if (!shot) return { ok: false, error: "This audit has no full page screenshot." };
    const got = await load(source, shot);
    if (!got.ok) return got;
    // Only the tile asked for is decoded to pixels: resized to a width a model can read, then cut.
    const meta = await sharp(got.bytes, INPUT).metadata();
    if (!meta.width || !meta.height) return { ok: false, error: "The image could not be decoded." };
    const outWidth = Math.min(meta.width, MAX_EDGE);
    const outHeight = Math.max(1, Math.round((meta.height * outWidth) / meta.width));
    const info = { width: outWidth, height: outHeight };
    const parts = Math.max(1, Math.ceil(info.height / TILE_HEIGHT));
    const wanted = part ?? 1;
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > parts) {
      return { ok: false, error: `This full page screenshot has ${parts} part${parts === 1 ? "" : "s"}: ask for part 1 to ${parts}.` };
    }
    const top = (wanted - 1) * TILE_HEIGHT;
    const height = Math.min(TILE_HEIGHT, info.height - top);
    const out = await toWebp(
      sharp(got.bytes, INPUT).resize({ width: info.width, height: info.height, fit: "fill" }).removeAlpha().extract({ left: 0, top, width: info.width, height }),
    );
    return {
      ok: true,
      images: [out],
      shows: `The whole page once loaded, at a phone's width, from top to bottom: part ${wanted} of ${parts} (pixels ${top} to ${top + height} of ${info.height}).`,
      part: wanted,
      parts,
      width: info.width,
      height: info.height,
    };
  }
}
