import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_BYTES = 256 * 1024 * 1024;

// Two exports of one screen differ by a little noise along the edges of its shapes. In the exports
// this was measured on, that was at most 16 of 255 on 1 colour value in 16,000; an icon that turned
// from outline to filled was 234 of 255 on 1 in 290.
const MAX_STEP = 16;
const MAX_SHARE = 1 / 10_000;

const readSize = async (path: string): Promise<string> => {
  const show = ["-show_entries", "stream=width,height", "-of", "csv=p=0"];
  return (await run("ffprobe", ["-v", "error", ...show, path])).stdout.trim();
};

const readPixels = async (path: string): Promise<Buffer> => {
  const args = ["-v", "error", "-i", path, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"];
  return (await run("ffmpeg", args, { encoding: "buffer", maxBuffer: MAX_BYTES })).stdout;
};

// Whether two pictures show the same thing: equal files, or equal in size and in every pixel but for
// an export's noise.
export const isSamePicture = async (one: string, other: string): Promise<boolean> => {
  const [a, b] = await Promise.all([readFile(one), readFile(other)]);
  if (a.equals(b)) return true;
  const [sizeA, sizeB] = await Promise.all([readSize(one), readSize(other)]);
  if (sizeA !== sizeB) return false;
  const [x, y] = await Promise.all([readPixels(one), readPixels(other)]);
  const most = x.length * MAX_SHARE;
  let differing = 0;
  for (let i = 0; i < x.length; i += 1) {
    const step = Math.abs((x[i] ?? 0) - (y[i] ?? 0));
    if (step === 0) continue;
    differing += 1;
    if (step > MAX_STEP || differing > most) return false;
  }
  return true;
};
