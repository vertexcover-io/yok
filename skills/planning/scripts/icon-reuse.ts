#!/usr/bin/env bun
// Shortlists an app's existing image sets as reuse candidates for each icon in a design export.
// It lists candidates only; whoever reads the list decides.
// Icons are compared by shape, not bytes. Both pictures lose a filled plate behind the glyph and
// are cropped to what they draw. The shape score compares the outline and inner edges on a 32x32
// grid. The glyph score thins the glyph to a 1-pixel centreline on a 64x64 grid and measures how
// far each centreline lies from the other (chamfer distance), so stroke weight and small offsets
// cost little. The score is 0.5 x glyph + 0.5 x shape. A perceptual hash (pHash) of the picture
// on white is reported beside them but does not rank.
// Each icon is ranked twice: with gradients painted black (the gradientsBlack pass), which finds
// most glyphs, and in true colour (the trueColour pass), without which an all-gradient icon such
// as a gold coin becomes a black disc that matches clip-art circles. SVG image sets are drawn the
// same way as the icon in each pass. The top --top of each pass are merged, without duplicates,
// best score first, and lettered A, B, ...
// Usage: icon-reuse.ts --icons DIR --assets DIR [--assets DIR...] --out FILE.json [--top 5]
//   [--cache DIR] [--previews DIR]
// --previews copies each candidate into DIR as a file a browser shows (a PDF becomes a PNG),
// records its file name on the candidate as `preview`, and draws one contact sheet per icon into
// DIR/sheets/: the icon captioned "design", then each candidate captioned with its letter and name.
// Writes { icons: [{ icon, path, sheet?, candidates: [{ letter, name, path, scores, foundBy, file,
// preview? }] }], skipped: [{ path, reason }] }. The image sets' features are cached in --cache
// (default ~/.cache/yok/icon-reuse) by file path, mtime and size.
// Only *.imageset folders are candidates, each by its largest bitmap, else its PDF or SVG.
// Needs ffmpeg for PNG and JPG, and macOS sips for PDF; an image set it cannot read is skipped.
// Exits 0 when the file was written, 2 when the arguments make the run impossible or ffmpeg is
// not on PATH.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { Resvg } from "@resvg/resvg-js";
import { z } from "zod";

const RASTER = new Set([".png", ".jpg", ".jpeg"]);
const VECTOR = new Set([".pdf", ".svg"]);
const SKIP_DIRS = new Set(["Pods", "DerivedData", "build", "node_modules", "Carthage"]);
// Pictures are rendered with their longer side at most this many pixels.
const SIZE = 256;
// Icons are cropped and scaled to CANVAS before edges are taken, so resolution does not matter;
// shapes are then compared on a MASK x MASK grid.
const CANVAS = 96;
const MASK = 32;
// The glyph grid; chamfer distances are capped at GLYPH_CAP pixels so one stray part does not
// dominate, and exp(-distance / GLYPH_TAU) gives 1 for identical glyphs, about 0.5 at 2 pixels.
const GLYPH = 64;
const GLYPH_CAP = 10;
const GLYPH_TAU = 3;
const GLYPH_WEIGHT = 0.5;
const CACHE_VERSION = 5;
const PASSES = ["gradientsBlack", "trueColour"] as const;
type Pass = (typeof PASSES)[number];
const FILE_TYPES = ["png", "jpg", "pdf", "svg"] as const;
const PLATES = ["none", "circle", "rounded square", "square"] as const;

// Interleaved pixels in [0, 1]: RGBA with straight alpha when channels is 4, grey when 1.
type Pixels = {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly data: Float32Array;
};
// mask: the outline grid then the edge grid, each cell k/255 stored as k. skeleton: the glyph's
// centreline cells on the GLYPH x GLYPH grid; distance: each cell's distance to the nearest one.
type Features = {
  readonly mask: Uint8Array;
  readonly phash: bigint;
  readonly skeleton: Uint16Array;
  readonly distance: Float32Array;
};
type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };
type ImageSet = { readonly name: string; readonly path: string };
type Skip = { readonly path: string; readonly reason: string };
// What a developer can do with the file as it is, measured on its true-colour drawing.
// tintable: one colour on a transparent background, so "Render As: Template Image" and a tint
// recolour it. plate: a filled plate drawn into the file, which code cannot remove or recolour.
type FileFacts = {
  readonly type: (typeof FILE_TYPES)[number];
  readonly tintable: boolean;
  readonly plate: (typeof PLATES)[number];
};
type Analysis = { readonly passes: Readonly<Record<Pass, Features>>; readonly file: FileFacts };
type Scores = {
  readonly glyph: number;
  readonly shape: number;
  readonly phash: number;
  readonly score: number;
};
type Candidate = {
  readonly letter: string;
  readonly name: string;
  readonly path: string;
  readonly scores: Readonly<Record<Pass, Scores>>;
  // The passes whose top --top it reached.
  readonly foundBy: readonly Pass[];
  readonly file: FileFacts;
  // The candidate's file name in --previews DIR, when one was written.
  readonly preview?: string;
};
type IconRow = {
  readonly icon: string;
  readonly path: string;
  // The contact sheet's absolute path, when --previews drew one.
  readonly sheet?: string;
  readonly candidates: readonly Candidate[];
};
export type Report = { readonly icons: readonly IconRow[]; readonly skipped: readonly Skip[] };

const px = (data: ArrayLike<number>, i: number): number => data[i] ?? 0;
const clip01 = (v: number): number => Math.min(1, Math.max(0, v));
const maxOf = (data: Float32Array): number => data.reduce((m, v) => Math.max(m, v), 0);
const minOf = (data: Float32Array): number => data.reduce((m, v) => Math.min(m, v), 1);
const channel = (im: Pixels, c: number): Float32Array =>
  new Float32Array(im.width * im.height).map((_, i) => px(im.data, i * im.channels + c));
const failure = (reason: string): Result<never> => ({ ok: false, reason });
const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim().split("\n").slice(-1)[0] ?? "";

// ---------- resampling, after Pillow's two-pass convolution ----------

type Filter = { readonly support: number; readonly weight: (x: number) => number };
const BOX: Filter = { support: 0.5, weight: (x) => (x > -0.5 && x <= 0.5 ? 1 : 0) };
const sinc = (x: number): number => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const LANCZOS: Filter = {
  support: 3,
  weight: (x) => (x > -3 && x < 3 ? sinc(x) * sinc(x / 3) : 0),
};

