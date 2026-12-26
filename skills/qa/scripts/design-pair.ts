#!/usr/bin/env bun
// Puts a design frame beside the screen as built, at one scale, so a reviewer can list what
// differs. One point (a CSS pixel in a browser) covers the same number of pixels in both pictures,
// so an element of the same size looks the same size; a build drawn on a wider or taller screen
// simply shows as the wider or taller picture. The design is always on the left.
// It writes OUT_DIR/pair.png, both whole screens, and OUT_DIR/band-K.png, the same pair cut into
// overlapping bands from top to bottom and enlarged, each band covering the same share of both
// pictures' heights.
// Usage: design-pair.ts DESIGN BUILD OUT_DIR [--design-width POINTS] [--build-width POINTS]
// A width is the width in points the picture was drawn or shot at; without one, the picture's own
// pixel width is taken, which is right only for a picture saved at one pixel a point.
// Prints the scale, then one line per file written. Exits 0 when every file was written, 1 when
// ffmpeg failed on one, 2 when the arguments, a picture or a missing ffmpeg makes the run
// impossible.

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { type SpawnResult, spawn } from "@yok/sdk";

export type Size = { readonly width: number; readonly height: number };
export type Span = { readonly top: number; readonly height: number };

// Pixels a point in the whole-screen pair, and in a band.
const PAIR_ZOOM = 1;
const BAND_ZOOM = 2;
// A band this tall in points shows about a third of a phone screen, large enough to read.
const BAND_POINTS = 240;
// Neighbouring bands share this much of a band, so nothing is cut in half in every band it is in.
const BAND_OVERLAP = 0.2;
const GAP = 24;
const BACKDROP = "0x808080";

// The bands that cover a screen of this height in points, each as shares of the whole height.
export const bandSpans = (heightPoints: number): readonly Span[] => {
  const count = Math.max(1, Math.ceil(heightPoints / (BAND_POINTS * (1 - BAND_OVERLAP))));
  const height = 1 / (count * (1 - BAND_OVERLAP) + BAND_OVERLAP);
  return Array.from({ length: count }, (_, i) => ({
    top: i * height * (1 - BAND_OVERLAP),
    height,
  }));
};

// A picture's size in points, from its pixel size and the width in points it was drawn at.
export const inPoints = (pixels: Size, widthPoints: number | undefined): Size => {
  const width = widthPoints ?? pixels.width;
  return { width, height: (pixels.height * width) / pixels.width };
};

// The ffmpeg filter that scales one picture to `zoom` pixels a point and keeps one span of it.
const cut = (input: number, points: Size, span: Span, zoom: number, tall: number, pad: number) => {
  const width = Math.round(points.width * zoom);
  const height = Math.round(points.height * zoom);
  const top = Math.min(Math.round(span.top * height), height - 1);
  const keep = Math.max(1, Math.min(Math.round(span.height * height), height - top));
  return `[${input}:v]scale=${width}:${height},crop=${width}:${keep}:0:${top},pad=${width + pad}:${tall}:0:0:color=${BACKDROP}[p${input}]`;
};

// The filter for one output picture: the design's span on the left, the build's on the right.
export const pairFilter = (design: Size, build: Size, span: Span, zoom: number): string => {
  const tall = Math.ceil(Math.max(design.height, build.height) * zoom * span.height);
  return [
    cut(0, design, span, zoom, tall, GAP),
    cut(1, build, span, zoom, tall, 0),
    "[p0][p1]hstack=inputs=2",
  ].join(";");
};

const run = (command: string, args: readonly string[]): Promise<SpawnResult> =>
  spawn(command, args, { cwd: process.cwd() });

const PROBE = "-v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0".split(
  " ",
);

const pixelSize = async (path: string): Promise<Size | undefined> => {
  const probe = await run("ffprobe", [...PROBE, path]);
  const [width, height] = probe.stdout.trim().split(",").map(Number);
  return width && height ? { width, height } : undefined;
};

