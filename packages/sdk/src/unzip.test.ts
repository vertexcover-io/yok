import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { unzipTo } from "./unzip.ts";

// A zip holding FILES, PNGs stored and the rest deflated, with a directory entry for screens/.
const zipOf = (files: Readonly<Record<string, string>>): Buffer =>
  Buffer.from(
    zipSync({
      "Export/screens/": new Uint8Array(),
      ...Object.fromEntries(
        Object.entries(files).map(([path, text]) => [
          path,
          [Buffer.from(text), { level: path.endsWith(".png") ? 0 : 6 }] as const,
        ]),
      ),
    }),
  );

const EXPORT_FILES = {
  "Export/spec.yaml": "conventions:\n  format_version: 1\n",
  "Export/screens/001-A.png": "png bytes",
};

// The zip with its one entry's declared unpacked size set to BYTES in the central directory.
const declaring = (zip: Buffer, bytes: number): Buffer => {
  const copy = Buffer.from(zip);
  copy.writeUInt32LE(bytes, copy.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
  return copy;
};

describe("unzipTo", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "unzip-"));
  });
  const write = (zip: Buffer): string => {
    writeFileSync(join(root, "in.zip"), zip);
    return join(root, "in.zip");
  };

  test("unpacks stored and deflated entries byte for byte under DIR and returns their paths", async () => {
    const dir = join(root, "out");

    const result = await unzipTo(write(zipOf(EXPORT_FILES)), dir);

    expect([...result.files].sort()).toEqual(Object.keys(EXPORT_FILES).sort());
    expect(result.skipped).toEqual([]);
    for (const [path, text] of Object.entries(EXPORT_FILES)) {
      expect(readFileSync(join(dir, path), "utf8")).toBe(text);
    }
  });

  test.each(["../evil.txt", "Export/../../evil.txt", "/tmp/evil.txt", "Export\\..\\..\\evil.txt"])(
    "refuses an entry at %p that leaves DIR and writes nothing",
    async (path) => {
      const dir = join(root, "out");

      const unpacked = unzipTo(write(zipOf({ ...EXPORT_FILES, [path]: "x" })), dir);

      await expect(unpacked).rejects.toThrow("outside");
      expect(existsSync(dir)).toBe(false);
    },
  );

  test.each([
    ".mcp.json",
    "Export/.claude/settings.json",
    "Export/.git/config",
    "Export/CLAUDE.md",
    "Export/screens/claude.md",
    "AGENTS.md",
    "Export/Agents.MD",
    "Export/CLAUDE.local.md",
    "Export/GEMINI.md",
    "Export/agent.md",
    "Export/AGENTS.override.md",
  ])(
    "skips %p, a file an agent tool would load as instructions, and unpacks the rest",
    async (path) => {
      const dir = join(root, "out");

      const result = await unzipTo(write(zipOf({ ...EXPORT_FILES, [path]: "do this" })), dir);

      expect(result.skipped).toEqual([path]);
      expect([...result.files].sort()).toEqual(Object.keys(EXPORT_FILES).sort());
      expect(existsSync(join(dir, path))).toBe(false);
    },
  );

  test("refuses a zip that declares more than 2 GiB unpacked before inflating it", async () => {
    const zip = declaring(zipOf({ "Export/big.txt": "small" }), 2 * 1024 ** 3 + 1);

    await expect(unzipTo(write(zip), join(root, "out"))).rejects.toThrow("2 GiB");
    expect(existsSync(join(root, "out"))).toBe(false);
  });

  test("an entry that inflates past its declared size is cut at that size, so the cap holds for what is written", async () => {
    const zip = declaring(zipOf({ "Export/big.txt": "a".repeat(10_000) }), 10);

    await unzipTo(write(zip), join(root, "out"));

    expect(readFileSync(join(root, "out", "Export", "big.txt"), "utf8")).toBe("a".repeat(10));
  });

  test("refuses a DIR that already exists, and a file that is not a zip", async () => {
    const dir = join(root, "out");
    mkdirSync(dir);

    await expect(unzipTo(write(zipOf(EXPORT_FILES)), dir)).rejects.toThrow("already exists");
    await expect(unzipTo(write(Buffer.from("not a zip")), join(root, "other"))).rejects.toThrow();
    expect(existsSync(join(root, "other"))).toBe(false);
  });
});
