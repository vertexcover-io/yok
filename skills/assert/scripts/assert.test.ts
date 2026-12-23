import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema, runDirOf } from "@yok/sdk";
import { createState, withStorage } from "@yok/sdk/internal";
import { ConstraintsSchema } from "../../constraints/scripts/constraints.ts";
import {
  AssertOutputSchema,
  assertLayout,
  type Capture,
  compare,
  isCurrent,
  measureLayout,
} from "./assert.ts";

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const file = {
  screens: [
    {
      screen: "Choose",
      states: {
        empty: { shows: "nothing chosen", frame: "061.png" },
        tall: { shows: "a tall picture", frame: null },
      },
      elements: {
        logo: { layout: "left of the plus" },
        slot: { layout: "right of the plus", picture: "fits", steady: true },
        row: { layout: "scrolls sideways", scrolls: true },
      },
      rules: [
        { id: "same-size", says: "both slots are one size", rule: "logo.width = slot.width" },
        {
          id: "gap",
          says: "the slot follows the logo",
          rule: "slot.left - logo.right >= 20",
          states: ["tall"],
        },
      ],
    },
  ],
};
const constraints = ConstraintsSchema.parse(file);
const screen = box(0, 0, 375, 667);
const good = { logo: box(100, 80, 50, 50), slot: box(200, 80, 50, 50), row: box(0, 300, 900, 40) };
const at = (state: string, elements: object = {}, device = "SE"): Capture => ({
  device,
  screen: "Choose",
  state,
  positions: { screen, elements: { ...good, ...elements } },
});

describe("compare", () => {
  test("finds nothing when every rule holds, and lets a scrolling row pass the edges", () => {
    expect(compare(constraints, [at("empty"), at("tall")])).toEqual([]);
  });

  test("names the check once, with both numbers for each device and state it fails on", () => {
    const wide = { logo: box(100, 80, 60, 50) };
    const found = compare(constraints, [
      at("empty", wide),
      at("tall", wide),
      at("empty", wide, "Pro"),
    ]);
    expect(found).toMatchObject([
      {
        id: "Choose.same-size",
        trigger:
          "SE, empty: 60 = 50 is false; SE, tall: 60 = 50 is false; Pro, empty: 60 = 50 is false",
      },
    ]);
  });

  test("applies a rule only in the states it names", () => {
    const near = { slot: box(155, 80, 50, 50) };
    expect(compare(constraints, [at("empty", near), at("tall")])).toEqual([]);
    expect(compare(constraints, [at("empty"), at("tall", near)]).map(({ id }) => id)).toEqual([
      "Choose.gap",
    ]);
  });

  test("catches a slot its picture stretched, though both slots stay equal", () => {
    const stretched = { logo: box(78, 80, 82, 82), slot: box(215, 80, 82, 82) };
    expect(compare(constraints, [at("empty"), at("tall", stretched)])).toMatchObject([
      { id: "Choose.steady-slot", trigger: "SE, tall: 50 x 50 in empty, 82 x 82 here" },
    ]);
  });

  test("catches an element past the screen's side", () => {
    const off = { logo: box(-92, 80, 50, 50) };
    expect(compare(constraints, [at("empty", off), at("tall")])).toMatchObject([
      { id: "Choose.on-screen-logo", trigger: "SE, empty: -92 to -42 on a screen 375 wide" },
    ]);
  });

  test("fails a rule whose element was not found, or was laid out at no size", () => {
    for (const slot of [null, box(0, 0, 0, 0)]) {
      const [finding] = compare(constraints, [at("empty", { slot }), at("tall")]);
      expect(finding).toMatchObject({
        id: "Choose.same-size",
        trigger: "SE, empty: slot not found",
      });
    }
  });

  test("fails a state no test reached", () => {
    const missing = { device: "SE", screen: "Choose", state: "tall", missing: "exited 65" };
    expect(compare(constraints, [at("empty"), missing])).toMatchObject([
      { id: "Choose.reached-tall", trigger: "SE: exited 65" },
    ]);
  });
});