type Taps = { readonly start: number; readonly weights: Float64Array };

// Pillow's precompute_coeffs: each output pixel is a normalised weighted sum of the input pixels
// under the filter, which is widened by the scale when shrinking.
const taps = (inSize: number, outSize: number, filter: Filter): Taps[] => {
  const scale = inSize / outSize;
  const filterScale = Math.max(scale, 1);
  const support = filter.support * filterScale;
  return Array.from({ length: outSize }, (_, i) => {
    const center = (i + 0.5) * scale;
    const start = Math.max(Math.trunc(center - support + 0.5), 0);
    const end = Math.min(Math.trunc(center + support + 0.5), inSize);
    const raw = Array.from({ length: end - start }, (_, j) =>
      filter.weight((j + start - center + 0.5) / filterScale),
    );
    const total = raw.reduce((sum, w) => sum + w, 0);
    return { start, weights: Float64Array.from(raw, (w) => (total === 0 ? 0 : w / total)) };
  });
};

const resizePass = (im: Pixels, size: number, filter: Filter, horizontal: boolean): Pixels => {
  const width = horizontal ? size : im.width;
  const height = horizontal ? im.height : size;
  const coeffs = taps(horizontal ? im.width : im.height, size, filter);
  const { channels } = im;
  // the distance in data between two neighbouring input pixels along the pass
  const step = horizontal ? channels : im.width * channels;
  const data = new Float32Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tap = coeffs[horizontal ? x : y];
      if (tap === undefined) continue;
      const first = horizontal
        ? (y * im.width + tap.start) * channels
        : (tap.start * im.width + x) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        for (let j = 0, at = first + c; j < tap.weights.length; j++, at += step) {
          sum += (tap.weights[j] ?? 0) * (im.data[at] ?? 0);
        }
        data[(y * width + x) * channels + c] = sum;
      }
    }
  }
  return { width, height, channels, data };
};

const resize = (im: Pixels, width: number, height: number, filter: Filter): Pixels => {
  const across = im.width === width ? im : resizePass(im, width, filter, true);
  const resized = across.height === height ? across : resizePass(across, height, filter, false);
  return { ...resized, data: resized.data.map(clip01) };
};

// Pillow resizes RGBA premultiplied, so transparent pixels' colour does not bleed into the edge.
const resizeRgba = (im: Pixels, width: number, height: number, filter: Filter): Pixels => {
  const premultiplied = new Float32Array(im.data);
  for (let i = 0; i < premultiplied.length; i += 4) {
    const a = premultiplied[i + 3] ?? 0;
    for (let c = i; c < i + 3; c++) premultiplied[c] = (premultiplied[c] ?? 0) * a;
  }
  const out = resize({ ...im, data: premultiplied }, width, height, filter);
  for (let i = 0; i < out.data.length; i += 4) {
    const a = out.data[i + 3] ?? 0;
    for (let c = i; c < i + 3; c++) out.data[c] = a === 0 ? 0 : clip01((out.data[c] ?? 0) / a);
  }
  return out;
};

// ---------- rendering ----------

const run = promisify(execFile);

// ffmpeg's PAM output is a short text header naming the size, then the raw RGBA bytes.
const decodePam = (bytes: Buffer): Result<Pixels> => {
  const end = bytes.indexOf("ENDHDR\n");
  const header = bytes.subarray(0, Math.max(end, 0)).toString("latin1");
  const field = (name: string): number => Number(new RegExp(`${name} (\\d+)`).exec(header)?.[1]);
  const width = field("WIDTH");
  const height = field("HEIGHT");
  if (end === -1 || !(width > 0 && height > 0) || field("DEPTH") !== 4) {
    return failure("ffmpeg returned no RGBA picture");
  }
  const body = bytes.subarray(end + 7, end + 7 + width * height * 4);
  return {
    ok: true,
    value: { width, height, channels: 4, data: Float32Array.from(body, (v) => v / 255) },
  };
};

// Decodes a bitmap to RGBA, shrunk (never enlarged) to fit SIZE x SIZE.
const decodeBitmap = async (path: string): Promise<Result<Pixels>> => {
  const fit = `scale='min(iw,${SIZE})':'min(ih,${SIZE})':force_original_aspect_ratio=decrease:flags=area`;
  const args = ["-v", "error", "-i", path, "-vf", fit, "-frames:v", "1"];
  try {
    const { stdout } = await run(
      "ffmpeg",
      [...args, "-f", "image2pipe", "-c:v", "pam", "-pix_fmt", "rgba", "-"],
      { encoding: "buffer", maxBuffer: 16 * SIZE * SIZE * 4 },
    );
    return decodePam(stdout);
  } catch (error) {
    return failure(`ffmpeg could not decode it: ${errorText(error)}`);
  }
};

// resvg hands back premultiplied RGBA bytes.
const fromPremultiplied = (width: number, height: number, bytes: Uint8Array): Pixels => {
  const data = Float32Array.from(bytes, (v, i) => {
    if (i % 4 === 3) return v / 255;
    const a = px(bytes, i - (i % 4) + 3);
    return a === 0 ? 0 : Math.min(255, (v * 255) / a) / 255;
  });
  return { width, height, channels: 4, data };
};

