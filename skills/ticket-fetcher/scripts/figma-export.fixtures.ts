import { crc32, deflateRawSync } from "node:zlib";

// Zips shaped like the Figma plugin's export, for the ticket-fetcher tests.
// A zip as the Figma plugin writes one: deflated entries, a central directory, no zip64.
export const zip = (files: Readonly<Record<string, string | Buffer>>): Buffer => {
  const u16 = (n: number) => Buffer.from([n & 0xff, (n >> 8) & 0xff]);
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return b;
  };
  const parts = Object.entries(files).map(([path, body]) => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
    return { name: Buffer.from(path), data, packed: deflateRawSync(data) };
  });
  const shared = (p: (typeof parts)[number]) => [
    u16(20),
    u16(0x0800),
    u16(8),
    u16(0),
    u16(0),
    u32(crc32(p.data)),
    u32(p.packed.length),
    u32(p.data.length),
    u16(p.name.length),
    u16(0),
  ];
  const offsets = parts.map((_, i) =>
    parts.slice(0, i).reduce((sum, p) => sum + 30 + p.name.length + p.packed.length, 0),
  );
  const locals = parts.flatMap((p) => [u32(0x04034b50), ...shared(p), p.name, p.packed]);
  const central = parts.flatMap((p, i) => [
    u32(0x02014b50),
    u16(20),
    ...shared(p),
    u16(0),
    u16(0),
    u16(0),
    u32(0),
    u32(offsets[i] ?? 0),
    p.name,
  ]);
  const localBytes = Buffer.concat(locals);
  const centralBytes = Buffer.concat(central);
  return Buffer.concat([
    localBytes,
    centralBytes,
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(parts.length),
    u16(parts.length),
    u32(centralBytes.length),
    u32(localBytes.length),
    u16(0),
  ]);
};

export const manifest = (
  screens: readonly Record<string, unknown>[],
  format = "yok-figma-export",
) =>
  JSON.stringify({
    format,
    version: 1,
    file: "Shop",
    exported_at: "2026-12-16T06:13:47.335Z",
    scope: "file",
    pages: [{ id: "1:1", name: "Page" }],
    sections: [],
    screens,
  });

export const screen = (id: string, name: string, width: number) => ({
  id,
  name,
  page: "1:1",
  section: null,
  width,
  height: 800,
  png: `screens/${id.replace(":", "-")}.png`,
  nodes: `nodes/${id.replace(":", "-")}.json`,
});

export const shopExport = (): Buffer =>
  zip({
    "Shop/manifest.json": manifest([screen("4:1", "Homepage", 1440), screen("4:2", "Cart", 390)]),
    "Shop/screens/4-1.png": "png-1",
    "Shop/screens/4-2.png": "png-2",
    "Shop/nodes/4-1.json": "{}",
    "Shop/nodes/4-2.json": "{}",
    "Shop/styles.json": "{}",
  });
