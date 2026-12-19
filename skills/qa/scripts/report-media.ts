#!/usr/bin/env bun
// Leaves every verification scenario with one video. A take recorded in numbered files,
// NN_<slug>.fileK.mp4, because it followed the user from one tab or session to another, is first
// joined in order into NN_<slug>.mp4; a file named NN_<slug>.fileK.wait-<seconds>.mp4 was recorded
// after the recorder was stopped through a wait, and is preceded by a card saying so. A scenario
// whose take was recorded already
// has its NN_<slug>.mp4 beside the report, with or without frames: that file is shown to play,
// then compressed in place where that makes it smaller, since the report carries every video
// inline. Every other
// scenario gets a video built from its promoted frames, which is then cropdetected, and the
// scenario fails unless the window cropdetect reports still carries the source frame's aspect
// ratio — a frame stretched to fill the canvas shows a geometry that was never on screen.
// A video the script makes takes its NN_<slug>.mp4 name only once it has passed its checks.
// A built video is marked as built, so a later run builds it again from its frames, and removes
// it when those frames no longer pass.
// With --inline it instead writes every file the finished report names into the report itself,
// as data URIs in a `report-media` island the template resolves paths through, so the one html
// file carries its own videos and frames wherever it is moved. A screenshot or design picture goes
// in as a smaller JPEG copy; the file on disk keeps its full size for whoever compares it.
// With --background it starts shrinking one finished recording in a process of its own and returns
// at once, so filming carries on; a run over the directory waits for those before it starts.
// Usage: report-media.ts [--inline] VERIFICATION_DIR | --background RECORDING
// Building prints one line per scenario — "ok NN_<slug>.mp4 recorded" for a kept recording, with
// "— trimmed <seconds>s of still picture" where a stretch with no change on screen was cut down,
// "— compressed <bytes>B to <bytes>B" where it was made smaller or "— joined <n> files" where it
// was recorded in numbered files,
// "ok NN_<slug>.mp4 crop=<window>" for a built one, or "FAILED NN_<slug> — <reason>" — and
// writes each built NN_<slug>.mp4 beside the report.
// Inlining prints one line per file — "ok <path> <bytes>B", or "FAILED <path> — <reason>" — then
// the finished report's own size as "report <bytes>B", and
// a path that failed shows as missing in the report, which loads nothing from disk.
// Exits 0 when every scenario has its video or every file inlined, and when there are no frames at all;
// 1 when any scenario or file failed; 2 when the arguments, the directory, a missing ffmpeg or a
// missing report makes the run impossible.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type ScenarioResult = {
  readonly prefix: string;
  readonly crop: string | null;
  readonly failure: string | null;
  readonly note: string | null;
};

type FrameSize = {
  readonly width: number;
  readonly height: number;
};

type ShapeCheck = {
  readonly kind: "matches" | "stretched" | "unchecked";
  readonly note: string | null;
};

type InlineResult = {
  readonly path: string;
  readonly bytes: number | null;
  readonly uri: string | null;
  readonly failure: string | null;
};

const REPORT_NAME = "proof-report.html";

const DATA_ISLAND = /<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/;
const MEDIA_ISLAND = /<script type="application\/json" id="report-media">[\s\S]*?<\/script>\n?/;

// What the report's modal can show: images, video, and the text files it previews.
const MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".xml": "application/xml",
  ".html": "text/html",
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Three seconds a frame, the last held two longer. The 1280x720 canvas is fixed and every frame
// letterboxes into it, never reshaped to fill it — widening it to swallow a phone frame's bars is
// what would pass off a landscape shape that was never on screen. A hand rebuild keeps these.
const FILTER_GRAPH =
  "scale=1280:720:force_original_aspect_ratio=decrease," +
  "pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p," +
  "tpad=stop_mode=clone:stop_duration=2";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const namesIn = (dir: string): readonly string[] => (isDirectory(dir) ? readdirSync(dir) : []);

/** A take recorded in numbered files: its prefix, then .fileK, then .wait-SECONDS after a wait. */
const NUMBERED_FILE = /^(\d\d_[^.]+)\.file\d+(?:\.wait-\d+)?\.mp4$/;

/**
 * The scenario prefixes of a verification directory: those behind its promoted
 * `screenshots/NN_<slug>__SS_<step>.png` frames, and those of each `NN_<slug>.mp4` or numbered
 * file beside the report, which is all a scenario filmed without frames leaves.
 */