// The SVG as it looks. resvg reads Figma's #RRGGBBAA colours with their alpha, but reads mask-type
// only as an attribute: Figma's style="mask-type:alpha" would hide the icon.
const maskFix = (svg: string): string =>
  svg.replace(/style="([^"]*?)mask-type:\s*alpha;?([^"]*)"/g, 'style="$1$2" mask-type="alpha"');

// The SVG for the gradientsBlack pass. Gradient paint becomes opaque black and filters (shadows,
// blurs) are dropped, as MuPDF drew them when the score was tuned: a faint glass-gradient plate
// otherwise is not seen as a plate, and its glyph never matches the app's solid-plate twin.
const forShape = (svg: string): string =>
  maskFix(svg)
    .replace(/(fill|stroke)="url\(#[^)]*\)"/g, '$1="#000000"')
    .replace(/ filter="url\(#[^)]*\)"/g, "");

// System fonts are not loaded: exported icons have their text outlined, and loading fonts is slow.
const drawSvg = (svg: string) => {
  const font = { loadSystemFonts: false };
  const natural = new Resvg(svg, { font });
  const zoom = SIZE / Math.max(natural.width, natural.height, 1);
  return new Resvg(svg, { font, fitTo: { mode: "zoom", value: zoom } }).render();
};

const renderSvg = async (path: string, pass: Pass): Promise<Result<Pixels>> => {
  try {
    const text = await readFile(path, "utf8");
    const image = drawSvg(pass === "trueColour" ? maskFix(text) : forShape(text));
    return { ok: true, value: fromPremultiplied(image.width, image.height, image.pixels) };
  } catch (error) {
    return failure(`resvg could not render it: ${errorText(error)}`);
  }
};

// Draws a PDF into a PNG file with sips, its longer side SIZE.
const pdfToPng = async (path: string, png: string): Promise<Result<string>> => {
  if (process.platform !== "darwin") return failure("PDF needs macOS sips, which is not here");
  try {
    await run("sips", ["-s", "format", "png", "-Z", String(SIZE), path, "--out", png]);
    return { ok: true, value: png };
  } catch (error) {
    return failure(`sips could not render it: ${errorText(error)}`);
  }
};

// Runs fn on a scratch folder that is removed afterwards.
const inScratch = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "icon-reuse-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const renderPdf = (path: string): Promise<Result<Pixels>> =>
  inScratch(async (dir) => {
    const png = await pdfToPng(path, join(dir, "page.png"));
    return png.ok ? decodeBitmap(png.value) : png;
  });

// The two passes differ only for an SVG: a bitmap or PDF is drawn one way.
const render = (path: string, pass: Pass): Promise<Result<Pixels>> => {
  const suffix = extname(path).toLowerCase();
  if (suffix === ".svg") return renderSvg(path, pass);
  if (suffix === ".pdf") return renderPdf(path);
  return decodeBitmap(path);
};

// ---------- features ----------

// The picture's grey level once composited on white, as Pillow's convert("L") weighs it.
const greyOnWhite = (im: Pixels): Float32Array =>
  new Float32Array(im.width * im.height).map((_, i) => {
    const a = px(im.data, i * 4 + 3);
    const on = (c: number): number => px(im.data, i * 4 + c) * a + (1 - a);
    return 0.299 * on(0) + 0.587 * on(1) + 0.114 * on(2);
  });

// What the icon draws, as ink in [0, 1]: its alpha if it has transparency, else its distance from
// the background colour (the corner pixel).
const shape = (im: Pixels): Float32Array => {
  const alpha = channel(im, 3);
  if (minOf(alpha) < 0.98) return alpha;
  return alpha.map((_, i) => {
    const far = [0, 1, 2].map((c) => Math.abs(px(im.data, i * 4 + c) - px(im.data, c)));
    return clip01(Math.max(...far) * 2);
  });
};

// numpy.gradient: central differences inside, one-sided at the borders.
const gradient = (
  ch: Float32Array,
  i: number,
  at: number,
  length: number,
  stride: number,
): number => {
  if (length < 2) return 0;
  if (at === 0) return px(ch, i + stride) - px(ch, i);
  if (at === length - 1) return px(ch, i) - px(ch, i - stride);
  return (px(ch, i + stride) - px(ch, i - stride)) / 2;
};

// Where the colour or the alpha changes, in [0, 1], whatever the colours are: catches detail
// inside a filled shape (the cross in a filled circle) that the outline alone misses.
const edges = (im: Pixels): Float32Array => {
  const { width, height } = im;
  const magnitude = (ch: Float32Array, i: number): number =>
    Math.hypot(
      gradient(ch, i, i % width, width, 1),
      gradient(ch, i, Math.trunc(i / width), height, width),
    );
  const grey = greyOnWhite(im);
  const alpha = channel(im, 3);
  return grey.map((_, i) => clip01(Math.max(magnitude(grey, i), magnitude(alpha, i)) * 4));
};

const toGrid = (ch: Float32Array, size: number): Uint8Array => {
  const quantised = ch.map((v) => Math.trunc(clip01(v) * 255) / 255);
  const grid = resize({ width: size, height: size, channels: 1, data: quantised }, MASK, MASK, BOX);
  return Uint8Array.from(grid.data, (v) => Math.round(v * 255));
};

type Box = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

const inkBox = (ink: Float32Array, width: number): Box | undefined => {
  let [x, y, right, bottom] = [Infinity, Infinity, -1, -1];
  for (let i = 0; i < ink.length; i++) {
    if (px(ink, i) <= 0.1) continue;
    const [col, row] = [i % width, Math.trunc(i / width)];
    [x, y, right, bottom] = [
      Math.min(x, col),
      Math.min(y, row),
      Math.max(right, col),
      Math.max(bottom, row),
    ];
  }
  return right === -1 ? undefined : { x, y, width: right - x + 1, height: bottom - y + 1 };
};

const median = (values: ArrayLike<number>): number => {
  const sorted = Float64Array.from(values).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? px(sorted, mid) : (px(sorted, mid - 1) + px(sorted, mid)) / 2;
};

// The cells whose whole (2r+1)-square window is ink, outside the picture counting as empty;
// a summed-area table gives each window's ink count in four lookups.
const erode = (ink: Uint8Array, width: number, height: number, r: number): Uint8Array => {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y + 1) * (width + 1) + x + 1;
      sums[at] =
        px(ink, y * width + x) +
        px(sums, at - 1) +
        px(sums, at - width - 1) -
        px(sums, at - width - 2);
    }
  }
  const sumAt = (x: number, y: number): number => px(sums, y * (width + 1) + x);
  return ink.map((_, i) => {
    const x = i % width;
    const y = Math.trunc(i / width);
    if (x < r || y < r || x + r >= width || y + r >= height) return 0;
    const count =
      sumAt(x + r + 1, y + r + 1) -
      sumAt(x - r, y + r + 1) -
      sumAt(x + r + 1, y - r) +
      sumAt(x - r, y - r);
    return count === (2 * r + 1) ** 2 ? 1 : 0;
  });
};