describe("assertLayout", () => {
  const setup = (command: string | null, layoutTestsBuild: string | null = null) => {
    const runDir = mkdtempSync(join(tmpdir(), "assert-"));
    mkdirSync(join(runDir, "artifacts"));
    const text = JSON.stringify(file);
    writeFileSync(join(runDir, "artifacts", "constraints.yaml"), text);
    const config = ConfigSchema.parse({
      version: 2,
      environments: {
        default: "ios",
        entries: {
          ios: {
            platform: "ios",
            app: "a",
            devices: ["iPhone SE", "Pro"],
            layoutTests: command,
            layoutTestsBuild,
          },
        },
      },
    });
    const sha256 = createHash("sha256").update(text).digest("hex");
    return { config, environment: "default", workspace: runDir, runDir, name: "round-1", sha256 };
  };
  const save = (state: string): string =>
    `echo '${JSON.stringify({ screen, elements: good })}' > "$YOK_LAYOUT_OUT/${state}.json"`;

  test("runs each screen on each device and passes when all states hold", async () => {
    const options = setup(
      `${save("empty")}; ${save("tall")}; echo "{DEVICE}/{SCREEN}" >> "$PWD/ran.txt"`,
    );
    const output = await assertLayout(options);
    expect(AssertOutputSchema.parse(output)).toMatchObject({ status: "PASS" });
    expect(readFileSync(join(options.runDir, "ran.txt"), "utf8")).toBe(
      "iPhone SE/Choose\nPro/Choose\n",
    );
  });

  test("fails with the test's own output when it stops before a state", async () => {
    const output = await assertLayout(setup(`${save("empty")}; echo "no tile to tap"; exit 65`));
    expect(AssertOutputSchema.parse(output)).toMatchObject({
      status: "FAIL",
      findings: [{ id: "Choose.reached-tall", trigger: expect.stringContaining("no tile to tap") }],
    });
  });

  test("never reads positions an earlier try of the same round left", async () => {
    const options = setup(`${save("empty")}; ${save("tall")}`);
    await assertLayout(options);
    const output = await assertLayout({ ...options, config: setup("exit 1").config });
    expect(output.status).toBe("FAIL");
  });

  test("skips when the environment has no layoutTests command", async () => {
    expect(await assertLayout(setup(null))).toMatchObject({ status: "SKIPPED" });
  });

  test("builds once, then runs every device at the same time", async () => {
    // Each device waits for the other to start, so this passes only when they overlap.
    const meet = `touch "$PWD/{DEVICE}.on"; for i in $(seq 50); do [ -f "$PWD/iPhone SE.on" ] && [ -f "$PWD/Pro.on" ] && break; sleep 0.1; done; [ -f "$PWD/iPhone SE.on" ] && [ -f "$PWD/Pro.on" ]`;
    const options = setup(
      `${meet} && ${save("empty")} && ${save("tall")}`,
      `echo "{DEVICE}" >> "$PWD/built.txt"`,
    );
    expect(await assertLayout(options)).toMatchObject({ status: "PASS" });
    expect(readFileSync(join(options.runDir, "built.txt"), "utf8")).toBe("iPhone SE\n");
  });

  test("a test that saved nothing beside the others runs once more, alone", async () => {
    const flaky = `if [ "{DEVICE}" = Pro ] && [ ! -f "$PWD/tried" ]; then touch "$PWD/tried"; exit 65; fi; ${save("empty")}; ${save("tall")}`;
    expect(await assertLayout(setup(flaky, "true"))).toMatchObject({ status: "PASS" });
  });

  test("a test that saves nothing twice is a finding", async () => {
    const options = setup(`echo "{DEVICE}" >> "$PWD/ran.txt"; exit 65`, "true");
    expect(await assertLayout(options)).toMatchObject({ status: "FAIL" });
    expect(readFileSync(join(options.runDir, "ran.txt"), "utf8").trim().split("\n")).toHaveLength(
      4,
    );
  });

  describe("a later round", () => {
    const passes = `${save("empty")}; ${save("tall")}`;
    const ran = `echo "{DEVICE}/{SCREEN}" >> "$PWD/ran.txt"`;
    const twoScreens = {
      screens: ["Choose", "Add"].flatMap((name) =>
        file.screens.map((one) => ({ ...one, screen: name })),
      ),
    };
    const rounds = (first: string, build: string | null = "true") => {
      const options = setup(`${ran}; ${first}`, build);
      const text = JSON.stringify(twoScreens);
      writeFileSync(join(options.runDir, "artifacts", "constraints.yaml"), text);
      const sha256 = createHash("sha256").update(text).digest("hex");
      const second = {
        ...options,
        sha256,
        config: setup(`${ran}; ${passes}`, build).config,
        name: "round-2",
        failedIn: "round-1",
      };
      const readRan = () =>
        readFileSync(join(options.runDir, "ran.txt"), "utf8").trim().split("\n").sort();
      const clear = () => writeFileSync(join(options.runDir, "ran.txt"), "");
      return { first: { ...options, sha256 }, second, readRan, clear };
    };
    const failsOnPro = `if [ "{DEVICE}/{SCREEN}" = Pro/Add ]; then ${save("empty")}; exit 65; fi; ${passes}`;
    const all = ["Pro/Add", "Pro/Choose", "iPhone SE/Add", "iPhone SE/Choose"];

    test.each([["true"], [null]])(
      "runs only the screen that failed, on every device (build %p)",
      async (build) => {
        const { first, second, readRan, clear } = rounds(failsOnPro, build);
        expect(await assertLayout(first)).toMatchObject({ status: "FAIL" });
        expect(readRan()).toEqual(all);
        clear();
        expect(await assertLayout(second)).toMatchObject({ status: "PASS" });
        expect(readRan()).toEqual(["Pro/Add", "iPhone SE/Add"]);
      },
    );

    test("runs a screen again when a rule broke though its test passed", async () => {
      const wide = JSON.stringify({ screen, elements: { ...good, logo: box(100, 80, 60, 50) } });
      const { first, second, readRan, clear } = rounds(
        `${passes}; [ "{DEVICE}/{SCREEN}" != "iPhone SE/Choose" ] || echo '${wide}' > "$YOK_LAYOUT_OUT/empty.json"`,
      );
      expect(await assertLayout(first)).toMatchObject({ status: "FAIL" });
      clear();
      await assertLayout(second);
      expect(readRan()).toEqual(["Pro/Choose", "iPhone SE/Choose"]);
    });

    test("runs everything when the round before left no report, or measured another environment", async () => {
      const { first, second, readRan, clear } = rounds(failsOnPro);
      await assertLayout(second);
      expect(readRan()).toEqual(all);
      await assertLayout(first);
      clear();
      const report = join(first.runDir, "artifacts", "layout", "round-1", "report.json");
      const text = readFileSync(report, "utf8");
      writeFileSync(report, text.replace('"environment": "default"', '"environment": "other"'));
      await assertLayout(second);
      expect(readRan()).toEqual(all);
    });
  });

  test("a build that fails is the reason for every state, and no test runs", async () => {
    const options = setup(`touch "$PWD/ran"`, `echo "no such module"; exit 65`);
    const output = await assertLayout(options);
    expect(output.findings.map(({ id }) => id)).toEqual([
      "Choose.reached-empty",
      "Choose.reached-tall",
    ]);
    expect(output.findings[0]?.trigger).toContain("no such module");
    expect(existsSync(join(options.runDir, "ran"))).toBe(false);
  });

  test("a report is current until the app's commit changes or its files are edited", async () => {
    const options = setup(`${save("empty")}; ${save("tall")}`);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd: options.workspace,
      });
    writeFileSync(join(options.workspace, "app.txt"), "1");
    git("init", "-q");
    git("add", "app.txt");
    git("commit", "-q", "-m", "one");
    const report = await measureLayout(options);
    if (report === null) throw new Error("the environment has a layoutTests command");
    expect(await isCurrent(report, options)).toBe(true);
    writeFileSync(join(options.workspace, "app.txt"), "2");
    expect(await isCurrent(report, options)).toBe(false);
    git("commit", "-q", "-am", "two");
    expect(await isCurrent(report, options)).toBe(false);
  });

  test("refuses a constraints file that changed after its stage wrote it", async () => {
    await expect(assertLayout({ ...setup("true"), sha256: "other" })).rejects.toThrow("changed");
  });
});

