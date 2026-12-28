import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import { iconReuse, withPreviews } from "./icon-reuse.ts";

const ffmpegMissing = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0;

const svg = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">${body}</svg>`;
const png = (markup: string, width: number): Uint8Array =>
  new Resvg(markup, { fitTo: { mode: "width", value: width } }).render().asPng();

// Filled shapes: a thin stroke's edges move with resolution, and so would the scores.
const arrow = (colour: string): string => `<path d="M3 10h11V5l7 7-7 7v-5H3z" fill="${colour}"/>`;
const PLUS = '<path d="M10.5 3h3v18h-3zM3 10.5h18v3H3z"/>';

// An icons folder and an asset catalog holding one image set per entry of `sets`.
const workspace = (files: {
  icons: Record<string, string | Uint8Array>;
  sets: Record<string, Record<string, string | Uint8Array>>;
}): { icons: string; assets: string; cacheDir: string } => {
  const root = mkdtempSync(join(tmpdir(), "icon-reuse-"));
  const icons = join(root, "icons");
  const assets = join(root, "App", "Assets.xcassets");
  mkdirSync(icons, { recursive: true });
  mkdirSync(assets, { recursive: true });
  for (const [name, content] of Object.entries(files.icons))
    writeFileSync(join(icons, name), content);
  for (const [set, contents] of Object.entries(files.sets)) {
    const dir = join(assets, `${set}.imageset`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Contents.json"), "{}");
    for (const [name, content] of Object.entries(contents)) writeFileSync(join(dir, name), content);
  }
  return { icons, assets: join(root, "App"), cacheDir: join(root, "cache") };
};

const reuse = (dirs: { icons: string; assets: string; cacheDir: string }, top = 3) =>
  iconReuse({ icons: dirs.icons, assets: [dirs.assets], top, cacheDir: dirs.cacheDir });

// A gold coin drawn only in gradients: with gradients painted black it is a plain black disc.
const GOLD_COIN =
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFE680"/><stop offset="1" stop-color="#B8860B"/></linearGradient><linearGradient id="h"><stop offset="0" stop-color="#FFF8D0"/><stop offset="1" stop-color="#FFD24D"/></linearGradient></defs><circle cx="12" cy="12" r="11" fill="url(#g)"/><path d="M12 5l2 5h5l-4 3 2 5-5-3-5 3 2-5-4-3h5z" fill="url(#h)"/>';

describe.skipIf(ffmpegMissing)("iconReuse", () => {
  test("one shape drawn at two sizes is the first candidate, found by both passes", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        ic_next: { "next@3x.png": png(svg(arrow("#000")), 128) },
        ic_plus: { "plus.png": png(svg(PLUS), 128) },
      },
    });

    const { icons } = await reuse(dirs);

    expect(icons).toHaveLength(1);
    expect(icons[0]?.icon).toBe("next.svg");
    expect(icons[0]?.candidates[0]).toMatchObject({
      letter: "A",
      name: "ic_next",
      foundBy: ["gradientsBlack", "trueColour"],
    });
    expect(icons[0]?.candidates[0]?.scores.trueColour.score).toBeGreaterThan(0.9);
  });

  test("an icon whose two passes disagree lists both passes' picks once each, best first", async () => {
    const dirs = workspace({
      icons: { "coin.svg": svg(GOLD_COIN) },
      sets: {
        coinPurchaseCoin: { "coin.png": png(svg(GOLD_COIN), 128) },
        dot: { "dot.png": png(svg('<circle cx="12" cy="12" r="11"/>'), 128) },
      },
    });

    const one = await reuse(dirs, 1);
    const two = await reuse(dirs, 2);

    expect(one.icons[0]?.candidates.map((c) => [c.letter, c.name, c.foundBy])).toEqual([
      ["A", "coinPurchaseCoin", ["trueColour"]],
      ["B", "dot", ["gradientsBlack"]],
    ]);
    expect(two.icons[0]?.candidates.map((c) => c.name)).toEqual(["coinPurchaseCoin", "dot"]);
    expect(two.icons[0]?.candidates[0]?.foundBy).toEqual(["gradientsBlack", "trueColour"]);
  });

  test("one colour on transparent is tintable; two colours, an opaque background or a gradient is not", async () => {
    const gradient =
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#F00"/><stop offset="1" stop-color="#00F"/></linearGradient></defs><path d="M3 10h11V5l7 7-7 7v-5H3z" fill="url(#g)"/>';
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        one_colour: { "a.png": png(svg(arrow("#E53935")), 128) },
        two_colours: {
          "a.png": png(
            svg(`${arrow("#E53935")}<rect x="3" y="3" width="6" height="6" fill="#1E6FFF"/>`),
            128,
          ),
        },
        opaque: {
          "a.png": png(svg(`<rect width="24" height="24" fill="#FFF"/>${arrow("#000")}`), 128),
        },
        gradient: { "a.svg": svg(gradient) },
      },
    });

    const { icons } = await reuse(dirs, 4);
    const tintable = Object.fromEntries(
      (icons[0]?.candidates ?? []).map((c) => [c.name, c.file.tintable]),
    );

    expect(tintable).toEqual({
      one_colour: true,
      two_colours: false,
      opaque: false,
      gradient: false,
    });
  });

  test("the glyph score is 1 for the same glyph and lower for a shifted part or another glyph", async () => {
    // a T, then the same T with its stem moved right
    const tee = '<path d="M3 3h18v3H3zM10.5 6h3v15h-3z"/>';
    const shifted = '<path d="M3 3h18v3H3zM12.5 6h3v15h-3z"/>';
    const dirs = workspace({
      icons: { "tee.svg": svg(tee) },
      sets: {
        same: { "a.svg": svg(tee) },
        shifted: { "a.svg": svg(shifted) },
        plus: { "a.svg": svg(PLUS) },
      },
    });

    const { icons } = await reuse(dirs);
    const glyph = Object.fromEntries(
      (icons[0]?.candidates ?? []).map((c) => [c.name, c.scores.gradientsBlack.glyph]),
    );

    expect(glyph.same).toBe(1);
    expect(glyph.shifted).toBeLessThan(1);
    expect(glyph.plus).toBeLessThan(glyph.shifted ?? 0);
  });

  test("a ring scores near 1 against the same ring drawn on a filled plate", async () => {
    const ring = (colour: string) =>
      `<circle cx="12" cy="12" r="7" fill="none" stroke="${colour}" stroke-width="2"/>`;
    const dirs = workspace({
      icons: { "ring.svg": svg(ring("#000")) },
      sets: {
        ring_on_plate: {
          "a.png": png(svg(`<circle cx="12" cy="12" r="12" fill="#1E6FFF"/>${ring("#FFF")}`), 128),
        },
      },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates[0]?.scores.gradientsBlack.glyph).toBeGreaterThan(0.9);
  });

  test("an image set with the exact glyph ranks above one that draws it inside a frame", async () => {
    const badge = '<path d="M4 8h3v3h3V8h3v8h-3v-3H7v3H4zM14 8h3l3 4-3 4h-3z"/>';
    const frame =
      '<rect x="1" y="4" width="22" height="16" rx="3" fill="none" stroke="#000" stroke-width="1.5"/>';
    const dirs = workspace({
      icons: { "badge.svg": svg(badge) },
      sets: {
        badge_framed: { "a.png": png(svg(`${frame}${badge}`), 128) },
        badge: { "a.png": png(svg(badge), 128) },
      },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates.map((c) => c.name)).toEqual(["badge", "badge_framed"]);
  });

  test("a plate drawn into the file is named by its shape", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        bare: { "a.png": png(svg(arrow("#000")), 128) },
        on_circle: {
          "a.png": png(svg(`<circle cx="12" cy="12" r="12" fill="#1E6FFF"/>${arrow("#FFF")}`), 128),
        },
        on_rounded: {
          "a.png": png(
            svg(`<rect width="24" height="24" rx="5" fill="#1E6FFF"/>${arrow("#FFF")}`),
            128,
          ),
        },
      },
    });

    const { icons } = await reuse(dirs);
    const facts = Object.fromEntries((icons[0]?.candidates ?? []).map((c) => [c.name, c.file]));

    expect(facts).toEqual({
      bare: { type: "png", tintable: true, plate: "none" },
      on_circle: { type: "png", tintable: false, plate: "circle" },
      on_rounded: { type: "png", tintable: false, plate: "rounded square" },
    });
  });

  test("previews copy each candidate once, as a file a browser shows, named on the candidate", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")), "next2.svg": svg(arrow("#333")) },
      sets: {
        ic_next: { "next@3x.png": png(svg(arrow("#000")), 128) },
        "ic plus": { "plus.svg": svg(PLUS) },
      },
    });
    const previews = join(dirs.cacheDir, "..", "previews");

    const report = await withPreviews(await reuse(dirs), previews);

    const names = report.icons.flatMap((row) => row.candidates.map((c) => c.preview));
    expect(names).toContain("ic_next.png");
    expect(names).toContain("ic-plus.svg");
    expect(readdirSync(previews).sort()).toEqual(["ic-plus.svg", "ic_next.png", "sheets"]);
    expect(readFileSync(join(previews, "ic_next.png"))).toEqual(
      Buffer.from(png(svg(arrow("#000")), 128)),
    );
  });

  test("two image sets with one name get two preview files", async () => {
    const dirs = workspace({ icons: { "next.svg": svg(arrow("#000")) }, sets: {} });
    const widget = join(dirs.assets, "Widget", "Assets.xcassets", "ic_next.imageset");
    const app = join(dirs.assets, "Main", "Assets.xcassets", "ic_next.imageset");
    mkdirSync(widget, { recursive: true });
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "next.png"), png(svg(arrow("#000")), 128));
    writeFileSync(join(widget, "next.png"), png(svg(arrow("#333")), 64));
    const previews = join(dirs.cacheDir, "..", "previews");

    const report = await withPreviews(await reuse(dirs), previews);

    const names = report.icons[0]?.candidates.map((c) => c.preview) ?? [];
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(readdirSync(previews).filter((f) => f !== "sheets")).toHaveLength(2);
  });

  test("each icon gets a contact sheet PNG under the previews folder, its path on the row", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")), "plus.svg": svg(PLUS) },
      sets: { ic_next: { "next.png": png(svg(arrow("#000")), 128) } },
    });
    const previews = join(dirs.cacheDir, "..", "previews");

    const report = await withPreviews(await reuse(dirs), previews);

    const sheets = report.icons.map((row) => row.sheet);
    expect(sheets).toEqual([
      join(previews, "sheets", "next.png"),
      join(previews, "sheets", "plus.png"),
    ]);
    const bytes = readFileSync(join(previews, "sheets", "next.png"));
    expect(bytes.subarray(1, 4).toString()).toBe("PNG");
    // two tiles, the design and candidate A, side by side on one row
    expect(bytes.readUInt32BE(16)).toBeGreaterThan(400);
  });

  test("a plus is not a reuse of the same plus turned 45 degrees into a close icon", async () => {
    const close = svg(`<g transform="rotate(45 12 12)">${PLUS}</g>`);
    const dirs = workspace({
      icons: { "plus.svg": svg(PLUS) },
      sets: { ic_close: { "close.png": png(close, 128) } },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates[0]?.name).toBe("ic_close");
    expect(icons[0]?.candidates[0]?.scores.gradientsBlack.score).toBeLessThanOrEqual(0.9);
  });

  test("a tinted copy matches its original", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        ic_next_red: { "next.png": png(svg(arrow("#E53935")), 128) },
        ic_plus: { "plus.png": png(svg(PLUS), 128) },
      },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates[0]?.name).toBe("ic_next_red");
    expect(icons[0]?.candidates[0]?.scores.gradientsBlack.shape).toBeGreaterThan(0.9);
  });

  test("a glyph on a filled circular plate matches the bare glyph", async () => {
    const onPlate = svg(`<circle cx="12" cy="12" r="12" fill="#1E6FFF"/>${arrow("#FFF")}`);
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        btn_next: { "next.png": png(onPlate, 128) },
        dot: { "dot.png": png(svg('<circle cx="12" cy="12" r="12" fill="#1E6FFF"/>'), 128) },
      },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates.map((c) => c.name)).toEqual(["btn_next", "dot"]);
    expect(icons[0]?.candidates[0]?.scores.gradientsBlack.shape).toBeGreaterThan(0.8);
  });

  test("an #RRGGBBAA colour is drawn with its opacity", async () => {
    const dirs = workspace({
      icons: {
        "faint.svg": svg(arrow("#00000010")),
        "half.svg": svg(arrow("#00000080")),
        "opaque.svg": svg(arrow("#000000FF")),
      },
      sets: { ic_next: { "next.png": png(svg(arrow("#000")), 128) } },
    });

    const { icons } = await reuse(dirs);
    const shapeOf = (icon: string) =>
      icons.find((row) => row.icon === icon)?.candidates[0]?.scores.gradientsBlack.shape;

    // ink is the alpha: 6% is below the 10% that counts as ink at all, and 50% is half the ink
    expect(shapeOf("faint.svg")).toBe(0);
    expect(shapeOf("half.svg")).toBeLessThan(0.7);
    expect(shapeOf("opaque.svg")).toBeGreaterThan(0.9);
  });

  test("an image set that cannot be read is skipped with the reason, and the rest are ranked", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        broken: { "broken.png": "not a png" },
        empty: {},
        ic_next: { "next.png": png(svg(arrow("#000")), 128) },
      },
    });

    const { icons, skipped } = await reuse(dirs);

    expect(icons[0]?.candidates.map((c) => c.name)).toEqual(["ic_next"]);
    expect(skipped).toHaveLength(2);
    expect(skipped.find((s) => s.path.endsWith("broken.png"))?.reason).toContain(
      "ffmpeg could not decode it",
    );
    expect(skipped.find((s) => s.path.endsWith("empty.imageset"))?.reason).toBe(
      "no PNG, JPG, PDF or SVG file in the image set",
    );
  });

  test("a second run reads the image sets' features from the cache, not from the files", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        ic_next: { "next.png": png(svg(arrow("#000")), 128) },
        ic_plus: { "plus.png": png(svg(PLUS), 128) },
      },
    });

    const first = await reuse(dirs);
    expect(first.icons[0]?.candidates[0]?.name).toBe("ic_next");
    // Swap what the cache holds for the two sets: a second run that reads it ranks them the other way.
    const [file] = readdirSync(dirs.cacheDir);
    const path = join(dirs.cacheDir, file ?? "");
    const { version, entries } = JSON.parse(readFileSync(path, "utf8"));
    const [swapped, other] = Object.values<unknown>(entries);
    const keys = Object.keys(entries);
    entries[keys[0] ?? ""] = other;
    entries[keys[1] ?? ""] = swapped;
    writeFileSync(path, JSON.stringify({ version, entries }));

    const second = await reuse(dirs);

    expect(second.icons[0]?.candidates[0]?.name).toBe("ic_plus");
  });
});

