import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { DoctorReport } from "@yok/core";
import { ConfigSchema, createGit, loadConfigFile } from "@yok/sdk";
import {
  blockingRows,
  configAction,
  confirmReplace,
  ignoreRunFolders,
  pickBaseBranch,
  starterConfig,
  symlinkedFiles,
} from "./init.ts";

describe("configAction", () => {
  const failed = (code: "CONFIG_MISSING" | "CONFIG_INVALID" | "CONFIG_AMBIGUOUS") =>
    ({ ok: false, error: { code, message: code } }) as const;

  test("SC1: a loaded config is kept and a missing one written as orchestrate.config.yaml", () => {
    const config = ConfigSchema.parse({ version: 2 });

    expect(configAction({ ok: true, value: { config, path: "x" } }, ["x"])).toEqual({
      action: "keep",
    });
    expect(configAction(failed("CONFIG_MISSING"), [])).toEqual({
      action: "write",
      file: "orchestrate.config.yaml",
    });
  });

  test("a lone config that does not load is asked about by its own name; beside another, or ambiguous, init stops", () => {
    expect(configAction(failed("CONFIG_INVALID"), ["orchestrate.config.json"])).toEqual({
      action: "ask",
      file: "orchestrate.config.json",
      problem: "CONFIG_INVALID",
    });
    const both = ["orchestrate.config.yaml", "orchestrate.config.yml"];
    expect(configAction(failed("CONFIG_INVALID"), both)).toEqual({
      action: "stop",
      problem: "CONFIG_INVALID",
    });
    expect(configAction(failed("CONFIG_AMBIGUOUS"), both)).toEqual({
      action: "stop",
      problem: "CONFIG_AMBIGUOUS",
    });
  });
});

describe("starterConfig", () => {
  test("SC2: loads as version 2 with a mono workspace, naming baseBranch only when git gives one", () => {
    const withBranch = ConfigSchema.parse(Bun.YAML.parse(starterConfig("main")));
    const without = ConfigSchema.parse(Bun.YAML.parse(starterConfig(null)));

    expect(withBranch.version).toBe(2);
    expect(withBranch.workspace).toEqual({ layout: "mono", baseBranch: "main" });
    expect(without.version).toBe(2);
    expect(without.workspace).toEqual({ layout: "mono" });
    expect("baseBranch" in without.workspace).toBe(false);
  });

  test.each(["orchestrate.config.yaml", "orchestrate.config.yml", "orchestrate.config.json"])(
    "written as %s, the starter config is what the folder loads",
    async (file) => {
      const dir = mkdtempSync(join(tmpdir(), "yok-init-starter-"));
      writeFileSync(join(dir, file), starterConfig("main", file));

      const loaded = await loadConfigFile(dir);
      rmSync(dir, { recursive: true, force: true });

      expect(loaded.ok && loaded.value.config.workspace).toEqual({
        layout: "mono",
        baseBranch: "main",
      });
    },
  );

  test.each(["2.0", "123", "true", "null"])(
    "a branch named %s is saved as that string, not a number, boolean or null",
    (branch) => {
      const config = ConfigSchema.parse(Bun.YAML.parse(starterConfig(branch)));

      expect(config.workspace.baseBranch).toBe(branch);
    },
  );

  test("for orchestrate.config.json the starter config is JSON", () => {
    expect(JSON.parse(starterConfig("main", "orchestrate.config.json"))).toEqual({
      version: 2,
      workspace: { layout: "mono", baseBranch: "main" },
    });
  });
});

describe("blockingRows", () => {
  test("SC3: of orchestrate-config fail, yok-gitignored fail, ffmpeg fail and agent-device warn, only ffmpeg stops init", () => {
    const row = (name: string, status: "fail" | "warn") => ({
      name,
      status,
      optional: status === "warn",
      detail: `${name} detail`,
      fix: [],
    });
    const report: DoctorReport = {
      results: [
        row("orchestrate-config", "fail"),
        row("yok-gitignored", "fail"),
        row("ffmpeg", "fail"),
        row("agent-device", "warn"),
      ],
      failed: ["orchestrate-config", "yok-gitignored", "ffmpeg", "agent-device"],
      warned: ["agent-device"],
    };

    expect(blockingRows(report).map((blocker) => blocker.name)).toEqual(["ffmpeg"]);
  });
});