export function scenarioPrefixes(dir: string): readonly string[] {
  const framed = namesIn(join(dir, "screenshots"))
    .filter((name) => name.endsWith(".png") && name.includes("__"))
    .map((name) => name.slice(0, name.indexOf("__")));
  const filmed = namesIn(dir).flatMap(
    (name) => /^(\d\d_[^.]+)\.mp4$/.exec(name)?.[1] ?? NUMBERED_FILE.exec(name)?.[1] ?? [],
  );
  return [...new Set([...framed, ...filmed])].toSorted();
}

/** The last crop window cropdetect reported, which is the picture inside the bars. */
export function parseCropWindow(ffmpegOutput: string): string | null {
  const windows = ffmpegOutput.match(/crop=[0-9:]+/g);
  if (windows === null) return null;
  return windows.at(-1) ?? null;
}

/** The first `bytes` of a file, or null when it cannot be read that far. */
function readHead(path: string, bytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(bytes);
    return readSync(fd, head, 0, bytes, 0) === bytes ? head : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A PNG's dimensions from its IHDR — big-endian uint32 at byte 16 and 20. Null if unreadable. */
export function pngSize(path: string): FrameSize | null {
  const head = readHead(path, 24);
  if (head === null) return null;
  if (!head.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (head.subarray(12, 16).toString("latin1") !== "IHDR") return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** The `W:H` of a `crop=W:H:X:Y` window, when it reports a real rectangle. */
function cropSize(cropWindow: string): FrameSize | null {
  const [width, height] = cropWindow.replace("crop=", "").split(":").map(Number);
  if (width === undefined || height === undefined) return null;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return width > 0 && height > 0 ? { width, height } : null;
}

// cropdetect and the scaler round the window down, so it can read up to 18px short of the real
// picture. That costs a narrow phone window far more aspect than a wide one, so the tolerance
// scales with the window: no flat percentage separates an honest 390x2000 frame (0.017 off) from
// a stretched 1280x800 one (0.178 off). Honest builds use at most 70% of it; stretches go 4x over.
const QUANTISATION_PX = 18;

const aspectTolerance = (crop: FrameSize): number =>
  (QUANTISATION_PX / crop.height) * Math.max(1, crop.width / crop.height);

/** Whether the picture inside the letterbox still has the source frame's shape. */
export function checkFrameShape(source: FrameSize | null, cropWindow: string): ShapeCheck {
  if (source === null || source.width <= 0 || source.height <= 0) {
    return { kind: "unchecked", note: "shape unchecked: the source frame is not a readable PNG" };
  }

  const crop = cropSize(cropWindow);
  if (crop === null) {
    return { kind: "unchecked", note: `shape unchecked: ${cropWindow} is not a rectangle` };
  }

  const sourceAspect = source.width / source.height;
  const cropAspect = crop.width / crop.height;
  if (Math.abs(sourceAspect - cropAspect) <= aspectTolerance(crop)) {
    return { kind: "matches", note: null };
  }

  return {
    kind: "stretched",
    note:
      `the frame was stretched: source ${source.width}x${source.height} is aspect ` +
      `${sourceAspect.toFixed(2)}, ${cropWindow} is aspect ${cropAspect.toFixed(2)}`,
  };
}

function ffmpegFailure(err: unknown): string {
  const stderr = isRecord(err) && typeof err["stderr"] === "string" ? err["stderr"] : "";
  const message = isRecord(err) && typeof err["message"] === "string" ? err["message"] : "";
  const lastLine = stderr.trim().split("\n").at(-1) ?? "";
  return lastLine || message || "ffmpeg exited non-zero";
}

// The comment a video built from frames carries, so a later run builds it again from its frames
// and leaves a recorded take's handling to recordings alone.
const BUILT_MARK = "report-media-built";

function buildVideo(dir: string, prefix: string, output: string): string | null {
  try {
    execFileSync(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-framerate",
        "1/3",
        "-pattern_type",
        "glob",
        "-i",
        join("screenshots", `${prefix}__*.png`),
        "-vf",
        FILTER_GRAPH,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-r",
        "30",
        "-metadata",
        `comment=${BUILT_MARK}`,
        output,
      ],
      { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return null;
  } catch (err) {
    return ffmpegFailure(err);
  }
}

// Decodes the whole file. A recording whose recorder never closed it has no index and does not
// open; one damaged or cut short later opens, and ffmpeg reports the damage while exiting 0.
const plays = (dir: string, video: string): boolean => {
  const decoded = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-i", video, "-f", "null", "-"], {
    cwd: dir,
    encoding: "utf8",
  });
  return decoded.status === 0 && (decoded.stderr ?? "").trim() === "";
};

// A video the script makes is written under a working name and takes the scenario's name only
// once it has passed its checks, so an NN_<slug>.mp4 beside the report is always a checked one.
const workingName = (prefix: string, step: string): string => `${prefix}.${step}.mp4`;

// The comment a compressed recording carries, so a later run keeps it as it is.
const COMPRESSED_MARK = "report-media-compressed";

// A phone records at three pixels a point and 30 frames a second, which the report never shows:
// its text still reads at this height and rate, in a small part of the bytes.
const REPORT_HEIGHT = 960;
const REPORT_FPS = 15;
const REPORT_SCALE = `scale=-2:'trunc(min(${REPORT_HEIGHT},ih)/2)*2'`;

const COMPRESSED_ENCODING: readonly string[] = [
  "-c:v",
  "libx264",
  "-crf",
  "30",
  "-preset",
  "slow",
  "-pix_fmt",
  "yuv420p",
  "-movflags",
  "+faststart",
  "-an",
  "-metadata",
  `comment=${COMPRESSED_MARK}`,
];

const carriesMark = (dir: string, video: string, mark: string): boolean =>
  (
    spawnSync("ffmpeg", ["-nostdin", "-hide_banner", "-i", video], { cwd: dir, encoding: "utf8" })
      .stderr ?? ""
  ).includes(mark);

/** Tells one take from a later one filmed under the same name. */
const takeId = (dir: string, video: string): string | null => {
  const file = statSync(join(dir, video), { throwIfNoEntry: false });
  return file === undefined ? null : `${file.ino}:${file.size}:${file.mtimeMs}`;
};

/** Puts the smaller file in the take's place, unless the take was filmed again or removed. */
function replaceTake(dir: string, video: string, smaller: string, take: string | null): boolean {
  if (take === null || takeId(dir, video) !== take) {
    rmSync(join(dir, smaller), { force: true });
    return false;
  }
  renameSync(join(dir, smaller), join(dir, video));
  return true;
}

const STILL_LIMIT_SECONDS = 3;
const STILL_KEPT_SECONDS = 2;

type Cut = { readonly from: number; readonly to: number };

/** The parts of each still stretch past the limit, given when the picture changed. */
export function stillCuts(changes: readonly number[], duration: number): readonly Cut[] {
  const ends = [...changes.slice(1), duration];
  return changes
    .map((from, n) => ({ from: from + STILL_KEPT_SECONDS, to: ends[n] ?? duration }))
    .filter((cut, n) => cut.to - (changes[n] ?? 0) > STILL_LIMIT_SECONDS);
}

/**
 * Cuts every stretch where the picture does not change down to a short hold, so a wait on
 * something off screen does not fill the video. Returns the note for the scenario's line.
 */
function trimStills(dir: string, video: string): string | null {
  const take = takeId(dir, video);
  const probe = spawnSync(
    "ffmpeg",
    ["-nostdin", "-hide_banner", "-i", video, "-vf", "mpdecimate,showinfo", "-f", "null", "-"],
    { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const log = probe.stderr ?? "";
  const length = /Duration: (\d+):(\d+):(\d+\.\d+)/.exec(log);
  if (probe.status !== 0 || length === null) return null;
  const duration = Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]);
  const changes = [...log.matchAll(/pts_time:(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const cuts = stillCuts(changes, duration);
  if (cuts.length === 0) return null;

  const dropped = cuts.map((cut) => `gte(t,${cut.from})*lt(t,${cut.to})`).join("+");
  const trimmed = `${video}.trimmed.mp4`;
  const encoded = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-i",
      video,
      "-vf",
      `fps=${REPORT_FPS},select='not(${dropped})',setpts=N/(${REPORT_FPS}*TB),${REPORT_SCALE}`,
      ...COMPRESSED_ENCODING,
      trimmed,
    ],
    { cwd: dir, stdio: "ignore" },
  );
  if (encoded.status !== 0 || !plays(dir, trimmed)) {
    rmSync(join(dir, trimmed), { force: true });
    return null;
  }
  if (!replaceTake(dir, video, trimmed, take)) return null;
  const seconds = cuts.reduce((sum, cut) => sum + cut.to - cut.from, 0);
  return `trimmed ${seconds.toFixed(1)}s of still picture`;
}

/** Re-encodes a recorded take for the report and keeps whichever file is smaller. */
function compressRecording(dir: string, video: string): string | null {
  const take = takeId(dir, video);
  const smaller = `${video}.compressed.mp4`;
  const encoded = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-i",
      video,
      "-vf",
      `fps=${REPORT_FPS},${REPORT_SCALE}`,
      ...COMPRESSED_ENCODING,
      smaller,
    ],
    { cwd: dir, stdio: "ignore" },
  );
  const before = statSync(join(dir, video), { throwIfNoEntry: false })?.size ?? 0;
  const after = existsSync(join(dir, smaller)) ? statSync(join(dir, smaller)).size : before;
  if (encoded.status !== 0 || after >= before || !plays(dir, smaller)) {
    rmSync(join(dir, smaller), { force: true });
    return null;
  }
  if (!replaceTake(dir, video, smaller, take)) return null;
  return `compressed ${before}B to ${after}B`;
}

/** Makes a recording that plays ready for the report, once: a marked one is kept as it is. */
const shrinkRecording = (dir: string, video: string): string | null =>
  carriesMark(dir, video, COMPRESSED_MARK)
    ? null
    : (trimStills(dir, video) ?? compressRecording(dir, video));

const recordedFiles = (dir: string, prefix: string): readonly string[] =>
  readdirSync(dir)
    .filter((name) => NUMBERED_FILE.exec(name)?.[1] === prefix)
    .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }));

