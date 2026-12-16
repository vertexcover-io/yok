import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import * as z from "zod";

// Zip record signatures and offsets, from PKWARE's APPNOTE.TXT.
const END_OF_CENTRAL = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATE = 8;

type Entries = ReadonlyMap<string, () => Buffer>;

// Each entry's name, and a reader that inflates its bytes on demand. The central directory is the
// zip's own list of entries; a local header's sizes may be zero when a data descriptor follows.
export const readZip = (zip: Buffer): Entries => {
  const end = zip.lastIndexOf(END_OF_CENTRAL);
  if (end < 0 || end + 22 > zip.length) throw new Error("not a zip file");
  const count = zip.readUInt16LE(end + 10);
  const start = zip.readUInt32LE(end + 16);
  if (count === 0xffff || start === 0xffffffff) throw new Error("zip64 archives are not read");
  const entry = (at: number): readonly [name: string, read: () => Buffer, next: number] => {
    if (zip.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error("not a zip file");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    const read = (): Buffer => {
      if (zip.readUInt32LE(local) !== LOCAL_HEADER) throw new Error(`${name}: no local header`);
      const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(from, from + size);
      if (method === STORED) return data;
      if (method === DEFLATE) return inflateRawSync(data);
      throw new Error(`${name}: compression method ${method} is not read`);
    };
    return [name, read, next];
  };
  const collect = (left: number, at: number, found: [string, () => Buffer][]): Entries => {
    if (left === 0) return new Map(found);
    const [name, read, next] = entry(at);
    return collect(left - 1, next, [...found, [name, read]]);
  };
  return collect(count, start, []);
};

// The fields of the plugin's manifest.json this script relies on; packages/figma-plugin/FORMAT.md
// on the figma-export-plugin branch describes the rest.
const ManifestSchema = z.looseObject({
  format: z.literal("yok-figma-export"),
  version: z.literal(1),
  file: z.string(),
  screens: z.array(
    z.looseObject({
      id: z.string(),
      name: z.string(),
      width: z.number().positive(),
      png: z.string().regex(/^screens\/[A-Za-z0-9_-]+\.png$/),
    }),
  ),
});
type Manifest = z.infer<typeof ManifestSchema>;

export type FigmaExport = Readonly<{
  folder: string;
  manifest: Manifest;
  files: ReadonlyMap<string, () => Buffer>;
}>;

export type ExportedScreen = Readonly<{ name: string; file: string; width: number }>;

const MANIFEST = /^(?:([^/]+)\/)?manifest\.json$/;

// A path inside the export: no climbing out, no absolute path, no drive or backslash.
const isSafe = (path: string): boolean =>
  path !== "" && !path.startsWith("/") && !/[\\:]/.test(path) && !path.split("/").includes("..");

// The design folder an export unpacks into, named after its zip so two exports never share one.
const folderFor = (zipPath: string): string =>
  `figma-${basename(zipPath)
    .replace(/\.zip$/i, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")}`;

// The export a zip holds, or null when the zip is not one: no manifest.json at its top or one
// folder down, or a manifest of another format. Refuses an export it could not unpack safely.
export const readFigmaExport = async (zipPath: string): Promise<FigmaExport | null> => {
  const entries = readZip(await readFile(zipPath));
  const manifestName = [...entries.keys()].find((name) => MANIFEST.test(name));
  if (manifestName === undefined) return null;
  const raw: unknown = JSON.parse(entries.get(manifestName)?.().toString("utf8") ?? "null");
  if (Reflect.get(Object(raw), "format") !== "yok-figma-export") return null;
  const parsed = ManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${zipPath}: manifest.json: ${z.prettifyError(parsed.error)}`);
  }
  const root = manifestName.slice(0, -"manifest.json".length);
  const unsafe = [...entries.keys()].filter((name) => !isSafe(name));
  if (unsafe.length > 0) throw new Error(`${zipPath}: refused entries ${unsafe.join(", ")}`);
  const files = new Map(
    [...entries]
      .filter(([name]) => name.startsWith(root) && !name.endsWith("/"))
      .map(([name, read]) => [name.slice(root.length), read] as const),
  );
  const missing = parsed.data.screens.filter((s) => !files.has(s.png));
  if (missing.length > 0) {
    const names = missing.map((s) => `${s.name} (${s.png})`).join(", ");
    throw new Error(`${zipPath}: no picture for screens ${names}`);
  }
  return { folder: folderFor(zipPath), manifest: parsed.data, files };
};

// Writes every file of the export under designDir/FOLDER and returns its screens in the
// manifest's order, each with its path relative to designDir.
export const unpackFigmaExport = async (
  exported: FigmaExport,
  designDir: string,
): Promise<readonly ExportedScreen[]> => {
  const target = join(designDir, exported.folder);
  await Promise.all(
    [...exported.files].map(async ([name, read]) => {
      const path = join(target, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, read());
    }),
  );
  return exported.manifest.screens.map((s) => ({
    name: s.name,
    file: `${exported.folder}/${s.png}`,
    width: Math.round(s.width),
  }));
};
