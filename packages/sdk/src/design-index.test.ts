import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planFrameTable, readDesignFrames, specFrames } from "./design-index.ts";

const SPEC = `assets:
  icons:
    close: { file: assets/icons/close.svg, size: [24, 24] }
conventions:
  frames: "a list of { file, node, size, shows }"
screens:
  home:
    frames:
      - { file: screens/001-Home.png, node: "1:2", size: [375, 812], shows: home }
    states:
      menu:
        frames:
          - file: screens/002-Menu.png
            size: [390, 900]
          - file: screens/001-Home.png
            size: [375, 812]
`;
const INDEX = "| Screen | Local file | Width |\n|---|---|---|\n| Home | `design/a.png` | 1440 |\n";
const MANIFEST = JSON.stringify({ screens: [{ id: "1:2", png: "screens/1-2.png", width: 375 }] });

const designWith = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(join(tmpdir(), "design-"));
  mkdirSync(join(dir, "design"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, "design", name), text);
  }
  return dir;
};

test("specFrames reads the frames: lists at any depth, inline or block, each file once, and no icon", () => {
  expect(specFrames(SPEC)).toEqual([
    { frame: "design/screens/001-Home.png", width: "375" },
    { frame: "design/screens/002-Menu.png", width: "390" },
  ]);
});

describe("readDesignFrames", () => {
  test("INDEX.md wins over spec.yaml, and spec.yaml over manifest.json", async () => {
    const all = { "INDEX.md": INDEX, "spec.yaml": SPEC, "manifest.json": MANIFEST };
    const { "INDEX.md": _, ...unindexed } = all;

    expect((await readDesignFrames(designWith(all)))?.source).toBe("design/INDEX.md");
    expect((await readDesignFrames(designWith(unindexed)))?.source).toBe("design/spec.yaml");
    expect(await readDesignFrames(designWith({ "manifest.json": MANIFEST }))).toEqual({
      source: "design/manifest.json",
      frames: [{ frame: "design/screens/1-2.png", width: "375" }],
    });
  });

  test("no list gives undefined, and one that cannot be read throws naming its file", async () => {
    expect(await readDesignFrames(designWith({}))).toBeUndefined();
    await expect(readDesignFrames(designWith({ "spec.yaml": "a: [" }))).rejects.toThrow(
      "spec.yaml",
    );
    await expect(readDesignFrames(designWith({ "manifest.json": "{" }))).rejects.toThrow(
      "manifest.json",
    );
  });
});

test("planFrameTable reads columns in any order, and marks a not-built row", () => {
  const plan =
    "## Design Frames\n\n| File | Screen | Route | Width |\n|---|---|---|---|\n| `design/a.png` | Home | Open. | 390 |\n| design/b.png — not built: the device draws it | Prompt | Tap. | 390 |\n\n## Next\n";

  expect(planFrameTable(plan)?.rows).toEqual([
    { frame: "design/a.png", screen: "Home", width: "390", route: "Open.", built: true },
    { frame: "design/b.png", screen: "Prompt", width: "390", route: "Tap.", built: false },
  ]);
  expect(planFrameTable("# Plan\n")).toBeUndefined();
});