// An icon drawn on a filled circle or rounded square, as just the glyph on it. Without this the
// plate dominates the outline and every icon on a round button looks alike. The plate may be
// translucent, and the glyph may be a shade of the plate's colour.
const stripPlate = (im: Pixels): Pixels => {
  const { width, height, data } = im;
  const alpha = channel(im, 3);
  if (minOf(alpha) >= 0.98) return im;
  const ink = Uint8Array.from(alpha, (a) => (a > 0.1 ? 1 : 0));
  const box = inkBox(alpha, width);
  if (box === undefined) return im;
  const inked = Uint32Array.from(ink.keys()).filter((i) => px(ink, i) === 1);
  // mostly empty inside its box: an outline icon, not a plate
  if (inked.length / (box.width * box.height) < 0.6) return im;
  const plate = [0, 1, 2, 3].map((c) =>
    median(Float32Array.from(inked, (i) => px(data, i * 4 + c))),
  );
  const away = (i: number, channels: number): number => {
    let far = 0;
    for (let c = 0; c < channels; c++)
      far = Math.max(far, Math.abs(px(data, i * 4 + c) - px(plate, c)));
    return far;
  };
  // Only what lies well inside the plate counts, which drops a border drawn around its edge.
  const inner = erode(
    ink,
    width,
    height,
    Math.max(3, Math.trunc(Math.max(box.width, box.height) * 0.06)) | 1,
  );
  const glyph = ink.map((v, i) => {
    if (v === 0 || px(inner, i) === 0 || away(i, 4) <= 0.08) return 0;
    // the plate's anti-aliased rim differs from the plate only in alpha
    const rim = away(i, 3) <= 0.08 && px(alpha, i) < px(plate, 3);
    return rim ? 0 : 1;
  });
  const glyphCount = glyph.reduce((s, v) => s + v, 0);
  // a plain filled shape, or no single plate colour
  if (!(0.02 * inked.length < glyphCount && glyphCount < 0.6 * inked.length)) return im;
  return { ...im, data: data.map((v, j) => (j % 4 === 3 ? px(glyph, j >> 2) : v)) };
};

// The icon's outline and its inner edges, cropped to what it draws and scaled to one size.
const maskOf = (picture: Pixels): Uint8Array => {
  const im = stripPlate(picture);
  const box = inkBox(shape(im), im.width);
  if (box === undefined) return new Uint8Array(2 * MASK * MASK);
  const side = Math.max(box.width, box.height);
  const corner = im.data.slice(0, 4);
  // an opaque picture is padded with its own background colour
  const background = px(corner, 3) * 255 > 250 ? corner : new Float32Array(4);
  const left = (side - box.width) >> 1;
  const top = (side - box.height) >> 1;
  const data = new Float32Array(side * side * 4).map((_, j) => px(background, j % 4));
  for (let y = 0; y < box.height; y++) {
    const from = ((box.y + y) * im.width + box.x) * 4;
    data.set(im.data.subarray(from, from + box.width * 4), ((top + y) * side + left) * 4);
  }
  const square = resizeRgba(
    { width: side, height: side, channels: 4, data },
    CANVAS,
    CANVAS,
    LANCZOS,
  );
  const e = edges(square);
  const peak = Math.max(maxOf(e), 1e-6);
  const mask = new Uint8Array(2 * MASK * MASK);
  mask.set(toGrid(shape(square), CANVAS));
  mask.set(
    toGrid(
      e.map((v) => v / peak),
      CANVAS,
    ),
    MASK * MASK,
  );
  return mask;
};

const DCT = Array.from({ length: 8 }, (_, u) =>
  Array.from({ length: 32 }, (_, x) => Math.cos((Math.PI * u * (2 * x + 1)) / 64)),
);

// imagehash.phash: grey, 32x32, the 8x8 lowest frequencies of its 2-D DCT-II, each bit set when
// that coefficient is above their median.
const phash = (im: Pixels): bigint => {
  const grey = { width: im.width, height: im.height, channels: 1, data: greyOnWhite(im) };
  const small = resize(grey, 32, 32, LANCZOS).data.map((v) => Math.round(v * 255));
  const low = Array.from({ length: 64 }, (_, k) => {
    const [u, v] = [k >> 3, k % 8];
    return small.reduce((sum, p, i) => {
      const weight = px(DCT[u] ?? [], i >> 5) * px(DCT[v] ?? [], i % 32);
      return sum + p * weight;
    }, 0);
  });
  const middle = median(low);
  return low.reduce((bits, value, k) => (value > middle ? bits | (1n << BigInt(k)) : bits), 0n);
};

// The glyph as ink on the GLYPH x GLYPH grid: plate removed, cropped to its ink, centred in a
// square padded by 6% of its side, and resized with Lanczos, as the tuned experiment drew it.
const glyphInk = (picture: Pixels): Uint8Array => {
  const ink = shape(stripPlate(picture));
  const box = inkBox(ink, picture.width);
  if (box === undefined) return new Uint8Array(GLYPH * GLYPH);
  const side = Math.max(box.width, box.height);
  const pad = Math.trunc(side * 0.06) + 1;
  const full = side + 2 * pad;
  const square = new Float32Array(full * full);
  const left = pad + ((side - box.width) >> 1);
  const top = pad + ((side - box.height) >> 1);
  for (let y = 0; y < box.height; y++) {
    for (let x = 0; x < box.width; x++) {
      const v = px(ink, (box.y + y) * picture.width + box.x + x);
      square[(top + y) * full + left + x] = Math.trunc(clip01(v) * 255) / 255;
    }
  }
  // Pillow resizes an 8-bit image one axis at a time and rounds to 8 bits after each pass; a
  // thin stroke near the 0.35 threshold keeps or loses cells by that rounding.
  const to8 = (im: Pixels): Pixels => ({
    ...im,
    data: im.data.map((v) => Math.round(clip01(v) * 255) / 255),
  });
  const across = to8(
    resizePass({ width: full, height: full, channels: 1, data: square }, GLYPH, LANCZOS, true),
  );
  const small = to8(resizePass(across, GLYPH, LANCZOS, false));
  return Uint8Array.from(small.data, (v) => (v > 0.35 ? 1 : 0));
};

// scikit-image's Zhang-Suen lookup table (skeletonize's 2-D method), which the scores were tuned
// with: for each of the 256 neighbourhoods, 1 removes the pixel in the first half-pass, 2 in the
// second, 3 in both. Unlike the textbook rules it keeps a 2x2 block, so a filled disc thins to a
// point rather than to nothing. Copied from scikit-image v0.24 (skimage/morphology/
// _skeletonize_cy.pyx), BSD-3-Clause, Copyright (C) 2019, the scikit-image team.
const THIN_LUT = Uint8Array.from([
  0, 0, 0, 1, 0, 0, 1, 3, 0, 0, 3, 1, 1, 0, 1, 3, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 3, 0, 3, 3, 0,
  0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 3, 0, 2, 2, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0,
  0, 0, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 3, 0, 2, 0, 0, 0, 3, 1,
  0, 0, 1, 3, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3, 1, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 1, 3, 0, 0,
  1, 3, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 0, 1, 0, 0, 0,
  1, 0, 0, 0, 0, 0, 0, 0, 0, 3, 3, 0, 1, 0, 0, 0, 0, 2, 2, 0, 0, 2, 0, 0, 0,
]);

