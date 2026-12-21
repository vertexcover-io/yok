import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkFrameShape,
  mediaPaths,
  parseCropWindow,
  parseReportData,
  pngSize,
  scenarioPrefixes,
  stillCuts,
  withMediaIsland,
} from "./report-media.ts";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "../../../packages/cli/src/index.ts");
const REPORT_MEDIA = ["--no-env-file", CLI, "orchestrate", "skill", "run", "qa.report-media"];

const ffmpegMissing = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0;
const needsFfmpeg = ffmpegMissing ? "ffmpeg is not on PATH" : false;

type Run = { readonly status: number; readonly stdout: string; readonly stderr: string };

const run = (...args: readonly string[]): Run => {
  const r = spawnSync("bun", [...REPORT_MEDIA, ...args], {
    encoding: "utf8",
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

const sandbox = (name: string): string => mkdtempSync(join(tmpdir(), `bv-${name}-`));

const withScreenshots = (name: string): string => {
  const dir = sandbox(name);
  mkdirSync(join(dir, "screenshots"));
  return dir;
};

const frame = (dir: string, name: string, width = 1280, height = 800): void => {
  const path = join(dir, "screenshots", name);
  if (ffmpegMissing) {
    writeFileSync(path, "");
    return;
  }
  spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=red:s=${width}x${height}:d=1`,
      "-frames:v",
      "1",
      path,
    ],
    { stdio: "ignore" },
  );
};

test("SC1: prefix discovery groups a scenario's frames and ignores unrelated files", () => {
  const dir = withScreenshots("prefixes");
  frame(dir, "01_float_matches__01_open.png");
  frame(dir, "01_float_matches__02_detailed.png");
  frame(dir, "02_phone_replay__01_open.png");
  writeFileSync(join(dir, "screenshots", "notes.txt"), "");
  writeFileSync(join(dir, "screenshots", "stray.png"), "");

  assert.deepEqual(scenarioPrefixes(dir), ["01_float_matches", "02_phone_replay"]);
});

test("SC58: a video or numbered files beside the report with no frames is a scenario too", () => {
  const dir = withScreenshots("video-prefixes");
  frame(dir, "01_filmed__01_open.png");
  writeFileSync(join(dir, "01_filmed.mp4"), "");
  writeFileSync(join(dir, "02_e2e_only.mp4"), "");
  writeFileSync(join(dir, "03_tabs.file1.mp4"), "");
  writeFileSync(join(dir, "02_e2e_only_export.csv"), "");

  writeFileSync(join(dir, "04_wait.file1.mp4"), "");
  writeFileSync(join(dir, "04_wait.file2.wait-40.mp4"), "");

  assert.deepEqual(scenarioPrefixes(dir), ["01_filmed", "02_e2e_only", "03_tabs", "04_wait"]);
});

test("SC3: the crop window is the last one cropdetect reported", () => {
  const output = [
    "[Parsed_cropdetect_0 @ 0x1] x1:0 x2:1279 w:1280 h:720 crop=1280:720:0:0",
    "[Parsed_cropdetect_0 @ 0x1] x1:478 x2:797 w:320 h:720 crop=320:720:478:0",
  ].join("\n");

  assert.equal(parseCropWindow(output), "crop=320:720:478:0");
  assert.equal(parseCropWindow("frame= 1 fps=0.0 q=-1.0 Lsize=N/A\n"), null);
});

test("SC51, SC4, SC5: a directory with no frames, or no screenshots folder at all, exits 0 and says so", () => {
  const empty = run(withScreenshots("noframes"));
  const bare = run(sandbox("bare"));

  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /no frames under .*screenshots — no videos to build/);
  assert.equal(bare.status, 0);
  assert.match(bare.stdout, /no videos to build/);
});

test("SC51, SC6: a missing or extra argument, or an absent directory, exits 2", () => {
  assert.equal(run().status, 2);
  assert.match(run().stderr, /usage: report-media\.ts \[--inline\] VERIFICATION_DIR/);
  assert.equal(run("a", "b").status, 2);
  assert.equal(run(join(sandbox("gone"), "nope")).status, 2);
});

test("SC51, SC7: each scenario builds its own video and reports its crop window", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("build");
  frame(dir, "01_desktop__01_open.png", 1280, 800);
  frame(dir, "01_desktop__02_saved.png", 1280, 800);
  frame(dir, "02_phone__01_open.png", 390, 844);

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_desktop\.mp4 crop=\d+:\d+:\d+:\d+$/m);
  assert.match(r.stdout, /^ok 02_phone\.mp4 crop=\d+:\d+:\d+:\d+$/m);
  assert.ok(existsSync(join(dir, "01_desktop.mp4")));
  assert.ok(existsSync(join(dir, "02_phone.mp4")));
});

// Every crop window below is one this repo's own ffmpeg actually reported for that source shape.
test("SC9: a portrait frame whose crop fills the canvas was stretched", () => {
  const verdict = checkFrameShape({ width: 390, height: 844 }, "crop=1280:720:0:0");

  assert.equal(verdict.kind, "stretched");
  assert.match(verdict.note ?? "", /0\.46/);
  assert.match(verdict.note ?? "", /1\.78/);
});

test("SC10-SC14: a frame that kept its shape matches, a reshaped one is stretched, an unreadable one is unchecked", () => {
  const cases = [
    ["SC10: portrait pillarboxed", { width: 390, height: 844 }, "crop=320:720:478:0", "matches"],
    [
      "SC10: tall portrait pillarboxed",
      { width: 1170, height: 2532 },
      "crop=320:720:478:0",
      "matches",
    ],
    [
      "SC10: very tall portrait pillarboxed",
      { width: 390, height: 2000 },
      "crop=128:720:576:0",
      "matches",
    ],
    [
      "SC11: 16:10 desktop with bars",
      { width: 1280, height: 800 },
      "crop=1152:720:64:0",
      "matches",
    ],
    [
      "SC11: 1512x982 desktop with bars",
      { width: 1512, height: 982 },
      "crop=1104:720:86:0",
      "matches",
    ],
    [
      "SC12: 1280x720 filling the canvas",
      { width: 1280, height: 720 },
      "crop=1280:720:0:0",
      "matches",
    ],
    [
      "SC12: 1920x1080 filling the canvas",
      { width: 1920, height: 1080 },
      "crop=1280:720:0:0",
      "matches",
    ],
    [
      "SC13: 16:10 desktop stretched",
      { width: 1280, height: 800 },
      "crop=1280:720:0:0",
      "stretched",
    ],
    ["SC13: 4:3 tablet stretched", { width: 768, height: 1024 }, "crop=1280:720:0:0", "stretched"],
    ["SC14: unreadable source", null, "crop=1280:720:0:0", "unchecked"],
    // An extreme source makes cropdetect report a negative height, which parses to nothing useful.
    ["SC14: unreadable window", { width: 390, height: 3000 }, "crop=80:", "unchecked"],
    ["SC14: zero-size source", { width: 0, height: 0 }, "crop=1280:720:0:0", "unchecked"],
  ] as const;

  for (const [label, source, window, kind] of cases) {
    assert.equal(checkFrameShape(source, window).kind, kind, label);
  }
});

test("SC15: the PNG header reader reports a real frame's dimensions", { skip: needsFfmpeg }, () => {
  const dir = withScreenshots("pngsize");
  frame(dir, "01_phone__01_open.png", 390, 844);
  frame(dir, "02_desktop__01_open.png", 1280, 800);

  assert.deepEqual(pngSize(join(dir, "screenshots", "01_phone__01_open.png")), {
    width: 390,
    height: 844,
  });
  assert.deepEqual(pngSize(join(dir, "screenshots", "02_desktop__01_open.png")), {
    width: 1280,
    height: 800,
  });
});

test("SC16: anything that is not a readable PNG reads as no dimensions", () => {
  const dir = withScreenshots("notpng");
  const at = (name: string, bytes: Buffer | string): string => {
    const path = join(dir, "screenshots", name);
    writeFileSync(path, bytes);
    return path;
  };

  assert.equal(pngSize(join(dir, "screenshots", "absent.png")), null);
  assert.equal(pngSize(at("empty.png", "")), null);
  assert.equal(pngSize(at("text.png", "not a png")), null);
  assert.equal(
    pngSize(at("truncated.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))),
    null,
  );
});

test("SC51, SC8: a scenario ffmpeg cannot build is FAILED, and the run exits non-zero", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("failure");
  frame(dir, "01_good__01_open.png", 1280, 800);
  writeFileSync(join(dir, "screenshots", "02_broken__01_open.png"), "not a png");

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ok 01_good\.mp4 crop=/m);
  assert.match(r.stdout, /^FAILED 02_broken — ffmpeg: .+/m);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".mp4")),
    ["01_good.mp4"],
  );
});

const recording = (dir: string, name: string): string => {
  const path = join(dir, name);
  spawnSync(
    "ffmpeg",
    ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=1", path],
    { stdio: "ignore" },
  );
  return path;
};

test("SC52: a scenario that already has its recorded video keeps it, and the rest are built", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("recorded");
  frame(dir, "01_recorded__01_open.png", 1280, 800);
  frame(dir, "02_built__01_open.png", 1280, 800);
  const before = readFileSync(recording(dir, "01_recorded.mp4"));

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_recorded\.mp4 recorded/m);
  assert.match(r.stdout, /^ok 02_built\.mp4 crop=\d+:\d+:\d+:\d+$/m);
  assert.ok(readFileSync(join(dir, "01_recorded.mp4")).length <= before.length);
});

const heavyRecording = (dir: string, name: string): string => {
  const path = join(dir, name);
  spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=640x480:d=2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "5",
      path,
    ],
    { stdio: "ignore" },
  );
  return path;
};

const playsBack = (path: string): boolean =>
  spawnSync("ffmpeg", ["-v", "error", "-i", path, "-frames:v", "1", "-f", "null", "-"], {
    stdio: "ignore",
  }).status === 0;

test("SC54: a recorded video is compressed in place, and the smaller file still plays", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("heavy");
  frame(dir, "01_heavy__01_open.png", 640, 480);
  const path = heavyRecording(dir, "01_heavy.mp4");
  const before = readFileSync(path).length;

  const r = run(dir);

  const after = readFileSync(path).length;
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(after < before, `${after} is not below ${before}`);
  assert.match(
    r.stdout,
    new RegExp(`^ok 01_heavy\\.mp4 recorded — compressed ${before}B to ${after}B$`, "m"),
  );
  assert.ok(playsBack(path));
});

test("SC59: a scenario with a video and no frames is checked and compressed like any recording", {
  skip: needsFfmpeg,
}, () => {
  const dir = sandbox("e2e-video");
  const path = heavyRecording(dir, "01_e2e_only.mp4");
  const before = readFileSync(path).length;
  writeFileSync(join(dir, "02_cut_short.mp4"), "a recording the recorder never closed");

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ok 01_e2e_only\.mp4 recorded — compressed \d+B to \d+B$/m);
  assert.match(r.stdout, /^FAILED 02_cut_short — 02_cut_short\.mp4 does not play$/m);
  assert.ok(readFileSync(path).length < before);
});

test("SC60: a recording damaged after its opening frame is FAILED", { skip: needsFfmpeg }, () => {
  const dir = sandbox("damaged");
  const path = heavyRecording(dir, "01_damaged.mp4");
  const bytes = readFileSync(path);
  bytes.fill(0, Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 4000);
  writeFileSync(path, bytes);

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAILED 01_damaged — 01_damaged\.mp4 does not play$/m);
  assert.ok(readFileSync(path).equals(bytes));
});

const duration = (path: string): number =>
  Number(
    spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
      { encoding: "utf8" },
    ).stdout.trim(),
  );

test("SC56: a take recorded in numbered files is joined into one video, in order", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("parts");
  frame(dir, "01_tabs__01_open.png", 640, 480);
  heavyRecording(dir, "01_tabs.file1.mp4");
  heavyRecording(dir, "01_tabs.file2.mp4");

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_tabs\.mp4 recorded — joined 2 files$/m);
  assert.ok(Math.abs(duration(join(dir, "01_tabs.mp4")) - 4) < 0.3);
  assert.equal(existsSync(join(dir, "01_tabs.file1.mp4")), false);
  assert.equal(existsSync(join(dir, "01_tabs.file2.mp4")), false);
});

test("a file recorded after a wait is joined behind a card that says the recording paused", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("wait");
  frame(dir, "01_run__01_open.png", 640, 480);
  heavyRecording(dir, "01_run.file1.mp4");
  heavyRecording(dir, "01_run.file2.wait-90.mp4");

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_run\.mp4 recorded — joined 2 files, 1 wait$/m);
  assert.ok(duration(join(dir, "01_run.mp4")) > 5.5);
  assert.equal(existsSync(join(dir, "01_run.file2.wait-90.mp4")), false);
});

const videoSize = (path: string): string =>
  spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      path,
    ],
    { encoding: "utf8" },
  ).stdout.trim();

test("SC58: numbered files of different sizes are joined at the first file's size", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("sizes");
  frame(dir, "01_popup__01_open.png", 640, 480);
  heavyRecording(dir, "01_popup.file1.mp4");
  spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=320x400:d=2",
      join(dir, "01_popup.file2.mp4"),
    ],
    { stdio: "ignore" },
  );

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(videoSize(join(dir, "01_popup.mp4")), "640,480");
  assert.ok(Math.abs(duration(join(dir, "01_popup.mp4")) - 4) < 0.3);
  assert.ok(playsBack(join(dir, "01_popup.mp4")));
});

test("SC57: a numbered file that does not play fails the scenario and leaves the files in place", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("badpart");
  frame(dir, "01_tabs__01_open.png", 640, 480);
  heavyRecording(dir, "01_tabs.file1.mp4");
  writeFileSync(join(dir, "01_tabs.file2.mp4"), "a file the recorder never closed");

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAILED 01_tabs — 01_tabs\.file2\.mp4 does not play$/m);
  assert.equal(existsSync(join(dir, "01_tabs.file1.mp4")), true);
});

test("SC61: only the part of a still stretch past two seconds is cut, and short stretches stay", () => {
  assert.deepEqual(stillCuts([0, 1, 9, 10], 20), [
    { from: 3, to: 9 },
    { from: 12, to: 20 },
  ]);
  assert.deepEqual(stillCuts([0, 2.5, 5], 7.5), []);
});

test("SC60: a long still stretch in a recorded video is cut down to two seconds", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("still");
  frame(dir, "01_still__01_open.png", 640, 480);
  const path = join(dir, "01_still.mp4");
  spawnSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=640x480:d=2:r=30",
      "-vf",
      "tpad=stop_mode=clone:stop_duration=10",
      path,
    ],
    { stdio: "ignore" },
  );

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_still\.mp4 recorded — trimmed \d+(\.\d)?s of still picture$/m);
  assert.ok(Math.abs(duration(path) - 4) < 0.4, String(duration(path)));
  assert.ok(playsBack(path));
});

test("SC55: a video the script already compressed is kept as it is on the next run", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("twice");
  frame(dir, "01_twice__01_open.png", 640, 480);
  const path = heavyRecording(dir, "01_twice.mp4");
  run(dir);
  const once = readFileSync(path);

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_twice\.mp4 recorded$/m);
  assert.ok(readFileSync(path).equals(once));
});

test("SC62: a second run builds a built video again from its frames and reports its crop", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("rebuilt");
  for (const step of ["01_open", "02_typed", "03_saved"]) frame(dir, `01_demo__${step}.png`);
  run(dir);
  const once = duration(join(dir, "01_demo.mp4"));

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_demo\.mp4 crop=\d+:\d+:\d+:\d+$/m);
  assert.equal(duration(join(dir, "01_demo.mp4")), once);
});

test("SC63: a built video whose frames no longer build is FAILED and removed", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("stale");
  frame(dir, "01_demo__01_open.png");
  run(dir);
  writeFileSync(join(dir, "screenshots", "01_demo__01_open.png"), "not a png");

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAILED 01_demo — ffmpeg: .+/m);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".mp4")),
    [],
  );
});

test("SC64: a built video whose frames are gone is kept as it is", { skip: needsFfmpeg }, () => {
  const dir = withScreenshots("orphan");
  for (const step of ["01_open", "02_saved"]) frame(dir, `01_demo__${step}.png`);
  run(dir);
  const built = readFileSync(join(dir, "01_demo.mp4"));
  for (const name of readdirSync(join(dir, "screenshots"))) rmSync(join(dir, "screenshots", name));

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_demo\.mp4 recorded$/m);
  assert.ok(readFileSync(join(dir, "01_demo.mp4")).equals(built));
});

test("SC53: a recorded video that does not play is FAILED and left as it is", {
  skip: needsFfmpeg,
}, () => {
  const dir = withScreenshots("unplayable");
  frame(dir, "01_cut_short__01_open.png", 1280, 800);
  writeFileSync(join(dir, "01_cut_short.mp4"), "a recording the recorder never closed");

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^FAILED 01_cut_short — 01_cut_short\.mp4 does not play$/m);
  assert.equal(
    readFileSync(join(dir, "01_cut_short.mp4"), "utf8"),
    "a recording the recorder never closed",
  );
});

const phoneRecording = (path: string, seconds = 2): void => {
  const source = `testsrc2=s=1206x2622:d=${seconds}:r=30`;
  spawnSync(
    "ffmpeg",
    ["-v", "error", "-y", "-f", "lavfi", "-i", source, "-preset", "ultrafast", path],
    { stdio: "ignore" },
  );
};

const frameRate = (path: string): string =>
  spawnSync(
    "ffprobe",
    ["-v", "error", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", path],
    { encoding: "utf8" },
  ).stdout.trim();

const until = async (holds: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (!holds()) {
    assert.ok(Date.now() < deadline, "the background shrink did not finish");
    await new Promise((wake) => setTimeout(wake, 50));
  }
};

test("a phone recording is brought down to the report's height and frame rate, its shape kept", {
  skip: needsFfmpeg,
}, () => {
  const dir = sandbox("phone");
  const path = join(dir, "01_phone.mp4");
  phoneRecording(path);

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(videoSize(path), "442,960");
  assert.equal(frameRate(path), "15/1");
  assert.ok(Math.abs(duration(path) - 2) < 0.2);
});

test("numbered phone files are joined at the report's height", { skip: needsFfmpeg }, () => {
  const dir = sandbox("phone-parts");
  phoneRecording(join(dir, "01_phone.file1.mp4"), 1);
  phoneRecording(join(dir, "01_phone.file2.wait-40.mp4"), 1);

  const r = run(dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(videoSize(join(dir, "01_phone.mp4")), "442,960");
});

test("--background returns while the recording is still full size, and a process of its own shrinks it", {
  skip: needsFfmpeg,
}, async () => {
  const dir = sandbox("background");
  const path = join(dir, "01_phone.mp4");
  phoneRecording(path);
  // A live holder keeps the shrink waiting, so the command's return is seen to come first.
  const lock = join(dir, ".report-media.lock");
  writeFileSync(lock, String(process.pid));

  const r = run("--background", path);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(videoSize(path), "1206,2622");
  rmSync(lock);
  await until(() => videoSize(path) === "442,960" && !existsSync(lock));
  assert.match(run(dir).stdout, /^ok 01_phone\.mp4 recorded$/m);
  assert.deepEqual(readdirSync(dir), ["01_phone.mp4"]);
});

test("a lock left by a killed process does not hold up the next run", { skip: needsFfmpeg }, () => {
  const dir = sandbox("dead-lock");
  heavyRecording(dir, "01_heavy.mp4");
  const gone = spawnSync("true").pid;
  writeFileSync(join(dir, ".report-media.lock"), String(gone));

  assert.equal(run(dir).status, 0);
  assert.equal(existsSync(join(dir, ".report-media.lock")), false);
});

test("a lock whose process was killed before it wrote its id does not hold up the next run", {
  skip: needsFfmpeg,
}, () => {
  for (const content of ["", "garbled"]) {
    const dir = sandbox("empty-lock");
    heavyRecording(dir, "01_heavy.mp4");
    const lock = join(dir, ".report-media.lock");
    writeFileSync(lock, content);
    const minuteAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, minuteAgo, minuteAgo);

    assert.equal(run(dir).status, 0);
    assert.equal(existsSync(lock), false);
  }
});

test("a lock a live process has held for hours ends the run with its name, and is left in place", {
  skip: needsFfmpeg,
}, () => {
  const dir = sandbox("stuck-lock");
  heavyRecording(dir, "01_heavy.mp4");
  const lock = join(dir, ".report-media.lock");
  writeFileSync(lock, String(process.pid));
  const hoursAgo = new Date(Date.now() - 3 * 60 * 60_000);
  utimesSync(lock, hoursAgo, hoursAgo);

  const r = run(dir);

  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`held by process ${process.pid} `));
  assert.equal(existsSync(lock), true);
});

test("--background on a recording that is not there exits 2", () => {
  const r = run("--background", join(sandbox("absent"), "01_gone.mp4"));
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no such recording/);
});

const island = (id: string, json: string): string =>
  `<script type="application/json" id="${id}">${json}</script>`;

const reportHtml = (data: unknown): string =>
  `<html><body>\n${island("report-data", JSON.stringify(data))}\n<script>render()</script></body></html>`;

const withReport = (name: string, data: unknown): string => {
  const dir = withScreenshots(name);
  writeFileSync(join(dir, "proof-report.html"), reportHtml(data));
  return dir;
};

test("SC17: the report's media paths are every recording's video and frames, artifact and design frame, once each", () => {
  const data = {
    scenarios: [
      {
        recordings: [
          {
            video: "01_a.mp4",
            frames: [
              { src: "screenshots/01_a__01_open.png", label: "open" },
              "screenshots/01_a__02_saved.png",
            ],
          },
          { video: "01_a-phone.mp4", frames: [{ src: "screenshots/01_a-phone__01_open.png" }] },
          "not a recording",
        ],
        artifacts: [{ label: "export", href: "01_a_export.csv" }, "01_a.mp4"],
        proofs: [
          { claim: "printed", image: "screenshots/01_a.printed.png" },
          { claim: "no image" },
        ],
      },
      {
        recordings: [{ frames: [{ src: "screenshots/01_a__01_open.png" }] }],
      },
      {
        recordings: [{ video: "https://example.com/run.mp4" }],
        artifacts: [{ href: "data:text/plain,hi" }, { label: "no href" }],
      },
      {
        parts: [
          {
            title: "Open",
            recordings: [
              { video: "02_b-open.mp4", frames: ["screenshots/02_b-open__01_open.png"] },
            ],
          },
          { title: "Save", recordings: [{ video: "02_b-save.mp4" }] },
        ],
      },
      "not a scenario",
    ],
    design: { frames: [{ frame: "a.png", status: "reviewed", build: "design/a.png" }] },
  };

  assert.deepEqual(mediaPaths(data), [
    "01_a.mp4",
    "screenshots/01_a__01_open.png",
    "screenshots/01_a__02_saved.png",
    "01_a-phone.mp4",
    "screenshots/01_a-phone__01_open.png",
    "01_a_export.csv",
    "screenshots/01_a.printed.png",
    "02_b-open.mp4",
    "screenshots/02_b-open__01_open.png",
    "02_b-save.mp4",
    "../a.png",
    "design/a.png",
  ]);
  assert.deepEqual(mediaPaths({}), []);
});

test("SC21 (design): the design check's frames, builds and pairs are inlined once each, after the scenarios' files, the frame from ../", () => {
  const data = {
    scenarios: [{ recordings: [{ frames: ["screenshots/01_a__01_open.png"] }] }],
    design: {
      frames: [
        {
          frame: "design/a.png",
          status: "reviewed",
          build: "design/a.png",
          pair: "design/a/pair.png",
        },
        { frame: "design/b.png", status: "not reached", tried: "t", stopped: "s" },
      ],
    },
  };

  assert.deepEqual(mediaPaths(data), [
    "screenshots/01_a__01_open.png",
    "../design/a.png",
    "design/a.png",
    "design/a/pair.png",
    "../design/b.png",
  ]);
});

test("one frame checked on three devices inlines its design once and each device's build and pair", () => {
  const devices = ["iphone-17-pro", "iphone-se-3rd-generation", "ipad-air-13-inch-m3"];
  const data = {
    design: {
      frames: devices.map((device) => ({
        frame: "design/a.png",
        device,
        status: "reviewed",
        build: `design/${device}/a.png`,
        pair: `design/${device}/a/pair.png`,
      })),
    },
  };

  assert.deepEqual(mediaPaths(data), [
    "../design/a.png",
    ...devices.flatMap((device) => [`design/${device}/a.png`, `design/${device}/a/pair.png`]),
  ]);
});

test("SC18: the report data is read out of its island, and anything else reads as null", () => {
  assert.deepEqual(parseReportData(reportHtml({ scenarios: [] })), { scenarios: [] });
  assert.equal(parseReportData("<html></html>"), null);
  assert.equal(parseReportData(`<html>${island("report-data", "{not json")}</html>`), null);
  assert.equal(parseReportData(`<html>${island("report-data", "[1]")}</html>`), null);
});

test("SC19: the media island lands before the data island, and a re-run replaces it", () => {
  const once = withMediaIsland(reportHtml({}), { "a.png": "data:image/png;base64,AA==" });
  const twice = withMediaIsland(once, { "b.png": "data:image/png;base64,BB==" });

  assert.ok(once.indexOf('id="report-media"') < once.indexOf('id="report-data"'));
  assert.match(once, /"a\.png":"data:image\/png;base64,AA=="/);
  assert.equal(twice.match(/id="report-media"/g)?.length, 1);
  assert.doesNotMatch(twice, /a\.png/);
  assert.match(twice, /b\.png/);
  assert.deepEqual(parseReportData(twice), {});
});

test("SC51, SC20: --inline writes every readable file into the report as a data URI", () => {
  const dir = withReport("inline", {
    scenarios: [
      { recordings: [{ video: "01_a.mp4", frames: [{ src: "screenshots/01_a__01_open.png" }] }] },
    ],
  });
  writeFileSync(join(dir, "01_a.mp4"), "video-bytes");
  writeFileSync(join(dir, "screenshots", "01_a__01_open.png"), "png-bytes");

  const r = run("--inline", dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok 01_a\.mp4 11B$/m);
  assert.match(r.stdout, /^ok screenshots\/01_a__01_open\.png 9B$/m);
  const html = readFileSync(join(dir, "proof-report.html"), "utf8");
  assert.ok(
    html.includes(
      `"01_a.mp4":"data:video/mp4;base64,${Buffer.from("video-bytes").toString("base64")}"`,
    ),
  );
  assert.ok(html.includes(`data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`));
});

test("SC51, SC21: a file --inline cannot read is FAILED, exits 1, and the rest is still inlined", () => {
  const dir = withReport("inline-missing", {
    scenarios: [
      {
        recordings: [{ video: "01_a.mp4" }],
        artifacts: [{ href: "01_a.bin" }],
      },
    ],
    design: { frames: [{ frame: "x.png", build: "gone.png" }] },
  });
  writeFileSync(join(dir, "01_a.mp4"), "video-bytes");
  writeFileSync(join(dir, "01_a.bin"), "binary");

  const r = run("--inline", dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ok 01_a\.mp4 11B$/m);
  assert.match(r.stdout, /^FAILED gone\.png — no such file$/m);
  assert.match(r.stdout, /^FAILED 01_a\.bin — not a type the report shows$/m);
  const html = readFileSync(join(dir, "proof-report.html"), "utf8");
  assert.match(html, /"01_a\.mp4":"data:video\/mp4/);
  assert.doesNotMatch(html, /"gone\.png":/);
});

test("SC22: --inline without a readable report exits 2", () => {
  const bare = sandbox("inline-bare");
  assert.equal(run("--inline", bare).status, 2);
  assert.match(run("--inline", bare).stderr, /no proof-report\.html under/);

  writeFileSync(join(bare, "proof-report.html"), "<html></html>");
  assert.equal(run("--inline", bare).status, 2);
  assert.match(run("--inline", bare).stderr, /no report-data island/);

  assert.equal(run("--inline").status, 2);
  assert.equal(run("--inline", bare, "extra").status, 2);
});

test("SC23: outside the verification directory only an image is inlined", () => {
  const spec = sandbox("inline-outside");
  const dir = join(spec, "verification");
  mkdirSync(dir);
  mkdirSync(join(spec, "design"));
  writeFileSync(join(spec, "design", "modal.png"), "png-bytes");
  writeFileSync(join(spec, "settings.json"), '{"secret":1}');
  writeFileSync(
    join(dir, "proof-report.html"),
    reportHtml({
      scenarios: [
        {
          artifacts: [{ href: "../settings.json" }, { href: join(spec, "settings.json") }],
        },
      ],
      design: { frames: [{ frame: "design/modal.png" }] },
    }),
  );

  const r = run("--inline", dir);

  assert.equal(r.status, 1);
  assert.match(r.stdout, /^ok \.\.\/design\/modal\.png 9B$/m);
  assert.match(r.stdout, /^FAILED \.\.\/settings\.json — outside the verification directory$/m);
  assert.match(r.stdout, /^FAILED \/.*settings\.json — outside the verification directory$/m);
  const html = readFileSync(join(dir, "proof-report.html"), "utf8");
  assert.doesNotMatch(html, new RegExp(Buffer.from('{"secret":1}').toString("base64")));
});

test("--inline carries a smaller JPEG of a screen, leaves its file alone, and keeps a product's picture exact", {
  skip: needsFfmpeg,
}, () => {
  const dir = withReport("inline-smaller", {
    scenarios: [{ artifacts: [{ href: "01_a.png" }] }],
    design: { frames: [{ build: "design/home.png" }] },
  });
  mkdirSync(join(dir, "design"));
  const picture = (name: string): Buffer => {
    const source = "testsrc2=s=804x1748,noise=alls=20";
    spawnSync(
      "ffmpeg",
      ["-v", "error", "-y", "-f", "lavfi", "-i", source, "-frames:v", "1", join(dir, name)],
      { stdio: "ignore" },
    );
    return readFileSync(join(dir, name));
  };
  const build = picture("design/home.png");
  const product = picture("01_a.png");

  const r = run("--inline", dir);

  assert.equal(r.status, 0, r.stdout + r.stderr);
  const html = readFileSync(join(dir, "proof-report.html"), "utf8");
  const jpeg = /"design\/home\.png":"data:image\/jpeg;base64,([^"]+)"/.exec(html)?.[1] ?? "";
  const copy = join(dir, "copy.jpg");
  writeFileSync(copy, Buffer.from(jpeg, "base64"));
  assert.equal(videoSize(copy), "441,959");
  assert.ok(readFileSync(join(dir, "design/home.png")).equals(build));
  assert.ok(html.includes(`"01_a.png":"data:image/png;base64,${product.toString("base64")}"`));
});
