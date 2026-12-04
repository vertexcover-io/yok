import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { parse } from "yaml";
import { writeDesignIndex } from "../../skills/ticket-fetcher/scripts/ticket.ts";
import { buildSpec, fileSafe, screenFile } from "./spec.ts";
import { addToZip, closeZip, openZip } from "./ui.ts";

// A whole zip from the window's three steps: open, add each file as it arrives, close.
const zipOf = (
  root: string,
  files: ReadonlyMap<string, Uint8Array | string>,
  spec: Parameters<typeof closeZip>[1],
  notes: string,
): Uint8Array => {
  const zip = openZip(root);
  for (const [path, data] of files) addToZip(zip, path, data);
  return new Uint8Array(Buffer.concat(closeZip(zip, spec, notes)));
};

test("SC7: the zip holds every file under one folder named after the Figma file, contents unchanged", () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1"/></svg>';
  const spec = buildSpec({
    file: "Logo Maker",
    exportedAt: "2026-12-03T10:00:00.000Z",
    scope: "file",
    pages: [{ id: "0:1", name: "Page 1" }],
    sections: [],
    screens: [],
    properties: {},
    icons: {},
    images: {},
    components: {},
    flows: { starts: [], links: [] },
  });
  const files = new Map<string, Uint8Array | string>([
    ["screens/001-A.png", png],
    ["assets/icons/x.svg", svg],
  ]);

  const entries = unzipSync(zipOf("Logo-Maker", files, spec, "# Dev notes\n"));

  expect(Object.keys(entries).sort()).toEqual([
    "Logo-Maker/DEV_NOTES.md",
    "Logo-Maker/assets/icons/x.svg",
    "Logo-Maker/screens/001-A.png",
    "Logo-Maker/spec.yaml",
  ]);
  expect(entries["Logo-Maker/screens/001-A.png"]).toEqual(png);
  expect(strFromU8(entries["Logo-Maker/assets/icons/x.svg"] ?? new Uint8Array())).toBe(svg);
  expect(strFromU8(entries["Logo-Maker/DEV_NOTES.md"] ?? new Uint8Array())).toBe("# Dev notes\n");
  expect(parse(strFromU8(entries["Logo-Maker/spec.yaml"] ?? new Uint8Array()))).toEqual(spec);
});

test("a file is written into the zip as it arrives, before Export ends, and PNGs are stored", () => {
  const png = new Uint8Array(1000).fill(7);
  const zip = openZip("Root");

  addToZip(zip, "screens/001-A.png", png);

  expect(zip.chunks.reduce((total, chunk) => total + chunk.length, 0)).toBeGreaterThan(png.length);
});

// The zip format has two sides: this plugin writes it and yok's ticket-fetcher reads it.
test("the plugin's own zip unpacks through yok's ticket-fetcher, each screen indexed at its frame width, dotted names included", async () => {
  const frames = [
    { name: "Add Logo", node: "1:1" },
    { name: "Loading...", node: "1:2" },
  ];
  const screens = frames.map(({ name, node }, index) => ({
    name,
    node,
    page: "Page 1",
    image: screenFile(index + 1, name, node),
    size: [375, 812] satisfies [number, number],
    frame: { id: node, type: "FRAME", name, x: 0, y: 0, width: 375, height: 812 },
  }));
  const icon = `assets/icons/${fileSafe("Step 1..2", "3:1")}.svg`;
  const spec = buildSpec({
    file: "Logo Maker",
    exportedAt: "2026-12-03T10:00:00.000Z",
    scope: "file",
    pages: [{ id: "0:1", name: "Page 1" }],
    sections: [],
    screens,
    properties: {},
    icons: { "Icons/Close": { file: icon, node: "3:1", size: [24, 24] } },
    images: {},
    components: {},
    flows: { starts: [], links: [] },
  });
  const files = new Map<string, Uint8Array | string>([
    ...screens.map(({ image }): [string, Uint8Array] => [image, new Uint8Array([137, 80, 78, 71])]),
    [icon, "<svg/>"],
  ]);
  const root = fileSafe("Logo Maker", "figma-export");
  const dir = mkdtempSync(join(tmpdir(), "plugin-zip-"));
  const zipPath = join(dir, `${root}.zip`);
  writeFileSync(zipPath, zipOf(root, files, spec, "# Dev notes\n"));

  const result = await writeDesignIndex(null, join(dir, "design"), [], [zipPath]);

  expect(result.exports).toEqual([join(dir, "design", root, "spec.yaml")]);
  expect(
    readFileSync(join(dir, "design", "INDEX.md"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("|  |")),
  ).toEqual(
    screens.map(
      ({ image }) => `|  | \`design/${root}/${image}\` | 375 | Figma export \`${root}\` |  |`,
    ),
  );
  expect(existsSync(join(dir, "design", root, icon))).toBe(true);
});