// Thins ink to a 1-pixel centreline, outside the grid counting as empty. Each half-pass reads the
// grid as it was before the half-pass started.
const thin = (ink: Uint8Array, size: number): Uint8Array => {
  const im = Uint8Array.from(ink);
  const at = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= size || y >= size ? 0 : px(im, y * size + x);
  // the neighbours weighted 1, 2, 4, ... clockwise from the top-left
  const kind = (i: number): number => {
    const [x, y] = [i % size, Math.trunc(i / size)];
    const code =
      at(x - 1, y - 1) +
      2 * at(x, y - 1) +
      4 * at(x + 1, y - 1) +
      8 * at(x + 1, y) +
      16 * at(x + 1, y + 1) +
      32 * at(x, y + 1) +
      64 * at(x - 1, y + 1) +
      128 * at(x - 1, y);
    return px(THIN_LUT, code);
  };
  for (let changed = true; changed; ) {
    changed = false;
    for (const pass of [1, 2]) {
      const gone = Uint32Array.from(im.keys()).filter((i) => {
        if (px(im, i) === 0) return false;
        const k = kind(i);
        return k === 3 || k === pass;
      });
      for (const i of gone) im[i] = 0;
      changed ||= gone.length > 0;
    }
  }
  return im;
};

// Felzenszwalb and Huttenlocher's exact squared distance transform of one line.
const squaredDistance1d = (f: Float64Array): Float64Array => {
  const n = f.length;
  const vertex = new Int32Array(n);
  const bound = new Float64Array(n + 1);
  let k = 0;
  bound[0] = -Infinity;
  bound[1] = Infinity;
  const meet = (q: number, v: number): number =>
    (px(f, q) + q * q - (px(f, v) + v * v)) / (2 * q - 2 * v);
  for (let q = 1; q < n; q++) {
    let s = meet(q, px(vertex, k));
    while (s <= px(bound, k)) {
      k--;
      s = meet(q, px(vertex, k));
    }
    k++;
    vertex[k] = q;
    bound[k] = s;
    bound[k + 1] = Infinity;
  }
  const out = new Float64Array(n);
  k = 0;
  for (let q = 0; q < n; q++) {
    while (px(bound, k + 1) < q) k++;
    const v = px(vertex, k);
    out[q] = (q - v) ** 2 + px(f, v);
  }
  return out;
};

// Each cell's Euclidean distance to the nearest skeleton cell, capped at GLYPH_CAP.
const distanceTo = (skeleton: Uint16Array, size: number): Float32Array => {
  if (skeleton.length === 0) return new Float32Array(size * size).fill(GLYPH_CAP);
  const grid = new Float64Array(size * size).fill(1e20);
  for (const i of skeleton) grid[i] = 0;
  for (let x = 0; x < size; x++) {
    const column = squaredDistance1d(
      Float64Array.from({ length: size }, (_, y) => px(grid, y * size + x)),
    );
    column.forEach((v, y) => {
      grid[y * size + x] = v;
    });
  }
  for (let y = 0; y < size; y++) {
    grid.set(squaredDistance1d(grid.slice(y * size, (y + 1) * size)), y * size);
  }
  return Float32Array.from(grid, (v) => Math.min(Math.sqrt(v), GLYPH_CAP));
};

const featuresOf = (picture: Pixels): Features => {
  const centreline = thin(glyphInk(picture), GLYPH);
  const skeleton = Uint16Array.from(centreline.keys()).filter((i) => px(centreline, i) === 1);
  return {
    mask: maskOf(picture),
    phash: phash(picture),
    skeleton,
    distance: distanceTo(skeleton, GLYPH),
  };
};

// One colour on a transparent background: of the pixels drawn more than half opaque (at least
// 10), 95% lie within 0.15 per channel of their median colour.
const isTintable = (im: Pixels): boolean => {
  const alpha = channel(im, 3);
  if (minOf(alpha) >= 0.98) return false;
  const solid = Uint32Array.from(alpha.keys()).filter((i) => px(alpha, i) > 0.5);
  if (solid.length < 10) return false;
  const main = [0, 1, 2].map((c) =>
    median(Float32Array.from(solid, (i) => px(im.data, i * 4 + c))),
  );
  const near = solid.filter((i) =>
    main.every((m, c) => Math.abs(px(im.data, i * 4 + c) - m) <= 0.15),
  );
  return near.length >= 0.95 * solid.length;
};

// A plate's kind by how much of its drawn box it fills: a circle fills pi/4 of it.
const plateOf = (im: Pixels): FileFacts["plate"] => {
  if (stripPlate(im) === im) return "none";
  const alpha = channel(im, 3);
  const box = inkBox(alpha, im.width);
  if (box === undefined) return "none";
  const fill = alpha.filter((a) => a > 0.1).length / (box.width * box.height);
  if (fill < 0.83) return "circle";
  return fill < 0.97 ? "rounded square" : "square";
};

const typeOf = (path: string): FileFacts["type"] => {
  const suffix = extname(path).toLowerCase().slice(1);
  if (suffix === "jpeg" || suffix === "jpg") return "jpg";
  return suffix === "pdf" || suffix === "svg" ? suffix : "png";
};

// Both passes' features and the file facts, from the true-colour drawing and, for an SVG, the
// gradients-black one.
const analyse = async (path: string): Promise<Result<Analysis>> => {
  const colour = await render(path, "trueColour");
  if (!colour.ok) return colour;
  const trueColour = featuresOf(colour.value);
  const file = {
    type: typeOf(path),
    tintable: isTintable(colour.value),
    plate: plateOf(colour.value),
  };
  if (extname(path).toLowerCase() !== ".svg") {
    return { ok: true, value: { passes: { gradientsBlack: trueColour, trueColour }, file } };
  }
  const black = await render(path, "gradientsBlack");
  if (!black.ok) return black;
  return {
    ok: true,
    value: { passes: { gradientsBlack: featuresOf(black.value), trueColour }, file },
  };
};