const videoSize = (dir: string, video: string): FrameSize | null => {
  const probe = spawnSync("ffmpeg", ["-nostdin", "-hide_banner", "-i", video], {
    cwd: dir,
    encoding: "utf8",
  });
  const size = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(probe.stderr ?? "");
  return size === null ? null : { width: Number(size[1]), height: Number(size[2]) };
};

/** The seconds a file named NN_<slug>.fileK.wait-<seconds>.mp4 was recorded after, else null. */
export const waitBefore = (file: string): number | null => {
  const seconds = /\.wait-(\d+)\.mp4$/.exec(file);
  return seconds === null ? null : Number(seconds[1]);
};

const CARD_SECONDS = 2.5;

export const waitWords = (seconds: number): string =>
  seconds < 90 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;

/** The size a recording has in the report, its width and height both even. */
const reportSize = ({ width, height }: FrameSize): FrameSize => {
  const shrink = Math.min(1, REPORT_HEIGHT / height);
  const even = (pixels: number): number => Math.max(2, Math.round((pixels * shrink) / 2) * 2);
  return { width: even(width), height: even(height) };
};

// Null where the card cannot be written on: no font, or an ffmpeg built without drawtext.
const cardFont = (): string | null => {
  const drawtext = spawnSync("ffmpeg", ["-hide_banner", "-h", "filter=drawtext"], {
    encoding: "utf8",
  });
  if (!(drawtext.stdout ?? "").includes("fontfile")) return null;
  const found = spawnSync("fc-match", ["-f", "%{file}", "sans"], { encoding: "utf8" });
  const file = (found.stdout ?? "").trim();
  return found.status === 0 && file !== "" && existsSync(file) ? file : null;
};

