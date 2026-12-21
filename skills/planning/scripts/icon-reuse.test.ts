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

const reuse = (dirs: { icons: string; assets: string; cacheDir: string }) =>
  iconReuse({ icons: dirs.icons, assets: [dirs.assets], top: 3, cacheDir: dirs.cacheDir });

describe.skipIf(ffmpegMissing)("iconReuse", () => {
  test("one shape drawn at two sizes is a reuse", async () => {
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
    expect(icons[0]?.candidates[0]?.name).toBe("ic_next");
    expect(icons[0]?.candidates[0]?.score).toBeGreaterThan(0.9);
    expect(icons[0]?.call).toBe("reuse");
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
    expect(readdirSync(previews).sort()).toEqual(["ic-plus.svg", "ic_next.png"]);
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
    expect(readdirSync(previews)).toHaveLength(2);
  });

  test("a plus is not a reuse of the same plus turned 45 degrees into a close icon", async () => {
    const close = svg(`<g transform="rotate(45 12 12)">${PLUS}</g>`);
    const dirs = workspace({
      icons: { "plus.svg": svg(PLUS) },
      sets: { ic_close: { "close.png": png(close, 128) } },
    });

    const { icons } = await reuse(dirs);

    expect(icons[0]?.candidates[0]?.name).toBe("ic_close");
    expect(icons[0]?.call).not.toBe("reuse");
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
    expect(icons[0]?.candidates[0]?.shape).toBeGreaterThan(0.9);
    expect(icons[0]?.call).toBe("reuse");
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
    expect(icons[0]?.candidates[0]?.shape).toBeGreaterThan(0.8);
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
    const shapeOf = (icon: string) => icons.find((row) => row.icon === icon)?.candidates[0]?.shape;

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

  test("a second run reads the image sets' features from the cache and ranks the same", async () => {
    const dirs = workspace({
      icons: { "next.svg": svg(arrow("#000")) },
      sets: {
        ic_next: { "next.png": png(svg(arrow("#000")), 128) },
        ic_plus: { "plus.png": png(svg(PLUS), 128) },
      },
    });

    const first = await reuse(dirs);
    const second = await reuse(dirs);

    expect(second).toEqual(first);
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