// ---------- scoring ----------

// Overlap (intersection over union) of the outlines and of the inner edges, averaged.
const shapeScore = (a: Uint8Array, b: Uint8Array): number => {
  const half = MASK * MASK;
  // a loop, not reduce: this runs once per icon per image set
  const overlap = (from: number): number => {
    let inter = 0;
    let union = 0;
    for (let i = from; i < from + half; i++) {
      inter += Math.min(px(a, i), px(b, i));
      union += Math.max(px(a, i), px(b, i));
    }
    return union > 0 ? inter / union : 0;
  };
  return (overlap(0) + overlap(half)) / 2;
};

const phashScore = (a: bigint, b: bigint): number =>
  1 - [...(a ^ b).toString(2)].filter((bit) => bit === "1").length / 64;

const round = (v: number): number => Math.round(v * 10000) / 10000;

// Chamfer: the mean distance from each centreline's cells to the other centreline, both ways.
const glyphScore = (a: Features, b: Features): number => {
  const mean = (cells: Uint16Array, distance: Float32Array): number =>
    cells.reduce((sum, i) => sum + px(distance, i), 0) / Math.max(cells.length, 1);
  return Math.exp(-((mean(a.skeleton, b.distance) + mean(b.skeleton, a.distance)) / 2) / GLYPH_TAU);
};

const scoresOf = (icon: Features, set: Features): Scores => {
  const g = glyphScore(icon, set);
  const s = shapeScore(icon.mask, set.mask);
  return {
    glyph: round(g),
    shape: round(s),
    phash: round(phashScore(icon.phash, set.phash)),
    score: round(GLYPH_WEIGHT * g + (1 - GLYPH_WEIGHT) * s),
  };
};

// Each pass's top `top`, merged without duplicates, best score in either pass first.
const shortlist = (icon: Analysis, library: readonly Indexed[], top: number): Candidate[] => {
  const scored = library.map((entry) => ({
    entry,
    scores: {
      gradientsBlack: scoresOf(icon.passes.gradientsBlack, entry.analysis.passes.gradientsBlack),
      trueColour: scoresOf(icon.passes.trueColour, entry.analysis.passes.trueColour),
    },
  }));
  const picks = PASSES.flatMap((pass) =>
    [...scored]
      .sort((a, b) => b.scores[pass].score - a.scores[pass].score)
      .slice(0, top)
      .map((row) => ({ row, pass })),
  );
  const best = (row: (typeof scored)[number]): number =>
    Math.max(...PASSES.map((pass) => row.scores[pass].score));
  return [...new Set(picks.map(({ row }) => row))]
    .sort((a, b) => best(b) - best(a))
    .map((row, i) => ({
      letter: String.fromCharCode(65 + i),
      name: row.entry.set.name,
      path: row.entry.set.path,
      scores: row.scores,
      foundBy: PASSES.filter((pass) => picks.some((p) => p.row === row && p.pass === pass)),
      file: row.entry.analysis.file,
    }));
};

// ---------- scanning ----------

const isPicture = (file: string): boolean => {
  const suffix = extname(file).toLowerCase();
  return RASTER.has(suffix) || VECTOR.has(suffix);
};

// The file that stands for an image set: its largest bitmap, else its PDF or SVG.
const bestFile = async (dir: string): Promise<string | undefined> => {
  const files = (await readdir(dir)).filter(isPicture).sort();
  const rasters = files.filter((f) => RASTER.has(extname(f).toLowerCase()));
  if (rasters.length === 0) return files[0] === undefined ? undefined : join(dir, files[0]);
  const sized = await Promise.all(
    rasters.map(async (f) => ({ f, size: (await stat(join(dir, f))).size })),
  );
  const largest = sized.reduce((a, b) => (b.size >= a.size ? b : a));
  return join(dir, largest.f);
};

const imageSetDirs = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name))
    .map((e) => join(dir, e.name))
    .sort();
  const nested = await Promise.all(
    dirs.map((d) => (d.endsWith(".imageset") ? Promise.resolve([d]) : imageSetDirs(d))),
  );
  return nested.flat();
};

const scan = async (roots: readonly string[]): Promise<{ sets: ImageSet[]; skipped: Skip[] }> => {
  const dirs = (await Promise.all(roots.map(imageSetDirs))).flat();
  const picked = await Promise.all(dirs.map(async (dir) => ({ dir, file: await bestFile(dir) })));
  return {
    sets: picked.flatMap(({ dir, file }) =>
      file === undefined ? [] : [{ name: basename(dir, ".imageset"), path: file }],
    ),
    skipped: picked
      .filter(({ file }) => file === undefined)
      .map(({ dir }) => ({ path: dir, reason: "no PNG, JPG, PDF or SVG file in the image set" })),
  };
};

const pictureFiles = async (dir: string): Promise<string[]> => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && isPicture(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();
};

// Runs fn over items, at most `limit` at a time, keeping their order.
const mapLimit = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) {
      const item = items[i];
      if (item !== undefined) results[i] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
};

// ---------- the cache of the image sets' features ----------

type Indexed = { readonly set: ImageSet; readonly analysis: Analysis };

const FeaturesSchema = z.object({ mask: z.string(), phash: z.string(), skeleton: z.string() });
const EntrySchema = z.object({
  gradientsBlack: FeaturesSchema,
  trueColour: FeaturesSchema,
  file: z.object({ type: z.enum(FILE_TYPES), tintable: z.boolean(), plate: z.enum(PLATES) }),
});
const CacheSchema = z.object({
  version: z.literal(CACHE_VERSION),
  entries: z.record(z.string(), EntrySchema),
});
type CacheEntries = z.infer<typeof CacheSchema>["entries"];
type Entry = z.infer<typeof EntrySchema>;

const toEntry = ({ passes, file }: Analysis): Entry => {
  const encode = ({ mask, phash, skeleton }: Features) => ({
    mask: Buffer.from(mask).toString("base64"),
    phash: phash.toString(16),
    skeleton: Buffer.from(skeleton.buffer, skeleton.byteOffset, skeleton.byteLength).toString(
      "base64",
    ),
  });
  return {
    gradientsBlack: encode(passes.gradientsBlack),
    trueColour: encode(passes.trueColour),
    file,
  };
};