/**
 * The card shown in place of a wait the recorder was stopped through: a still frame at the
 * video's size, saying how long the recording paused, written where a font is found.
 */
function cardFilter(
  dir: string,
  n: number,
  seconds: number,
  font: string | null,
  width: number,
): string {
  if (font === null) return "";
  const lines = [
    `Recording paused for ${waitWords(seconds)} while the product worked`,
    "Filming resumes when the result arrives",
  ];
  const names = lines.map((line, k) => {
    const name = `.card-${n}-${k}.txt`;
    writeFileSync(join(dir, name), line);
    return name;
  });
  // The longer line is about 60 characters, so a narrow phone video takes smaller letters.
  const letters = Math.min(1, width / 1000);
  const draw = (name: string, size: number, color: string, y: string) =>
    `drawtext=fontfile=${font}:textfile=${name}:fontcolor=${color}:fontsize=${Math.round(size * letters)}:x=(w-text_w)/2:y=${y}`;
  return `${draw(names[0] ?? "", 30, "white", "h/2-40")},${draw(names[1] ?? "", 22, "0xA9B4C2", "h/2+16")},`;
}

/**
 * Joins a take's numbered files, in order, into the scenario's one video, then removes them.
 * Every file is fitted inside the first file's size in the report, so a pop-up window keeps its shape. A file
 * recorded after a wait is preceded by a card saying the recording paused, so the viewer sees
 * the gap the recorder skipped.
 */
