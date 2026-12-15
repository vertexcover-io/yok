import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDuoFixes, main } from "./fix.ts";

let dir = "";
let appDir = "";
let issuesPath = "";
let resultsPath = "";

const git = (...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd: appDir, encoding: "utf8" },
  ).trim();

const commitFile = (file: string, text: string): string => {
  writeFileSync(join(appDir, file), text);
  git("add", "-A");
  git("commit", "-qm", file);
  return git("rev-parse", "HEAD");
};

const issue = (id: string, over: object = {}) => ({
  id,
  screen: "Settings",
  category: "screen-main",
  level: "major",
  summary: "Lines look blurry on the other display.",
  root: { file: "Settings.swift", symbol: null },
  code: "UIScreen.main.scale",
  also: [],
  affects: [],
  keepsOld: null,
  hits: [],
  choice: "use traitCollection.displayScale",
  why: "it is a view",
  sure: "high",
  question: null,
  choices: null,
  answer: null,
  check: { where: "simulator", pose: "open flat, upright", expect: "the line is sharp" },
  approved: true,
  ...over,
});

const writeIssues = (issues: object[], mode = "screens"): void =>
  writeFileSync(
    issuesPath,
    JSON.stringify({
      mode,
      appDir,
      sdk: { xcode: "27.2", sdk: "27.2" },
      units: mode === "ready" ? [] : [{ name: "Settings", files: ["Settings.swift"] }],
      issues,
    }),
  );

// Runs one command and returns its exit code with what it printed.
const run = async (command: string, ...flags: string[]) => {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  const error = spyOn(console, "error").mockImplementation(() => undefined);
  const code = await main([command, "--issues", issuesPath, "--results", resultsPath, ...flags]);
  const printed = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
  log.mockRestore();
  error.mockRestore();
  return { code, printed };
};

const check = async () => {
  const result = await checkDuoFixes({
    run: "r",
    nodeRunId: "nr-1",
    output: null,
    args: null,
    nodeInput: null,
    artifacts: [
      { type: "duo-fixes", name: "duo-fixes", path: resultsPath },
      { type: "duo-issues", name: "duo-issues", path: issuesPath },
    ],
  });
  return result.findings.map((finding) => finding.message);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "duo-fix-"));
  appDir = join(dir, "app");
  issuesPath = join(dir, "duo-issues.json");
  resultsPath = join(dir, "duo-fixes.json");
  mkdirSync(appDir);
  git("init", "-q");
  commitFile("Settings.swift", "let s = UIScreen.main.scale\n");
});

describe("next", () => {
  test("hands out one category at a time, in fix order, with the reference to read", async () => {
    writeIssues([
      issue("bars-1", { category: "bars" }),
      issue("scene-1", { category: "scene-lifecycle", screen: "app" }),
      issue("no-1", { category: "project-setup", approved: false }),
    ]);

    const first = JSON.parse((await run("next")).printed);
    expect(first).toMatchObject({ reference: "duo-fix.scene-lifecycle", left: 2 });
    expect(first.issues.map(({ id }: { id: string }) => id)).toEqual(["scene-1"]);

    await run("record", "--id", "scene-1", "--status", "skipped", "--reason", "already done");
    expect(JSON.parse((await run("next")).printed)).toMatchObject({
      reference: "duo-fix.bars",
      left: 1,
    });

    await run("record", "--id", "bars-1", "--status", "blocked", "--reason", "needs a frame");
    expect(JSON.parse((await run("next")).printed)).toEqual({ left: 0 });
  });

  test("a category that shares a fix file is still its own turn", async () => {
    writeIssues([issue("m-1", { category: "media" }), issue("a-1", { category: "assets" })]);

    expect(JSON.parse((await run("next")).printed)).toMatchObject({
      category: "media",
      reference: "duo-fix.media",
    });
  });
});

describe("record", () => {
  beforeEach(() => writeIssues([issue("s-1"), issue("s-2"), issue("no", { approved: false })]));

  test("one commit can close several issues, and a second record replaces the first", async () => {
    await run("record", "--id", "s-1", "--status", "skipped", "--reason", "x");
    await run("record", "--id", "s-1", "--id", "s-2", "--status", "fixed", "--commit", "abc1234");

    expect(JSON.parse(readFileSync(resultsPath, "utf8"))).toEqual([
      { id: "s-1", status: "fixed", commit: "abc1234" },
      { id: "s-2", status: "fixed", commit: "abc1234" },
    ]);
  });

  test.each([
    ["fixed with no commit", ["--id", "s-1", "--status", "fixed"]],
    ["blocked with no reason", ["--id", "s-1", "--status", "blocked"]],
    ["an issue nobody approved", ["--id", "no", "--status", "fixed", "--commit", "abc1234"]],
  ])("refuses %s", async (_label, flags) => {
    expect((await run("record", ...flags)).code).toBe(1);
  });
});

