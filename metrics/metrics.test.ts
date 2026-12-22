import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { MetricInput, Pass } from "@yok/sdk";
import { measure as coverage } from "./coverage.ts";
import { measure as duration } from "./duration.ts";
import { measure as qaCycles } from "./qa-cycles.ts";

const AT = "2026-11-19T10:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

const pass = (
  path: string,
  stage: string | undefined,
  minutes: number | null,
  status = "completed",
  nodeType: Pass["nodeType"] = stage === undefined ? "loop" : "agent",
): Pass => ({
  path,
  nodeType,
  ...(stage === undefined ? {} : { stage }),
  status,
  start: AT,
  end: minutes === null ? null : at(minutes),
});

const input = (passes: readonly Pass[]): MetricInput => ({
  run: {
    id: "r-m",
    name: "feat",
    workflow: "task",
    status: "completed",
    startedAt: AT,
    completedAt: at(60),
    nodes: {},
    passes: [...passes],
  },
  needs: {},
});

describe("duration", () => {
  test("SC10: one row per stage with each node's pass minutes, none for a loop or an unended pass", () => {
    const rows = duration(
      input([
        pass("design", "design", 10),
        pass("review-loop", undefined, 20),
        pass("review-loop.code-review", "code-review", 5),
        pass("review-loop.code-review", "code-review", 4),
        pass("review-loop.fix", "fix", 3),
        pass("qa-loop.fix", "fix", 2),
        pass("qa-loop.qa", "qa", null, "running"),
      ]),
    );
    expect(rows).toEqual([
      { stage: "design", value: 10, details: { design: [10] } },
      { stage: "code-review", value: 9, details: { "review-loop.code-review": [5, 4] } },
      { stage: "fix", value: 5, details: { "review-loop.fix": [3], "qa-loop.fix": [2] } },
    ]);
  });

  test("SC9801: rows each stage and each exec node by its own id, not a loop, context step, stageless agent or unended pass", () => {
    const rows = duration(
      input([
        pass("design", "design", 10),
        pass("build", undefined, 8, "completed", "exec"),
        pass("qa-loop", undefined, 20),
        pass("qa-loop.check", undefined, 1, "completed", "exec"),
        pass("qa-loop.check", undefined, 2, "completed", "exec"),
        pass("compact-after-planning", undefined, 1, "completed", "context"),
        pass("measure-lines", undefined, 4, "completed", "agent"),
        pass("lint", undefined, null, "running", "exec"),
      ]),
    );
    expect(rows).toEqual([
      { stage: "design", value: 10, details: { design: [10] } },
      { stage: "build", value: 8, details: { build: [8] } },
      { stage: "check", value: 3, details: { "qa-loop.check": [1, 2] } },
    ]);
  });
});

describe("duration rounding", () => {
  test("xhawk: ten 3-second passes of one stage add up to 0.5 minutes, rounded once at the end", () => {
    const short = (index: number): Pass => ({
      path: "qa-loop.qa",
      nodeType: "agent",
      stage: "qa",
      status: "completed",
      start: at(index),
      end: new Date(Date.parse(at(index)) + 3_000).toISOString(),
    });
    const rows = duration(input(Array.from({ length: 10 }, (_, index) => short(index))));
    expect(rows).toMatchObject([{ stage: "qa", value: 0.5 }]);
  });
});