function joinFiles(dir: string, prefix: string, files: readonly string[]): string | null {
  const unplayable = files.find((file) => !plays(dir, file));
  if (unplayable !== undefined) return `${unplayable} does not play`;
  const filmed = videoSize(dir, files[0] ?? "");
  if (filmed === null) return `${files[0]} reports no picture size`;
  const size = reportSize(filmed);
  const fit = `scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease,pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${REPORT_FPS}`;
  const font = cardFont();
  const card = `color=c=0x16202B:s=${size.width}x${size.height}:r=${REPORT_FPS}`;
  const inputs = files.flatMap((file) => {
    const seconds = waitBefore(file);
    return seconds === null
      ? [{ args: ["-i", file], seconds }]
      : [
          { args: ["-f", "lavfi", "-t", String(CARD_SECONDS), "-i", card], seconds },
          { args: ["-i", file], seconds: null },
        ];
  });
  const fitted = inputs
    .map(({ seconds }, n) =>
      seconds === null
        ? `[${n}:v]${fit}[v${n}]`
        : `[${n}:v]${cardFilter(dir, n, seconds, font, size.width)}${fit}[v${n}]`,
    )
    .join(";");
  const labels = inputs.map((_, n) => `[v${n}]`).join("");
  const working = workingName(prefix, "join");
  const joined = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-y",
      ...inputs.flatMap(({ args }) => args),
      "-filter_complex",
      `${fitted};${labels}concat=n=${inputs.length}:v=1:a=0[out]`,
      "-map",
      "[out]",
      ...COMPRESSED_ENCODING,
      working,
    ],
    { cwd: dir, encoding: "utf8" },
  );
  for (const name of readdirSync(dir).filter((file) => file.startsWith(".card-")))
    rmSync(join(dir, name), { force: true });
  if (joined.status !== 0 || !plays(dir, working)) {
    rmSync(join(dir, working), { force: true });
    return `ffmpeg: ${(joined.stderr ?? "").trim().split("\n").at(-1) || "could not join the numbered files"}`;
  }
  renameSync(join(dir, working), join(dir, `${prefix}.mp4`));
  for (const file of files) rmSync(join(dir, file));
  return null;
}

function cropWindow(dir: string, video: string): string | null {
  // cropdetect writes its report to stderr, which only spawnSync hands back on a zero exit.
  // Default loglevel, since -v error silences cropdetect itself.
  const probe = spawnSync(
    "ffmpeg",
    [
      "-nostdin",
      "-hide_banner",
      "-ss",
      "1",
      "-t",
      "0.5",
      "-i",
      video,
      "-vf",
      "cropdetect",
      "-f",
      "null",
      "-",
    ],
    { cwd: dir, encoding: "utf8" },
  );
  return parseCropWindow(`${probe.stdout ?? ""}\n${probe.stderr ?? ""}`);
}

const frameNames = (screenshotsDir: string, prefix: string): readonly string[] =>
  existsSync(screenshotsDir)
    ? readdirSync(screenshotsDir)
        .filter((name) => name.startsWith(`${prefix}__`) && name.endsWith(".png"))
        .toSorted()
    : [];

/** The shape of the scenario's first frame, which is the one the cropdetect probe samples. */
function firstFrameSize(screenshotsDir: string, prefix: string): FrameSize | null {
  const first = frameNames(screenshotsDir, prefix).at(0);
  return first === undefined ? null : pngSize(join(screenshotsDir, first));
}

/** Builds a scenario's video from its frames at `working` and checks the shape it came out in. */
function checkedBuild(dir: string, prefix: string, working: string): ScenarioResult {
  const failure = buildVideo(dir, prefix, working);
  if (failure !== null) return { prefix, crop: null, failure: `ffmpeg: ${failure}`, note: null };

  const crop = cropWindow(dir, working);
  if (crop === null) {
    const unread = `cropdetect read no crop window out of ${prefix}.mp4`;
    return { prefix, crop: null, failure: unread, note: null };
  }

  const shape = checkFrameShape(firstFrameSize(join(dir, "screenshots"), prefix), crop);
  if (shape.kind === "stretched") return { prefix, crop, failure: shape.note, note: null };
  return { prefix, crop, failure: null, note: shape.note };
}