const render = async (
  design: string,
  build: string,
  filter: string,
  out: string,
): Promise<boolean> => {
  const inputs = ["-hide_banner", "-loglevel", "error", "-y", "-i", design, "-i", build];
  const drawn = await run("ffmpeg", [...inputs, "-filter_complex", filter, "-frames:v", "1", out]);
  return drawn.code === 0;
};

const flag = (args: readonly string[], name: string): number | undefined => {
  const at = args.indexOf(name);
  const value = at === -1 ? Number.NaN : Number(args[at + 1]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

export type Pairing = Readonly<{
  design: string;
  build: string;
  outDir: string;
  designWidth: number | undefined;
  buildWidth: number | undefined;
}>;
// lines names each picture written or failed; error says why no picture could be.
export type Paired =
  | Readonly<{ ok: true; lines: readonly string[] }>
  | Readonly<{ ok: false; impossible: boolean; error: string }>;

export const pairPictures = async (pairing: Pairing): Promise<Paired> => {
  const { outDir } = pairing;
  const impossible = (error: string): Paired => ({ ok: false, impossible: true, error });
  if ((await run("ffmpeg", ["-version"])).code !== 0) {
    return impossible("no-ffmpeg: ffmpeg and ffprobe are needed to pair the pictures");
  }
  const designPixels = existsSync(pairing.design) ? await pixelSize(pairing.design) : undefined;
  const buildPixels = existsSync(pairing.build) ? await pixelSize(pairing.build) : undefined;
  if (designPixels === undefined || buildPixels === undefined) {
    const unreadable = designPixels === undefined ? pairing.design : pairing.build;
    return impossible(`not a readable picture: ${unreadable}`);
  }
  const design = inPoints(designPixels, pairing.designWidth);
  const build = inPoints(buildPixels, pairing.buildWidth);
  mkdirSync(outDir, { recursive: true });
  const size = (points: Size): string => `${Math.round(points.width)}x${Math.round(points.height)}`;
  const scale = `scale design ${size(design)} points on the left, build ${size(build)} points on the right; one point is ${BAND_ZOOM}px in a band`;
  const whole = { top: 0, height: 1 };
  const outputs = [
    { out: join(outDir, "pair.png"), span: whole, zoom: PAIR_ZOOM, label: "pair" },
    ...bandSpans(design.height).map((span, i) => ({
      out: join(outDir, `band-${i + 1}.png`),
      span,
      zoom: BAND_ZOOM,
      label: `band ${Math.round(span.top * 100)}% to ${Math.round((span.top + span.height) * 100)}% of the height`,
    })),
  ];
  const results: Readonly<{ ok: boolean; line: string }>[] = [];
  for (const { out, span, zoom, label } of outputs) {
    const filter = pairFilter(design, build, span, zoom);
    const ok = await render(pairing.design, pairing.build, filter, out);
    results.push({
      ok,
      line: ok ? `ok ${out} ${label}` : `FAILED ${out} — ffmpeg could not write it`,
    });
  }
  const lines = [scale, ...results.map(({ line }) => line)];
  return results.every(({ ok }) => ok)
    ? { ok: true, lines }
    : { ok: false, impossible: false, error: lines.join("\n") };
};

export const main = async (argv: readonly string[]): Promise<number> => {
  const paths = argv.filter((arg, i) => !arg.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  const [design, build, outDir] = paths.map((path) => resolve(path));
  if (design === undefined || build === undefined || outDir === undefined) {
    console.error(
      "usage: design-pair.ts DESIGN BUILD OUT_DIR [--design-width POINTS] [--build-width POINTS]",
    );
    return 2;
  }
  const paired = await pairPictures({
    design,
    build,
    outDir,
    designWidth: flag(argv, "--design-width"),
    buildWidth: flag(argv, "--build-width"),
  });
  if (paired.ok) {
    console.log(paired.lines.join("\n"));
    return 0;
  }
  if (paired.impossible) {
    console.error(paired.error);
    return 2;
  }
  console.log(paired.error);
  return 1;
};

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
