import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "@yok/sdk";
import { measureLayout } from "../../assert/scripts/assert.ts";
import { readConstraints } from "../../constraints/scripts/constraints.ts";
import { shootLayout } from "./layout-shots.ts";

const picture = (path: string, colour: string): void => {
  const source = `color=c=${colour}:s=60x120`;
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    source,
    "-frames:v",
    "1",
    path,
  ]);
};
const slot = (width: number) => ({ x: 10, y: 10, width, height: 20 });
const positions = (width: number): string =>
  JSON.stringify({
    screen: { x: 0, y: 0, width: 60, height: 120 },
    elements: { slot: slot(width) },
  });

// A run whose app is app.txt: its first word is the slot's width, and its picture is app.png.
const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), "layout-shots-"));
  const workspace = join(root, "app");
  const runDir = join(root, "run");
  mkdirSync(workspace);
  mkdirSync(join(runDir, "artifacts", "design"), { recursive: true });
  for (const frame of ["empty", "filled", "chat"]) {
    picture(join(runDir, "artifacts", "design", `${frame}.png`), "white");
  }
  writeFileSync(
    join(runDir, "artifacts", "plan.md"),
    `# Plan\n\n## Design Frames\n\n| Screen | File | Width | Route |\n|---|---|---|---|\n${[
      "empty",
      "filled",
      "chat",
    ]
      .map((frame) => `| Choose | design/${frame}.png | 60 | open it |`)
      .join("\n")}\n`,
  );
  const constraints = {
    screens: [
      {
        screen: "Choose",
        states: {
          empty: { shows: "nothing chosen", frame: "design/empty.png" },
          filled: { shows: "a picture chosen", frame: "design/filled.png" },
        },
        elements: { slot: { layout: "in the middle" } },
        rules: [{ id: "slot-size", says: "the slot is 20 wide", rule: "slot.width = 20" }],
      },
    ],
  };
  const path = join(runDir, "artifacts", "constraints.yaml");
  writeFileSync(path, JSON.stringify(constraints));
  const file = await readConstraints(path);
  if (!file.ok) throw new Error(file.error);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: workspace });
  // Commits the app at a slot width, drawn in a colour.
  const build = (width: number, colour: string): void => {
    writeFileSync(join(workspace, "positions.json"), positions(width));
    picture(join(workspace, "app.png"), colour);
    git("add", "-A");
    git("commit", "-q", "-m", `${width} ${colour}`);
  };
  git("init", "-q");
  build(20, "red");
  const shoot = `for s in empty filled; do cp positions.json "$YOK_LAYOUT_OUT/$s.json"; cp app.png "$YOK_LAYOUT_OUT/$s.png"; done`;
  const entry = { platform: "ios", app: "a", devices: ["Small", "Large"], layoutTests: shoot };
  const config = ConfigSchema.parse({
    version: 2,
    environments: { default: "ios", entries: { ios: entry } },
  });
  const outDir = join(runDir, "artifacts", "verification", "design");
  const options = { config, environment: "default", workspace, runDir, name: "qa-1", outDir };
  const assert = () => measureLayout({ ...options, name: "round-1", sha256: file.value.sha256 });
  const run = async (more: object = {}) => {
    const result = await shootLayout({ ...options, ...more });
    if (result.status !== "SHOT") throw new Error(result.reason);
    return result;
  };
  return { options, runDir, outDir, build, assert, run };
};