function buildFromFrames(dir: string, prefix: string): ScenarioResult {
  const working = workingName(prefix, "build");
  const result = checkedBuild(dir, prefix, working);
  if (result.failure === null) renameSync(join(dir, working), join(dir, `${prefix}.mp4`));
  else rmSync(join(dir, working), { force: true });
  return result;
}

/** Builds a built video again, and removes it when its frames no longer pass the checks. */
function rebuildFromFrames(dir: string, prefix: string): ScenarioResult {
  const result = buildFromFrames(dir, prefix);
  if (result.failure !== null) rmSync(join(dir, `${prefix}.mp4`));
  return result;
}

export function buildScenarios(dir: string): readonly ScenarioResult[] {
  return scenarioPrefixes(dir).map((prefix) => {
    const video = `${prefix}.mp4`;
    const files = recordedFiles(dir, prefix);
    if (files.length > 0) {
      const failure = joinFiles(dir, prefix, files);
      if (failure !== null) return { prefix, crop: null, failure, note: null };
      const trimmed = trimStills(dir, video);
      const waits = files.filter((file) => waitBefore(file) !== null).length;
      const joined = `joined ${files.length} files${waits === 0 ? "" : `, ${waits} wait${waits === 1 ? "" : "s"}`}`;
      return {
        prefix,
        crop: null,
        failure: null,
        note: trimmed === null ? joined : `${joined}, ${trimmed}`,
      };
    }
    if (existsSync(join(dir, video))) {
      const built = carriesMark(dir, video, BUILT_MARK);
      if (built && frameNames(join(dir, "screenshots"), prefix).length > 0) {
        return rebuildFromFrames(dir, prefix);
      }
      if (!plays(dir, video)) {
        return { prefix, crop: null, failure: `${video} does not play`, note: null };
      }
      if (built) return { prefix, crop: null, failure: null, note: null };
      // The video is known to play whole, so a trim or compression that fails keeps a good file.
      const note = shrinkRecording(dir, video);
      return { prefix, crop: null, failure: null, note };
    }

    return buildFromFrames(dir, prefix);
  });
}

// One ffmpeg encode at a time in a directory: several walks film at once, and an encode each would
// slow the simulators they film.
const LOCK_NAME = ".report-media.lock";
const LOCK_POLL_MS = 250;
// A holder writes its process id as it takes the lock, so one with none this old was killed first.
const UNWRITTEN_LOCK_MS = 5_000;
// Far longer than a folder of recordings takes: past it the holder is stuck, or its process id
// now belongs to another program.
const MAX_LOCK_MS = 60 * 60_000;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const takeLock = (lock: string): boolean => {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
    return true;
  } catch (err) {
    if (isRecord(err) && err["code"] === "EEXIST") return false;
    throw err;
  }
};

const lockAge = (lock: string): number => {
  const stat = statSync(lock, { throwIfNoEntry: false });
  return stat === undefined ? 0 : Date.now() - stat.mtimeMs;
};

/** Removes the lock of a process that was killed, and throws on one held past MAX_LOCK_MS. */
function dropDeadLock(lock: string): void {
  const age = lockAge(lock);
  const holder = Number(readHolder(lock));
  const dead = holder > 0 ? !isRunning(holder) : age > UNWRITTEN_LOCK_MS;
  if (dead) {
    rmSync(lock, { force: true });
    return;
  }
  if (age > MAX_LOCK_MS) {
    throw new Error(
      `${lock} has been held by process ${holder} for over ${MAX_LOCK_MS / 60_000} minutes: stop that process if it is stuck, delete the file, and run this again`,
    );
  }
}

const readHolder = (lock: string): string => {
  try {
    return readFileSync(lock, "utf8");
  } catch {
    return "";
  }
};