describe("pickBaseBranch", () => {
  // A repo with one commit on the branch named, removed after the test.
  const repoOn = (branch: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-branch-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q", "-b", branch);
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c");
    return dir;
  };

  test("a repo with no remote, on feature/x, gets the branch it is on", async () => {
    const dir = repoOn("feature/x");

    const branch = await pickBaseBranch(createGit(), dir);
    rmSync(dir, { recursive: true, force: true });

    expect(branch).toBe("feature/x");
  });

  test("a repo whose origin has no known default branch, on feature/x, gets none rather than its own branch", async () => {
    const dir = repoOn("feature/x");
    execFileSync("git", ["remote", "add", "origin", join(dir, "nowhere")], { cwd: dir });

    const branch = await pickBaseBranch(createGit(), dir);
    rmSync(dir, { recursive: true, force: true });

    expect(branch).toBeNull();
  });

  test("a repo whose origin defaults to trunk, on feature/x, gets trunk", async () => {
    const dir = repoOn("feature/x");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("remote", "add", "origin", join(dir, "nowhere"));
    git("update-ref", "refs/remotes/origin/trunk", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");

    const branch = await pickBaseBranch(createGit(), dir);
    rmSync(dir, { recursive: true, force: true });

    expect(branch).toBe("trunk");
  });

  test("a new repo with no commit gets none, so the starter config names no baseBranch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-branch-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });

    const branch = await pickBaseBranch(createGit(), dir);
    rmSync(dir, { recursive: true, force: true });

    expect(branch).toBeNull();
    expect(ConfigSchema.parse(Bun.YAML.parse(starterConfig(branch))).workspace).toEqual({
      layout: "mono",
    });
  });

  test("a repo with no remote and a detached HEAD gets none, not the word HEAD", async () => {
    const dir = repoOn("main");
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: dir });

    const branch = await pickBaseBranch(createGit(), dir);
    rmSync(dir, { recursive: true, force: true });

    expect(branch).toBeNull();
  });
});

describe("ignoreRunFolders", () => {
  test("with .yok/ ignored only by .git/info/exclude, it is still added to .gitignore, which a clone gets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-ignore-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".git", "info", "exclude"), ".yok/\n");

    await ignoreRunFolders(dir);
    const text = readFileSync(join(dir, ".gitignore"), "utf8");
    rmSync(dir, { recursive: true, force: true });

    expect(text).toBe(".yok/\n.worktrees/\n");
  });

  test("adds only the folders .gitignore does not ignore yet, the worktree folder included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-ignore-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n.yok/\n");

    await ignoreRunFolders(dir);
    await ignoreRunFolders(dir);
    const text = readFileSync(join(dir, ".gitignore"), "utf8");
    rmSync(dir, { recursive: true, force: true });

    expect(text).toBe("node_modules\n.yok/\n.worktrees/\n");
  });

  test("a .gitignore it cannot read stops it, so .yok/ is never glued onto an unseen last line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-ignore-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".gitignore"), "node_modules");
    chmodSync(join(dir, ".gitignore"), 0o200);

    const appended = await ignoreRunFolders(dir).then(
      () => "appended",
      () => "stopped",
    );
    chmodSync(join(dir, ".gitignore"), 0o600);
    const text = readFileSync(join(dir, ".gitignore"), "utf8");
    rmSync(dir, { recursive: true, force: true });

    expect(appended).toBe("stopped");
    expect(text).toBe("node_modules");
  });
});

describe("symlinkedFiles", () => {
  test("names a config file and a .gitignore that are symbolic links, a dangling one included", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yok-init-links-"));
    writeFileSync(join(dir, "elsewhere"), "");
    symlinkSync(join(dir, "elsewhere"), join(dir, ".gitignore"));
    symlinkSync(join(dir, "missing"), join(dir, "orchestrate.config.yaml"));
    writeFileSync(join(dir, "orchestrate.config.json"), "{}");

    const linked = await symlinkedFiles(dir);
    rmSync(dir, { recursive: true, force: true });

    expect(linked).toEqual(["orchestrate.config.yaml", ".gitignore"]);
  });
});

describe("confirmReplace", () => {
  const terminal = (typed: string): Readable & { isTTY: boolean } =>
    Object.assign(Readable.from([typed]), { isTTY: true });

  test.each([
    ["y", true],
    ["Yes", true],
    [" y ", true],
    ["", false],
    ["n", false],
    ["yeah", false],
  ])("typing %p at the terminal answers %p", async (typed, replace) => {
    expect(await confirmReplace("orchestrate.config.yaml", "bad", terminal(`${typed}\n`))).toBe(
      replace,
    );
  });

  test("with no terminal it answers no without reading a line", async () => {
    const piped = Object.assign(Readable.from(["y\n"]), { isTTY: false });

    expect(await confirmReplace("orchestrate.config.yaml", "bad", piped)).toBe(false);
  });
});