describe("shootLayout", () => {
  test("uses assert's own shots while the app's commit is the same, and leaves a frame no state names", async () => {
    const { assert, run, runDir, outDir } = await setup();
    await assert();
    const result = await run();

    expect(result).toMatchObject({ reused: true, report: "artifacts/layout/round-1/report.json" });
    expect(existsSync(join(runDir, "artifacts", "layout", "qa-1", "report.json"))).toBe(false);
    expect(result.shots.map(({ frame, device }) => `${frame} ${device}`)).toEqual([
      "design/empty.png Small",
      "design/filled.png Small",
      "design/empty.png Large",
      "design/filled.png Large",
    ]);
    expect(result.left.map(({ frame, device }) => `${frame} ${device}`)).toEqual([
      "design/chat.png Small",
      "design/chat.png Large",
    ]);
    expect(JSON.parse(readFileSync(join(outDir, "small", "empty.capture.json"), "utf8"))).toEqual({
      frame: "design/empty.png",
      device: "Small",
      screen: "Choose",
      build: "design/small/empty.png",
      pair: "design/small/empty/pair.png",
      sha256: expect.any(String),
    });
    expect(existsSync(join(outDir, "large", "filled", "band-1.png"))).toBe(true);
  });

  test("measures again once a commit changed the app, and reports the rule it broke", async () => {
    const { assert, run, build } = await setup();
    await assert();
    build(35, "red");

    expect(await run()).toMatchObject({
      reused: false,
      report: "artifacts/layout/qa-1/report.json",
      broken: [{ id: "layout-Choose.slot-size" }],
    });
  });

  test("a later round says which shots changed", async () => {
    const { assert, run, build } = await setup();
    await assert();
    expect((await run()).shots.every(({ changed }) => changed)).toBe(true);
    build(21, "red");
    expect((await run({ name: "qa-2" })).shots.some(({ changed }) => changed)).toBe(false);
    build(20, "blue");
    expect((await run({ name: "qa-3" })).shots.every(({ changed }) => changed)).toBe(true);
  });

  describe("after an earlier round", () => {
    const frames = ["design/empty.png", "design/filled.png"];
    // A round's design check: a bug on each pair named.
    const settle = (outDir: string, bugs: readonly string[] = [], round = 1) => {
      const entries = frames.flatMap((frame) =>
        ["Small", "Large"].map((device) => ({
          frame,
          device,
          screen: "Choose",
          status: "reviewed",
          build: "b",
          pair: "p",
          review: "r",
          bugs: bugs.includes(`${frame} ${device}`) ? ["D1"] : [],
        })),
      );
      writeFileSync(
        join(outDir, "design-check.json"),
        JSON.stringify({
          round,
          fidelity: "exact",
          frames: entries,
          bugs: [],
          polish: [],
          approved: [],
        }),
      );
    };
    const measuredOn = (runDir: string): readonly string[] => {
      const path = join(runDir, "artifacts", "layout", "qa-2", "report.json");
      if (!existsSync(path)) return [];
      const { captures } = JSON.parse(readFileSync(path, "utf8"));
      return [...new Set<string>(captures.map(({ device }: { device: string }) => device))];
    };
    const later = { name: "qa-2", lastRound: { round: 1, name: "qa-1" } };
    const everyShot = [
      "design/empty.png Small true",
      "design/filled.png Small true",
      "design/empty.png Large true",
      "design/filled.png Large true",
    ];
    const told = ({ shots }: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["run"]>>) =>
      shots.map(({ frame, device, changed }) => `${frame} ${device} ${changed}`);

    test("measures a failed frame's screen on every device, though one device showed the bug", async () => {
      const { assert, run, build, runDir, outDir } = await setup();
      await assert();
      await run();
      settle(outDir, ["design/filled.png Small"]);
      build(20, "blue");
      const result = await run(later);
      expect(measuredOn(runDir)).toEqual(["Small", "Large"]);
      expect(told(result)).toEqual(everyShot);
    });

    test("measures a screen again on every device when the last shoot printed its rule broken", async () => {
      const { assert, run, build, runDir, outDir } = await setup();
      await assert();
      build(35, "red");
      expect((await run()).broken).toMatchObject([{ id: "layout-Choose.slot-size" }]);
      // The design check an agent wrote leaves the rule out: the script's own record still has it.
      settle(outDir);
      build(20, "blue");
      const result = await run(later);
      expect(measuredOn(runDir)).toEqual(["Small", "Large"]);
      expect(result.broken).toEqual([]);
    });

    test("measures a screen that passed when a fix might have changed it", async () => {
      const { assert, run, build, runDir, outDir } = await setup();
      await assert();
      await run();
      settle(outDir);
      build(35, "blue");
      const result = await run({ ...later, changed: ["Choose"] });
      expect(measuredOn(runDir)).toEqual(["Small", "Large"]);
      expect(told(result)).toEqual(everyShot);
      expect(result.broken).toMatchObject([{ id: "layout-Choose.slot-size" }]);
      // The screen's frame that no state draws goes to a runner again too.
      expect(result.left).toContainEqual({
        frame: "design/chat.png",
        device: "Small",
        why: expect.stringContaining("no state"),
      });
    });

    test("refuses a changed screen that no screen is named", async () => {
      const { assert, run, outDir } = await setup();
      await assert();
      await run();
      settle(outDir);
      await expect(run({ ...later, changed: ["Chose"] })).rejects.toThrow("no screen named Chose");
    });

    test("measures nothing when no frame and no rule failed, and keeps every shot", async () => {
      const { assert, run, build, runDir, outDir } = await setup();
      await assert();
      await run();
      settle(outDir);
      build(35, "blue");
      const result = await run(later);
      expect(measuredOn(runDir)).toEqual([]);
      expect(result).toMatchObject({
        broken: [],
        reused: true,
        report: "artifacts/layout/round-1/report.json",
      });
      expect(result.shots.map(({ changed }) => changed)).toEqual([false, false, false, false]);
      // The round after reads this round's record the same way.
      settle(outDir, [], 2);
      const third = await run({ name: "qa-3", lastRound: { round: 2, name: "qa-2" } });
      expect(third.shots.map(({ changed }) => changed)).toEqual([false, false, false, false]);
    });

    test("leaves a frame that passed to a runner when no earlier round shot it", async () => {
      const { assert, run, outDir } = await setup();
      await assert();
      await run();
      settle(outDir);
      rmSync(join(outDir, "large", "empty.capture.json"));
      const { left } = await run(later);
      expect(left).toContainEqual({
        frame: "design/empty.png",
        device: "Large",
        why: expect.stringContaining("no earlier round shot it"),
      });
    });

    test("measures everything without a design check, or with another round's", async () => {
      const { assert, run, build, outDir } = await setup();
      await assert();
      await run();
      build(20, "blue");
      expect(told(await run(later))).toEqual(everyShot);
      // Triage has already replaced the file with this round's: it says nothing of the last one.
      settle(outDir, [], 2);
      build(20, "green");
      expect(told(await run(later))).toEqual(everyShot);
    });

    test("measures everything when the last round's shoot left no record", async () => {
      const { assert, run, build, runDir, outDir } = await setup();
      await assert();
      await run();
      settle(outDir);
      rmSync(join(runDir, "artifacts", "layout", "qa-1"), { recursive: true });
      build(20, "blue");
      expect(told(await run(later))).toEqual(everyShot);
    });
  });

  test("leaves a frame whose route a runner saved, on that device only", async () => {
    const { assert, run, runDir } = await setup();
    await assert();
    mkdirSync(join(runDir, "qa", "routes", "small"), { recursive: true });
    writeFileSync(join(runDir, "qa", "routes", "small", "filled.json"), "{}");

    const { left } = await run({ frames: ["design/filled.png"] });
    expect(left.map(({ frame, device }) => `${frame} ${device}`)).toEqual([
      "design/filled.png Small",
    ]);
  });

  test("skips when assert measured nothing", async () => {
    const { options } = await setup();
    expect(await shootLayout(options)).toMatchObject({ status: "SKIPPED" });
  });
});
