import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "@yok/sdk";
import { runFlowsEverywhere, shootFrames } from "./frame-shots.ts";

const picture = (path: string, colour: string): void => {
  const source = `color=c=${colour}:s=60x120`;
  const input = ["-f", "lavfi", "-i", source];
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...input, "-frames:v", "1", path]);
};

const PICTURES = mkdtempSync(join(tmpdir(), "frame-shots-pictures-"));
const WHITE = join(PICTURES, "white.png");
const RED = join(PICTURES, "red.png");
picture(WHITE, "white");
picture(RED, "red");

const FRAMES = ["empty", "filled", "chat"];
// Flows that pass through the empty and filled states and never reach the chat.
const FLOWS = `echo "{DEVICE}" >> runs.txt; echo 60 > "$YOK_SHOTS_OUT/width.txt"; for s in empty filled; do cp app.png "$YOK_SHOTS_OUT/$s.png"; done`;

const setup = (steps: Readonly<Record<string, string>> = { e2eShots: FLOWS }) => {
  const root = mkdtempSync(join(tmpdir(), "frame-shots-"));
  const workspace = join(root, "app");
  const runDir = join(root, "run");
  mkdirSync(workspace);
  mkdirSync(join(runDir, "artifacts", "design"), { recursive: true });
  for (const frame of FRAMES) {
    copyFileSync(WHITE, join(runDir, "artifacts", "design", `${frame}.png`));
  }
  const rows = FRAMES.map((frame) => `| Choose | design/${frame}.png | 60 | open it |`);
  const table = ["| Screen | File | Width | Route |", "|---|---|---|---|", ...rows].join("\n");
  writeFileSync(join(runDir, "artifacts", "plan.md"), `# Plan\n\n## Design Frames\n\n${table}\n`);
  copyFileSync(RED, join(workspace, "app.png"));
  const entry = { platform: "ios", app: "a", devices: ["Small", "Large"], ...steps };
  const config = ConfigSchema.parse({
    version: 2,
    environments: { default: "ios", entries: { ios: entry } },
  });
  const outDir = join(runDir, "artifacts", "verification", "design");
  const options = { config, environment: "default", workspace, runDir, name: "qa-1", outDir };
  const run = async (more: object = {}) => {
    const result = await shootFrames({ ...options, ...more });
    if (result.status !== "SHOT") throw new Error(result.reason);
    return result;
  };
  return { options, workspace, runDir, outDir, run };
};

const names = (list: readonly Readonly<{ frame: string; device: string }>[]): readonly string[] =>
  list.map(({ frame, device }) => `${frame} ${device}`);