function withLock<T>(dir: string, work: () => T): T {
  const lock = join(dir, LOCK_NAME);
  while (!takeLock(lock)) {
    dropDeadLock(lock);
    Bun.sleepSync(LOCK_POLL_MS);
  }
  try {
    return work();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Starts --shrink on the recording in a process that outlives this one, at low priority. */
function backgroundMain(recording: string): number {
  if (!existsSync(recording)) {
    console.error(`no such recording: ${recording}`);
    return 2;
  }
  if (!hasFfmpeg()) {
    console.error("ffmpeg is not on PATH — the recording keeps its size");
    return 2;
  }
  // BUN_BE_BUN makes the compiled yok binary run the script as bun would. env sets it for the
  // child alone: this script imports nothing of yok's, since the child runs it as plain bun.
  const child = spawn(
    "env",
    [
      "BUN_BE_BUN=1",
      "nice",
      "-n",
      "10",
      process.execPath,
      fileURLToPath(import.meta.url),
      "--shrink",
      recording,
    ],
    { detached: true, stdio: "ignore" },
  );
  child.unref();
  console.log(`shrinking ${basename(recording)} in the background`);
  return 0;
}

/** The background process itself. A recording that does not play is left for the build to report. */
function shrinkMain(recording: string): number {
  const dir = dirname(recording);
  const video = basename(recording);
  return withLock(dir, () => {
    if (!existsSync(recording) || !plays(dir, video)) return 1;
    // A numbered file keeps its stills: joining it is what trims the whole take.
    if (NUMBERED_FILE.test(video)) {
      if (!carriesMark(dir, video, COMPRESSED_MARK)) compressRecording(dir, video);
    } else shrinkRecording(dir, video);
    return 0;
  });
}

export const formatResult = (result: ScenarioResult): string =>
  result.failure !== null
    ? `FAILED ${result.prefix} — ${result.failure}`
    : `ok ${result.prefix}.mp4 ${result.crop ?? "recorded"}${result.note === null ? "" : ` — ${result.note}`}`;

const hasFfmpeg = (): boolean =>
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

/** The report's JSON island, or null when it is absent or does not hold a JSON object. */
export function parseReportData(html: string): Record<string, unknown> | null {
  const json = html.match(DATA_ISLAND)?.[1];
  if (json === undefined) return null;
  try {
    const data: unknown = JSON.parse(json);
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

/** A path the report wrote bare, or under `key` of an object. */
const pathOf = (entry: unknown, key: string): unknown => (isRecord(entry) ? entry[key] : entry);

const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : []);

/** Every file the report names — each recording's video and frames, artifacts, proof pictures, and the design check's frames, builds and pairs — once each, in order. */
export function mediaPaths(data: Record<string, unknown>): readonly string[] {
  const design = isRecord(data["design"]) ? listOf(data["design"]["frames"]) : [];
  const designPaths = design
    .filter(isRecord)
    .flatMap((frame) => [
      typeof frame["frame"] === "string" ? `../${frame["frame"]}` : null,
      frame["build"],
      frame["pair"],
    ]);
  const named = listOf(data["scenarios"])
    .filter(isRecord)
    .flatMap((scenario) => [
      ...[
        ...listOf(scenario["parts"])
          .filter(isRecord)
          .flatMap((part) => listOf(part["recordings"])),
        ...listOf(scenario["recordings"]),
      ]
        .filter(isRecord)
        .flatMap((recording) => [
          recording["video"],
          ...listOf(recording["frames"]).map((frame) => pathOf(frame, "src")),
        ]),
      ...listOf(scenario["artifacts"]).map((artifact) => pathOf(artifact, "href")),
      ...listOf(scenario["proofs"]).map((proof) => (isRecord(proof) ? proof["image"] : null)),
    ]);
  const local = [...named, ...designPaths]
    .filter((path): path is string => typeof path === "string" && path !== "")
    .filter((path) => !/^[a-z][a-z0-9+.-]*:/i.test(path));
  return [...new Set(local)];
}

/** The html with its media island written ahead of the data island, replacing one already there. */
export function withMediaIsland(html: string, media: Readonly<Record<string, string>>): string {
  const island = `<script type="application/json" id="report-media">${JSON.stringify(media)}</script>\n`;
  // A replacer function, since a `$` in a replacement string is a pattern, not a character.
  return html.replace(MEDIA_ISLAND, "").replace(DATA_ISLAND, (dataIsland) => island + dataIsland);
}

const isInside = (dir: string, path: string): boolean => {
  const fromDir = relative(dir, resolve(dir, path));
  return !fromDir.startsWith("..") && !isAbsolute(fromDir);
};

// The app's own screens and their designs. A picture the product made is evidence as it stands, and
// is inlined untouched.
const SCREEN_PICTURE = /(?:^|\/)(?:screenshots|design)\/.*\.(?:png|jpe?g)$/i;

// A phone screen is held to the videos' height; a wider screen, or a page captured at its full
// length, to a width its text still reads at.
const PICTURE_SCALE = `scale=w='trunc(if(gt(ih,iw)*lte(ih,3*iw),iw*min(1,${REPORT_HEIGHT}/ih),min(1280,iw)))':h=-1`;

/** The smaller JPEG of a screen the report carries, or null when ffmpeg made none smaller. */
function smallerPicture(path: string, original: Buffer): Buffer | null {
  const encoded = spawnSync(
    "ffmpeg",
    [
      ...["-nostdin", "-v", "error", "-i", path, "-frames:v", "1", "-vf", PICTURE_SCALE],
      ...["-c:v", "mjpeg", "-pix_fmt", "yuvj444p", "-q:v", "4", "-f", "image2pipe", "pipe:1"],
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (encoded.status !== 0 || encoded.stdout.length === 0) return null;
  return encoded.stdout.length < original.length ? encoded.stdout : null;
}

/** One named file as a data URI, or the reason it is left out of the report. */
function inlineFile(dir: string, path: string): InlineResult {
  const mime = MIME_TYPES[extname(path).toLowerCase()];
  if (mime === undefined)
    return { path, bytes: null, uri: null, failure: "not a type the report shows" };
  // A design baseline is an image kept outside the directory; nothing else the report names is,
  // and a text file from outside it has no business inside an html that gets shared.
  if (!mime.startsWith("image/") && !isInside(dir, path)) {
    return { path, bytes: null, uri: null, failure: "outside the verification directory" };
  }
  try {
    const original = readFileSync(resolve(dir, path));
    const smaller = SCREEN_PICTURE.test(path) ? smallerPicture(resolve(dir, path), original) : null;
    const content = smaller ?? original;
    const type = smaller === null ? mime : "image/jpeg";
    const uri = `data:${type};base64,${content.toString("base64")}`;
    return { path, bytes: content.length, uri, failure: null };
  } catch {
    return { path, bytes: null, uri: null, failure: "no such file" };
  }
}

/** Null when the report's data island is unreadable. */
export function inlineMedia(dir: string): readonly InlineResult[] | null {
  const reportPath = join(dir, REPORT_NAME);
  const html = readFileSync(reportPath, "utf8");
  const data = parseReportData(html);
  if (data === null) return null;

  const results = mediaPaths(data).map((path) => inlineFile(dir, path));
  const media = Object.fromEntries(
    results.flatMap((result) => (result.uri === null ? [] : [[result.path, result.uri]])),
  );
  writeFileSync(reportPath, withMediaIsland(html, media));
  return results;
}

export const formatInline = (result: InlineResult): string =>
  result.failure !== null
    ? `FAILED ${result.path} — ${result.failure}`
    : `ok ${result.path} ${result.bytes}B`;

function inlineMain(dir: string): number {
  if (!existsSync(join(dir, REPORT_NAME))) {
    console.error(`no ${REPORT_NAME} under ${dir} — write the report before inlining its media`);
    return 2;
  }

  const results = inlineMedia(dir);
  if (results === null) {
    console.error(`no report-data island holding a JSON object in ${join(dir, REPORT_NAME)}`);
    return 2;
  }

  for (const result of results) console.log(formatInline(result));
  console.log(`report ${statSync(join(dir, REPORT_NAME)).size}B`);
  return results.some((result) => result.failure !== null) ? 1 : 0;
}

function buildMain(dir: string): number {
  if (scenarioPrefixes(dir).length === 0) {
    console.log(`no frames under ${join(dir, "screenshots")} — no videos to build`);
    return 0;
  }

  if (!hasFfmpeg()) {
    console.error("ffmpeg is not on PATH — no video can be built");
    return 2;
  }

  const results = withLock(dir, () => buildScenarios(dir));
  for (const result of results) console.log(formatResult(result));
  return results.some((result) => result.failure !== null) ? 1 : 0;
}

export function main(args: readonly string[]): number {
  const [mode, recording] = args;
  if (recording !== undefined && args.length === 2) {
    if (mode === "--background") return backgroundMain(resolve(recording));
    if (mode === "--shrink") return shrinkMain(resolve(recording));
  }

  const inline = mode === "--inline";
  const target = inline ? args[1] : args[0];
  if (target === undefined || args.length > (inline ? 2 : 1)) {
    console.error("usage: report-media.ts [--inline] VERIFICATION_DIR | --background RECORDING");
    return 2;
  }

  const dir = resolve(target);
  if (!isDirectory(dir)) {
    console.error(`no such directory: ${dir}`);
    return 2;
  }

  return inline ? inlineMain(dir) : buildMain(dir);
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