const fromEntry = (entry: Entry): Analysis => {
  const decode = (features: z.infer<typeof FeaturesSchema>): Features => {
    // copied into a fresh buffer, which a Uint16Array view needs to be aligned
    const skeleton = new Uint16Array(
      Uint8Array.from(Buffer.from(features.skeleton, "base64")).buffer,
    );
    return {
      mask: Uint8Array.from(Buffer.from(features.mask, "base64")),
      phash: BigInt(`0x${features.phash}`),
      skeleton,
      distance: distanceTo(skeleton, GLYPH),
    };
  };
  return {
    passes: { gradientsBlack: decode(entry.gradientsBlack), trueColour: decode(entry.trueColour) },
    file: entry.file,
  };
};

const cacheFile = (cacheDir: string, roots: readonly string[]): string => {
  const id = createHash("sha1")
    .update(`${CACHE_VERSION}:${[...roots].sort().join("\n")}`)
    .digest("hex");
  return join(cacheDir, `${id.slice(0, 16)}.json`);
};

const readCache = async (file: string): Promise<CacheEntries> => {
  const text = await readFile(file, "utf8").catch(() => "");
  try {
    const parsed = CacheSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.entries : {};
  } catch {
    return {};
  }
};

// undefined when the file went away after the scan; features() then reports it unreadable
const fileKey = async (path: string): Promise<string | undefined> => {
  const info = await stat(path).catch(() => undefined);
  return info === undefined ? undefined : `${path}|${info.mtimeMs}|${info.size}`;
};

const index = async (
  sets: readonly ImageSet[],
  cache: { readonly file: string; readonly limit: number },
): Promise<{ library: Indexed[]; skipped: Skip[] }> => {
  const cached = await readCache(cache.file);
  const rows = await mapLimit(sets, cache.limit, async (set) => {
    const key = await fileKey(set.path);
    const hit = key === undefined ? undefined : cached[key];
    if (hit === undefined) return { key, set, result: await analyse(set.path), fresh: true };
    const result: Result<Analysis> = { ok: true, value: fromEntry(hit) };
    return { key, set, result, fresh: false };
  });
  const library = rows.flatMap(({ set, result }) =>
    result.ok ? [{ set, analysis: result.value }] : [],
  );
  if (rows.some((row) => row.fresh)) {
    const entries = Object.fromEntries(
      rows.flatMap(({ key, result }) =>
        !result.ok || key === undefined ? [] : [[key, toEntry(result.value)]],
      ),
    );
    await mkdir(dirname(cache.file), { recursive: true });
    await writeFile(cache.file, JSON.stringify({ version: CACHE_VERSION, entries }));
  }
  const skipped = rows.flatMap(({ set, result }) =>
    result.ok ? [] : [{ path: set.path, reason: result.reason }],
  );
  return { library, skipped };
};

// ---------- the report ----------

export const iconReuse = async (options: {
  readonly icons: string;
  readonly assets: readonly string[];
  readonly top: number;
  readonly cacheDir: string;
}): Promise<Report> => {
  const roots = options.assets.map((dir) => resolve(dir));
  const limit = availableParallelism();
  const scanned = await scan(roots);
  const indexed = await index(scanned.sets, { file: cacheFile(options.cacheDir, roots), limit });
  const iconFiles = await pictureFiles(options.icons);
  const icons = await mapLimit(iconFiles, limit, async (path) => ({
    path,
    result: await analyse(path),
  }));
  return {
    icons: icons.flatMap(({ path, result }) =>
      result.ok
        ? [
            {
              icon: relative(options.icons, path),
              path,
              candidates: shortlist(result.value, indexed.library, options.top),
            },
          ]
        : [],
    ),
    skipped: [
      ...icons.flatMap(({ path, result }) => (result.ok ? [] : [{ path, reason: result.reason }])),
      ...scanned.skipped,
      ...indexed.skipped,
    ],
  };
};

// A browser shows PNG, JPG and SVG as they are; a PDF is rendered to PNG with sips.
const previewName = (candidate: Candidate): string => {
  const slug = candidate.name.replace(/[^A-Za-z0-9._-]+/g, "-");
  const suffix = extname(candidate.path).toLowerCase();
  return `${slug}${suffix === ".pdf" ? ".png" : suffix}`;
};

// Each candidate's preview file name, by its path. Two image sets can share a name (an app and
// its extension, or two repos); those get a hash of their path so neither overwrites the other.
const previewNames = (candidates: readonly Candidate[]): Map<string, string> => {
  const plain = candidates.map((c) => previewName(c).toLowerCase());
  return new Map(
    candidates.map((c, i) => {
      const name = previewName(c);
      if (plain.indexOf(plain[i] ?? "") === plain.lastIndexOf(plain[i] ?? ""))
        return [c.path, name];
      const id = createHash("sha1").update(c.path).digest("hex").slice(0, 8);
      const suffix = extname(name);
      return [c.path, `${name.slice(0, -suffix.length)}-${id}${suffix}`];
    }),
  );
};

const writePreview = async (
  candidate: Candidate,
  name: string,
  dir: string,
): Promise<string | undefined> => {
  const target = join(dir, name);
  if (extname(candidate.path).toLowerCase() === ".pdf") {
    return (await pdfToPng(candidate.path, target)).ok ? name : undefined;
  }
  return copyFile(candidate.path, target).then(
    () => name,
    () => undefined,
  );
};

// ---------- contact sheets ----------

const TILE = 200;
const CAPTION = 22;
const GAP = 8;
const COLUMNS = 6;
const CAPTION_CHARS = 33;

type Tile = { readonly caption: string; readonly image: string | undefined };