describe("shootFrames", () => {
  test("pairs every frame a flow passed on every device, and leaves the frame none reached", async () => {
    const { run, outDir } = setup();
    const result = await run();

    expect(names(result.shots)).toEqual([
      "design/empty.png Small",
      "design/filled.png Small",
      "design/empty.png Large",
      "design/filled.png Large",
    ]);
    expect(names(result.left)).toEqual(["design/chat.png Small", "design/chat.png Large"]);
    expect(JSON.parse(readFileSync(join(outDir, "small", "empty.capture.json"), "utf8"))).toEqual({
      frame: "design/empty.png",
      device: "Small",
      screen: "Choose",
      build: "design/small/empty.png",
      pair: "design/small/empty/pair.png",
      sha256: expect.any(String),
      since: 0,
    });
    expect(existsSync(join(outDir, "large", "filled", "pair.png"))).toBe(true);
  });

  test("runs the flows once per device, however many frames they pass", async () => {
    const { run, workspace } = setup();
    await run();
    expect(readFileSync(join(workspace, "runs.txt"), "utf8").trim().split("\n").sort()).toEqual([
      "Large",
      "Small",
    ]);
  });

  test("always names the frames wanted, so only the sections that shoot them run", async () => {
    const { run, workspace } = setup({
      e2eShots: `${FLOWS}; echo "$YOK_SHOTS_FRAMES" >> wanted.txt`,
    });
    await run({ devices: ["Small"] });
    await run({ name: "qa-2", devices: ["Small"], frames: ["design/filled.png"] });
    expect(readFileSync(join(workspace, "wanted.txt"), "utf8").trim().split("\n")).toEqual([
      "empty,filled,chat",
      "filled",
    ]);
  });

  test("shoots on the devices asked for alone, so a section is tried on one", async () => {
    const { run, workspace } = setup();
    const result = await run({ devices: ["Large"] });
    expect(names(result.shots)).toEqual(["design/empty.png Large", "design/filled.png Large"]);
    expect(readFileSync(join(workspace, "runs.txt"), "utf8").trim()).toBe("Large");
  });

  test("a device the environment does not list is an error", async () => {
    const { run } = setup();
    expect(run({ devices: ["Watch"] })).rejects.toThrow("Watch");
  });

  test("a flow that fails keeps the shots it took first, and the frame it missed says why", async () => {
    const { run } = setup({
      e2eShots: `echo 60 > "$YOK_SHOTS_OUT/width.txt"; cp app.png "$YOK_SHOTS_OUT/empty.png"; echo "no Save button"; exit 1`,
    });
    const { shots, left, failed } = await run({ frames: ["design/empty.png", "design/chat.png"] });
    expect(names(shots)).toEqual(["design/empty.png Small", "design/empty.png Large"]);
    expect(left[0]?.why).toContain("no Save button");
    expect(failed.map(({ device }) => device)).toEqual(["Small", "Large"]);
  });

  test("a later round says which shots changed since the last design check", async () => {
    const { run, workspace, outDir } = setup();
    const endRound = (round: number): void =>
      writeFileSync(join(outDir, "design-check.json"), JSON.stringify({ round }));
    expect((await run()).shots.every(({ changed }) => changed)).toBe(true);
    endRound(1);
    expect((await run({ name: "qa-2" })).shots.some(({ changed }) => changed)).toBe(false);
    endRound(2);
    picture(join(workspace, "app.png"), "blue");
    expect((await run({ name: "qa-3" })).shots.every(({ changed }) => changed)).toBe(true);
  });

  test("a try on one device does not hide the change from the run on every device", async () => {
    const { run, workspace, outDir } = setup();
    await run();
    writeFileSync(join(outDir, "design-check.json"), JSON.stringify({ round: 1 }));
    picture(join(workspace, "app.png"), "blue");
    await run({ name: "qa-2-try", frames: ["design/empty.png"], devices: ["Small"] });
    const { shots } = await run({ name: "qa-2" });
    expect(shots.every(({ changed }) => changed)).toBe(true);
    copyFileSync(RED, join(workspace, "app.png"));
    expect((await run({ name: "qa-2b" })).shots.some(({ changed }) => changed)).toBe(false);
  });

  test("two frames with one file name are left, since a test saves one picture for both", async () => {
    const { run, runDir } = setup();
    mkdirSync(join(runDir, "artifacts", "design", "screens"));
    picture(join(runDir, "artifacts", "design", "screens", "empty.png"), "white");
    const plan = join(runDir, "artifacts", "plan.md");
    const twice = "| Choose | design/screens/empty.png | 60 | open it |";
    writeFileSync(plan, `${readFileSync(plan, "utf8")}${twice}\n`);
    const { shots, left } = await run({ devices: ["Small"] });
    expect(names(shots)).toEqual(["design/filled.png Small"]);
    expect(left.map(({ frame }) => frame)).toContain("design/screens/empty.png");
    expect(left.find(({ frame }) => frame === "design/empty.png")?.why).toContain("rename");
  });

  test("a failed build leaves every frame, and runs no flow", async () => {
    const { run, workspace } = setup({ e2eBuild: "echo broken; exit 1", e2eShots: FLOWS });
    const { shots, left } = await run();
    expect(shots).toEqual([]);
    expect(left).toHaveLength(6);
    expect(existsSync(join(workspace, "runs.txt"))).toBe(false);
  });

  test("a shot with no device width is left on that device, and the other devices keep theirs", async () => {
    const { run } = setup({
      e2eShots: `[ "{DEVICE}" = Small ] || echo 60 > "$YOK_SHOTS_OUT/width.txt"; cp app.png "$YOK_SHOTS_OUT/empty.png"`,
    });
    const { shots, left } = await run({ frames: ["design/empty.png"] });
    expect(names(shots)).toEqual(["design/empty.png Large"]);
    expect(left).toMatchObject([{ device: "Small" }]);
    expect(left[0]?.why).toContain("width.txt");
  });

  test("frames of one screen with one picture, in the design and on every device, are one group", async () => {
    const { run } = setup();
    expect((await run()).same).toEqual([["design/empty.png", "design/filled.png"]]);
  });

  test("a frame drawn differently, built differently on one device or of another screen joins no group", async () => {
    const drawn = setup();
    picture(join(drawn.runDir, "artifacts", "design", "filled.png"), "blue");
    expect((await drawn.run()).same).toEqual([]);

    const built = setup({
      e2eShots: `${FLOWS}; [ "{DEVICE}" = Small ] || cp other.png "$YOK_SHOTS_OUT/filled.png"`,
    });
    picture(join(built.workspace, "other.png"), "blue");
    expect((await built.run()).same).toEqual([]);

    const apart = setup();
    const plan = join(apart.runDir, "artifacts", "plan.md");
    const text = readFileSync(plan, "utf8");
    writeFileSync(plan, text.replace("| Choose | design/filled", "| Home, open | design/filled"));
    expect((await apart.run()).same).toEqual([]);
  });

  test("the flows run beside the sections when asked for, and a device where they sat out is missing", async () => {
    const { run } = setup({
      e2eShots: `${FLOWS}; [ "{DEVICE}" = Small ] && [ -n "$YOK_SHOTS_FLOWS" ] && echo ran > "$YOK_SHOTS_OUT/flows.txt"; true`,
    });
    const together = await run({ withFlows: true });
    expect(together.flowsRan).toEqual(["Small"]);
    expect(names(together.shots)).toHaveLength(4);
    expect((await run({ name: "qa-2" })).flowsRan).toBeUndefined();
  });

  test("skips when the environment has no e2eShots command", async () => {
    const { options } = setup({});
    expect(await shootFrames(options)).toMatchObject({ status: "SKIPPED" });
  });
});

describe("runFlowsEverywhere", () => {
  test("runs the whole suite on every device and asks for no shots", async () => {
    const { options, workspace } = setup({
      e2eShots: `echo "{DEVICE} \${YOK_SHOTS_OUT-none} \${YOK_SHOTS_FRAMES-none}" >> runs.txt`,
    });
    expect(await runFlowsEverywhere(options)).toEqual({
      status: "RAN",
      devices: ["Small", "Large"],
      failed: [],
    });
    expect(readFileSync(join(workspace, "runs.txt"), "utf8").trim().split("\n").sort()).toEqual([
      "Large none none",
      "Small none none",
    ]);
  });

  test("names each device a flow failed on", async () => {
    const { options } = setup({ e2eShots: `[ "{DEVICE}" = Small ]` });
    const result = await runFlowsEverywhere(options);
    expect(result.status === "RAN" && result.failed.map(({ device }) => device)).toEqual(["Large"]);
  });
});
