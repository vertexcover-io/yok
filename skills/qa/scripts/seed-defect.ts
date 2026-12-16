#!/usr/bin/env bun
// Measures whether the design check catches a defect nobody told it about. It takes a design
// frame and writes copies of it that stand in for the screen as built: most carry one planted
// change in one region, some carry none. Pair each copy with the frame (design-pair.ts), hand the
// pair to a design reviewer, and score its list against answers.json: a planted change counts as
// caught when a listed difference names its region, and every difference listed for a copy with no
// change is a false alarm.
// The change and its place come from a seeded random draw, so a skill cannot be tuned to them; run
// it with a new seed, and on frames the skill's authors have not looked at, each time it is used.
// A copy is the design itself, so this measures the reviewer's eye. It does not measure the
// grading that follows, or defects that only show when the screen is driven.
// Usage: seed-defect.ts DESIGN OUT_DIR [--count N] [--controls N] [--seed N]
// Writes OUT_DIR/case-K.png and OUT_DIR/answers.json. Prints one line per case. Exits 0 when
// every case was written, 1 when a file could not be written, 2 when the arguments, the picture
// or a missing ffmpeg makes the run impossible.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type Picture = { readonly width: number; readonly height: number; readonly rgb: Uint8Array };
export type Region = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};
export const KINDS = ["remove", "recolour", "mirror", "shrink"] as const;
export type Kind = (typeof KINDS)[number];

// A region is one cell of this grid, about the size of a button or a line of text on a phone.
const COLUMNS = 4;
const ROWS = 14;
// A planted change must alter its region by at least this much a pixel, out of 255, to count as
// something a person could see.
const VISIBLE = 8;
const SHRINK = 0.7;

// A small seeded generator (mulberry32), so a run can be repeated from its seed.
export const randomFrom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const at = (picture: Picture, x: number, y: number): number => (y * picture.width + x) * 3;

// Where each pixel of the region takes its colour from after the change, or null for the fill.
const source = (
  kind: Kind,
  region: Region,
  x: number,
  y: number,
): readonly [number, number] | null => {
  if (kind === "remove") return null;
  if (kind === "mirror") return [region.left + region.width - 1 - (x - region.left), y];
  if (kind === "recolour") return [x, y];
  const cx = region.left + region.width / 2;
  const cy = region.top + region.height / 2;
  const sx = Math.round(cx + (x - cx) / SHRINK);
  const sy = Math.round(cy + (y - cy) / SHRINK);
  const inside =
    sx >= region.left &&
    sx < region.left + region.width &&
    sy >= region.top &&
    sy < region.top + region.height;
  return inside ? [sx, sy] : null;
};

// The picture with one change made inside one region. The fill is the colour of the region's
// top-left pixel, which stands for whatever the region sits on.
export const plant = (picture: Picture, region: Region, kind: Kind): Picture => {
  const rgb = new Uint8Array(picture.rgb);
  const fill = at(picture, region.left, region.top);
  for (let y = region.top; y < region.top + region.height; y++) {
    for (let x = region.left; x < region.left + region.width; x++) {
      const from = source(kind, region, x, y);
      const src = from === null ? fill : at(picture, from[0], from[1]);
      const [r = 0, g = 0, b = 0] = picture.rgb.subarray(src, src + 3);
      rgb.set(kind === "recolour" ? [b, r, g] : [r, g, b], at(picture, x, y));
    }
  }
  return { ...picture, rgb };
};

// How much two pictures differ inside a region: the mean change a channel, out of 255.
export const changeIn = (before: Picture, after: Picture, region: Region): number => {
  let total = 0;
  for (let y = region.top; y < region.top + region.height; y++) {
    const start = at(before, region.left, y);
    for (let i = start; i < start + region.width * 3; i++)
      total += Math.abs((before.rgb[i] ?? 0) - (after.rgb[i] ?? 0));
  }
  return total / (region.width * region.height * 3);
};

const cells = (picture: Picture): readonly Region[] => {
  const width = Math.floor(picture.width / COLUMNS);
  const height = Math.floor(picture.height / ROWS);
  return Array.from({ length: COLUMNS * ROWS }, (_, i) => ({
    left: (i % COLUMNS) * width,
    top: Math.floor(i / COLUMNS) * height,
    width,
    height,
  }));
};

