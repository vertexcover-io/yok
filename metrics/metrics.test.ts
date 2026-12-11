import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
): Pass => ({
  path,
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

const measureRepo = (repo: ReturnType<typeof changedRepo>) =>
  coverage({ ...input([]), needs: { "audit-workspace": { repos: [repo] } } });

const COPY_FIXTURE = "cp fixture.lcov {COVERAGE_DIR}/lcov.info";

describe("coverage", () => {
  test("SC17: a repo's changed lines are scored, 2 of 3 hit is 66.7, with the package measured", async () => {
    expect(await measureRepo(changedRepo(COPY_FIXTURE, "src/a.ts"))).toEqual([
      { repo: "app", value: 66.7, details: { changedLines: 3, packages: { app: "measured" } } },
    ]);
  });

  test("SC17: no package coverage command gives a null value with the reason", async () => {
    expect(await measureRepo(changedRepo(null, "src/a.ts"))).toEqual([
      { repo: "app", value: null, reason: "no coverage command" },
    ]);
  });

  test("SC17: a change to docs alone gives no changed lines, not 0%", async () => {
    expect(await measureRepo(changedRepo(COPY_FIXTURE, "README.md"))).toMatchObject([
      { repo: "app", value: null, reason: "no changed lines" },
    ]);
  });

  test("SC17: a command that writes no report is not measured, naming the package", async () => {
    expect(await measureRepo(changedRepo("true", "src/a.ts"))).toEqual([
      {
        repo: "app",
        value: null,
        reason: "app wrote no lcov report",
        details: { packages: { app: "wrote no lcov report" } },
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
          packages: { app: "measured", api: "wrote no lcov report", docs: "no coverage command" },
        },
      },
    ]);
  });

  test("SC17: a git diff that fails is not measured, not no changed lines", async () => {
    const repo = { ...changedRepo(COPY_FIXTURE, "src/a.ts"), base: "0".repeat(40) };
    expect(await measureRepo(repo)).toMatchObject([
      { repo: "app", value: null, reason: expect.stringContaining("git diff failed") },
    ]);
  });
});
