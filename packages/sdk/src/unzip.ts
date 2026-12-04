import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { type UnzipFileInfo, unzipSync } from "fflate";

const MAX_UNPACKED_BYTES = 2 * 1024 ** 3;

export type Unzipped = Readonly<{ files: readonly string[]; skipped: readonly string[] }>;

const isInside = (dir: string, name: string): boolean =>
  !name.includes("\\") && resolve(dir, name).startsWith(`${resolve(dir)}${sep}`);

// A dot folder or file (.claude/, .mcp.json, .git) or a CLAUDE.md, AGENTS.md or GEMINI.md is one
// an agent tool would load as instructions.
const isAgentFile = (name: string): boolean =>
  name.split("/").some((part) => part.startsWith(".")) ||
  /(^|\/)(claude(\.local)?|agents?(\.override)?|gemini)\.md$/i.test(name);

// Unpacks ZIP_PATH as it is into DIR, a new folder. Every entry is checked by name and declared
// size before any is inflated, and fflate inflates an entry into a buffer of its declared size,
// so the 2 GiB cap holds for the bytes written.
export const unzipTo = async (zipPath: string, dir: string): Promise<Unzipped> => {
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  const skipped: string[] = [];
  let total = 0;
  const keep = ({ name, size, originalSize }: UnzipFileInfo): boolean => {
    if (!isInside(dir, name)) throw new Error(`${name}: the entry lands outside the folder`);
    if (name.endsWith("/")) return false;
    if (isAgentFile(name)) {
      skipped.push(name);
      return false;
    }
    total += Math.max(size, originalSize);
    if (total > MAX_UNPACKED_BYTES) throw new Error("the zip unpacks to more than 2 GiB");
    return true;
  };
  const entries = unzipSync(await readFile(zipPath), { filter: keep });
  for (const [name, data] of Object.entries(entries)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), data);
  }
  return { files: Object.keys(entries), skipped };
};
