import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifest, screen, shopExport, zip } from "./figma-export.fixtures.ts";
import { readFigmaExport, readZip, unpackFigmaExport } from "./figma-export.ts";

describe("readZip", () => {
  test("reads each entry's bytes back by name", () => {
    const entries = readZip(zip({ "a.txt": "alpha", "dir/b.txt": "beta" }));

    expect([...entries.keys()]).toEqual(["a.txt", "dir/b.txt"]);
    expect(entries.get("dir/b.txt")?.().toString()).toBe("beta");
  });

  test("refuses a file that is not a zip", () => {
    expect(() => readZip(Buffer.from("not a zip"))).toThrow("not a zip file");
  });
});

describe("Figma export", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "figma-export-"));
  });
  const write = (name: string, bytes: Buffer) => {
    const path = join(root, name);
    writeFileSync(path, bytes);
    return path;
  };

  test("unpacks into design/figma-ZIPNAME/ and returns every screen in manifest order, with its width", async () => {
    const exported = await readFigmaExport(write("Shop-2026.zip", shopExport()));
    if (exported === null) throw new Error("expected an export");

    const screens = await unpackFigmaExport(exported, join(root, "design"));

    expect(screens).toEqual([
      { name: "Homepage", file: "figma-Shop-2026/screens/4-1.png", width: 1440 },
      { name: "Cart", file: "figma-Shop-2026/screens/4-2.png", width: 390 },
    ]);
    expect(
      readFileSync(join(root, "design", "figma-Shop-2026", "screens", "4-2.png"), "utf8"),
    ).toBe("png-2");
    expect(existsSync(join(root, "design", "figma-Shop-2026", "manifest.json"))).toBe(true);
    expect(existsSync(join(root, "design", "figma-Shop-2026", "styles.json"))).toBe(true);
  });

  test.each([
    ["a zip with no manifest", zip({ "readme.txt": "hi" })],
    ["a zip whose manifest is another format", zip({ "manifest.json": manifest([], "other") })],
  ])("%s is not a Figma export", async (_, bytes) => {
    expect(await readFigmaExport(write("other.zip", bytes))).toBeNull();
  });

  test("an entry that climbs out of the export folder is refused, naming it, and nothing is written", async () => {
    const bytes = zip({
      "Shop/manifest.json": manifest([screen("4:1", "Homepage", 1440)]),
      "Shop/screens/4-1.png": "png",
      "Shop/../../evil.txt": "x",
    });

    await expect(readFigmaExport(write("Shop.zip", bytes))).rejects.toThrow("Shop/../../evil.txt");
    expect(existsSync(join(root, "design"))).toBe(false);
  });

  test("a screen whose picture is missing from the zip is refused, naming the screen", async () => {
    const bytes = zip({ "Shop/manifest.json": manifest([screen("4:1", "Homepage", 1440)]) });

    await expect(readFigmaExport(write("Shop.zip", bytes))).rejects.toThrow("Homepage");
  });
});