describe("checkDuoFixes", () => {
  const fixed = (id: string, commit: string, ...more: string[]) =>
    run("record", "--id", id, "--status", "fixed", "--commit", commit, ...more);

  beforeEach(() => writeIssues([issue("s-1")]));

  test("a fixed issue whose old code is gone passes", async () => {
    await fixed("s-1", commitFile("Settings.swift", "let s = traitCollection.displayScale\n"));

    expect(await check()).toEqual([]);
  });

  test("an approved issue with no outcome fails", async () => {
    writeFileSync(resultsPath, "[]");

    expect(await check()).toEqual(["s-1 is approved and has no outcome"]);
  });

  test("a fixed issue whose old code is still there needs a reason to keep it", async () => {
    const commit = commitFile("Other.swift", "let x = 1\n");
    await fixed("s-1", commit);
    expect(await check()).toEqual([
      "s-1 is fixed but its old code is still in Settings.swift; fix it, or record --kept with the reason",
    ]);

    await fixed("s-1", commit, "--kept", "it stays inside the deprecated wrapper");
    expect(await check()).toEqual([]);
  });

  test("the old helper other screens use must stay, marked", async () => {
    const keepsOld = { file: "Device.swift", symbol: "isPad", usedBy: ["Home"] };
    writeIssues([issue("s-1", { keepsOld })]);
    commitFile("Settings.swift", "let s = 1\n");
    await fixed("s-1", commitFile("Device.swift", "func isPad() -> Bool { true }\n"));
    expect(await check()).toEqual([
      "s-1 keeps isPad for Home: it must still be in Device.swift, with a DUO-OLD comment",
    ]);

    await fixed(
      "s-1",
      commitFile("Device.swift", "// DUO-OLD: use isWide(in:)\nfunc isPad() -> Bool { true }\n"),
    );
    expect(await check()).toEqual([]);
  });

  test("a commit that is not in the repo fails", async () => {
    commitFile("Settings.swift", "let s = 1\n");
    await fixed("s-1", "abc1234");

    expect(await check()).toEqual([`commit abc1234 is not in ${appDir}`]);
  });

  test("a commit that adds a device check fails, one that removes it passes", async () => {
    const adds = commitFile("Settings.swift", "let isDuo = true\n");
    await fixed("s-1", adds);
    expect(await check()).toEqual([
      `commit ${adds} adds a device check: let isDuo = true. Branch on the size class or the space instead`,
    ]);

    await fixed("s-1", commitFile("Settings.swift", "let s = 1\n"));
    expect(await check()).toEqual([]);
  });
});

describe("report", () => {
  test("writes the report and prints the counts and the checks qa must drive", async () => {
    writeIssues([issue("s-1"), issue("s-2"), issue("s-3", { summary: "Cut off." })]);
    await run("record", "--id", "s-1", "--status", "fixed", "--commit", "abc1234");
    await run("record", "--id", "s-2", "--status", "skipped", "--reason", "not reachable");
    await run("record", "--id", "s-3", "--status", "blocked", "--reason", "needs a frame");
    const out = join(dir, "implementation.md");

    const { code, printed } = await run("report", "--out", out);

    expect(code).toBe(0);
    const reply = JSON.parse(printed);
    expect(reply).toMatchObject({ fixed: 1, skipped: 1, blocked: 1 });
    expect(reply.qaTask).toContain("s-1 · Settings · open flat, upright: the line is sharp");
    expect(reply.qaTask).not.toContain("s-2");
    expect(readFileSync(out, "utf8")).toContain("- **s-3**: needs a frame");
  });

  test("a ready run asks qa for a launch, not for every screen in every pose", async () => {
    writeIssues([issue("s-1", { screen: "app", category: "scene-lifecycle" })], "ready");
    await run("record", "--id", "s-1", "--status", "fixed", "--commit", "abc1234");

    const { qaTask } = JSON.parse(
      (await run("report", "--out", join(dir, "implementation.md"))).printed,
    );

    expect(qaTask).toContain("duo-launch");
    expect(qaTask).not.toContain("duo-poses");
  });

  test("refuses while an approved issue has no outcome", async () => {
    writeIssues([issue("s-1")]);

    const { code, printed } = await run("report", "--out", join(dir, "implementation.md"));

    expect(code).toBe(1);
    expect(printed).toContain("s-1 is approved and has no outcome");
  });
});
