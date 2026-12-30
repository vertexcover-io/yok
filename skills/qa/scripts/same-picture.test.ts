import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSamePicture } from "./same-picture.ts";

const dir = mkdtempSync(join(tmpdir(), "same-picture-"));
// A near-black screen with one square of COLOUR on it, SIDE pixels wide.
const screen = (name: string, colour: string, side: number, size = "400x800"): string => {
  const path = join(dir, `${name}.png`);
  const source = `color=c=0x0F0F0F:s=${size},format=rgb24,drawbox=x=40:y=40:w=${side}:h=${side}:color=${colour}:t=fill`;
  const input = ["-f", "lavfi", "-i", source, "-frames:v", "1", path];
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...input]);
  return path;
};
const plain = screen("plain", "0x0F0F0F", 1);

test("a little noise on a few pixels is the same picture", async () => {
  expect(await isSamePicture(plain, screen("noise", "0x191919", 4))).toBe(true);
});

test("a small icon, a faint wash over a region and another size are other pictures", async () => {
  expect(await isSamePicture(plain, screen("icon", "0xFFFFFF", 4))).toBe(false);
  expect(await isSamePicture(plain, screen("wash", "0x121212", 200))).toBe(false);
  expect(await isSamePicture(plain, screen("size", "0x0F0F0F", 1, "400x802"))).toBe(false);
});