describe("qa-cycles", () => {
  test("SC11: counts the qa passes that ended, not an interrupted, unended or other-stage pass", () => {
    const row = qaCycles(
      input([
        pass("qa-loop.qa", "qa", 5),
        pass("qa-loop.qa", "qa", 6),
        pass("qa-loop.qa", "qa", 1, "interrupted"),
        pass("qa-loop.qa", "qa", null, "running"),
        pass("design", "design", 3),
      ]),
    );
    expect(row).toEqual({ value: 2 });
  });
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const ran = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
};

// src/a.ts, lines 1-3, hit twice and missed once
const FIXTURE_LCOV = "SF:src/a.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n";

// A repo whose one package has COMMAND as its coverage command, and a change on top of its base
// commit that adds the lines of FILE.
const changedRepo = (command: string | null, file: string) => {
  const path = mkdtempSync(join(tmpdir(), "yok-coverage-metric-"));
  dirs.push(path);
  const commands =
    command === null ? "" : `    commands:\n      coverage: ${JSON.stringify(command)}\n`;
  git(path, "init", "-b", "main");
  writeFileSync(
    join(path, "orchestrate.config.yaml"),
    `version: 2\nworkspace:\n  layout: mono\n  path: .worktrees/{{ branch }}\n  baseBranch: main\npackages:\n  app:\n    path: .\n    runner: bun\n${commands}`,
  );
  writeFileSync(join(path, "fixture.lcov"), FIXTURE_LCOV);
  git(path, "add", ".");
  git(path, "commit", "-m", "base");
  const base = git(path, "rev-parse", "HEAD");
  mkdirSync(join(path, "src"));
  writeFileSync(join(path, file), "one\ntwo\nthree\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "change");
  return { name: "app", path, base };
};

type Repo = Readonly<{ name: string; path: string; base: string }>;

// The coverage rows of REPOS, with PROJECT (the repo itself by default) as the audit run's cwd.
const measureRepo = (repo: Repo, project = repo.path) =>
  coverage({ ...input([]), needs: { "audit-workspace": { repos: [repo] } } }, { cwd: project });

const COPY_FIXTURE = "cp fixture.lcov {COVERAGE_DIR}/lcov.info";

describe("coverage", () => {
  test("SC17, SC9717: a repo's changed lines are scored, 2 of 3 hit is 66.7, with the package's own percent", async () => {
    expect(await measureRepo(changedRepo(COPY_FIXTURE, "src/a.ts"))).toEqual([
      {
        repo: "app",
        value: 66.7,
        details: { changedLines: 3, packages: { app: { coverage: 66.7, changedLines: 3 } } },
      },
    ]);
  });

  test("SC17, SC9717: no package coverage command gives a null value with the reason", async () => {
    expect(await measureRepo(changedRepo(null, "src/a.ts"))).toEqual([
      { repo: "app", value: null, reason: "no coverage command" },
    ]);
  });

  test("SC17, SC9717, SC9805: a change to docs alone is skipped as no changed lines, not 0%", async () => {
    expect(await measureRepo(changedRepo(COPY_FIXTURE, "README.md"))).toMatchObject([
      { repo: "app", value: null, skip: true, reason: "no changed lines", details: {} },
    ]);
  });

  test("SC17, SC9717: a command that writes no report is not measured, naming the package", async () => {
    expect(await measureRepo(changedRepo("true", "src/a.ts"))).toEqual([
      {
        repo: "app",
        value: null,
        reason: "app wrote no lcov report",
        details: { packages: { app: { reason: "wrote no lcov report" } } },
      },
    ]);
  });

  test("SC17: one package of two writing no report is not measured, though the other scored", async () => {
    const repo = changedRepo(COPY_FIXTURE, "src/a.ts");
    writeFileSync(
      join(repo.path, "orchestrate.config.yaml"),
      `version: 2\nworkspace:\n  layout: mono\n  path: .worktrees/{{ branch }}\n  baseBranch: main\npackages:\n  app:\n    path: .\n    runner: bun\n    commands:\n      coverage: ${JSON.stringify(COPY_FIXTURE)}\n  api:\n    path: .\n    runner: bun\n    commands:\n      coverage: "exit 1"\n  docs:\n    path: .\n    runner: bun\n`,
    );
    expect(await measureRepo(repo)).toEqual([
      {
        repo: "app",
        value: null,
        reason: "api wrote no lcov report",
        details: {
          packages: {
            app: { coverage: 66.7, changedLines: 3 },
            api: { reason: "wrote no lcov report" },
            docs: { reason: "no coverage command" },
          },
        },
      },
    ]);
  });

  test("SC17, SC9717: a git diff that fails is not measured, not no changed lines", async () => {
    const repo = { ...changedRepo(COPY_FIXTURE, "src/a.ts"), base: "0".repeat(40) };
    expect(await measureRepo(repo)).toMatchObject([
      { repo: "app", value: null, reason: expect.stringContaining("git diff failed") },
    ]);
  });

  // A mono repo with packages a at pkgs/a and b at pkgs/b, whose change adds 3 lines to
  // pkgs/a/x.ts (2 hit) and 2 to pkgs/b/y.ts (2 hit), unless FILES says otherwise.
  const twoPackages = (
    commands: Readonly<{ a: string | null; b: string | null }>,
    files: readonly string[] = ["pkgs/a/x.ts", "pkgs/b/y.ts"],
  ): Repo => {
    const path = mkdtempSync(join(tmpdir(), "yok-coverage-packages-"));
    dirs.push(path);
    const pkg = (name: "a" | "b") => {
      const command = commands[name];
      const own =
        command === null ? "" : `\n    commands:\n      coverage: ${JSON.stringify(command)}`;
      return `  ${name}:\n    path: pkgs/${name}\n    runner: bun${own}\n`;
    };
    git(path, "init", "-b", "main");
    writeFileSync(
      join(path, "orchestrate.config.yaml"),
      `version: 2\nworkspace:\n  layout: mono\n  path: .worktrees/{{ branch }}\npackages:\n${pkg("a")}${pkg("b")}`,
    );
    writeFileSync(join(path, "a.lcov"), "SF:pkgs/a/x.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n");
    writeFileSync(join(path, "b.lcov"), "SF:pkgs/b/y.ts\nDA:1,1\nDA:2,1\nend_of_record\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "base");
    const base = git(path, "rev-parse", "HEAD");
    const lines: Readonly<Record<string, string>> = {
      "pkgs/a/x.ts": "one\ntwo\nthree\n",
      "pkgs/b/y.ts": "one\ntwo\n",
    };
    for (const file of files) {
      mkdirSync(join(path, dirname(file)), { recursive: true });
      writeFileSync(join(path, file), lines[file] ?? "");
    }
    git(path, "add", ".");
    git(path, "commit", "-m", "change");
    return { name: "app", path, base };
  };
  const copy = (name: string) => `cp ${name}.lcov {COVERAGE_DIR}/lcov.info`;

  test("SC9714: each package gets its own percent of its changed lines beside the repo's 80", async () => {
    const repo = twoPackages({ a: copy("a"), b: copy("b") });
    expect(await measureRepo(repo)).toEqual([
      {
        repo: "app",
        value: 80,
        details: {
          changedLines: 5,
          packages: {
            a: { coverage: 66.7, changedLines: 3 },
            b: { coverage: 100, changedLines: 2 },
          },
        },
      },
    ]);
  });

  test.each<[string, Readonly<{ a: string | null; b: string | null }>, readonly string[], object]>([
    [
      "xhawk: b has changed lines but no coverage command: the row is not measured, naming b",
      { a: copy("a"), b: null },
      ["pkgs/a/x.ts", "pkgs/b/y.ts"],
      {
        value: null,
        reason: "b has changed lines but no coverage command",
        details: { packages: { b: { reason: "no coverage command" } } },
      },
    ],
    [
      "b has no coverage command and no changed lines: the row is a's alone",
      { a: copy("a"), b: null },
      ["pkgs/a/x.ts"],
      { value: 66.7, details: { packages: { b: { reason: "no coverage command" } } } },
    ],
    [
      "b writes no report: the row is not measured",
      { a: copy("a"), b: "true" },
      ["pkgs/a/x.ts", "pkgs/b/y.ts"],
      {
        value: null,
        reason: "b wrote no lcov report",
        details: { packages: { b: { reason: "wrote no lcov report" } } },
      },
    ],
    [
      "the change touches only pkgs/a: b has no changed lines",
      { a: copy("a"), b: copy("b") },
      ["pkgs/a/x.ts"],
      { value: 66.7, details: { packages: { b: { reason: "no changed lines" } } } },
    ],
  ])("SC9715: %s", async (_label, commands, files, row) => {
    expect(await measureRepo(twoPackages(commands, files))).toMatchObject([row]);
  });

  test("a root package at . with no coverage command owns only the changed lines outside the other packages", async () => {
    const repo = twoPackages({ a: copy("a"), b: copy("b") });
    const config = join(repo.path, "orchestrate.config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8")}  root:\n    path: .\n    runner: bun\n`);
    expect(await measureRepo(repo)).toMatchObject([{ value: 80 }]);
    writeFileSync(join(repo.path, "tool.ts"), "one\n");
    git(repo.path, "add", ".");
    git(repo.path, "commit", "-m", "root change");
    expect(await measureRepo(repo)).toMatchObject([
      { value: null, reason: "root has changed lines but no coverage command" },
    ]);
  });

  test("xhawk: a coverage command run in its package's folder has its relative SF: paths read from that folder", async () => {
    const repo = twoPackages({ a: "cp a.lcov {COVERAGE_DIR}/lcov.info", b: null }, ["pkgs/a/x.ts"]);
    writeFileSync(
      join(repo.path, "pkgs", "a", "a.lcov"),
      "SF:x.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n",
    );
    const config = join(repo.path, "orchestrate.config.yaml");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace(
        'coverage: "cp a.lcov {COVERAGE_DIR}/lcov.info"',
        'coverage: { command: "cp a.lcov {COVERAGE_DIR}/lcov.info", cwd: pkgs/a }',
      ),
    );
    expect(await measureRepo(repo)).toMatchObject([{ repo: "app", value: 66.7 }]);
  });

  test("xhawk: the diff is read with paths unquoted and no color, whatever the repo's git settings", async () => {
    const repo = changedRepo("cp fixture.lcov {COVERAGE_DIR}/lcov.info", "src/é.ts");
    writeFileSync(
      join(repo.path, "fixture.lcov"),
      "SF:src/é.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n",
    );
    git(repo.path, "config", "core.quotePath", "true");
    git(repo.path, "config", "color.diff", "always");
    expect(await measureRepo(repo)).toMatchObject([{ repo: "app", value: 66.7 }]);
  });

  test("SC9716: a repo of a multi-repo project is scored with the meta repo's config, as its one package", async () => {
    const meta = mkdtempSync(join(tmpdir(), "yok-coverage-meta-"));
    dirs.push(meta);
    git(meta, "init", "-b", "main");
    writeFileSync(
      join(meta, "orchestrate.config.yaml"),
      `version: 2\nworkspace:\n  layout: multi\n  path: .worktrees/{{ branch }}\npackages:\n  api:\n    path: api\n    commands:\n      coverage: ${JSON.stringify(COPY_FIXTURE)}\n  web:\n    path: web\n    commands:\n      coverage: ${JSON.stringify(COPY_FIXTURE)}\n`,
    );
    const api = changedRepo(COPY_FIXTURE, "src/a.ts");
    rmSync(join(api.path, "orchestrate.config.yaml"));

    const rows = await measureRepo({ ...api, name: "api" }, meta);

    expect(rows).toEqual([
      {
        repo: "api",
        value: 66.7,
        details: { changedLines: 3, packages: { api: { coverage: 66.7, changedLines: 3 } } },
      },
    ]);
  });
});

const CLI = join(import.meta.dir, "..", "packages", "cli", "src", "index.ts");

// What the audit run's agent does with a yok metric: runs its file as it is through
// yok orchestrate script, which loads @yok/sdk for it where no node_modules sit beside the file,
// with STDIN on stdin, from the folder CWD.
const spawnScript = (file: string, stdin: string, cwd: string) => {
  const { YOK_RUN_ID: _runId, ...env } = process.env;
  return spawnSync(
    "bun",
    ["--no-env-file", CLI, "orchestrate", "script", resolve(import.meta.dir, file)],
    {
      cwd,
      input: stdin,
      encoding: "utf8",
      env: { ...env, YOK_HOME: mkdtempSync(join(tmpdir(), "yok-metric-home-")) },
    },
  );
};

// Runs FILE as above with { run, needs } on stdin and reads the rows it prints.
const runScript = (file: string, stdin: unknown, cwd: string) => {
  const ran = spawnScript(file, JSON.stringify(stdin), cwd);
  if (ran.status !== 0) throw new Error(`${file}: ${ran.stderr}`);
  return JSON.parse(ran.stdout);
};

describe("yok's metrics run as scripts through yok orchestrate script", () => {
  test("duration and qa-cycles read { run, needs } on stdin and print their rows as JSON", () => {
    const stdin = input([pass("qa-loop.qa", "qa", 5), pass("qa-loop.qa", "qa", 6)]);
    expect(runScript("duration.ts", stdin, import.meta.dir)).toEqual([
      { stage: "qa", value: 11, details: { "qa-loop.qa": [5, 6] } },
    ]);
    expect(runScript("qa-cycles.ts", stdin, import.meta.dir)).toEqual({ value: 2 });
  });

  test("coverage reads the project's config from the folder it runs in", () => {
    const repo = changedRepo(COPY_FIXTURE, "src/a.ts");
    const stdin = { ...input([]), needs: { "audit-workspace": { repos: [repo] } } };
    expect(runScript("coverage.ts", stdin, repo.path)).toMatchObject([
      { repo: "app", value: 66.7 },
    ]);
  });

  test("duration and qa-cycles copied to a folder with no node_modules still load @yok/sdk and print their rows", () => {
    const bare = mkdtempSync(join(tmpdir(), "yok-bare-metrics-"));
    for (const file of ["duration.ts", "qa-cycles.ts", "print-rows.ts", "schemas.ts"]) {
      copyFileSync(join(import.meta.dir, file), join(bare, file));
    }
    // an installed yok's metrics sit in the plugin cache, with no node_modules up the tree
    for (let dir = bare; dir !== dirname(dir); dir = dirname(dir)) {
      expect(existsSync(join(dir, "node_modules"))).toBe(false);
    }
    const stdin = input([pass("qa-loop.qa", "qa", 5), pass("qa-loop.qa", "qa", 6)]);
    expect(runScript(join(bare, "duration.ts"), stdin, bare)).toEqual([
      { stage: "qa", value: 11, details: { "qa-loop.qa": [5, 6] } },
    ]);
    expect(runScript(join(bare, "qa-cycles.ts"), stdin, bare)).toEqual({ value: 2 });
    rmSync(bare, { recursive: true, force: true });
  });

  test("a script handed input that is not { run, needs } fails, saying why", () => {
    const ran = spawnScript("qa-cycles.ts", "{}", import.meta.dir);
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("run");
  });
});