export type Planted = { readonly kind: Kind; readonly region: Region; readonly picture: Picture };

// One change a person could see, drawn at random: the kind first, then the first region, in a
// random order, where that kind of change shows. A kind no region shows gives way to the next.
// Undefined where no region shows any kind.
export const drawDefect = (picture: Picture, random: () => number): Planted | undefined => {
  const first = Math.floor(random() * KINDS.length);
  const shuffled = cells(picture)
    .map((region) => ({ region, order: random() }))
    .toSorted((a, b) => a.order - b.order);
  for (const kind of [...KINDS.slice(first), ...KINDS.slice(0, first)]) {
    for (const { region } of shuffled) {
      const changed = plant(picture, region, kind);
      if (changeIn(picture, changed, region) >= VISIBLE) return { kind, region, picture: changed };
    }
  }
  return undefined;
};

const decode = (path: string): Picture | undefined => {
  const probe = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      path,
    ],
    { encoding: "utf8" },
  );
  const [width, height] = probe.stdout.trim().split(",").map(Number);
  if (!width || !height) return undefined;
  const raw = spawnSync(
    "ffmpeg",
    ["-v", "error", "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: width * height * 3 + 1024 },
  );
  return raw.status === 0 ? { width, height, rgb: new Uint8Array(raw.stdout) } : undefined;
};

const encode = (picture: Picture, path: string): boolean =>
  spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-s",
      `${picture.width}x${picture.height}`,
      "-i",
      "-",
      "-frames:v",
      "1",
      path,
    ],
    { input: picture.rgb },
  ).status === 0;

const flag = (args: readonly string[], name: string, fallback: number): number => {
  const at = args.indexOf(name);
  const value = at === -1 ? Number.NaN : Number(args[at + 1]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const percent = (part: number, whole: number): number => Math.round((part / whole) * 100);

const main = (argv: readonly string[]): number => {
  const paths = argv.filter((arg, i) => !arg.startsWith("--") && !argv[i - 1]?.startsWith("--"));
  const [designPath, outDir] = paths.map((path) => resolve(path));
  if (designPath === undefined || outDir === undefined) {
    console.error("usage: seed-defect.ts DESIGN OUT_DIR [--count N] [--controls N] [--seed N]");
    return 2;
  }
  const design = decode(designPath);
  if (design === undefined) {
    console.error(`not a readable picture, or ffmpeg is missing: ${designPath}`);
    return 2;
  }
  const seed = flag(argv, "--seed", Date.now() % 1_000_000);
  const random = randomFrom(seed);
  const count = flag(argv, "--count", 4);
  const planted = Array.from({ length: count }, () => drawDefect(design, random)).filter(
    (drawn) => drawn !== undefined,
  );
  if (planted.length < count) {
    console.error(`no region of ${designPath} shows a planted change: use a frame with more on it`);
    return 2;
  }
  const cases = [
    ...planted,
    ...Array.from({ length: flag(argv, "--controls", 1) }, () => undefined),
  ]
    .map((drawn) => ({ drawn, order: random() }))
    .toSorted((a, b) => a.order - b.order)
    .map(({ drawn }, i) => ({ drawn, file: `case-${i + 1}.png` }));
  mkdirSync(outDir, { recursive: true });
  const failed = cases.filter(({ drawn, file }) => {
    const ok = encode(drawn?.picture ?? design, join(outDir, file));
    console.log(ok ? `ok ${file} ${drawn?.kind ?? "none"}` : `FAILED ${file}`);
    return !ok;
  });
  const answers = cases.map(({ drawn, file }) => ({
    file,
    kind: drawn?.kind ?? "none",
    // where the change is, as shares of the picture, so it can be found at any scale
    region:
      drawn === undefined
        ? null
        : {
            left: percent(drawn.region.left, design.width),
            top: percent(drawn.region.top, design.height),
            width: percent(drawn.region.width, design.width),
            height: percent(drawn.region.height, design.height),
          },
  }));
  writeFileSync(
    join(outDir, "answers.json"),
    `${JSON.stringify({ design: designPath, seed, cases: answers }, null, 2)}\n`,
  );
  return failed.length === 0 ? 0 : 1;
};

if (import.meta.main) process.exit(main(process.argv.slice(2)));