// The file as a data URL resvg can embed, drawn in true colour; undefined when it cannot be read.
const dataUrl = async (path: string): Promise<string | undefined> => {
  const suffix = extname(path).toLowerCase();
  const encode = (mime: string, bytes: Uint8Array): string =>
    `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  try {
    if (suffix === ".svg")
      return encode("image/png", drawSvg(maskFix(await readFile(path, "utf8"))).asPng());
    if (suffix === ".pdf") {
      return await inScratch(async (dir) => {
        const png = await pdfToPng(path, join(dir, "page.png"));
        return png.ok ? encode("image/png", await readFile(png.value)) : undefined;
      });
    }
    return encode(suffix === ".png" ? "image/png" : "image/jpeg", await readFile(path));
  } catch {
    return undefined;
  }
};

const escapeXml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Tiles on a grey checkerboard, so a white icon shows, each with its caption under it.
const sheetSvg = (tiles: readonly Tile[]): string => {
  const width = COLUMNS * (TILE + GAP);
  const height = Math.ceil(tiles.length / COLUMNS) * (TILE + CAPTION + GAP);
  const cells = tiles.map(({ caption, image }, i) => {
    const x = (i % COLUMNS) * (TILE + GAP);
    const y = Math.trunc(i / COLUMNS) * (TILE + CAPTION + GAP);
    const text =
      caption.length > CAPTION_CHARS ? `${caption.slice(0, CAPTION_CHARS - 1)}…` : caption;
    const picture =
      image === undefined
        ? ""
        : `<image x="${x + 6}" y="${y + 6}" width="${TILE - 12}" height="${TILE - 12}" href="${image}"/>`;
    return `<rect x="${x}" y="${y}" width="${TILE}" height="${TILE}" fill="url(#checker)"/>${picture}<text x="${x + 2}" y="${y + TILE + 16}" font-size="12" font-family="Helvetica, Arial, sans-serif">${escapeXml(text)}</text>`;
  });
  const checker =
    '<pattern id="checker" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="#A0A0A0"/><rect width="8" height="8" fill="#BEBEBE"/><rect x="8" y="8" width="8" height="8" fill="#BEBEBE"/></pattern>';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${checker}</defs><rect width="100%" height="100%" fill="#FFFFFF"/>${cells.join("")}</svg>`;
};

// The design icon captioned "design", then each candidate captioned with its letter and name.
// The captions need fonts, so this, unlike the icons' drawing, loads the system's.
const writeSheet = async (row: IconRow, file: string): Promise<string | undefined> => {
  const tiles = await Promise.all(
    [
      { caption: "design", path: row.path },
      ...row.candidates.map((c) => ({ caption: `${c.letter}  ${c.name}`, path: c.path })),
    ].map(async ({ caption, path }) => ({ caption, image: await dataUrl(path) })),
  );
  try {
    const png = new Resvg(sheetSvg(tiles), { font: { loadSystemFonts: true } }).render().asPng();
    await writeFile(file, png);
    return file;
  } catch {
    return undefined;
  }
};

const sheetName = (icon: string): string =>
  `${icon.slice(0, icon.length - extname(icon).length).replace(/[^A-Za-z0-9._-]+/g, "-")}.png`;

// Copies each candidate into DIR once, as a file a browser shows, and records its file name on
// the candidate as `preview`; a candidate that cannot be copied has no `preview`. Then draws each
// icon's contact sheet into DIR/sheets/ and records its path on the row as `sheet`.
export const withPreviews = async (report: Report, dir: string): Promise<Report> => {
  await mkdir(join(dir, "sheets"), { recursive: true });
  const sheets = new Map(
    await mapLimit(
      report.icons,
      availableParallelism(),
      async (row) =>
        [row.path, await writeSheet(row, resolve(dir, "sheets", sheetName(row.icon)))] as const,
    ),
  );
  const unique = [
    ...new Map(report.icons.flatMap((row) => row.candidates).map((c) => [c.path, c])).values(),
  ];
  const names = previewNames(unique);
  const written = new Map(
    await mapLimit(
      unique,
      availableParallelism(),
      async (c) =>
        [c.path, await writePreview(c, names.get(c.path) ?? previewName(c), dir)] as const,
    ),
  );
  return {
    ...report,
    icons: report.icons.map((row) => {
      const sheet = sheets.get(row.path);
      const candidates = row.candidates.map((c) => {
        const preview = written.get(c.path);
        return preview === undefined ? c : { ...c, preview };
      });
      return sheet === undefined ? { ...row, candidates } : { ...row, sheet, candidates };
    }),
  };
};

const FLAGS = {
  icons: { type: "string" },
  assets: { type: "string", multiple: true },
  out: { type: "string" },
  top: { type: "string", default: "5" },
  cache: { type: "string", default: join(homedir(), ".cache", "yok", "icon-reuse") },
  previews: { type: "string" },
} as const;
// Two passes' top 13 are at most 26 candidates, one per letter A-Z.
const MAX_TOP = 13;

const USAGE =
  "usage: icon-reuse.ts --icons DIR --assets DIR [--assets DIR...] --out FILE.json [--top 5] [--cache DIR] [--previews DIR]\n";

const usageError = (message: string): number => {
  process.stderr.write(`${message}\n${USAGE}`);
  return 2;
};

const hasFfmpeg = (): Promise<boolean> =>
  run("ffmpeg", ["-version"]).then(
    () => true,
    () => false,
  );

export const main = async (argv: readonly string[]): Promise<number> => {
  const parsed = (() => {
    try {
      return parseArgs({ args: [...argv], options: FLAGS }).values;
    } catch (error) {
      return errorText(error);
    }
  })();
  if (typeof parsed === "string") return usageError(parsed);
  const { icons, assets, out, cache, previews } = parsed;
  const top = Number(parsed.top);
  if (
    icons === undefined ||
    assets === undefined ||
    out === undefined ||
    !(Number.isInteger(top) && top > 0 && top <= MAX_TOP)
  ) {
    return usageError(
      `--icons, --assets and --out are required; --top is a whole number from 1 to ${MAX_TOP}`,
    );
  }
  const isDir = async (dir: string): Promise<boolean> =>
    (await stat(dir).catch(() => undefined))?.isDirectory() === true;
  const missing = (
    await Promise.all([icons, ...assets].map(async (d) => ((await isDir(d)) ? [] : [d])))
  ).flat();
  if (missing.length > 0) return usageError(`not a folder: ${missing.join(", ")}`);
  // Without ffmpeg every PNG, JPG and PDF image set would be skipped and every icon read as new.
  if (!(await hasFfmpeg())) {
    process.stderr.write(
      "ffmpeg is not on PATH: install it (macOS: brew install ffmpeg) and run again\n",
    );
    return 2;
  }
  const ranked = await iconReuse({ icons: resolve(icons), assets, top, cacheDir: cache });
  const report = previews === undefined ? ranked : await withPreviews(ranked, previews);
  await writeFile(out, `${JSON.stringify(report, null, 2)}\n`);
  const listed = report.icons.reduce((sum, row) => sum + row.candidates.length, 0);
  const average = report.icons.length === 0 ? 0 : listed / report.icons.length;
  console.log(
    `${report.icons.length} icons, ${average.toFixed(1)} candidates each on average; ${report.skipped.length} skipped; wrote ${out}`,
  );
  return 0;
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
