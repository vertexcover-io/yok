import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipTo } from "@yok/sdk";
import { strFromU8, unzipSync } from "fflate";
import { danglingIds, parseExport } from "./format.ts";
import { exportDesign } from "./read.ts";
import { fileSafe } from "./rules.ts";
import { addToZip, closeZip, openZip, summarize } from "./ui.ts";

// A whole zip from the window's three steps: open, add each file as it arrives, close.
const zipOf = (root: string, files: ReadonlyMap<string, Uint8Array | string>): Uint8Array => {
  const zip = openZip(root);
  for (const [path, data] of files) addToZip(zip, path, data);
  return new Uint8Array(Buffer.concat(closeZip(zip)));
};

test("SC7: the zip holds every file under one folder named after the Figma file, contents unchanged", () => {
  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h1"/></svg>';
  const manifest = JSON.stringify({ format: "yok-figma-export", note: "Why this" });
  const files = new Map<string, Uint8Array | string>([
    ["screens/1-1.png", png],
    ["icons/I1-2-3-4.svg", svg],
    ["manifest.json", manifest],
  ]);

  const entries = unzipSync(zipOf("Sample-App", files));

  expect(Object.keys(entries).sort()).toEqual([
    "Sample-App/icons/I1-2-3-4.svg",
    "Sample-App/manifest.json",
    "Sample-App/screens/1-1.png",
  ]);
  expect(entries["Sample-App/screens/1-1.png"]).toEqual(png);
  expect(strFromU8(entries["Sample-App/icons/I1-2-3-4.svg"] ?? new Uint8Array())).toBe(svg);
  expect(strFromU8(entries["Sample-App/manifest.json"] ?? new Uint8Array())).toBe(manifest);
});

test("a file is written into the zip as it arrives, before Export ends, and binary files are stored", () => {
  const png = new Uint8Array(1000).fill(7);
  const zip = openZip("Root");

  addToZip(zip, "screens/1-1.png", png);

  expect(zip.chunks.reduce((total, chunk) => total + chunk.length, 0)).toBeGreaterThan(png.length);
});

test("the done view's rows count what the export holds", () => {
  const counts = {
    screens: 2,
    icons: 3,
    images: 1,
    components: 4,
    styles: 5,
    variables: 6,
    starts: 1,
    reactions: 7,
    notes: 0,
  };

  expect(summarize({ counts })).toEqual([
    ["Screens", "2"],
    ["Icons", "3"],
    ["Images", "1"],
    ["Components", "4"],
    ["Styles and variables", "11"],
    ["Prototype flows", "1 start · 7 reactions"],
    ["Notes", "0"],
  ]);
  expect(summarize({ counts: { ...counts, starts: 0, reactions: 0 } })[5]).toEqual([
    "Prototype flows",
    "None",
  ]);
});

type Fake = { [key: string]: unknown; parent: Fake | null; children?: Fake[] };

// A Figma file whose screen holds an icon nested in an instance, so its file name comes from an
// id with `;` in it, and whose file name needs making safe for a folder.
const figmaFile = (): PluginAPI => {
  const node = (props: Record<string, unknown>, children: Fake[] = []): Fake => {
    const made: Fake = {
      visible: true,
      x: 0,
      y: 0,
      width: 375,
      height: 812,
      ...props,
      parent: null,
    };
    made.children = children;
    made.findAll = () => [];
    for (const child of children) child.parent = made;
    return made;
  };
  const icon = node({
    id: "I1:2;3:4",
    type: "VECTOR",
    name: "Close",
    exportAsync: async () => "<svg/>",
  });
  const frames = ["Add Photo", "Loading..."].map((name, index) =>
    node(
      {
        id: `1:${index + 1}`,
        type: "FRAME",
        name,
        exportAsync: async () => new Uint8Array([137, 80, 78, 71]),
      },
      index === 0 ? [icon] : [],
    ),
  );
  const page = node(
    { id: "0:1", type: "PAGE", name: "Page 1", flowStartingPoints: [], loadAsync: async () => {} },
    frames,
  );
  return { root: node({ id: "0:0", type: "DOCUMENT", name: "Sample App.." }, [page]) } as never;
};

// The zip format has two sides: this plugin writes it and yok's ticket-fetcher reads it.
test("the plugin's own zip unpacks through yok's unzip, every file in place and every JSON file still valid", async () => {
  const files = new Map<string, Uint8Array | string>();
  await exportDesign(
    figmaFile(),
    [],
    { file: (path, data) => void files.set(path, data), progress: () => {} },
    "2026-12-03T10:00:00.000Z",
  );
  const root = fileSafe("Sample App..", "figma-export");
  const dir = mkdtempSync(join(tmpdir(), "plugin-zip-"));
  const zipPath = join(dir, `${root}.zip`);
  writeFileSync(zipPath, zipOf(root, files));
  const out = join(dir, "unpacked");

  const { files: written, skipped } = await unzipTo(zipPath, out);

  expect(skipped).toEqual([]);
  expect([...written].sort()).toEqual([...files.keys()].map((path) => `${root}/${path}`).sort());
  expect(written).toContain(`${root}/icons/I1-2-3-4.svg`);
  const unpacked = new Map(
    [...files].map(([path, data]): [string, Uint8Array | string] => [
      path,
      typeof data === "string"
        ? readFileSync(join(out, root, path), "utf8")
        : readFileSync(join(out, root, path)),
    ]),
  );
  const parsed = parseExport(unpacked);
  expect(parsed).toEqual(parseExport(files));
  expect(danglingIds(parsed, unpacked)).toEqual([]);
});