describe("the constraints and assert commands on a stored run", () => {
  const seedRun = async (layoutTests: string | null) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "assert-run-")));
    const home = mkdtempSync(join(tmpdir(), "assert-home-"));
    const runDir = runDirOf(root, "feat-x");
    mkdirSync(join(runDir, "artifacts"), { recursive: true });
    const entry = { platform: "ios", app: "a", devices: ["iPhone SE"], layoutTests };
    writeFileSync(
      join(root, "orchestrate.config.json"),
      JSON.stringify({ version: 2, environments: { default: "ios", entries: { ios: entry } } }),
    );
    writeFileSync(join(runDir, "workflow.yaml"), "name: task\nnodes: []\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const state = await createState({ runId: "r-1", runDir, version: "1.0.0", eventHandlers: {} });
    await withStorage(home, async (storage) => {
      const createdAt = state.startedAt;
      const added = { path: root, addedBy: { channel: "cli" }, addedAt: createdAt };
      const project = await storage.projects.add("repo", added);
      if (!project.ok) throw new Error(project.error);
      await storage.runs.addRun({
        id: "r-1",
        project: "repo",
        workflow: "task",
        workflowPath: join(runDir, "workflow.yaml"),
        inputs: {},
        sessions: [],
        name: null,
        terminal: null,
        config: null,
        tiers: null,
        createdAt,
      });
      const named = await storage.runs.initRun("r-1", "feat-x", state);
      if (!named.ok) throw new Error(named.error);
    });
    const run = (script: string, ...args: string[]) =>
      spawnSync("bun", [join(import.meta.dir, "..", "..", script), "--run", "feat-x", ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, YOK_HOME: home },
      });
    return { runDir, run };
  };

  test("the hash constraints prints is the one assert accepts, and the report lists each position", async () => {
    const elements = `'${JSON.stringify({ screen, elements: good })}'`;
    const { runDir, run } = await seedRun(
      `for s in empty tall; do echo ${elements} > "$YOK_LAYOUT_OUT/$s.json"; done`,
    );
    writeFileSync(join(runDir, "artifacts", "constraints.yaml"), JSON.stringify(file));

    const { sha256, screens } = JSON.parse(run("constraints/scripts/constraints.ts").stdout);
    expect(screens).toEqual(["Choose"]);
    const asserted = run("assert/scripts/assert.ts", "--round", "1", "--sha256", sha256);
    const output = AssertOutputSchema.parse(JSON.parse(asserted.stdout));
    if (output.status !== "PASS") throw new Error(asserted.stdout);
    expect(JSON.parse(readFileSync(join(runDir, output.report), "utf8")).captures).toHaveLength(2);
  });

  test("constraints exits 1 and names every fault in the file", async () => {
    const { runDir, run } = await seedRun(null);
    const bad = {
      screens: [{ ...file.screens[0], rules: [{ id: "a b", says: "s", rule: "up" }] }],
    };
    writeFileSync(join(runDir, "artifacts", "constraints.yaml"), JSON.stringify(bad));

    const checked = run("constraints/scripts/constraints.ts");
    expect(checked.status).toBe(1);
    expect(checked.stderr).toContain("screens.0.rules.0.id");
    expect(checked.stderr).toContain("screens.0.rules.0.rule");
  });
});