describe("icon-reuse.ts", () => {
  const cli = (args: string[]) =>
    spawnSync("bun", [join(import.meta.dir, "icon-reuse.ts"), ...args], { encoding: "utf8" });

  test.skipIf(ffmpegMissing)("an empty icons folder writes an empty list", () => {
    const dirs = workspace({ icons: {}, sets: {} });
    const out = join(dirs.icons, "..", "reuse.json");

    const run = cli([
      "--icons",
      dirs.icons,
      "--assets",
      dirs.assets,
      "--out",
      out,
      "--cache",
      dirs.cacheDir,
    ]);

    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ icons: [], skipped: [] });
  });

  // PATH holds only bun's own folder, so ffmpeg cannot be found unless it sits beside bun.
  const bunOnly = dirname(process.execPath);
  test.skipIf(existsSync(join(bunOnly, "ffmpeg")))(
    "without ffmpeg on PATH it exits 2 and names ffmpeg",
    () => {
      const dirs = workspace({ icons: {}, sets: {} });

      const run = spawnSync(
        process.execPath,
        [
          join(import.meta.dir, "icon-reuse.ts"),
          "--icons",
          dirs.icons,
          "--assets",
          dirs.assets,
          "--out",
          join(dirs.icons, "..", "reuse.json"),
        ],
        { encoding: "utf8", env: { ...process.env, PATH: bunOnly } },
      );

      expect(run.status).toBe(2);
      expect(run.stderr).toContain("ffmpeg is not on PATH");
    },
  );

  test("a missing --out or an icons path that is no folder exits 2 with the usage", () => {
    const dirs = workspace({ icons: {}, sets: {} });

    const noOut = cli(["--icons", dirs.icons, "--assets", dirs.assets]);
    const noFolder = cli([
      "--icons",
      join(dirs.icons, "nope"),
      "--assets",
      dirs.assets,
      "--out",
      "x.json",
    ]);

    expect(noOut.status).toBe(2);
    expect(noOut.stderr).toContain("usage: icon-reuse.ts");
    expect(noFolder.status).toBe(2);
    expect(noFolder.stderr).toContain("not a folder");
  });
});
