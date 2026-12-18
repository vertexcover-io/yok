import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JsonObjectSchema } from "@yok/sdk";
import { withStorage } from "@yok/sdk/internal";
import * as z from "zod";
import {
  auditRunName,
  buildAuditWorkflow,
  loadAudit,
  readMeasuredRun,
  writeAuditWorkflow,
} from "./audits.ts";
import { orchestrate, savedRun, seedRuns, startedRun, tempDir } from "./test-orchestrate.ts";
import { writeStages } from "./workflow/test-stages.ts";

const YOK_ROOT = join(import.meta.dir, "..", "..", "..");

const TASK = `name: task
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: design, type: agent, stage: design, input: {} }
  - id: qa-loop
    type: loop
    dependsOn: [design]
    until: "{{ iteration.index >= 2 }}"
    maxIterations: 3
    input: {}
    nodes:
      - { id: qa, type: agent, stage: qa, input: {} }
`;

const write = (root: string, file: string, text: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};

type Dir = Readonly<{ repo: string; home: string; env: Record<string, string> }>;

const StepSchema = z.looseObject({ kind: z.string(), nodeRunId: z.string() });
const ReplySchema = z.looseObject({ kind: z.string(), steps: z.array(StepSchema).default([]) });

const next = (dir: Dir, name: string) =>
  ReplySchema.parse(
    JSON.parse(orchestrate(dir.repo, dir.home, ["next", "--run", name], dir.env).stdout),
  );

const finish = (dir: Dir, name: string, step: z.infer<typeof StepSchema>): void => {
  const args =
    step.kind === "exec"
      ? ["exec", step.nodeRunId, "--run", name]
      : ["done", step.nodeRunId, "--run", name, "--summary", "Did it.", "--output", "{}"];
  expect(orchestrate(dir.repo, dir.home, args, dir.env).stderr).toBe("");
};

// Hands out and finishes every step of the run NAME until it is finished.
const drive = (dir: Dir, name: string): void => {
  for (let guard = 0; guard < 40; guard++) {
    const reply = next(dir, name);
    if (reply.kind === "finished") return;
    if (reply.kind !== "steps") throw new Error(`run ${name} replied ${reply.kind}`);
    for (const step of reply.steps) finish(dir, name, step);
  }
  throw new Error(`run ${name} never finished`);
};

test("SC13, SC9702: one next hands out duration and qa-cycles together, the run records their rows and a failed metric's, and a second audit replaces them", async () => {
  const skills = tempDir();
  writeStages(skills, { design: {}, qa: {} });
  const env = { YOK_SKILLS_DIR: skills };
  const { repo, home } = await startedRun(TASK, undefined, { workflow: "task" }, { env });
  const dir = { repo, home, env };
  drive(dir, "feat-x");

  const project = tempDir();
  write(
    project,
    "metrics/metrics.yaml",
    `- name: broken
  scope: { type: workflow }
  description: Always throws
  category: quality
  kind: code
  limit: 1
  prefer: lower
  implementation: metrics/broken.ts
`,
  );
  write(
    project,
    "metrics/broken.ts",
    'export const measure = () => { throw new Error("kaboom"); };\n',
  );
  write(
    project,
    "audits/standard.yaml",
    "name: standard\ntype: per-run\nworkflows: [task]\nmetrics: [duration, qa-cycles, broken]\n",
  );
  const loaded = await loadAudit("audits/standard.yaml", project, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const built = buildAuditWorkflow(loaded.value, measured.value, {
    yokRoot: YOK_ROOT,
    runDir: tempDir(),
  });
  if (built === null) throw new Error("no metric fits");

  const audit = async (
    id: string,
    minute: number,
    beforeDrive: (name: string) => void = () => {},
  ): Promise<void> => {
    const name = auditRunName("standard", "feat-x", new Date(Date.UTC(2026, 11, 12, 10, minute)));
    const workflowPath = await writeAuditWorkflow(tempDir(), built.workflow);
    await seedRuns(home, [
      savedRun(repo, {
        id,
        workflow: "audit-standard",
        workflowPath,
        inputs: JsonObjectSchema.parse(built.input),
        source: "audit",
      }),
    ]);
    const init = orchestrate(repo, home, ["init", name, "--run-id", id], env);
    expect(init.stderr).toBe("");
    beforeDrive(name);
    drive(dir, name);
  };
  const read = (id: string) =>
    withStorage(home, async (storage) => {
      const run = await storage.audits.findByRun(id);
      return { run, metrics: run === undefined ? [] : await storage.audits.listMetrics(run.id) };
    });

  await audit("r-2", 1, (name) => {
    const start = next(dir, name);
    expect(start).toMatchObject({ kind: "steps", steps: [{ nodeId: "audit-start" }] });
    const [first] = start.steps;
    if (first === undefined) throw new Error("audit-start was not handed out");
    finish(dir, name, first);
    const metrics = next(dir, name);
    const byNode = Object.fromEntries(metrics.steps.map((step) => [step.nodeId, step]));
    expect(byNode.duration).toMatchObject({ kind: "exec", mode: "background" });
    expect(byNode["qa-cycles"]).toMatchObject({ kind: "exec", mode: "background" });
    for (const step of metrics.steps) finish(dir, name, step);
  });
  const first = await read("r-2");
  expect(first.run).toMatchObject({ audit: "standard", forRun: "r-1", status: "partial" });
  const rows = Object.fromEntries(first.metrics.map((row) => [`${row.metric}:${row.stage}`, row]));
  expect(rows["duration:design"]).toMatchObject({
    status: "passed",
    details: { design: [expect.any(Number)] },
  });
  expect(rows["duration:qa"]?.details).toEqual({
    "qa-loop.qa": [expect.any(Number), expect.any(Number)],
  });
  expect(rows["qa-cycles:qa"]).toMatchObject({ value: 2, status: "passed" });
  const broken = first.metrics.filter((row) => row.metric === "broken");
  expect(broken).toHaveLength(1);
  expect(broken[0]).toMatchObject({ status: "not_measured", value: null });
  expect(broken[0]?.reason).toStartWith("failed:");
  expect(broken[0]?.reason).toContain("kaboom");

  await audit("r-3", 2);
  expect((await read("r-2")).run).toBeUndefined();
  const second = await read("r-3");
  expect(second.run).toMatchObject({ forRun: "r-1" });
  expect(second.metrics.length).toBe(first.metrics.length);
}, 120_000);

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

// The measured run's repo: main from a bare origin, and branch feat adding the three lines of
// src/a.ts, two of which its fixture lcov says the tests run.
const appRepo = (): string => {
  const root = mkdtempSync(join(tmpdir(), "yok-audit-e2e-"));
  const clone = join(root, "clone");
  git(root, "init", "--bare", "-b", "main", join(root, "origin.git"));
  git(root, "clone", join(root, "origin.git"), clone);
  git(clone, "checkout", "-b", "main");
  write(
    clone,
    "orchestrate.config.yaml",
    `version: 2
workspace: { layout: mono, path: ".worktrees/{{ branch }}", baseBranch: main }
packages:
  app:
    path: .
    runner: bun
    commands:
      coverage: "cp fixture.lcov {COVERAGE_DIR}/lcov.info"
`,
  );
  write(clone, "fixture.lcov", "SF:src/a.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n");
  git(clone, "add", ".");
  git(clone, "commit", "-m", "main");
  git(clone, "push", "origin", "main");
  git(clone, "remote", "set-head", "origin", "main");
  const tree = join(root, "feat-tree");
  git(clone, "worktree", "add", "-b", "feat", tree);
  write(tree, "src/a.ts", "one\ntwo\nthree\n");
  git(tree, "add", ".");
  git(tree, "commit", "-m", "feat");
  return tree;
};

// Runs every exec step of the run NAME until it is finished, a failed one included, and returns
// the kind of every step handed out, so a test can tell no agent step came.
const driveExecs = (dir: Dir, name: string): readonly string[] => {
  const kinds: string[] = [];
  for (let guard = 0; guard < 20; guard++) {
    const reply = next(dir, name);
    if (reply.kind === "finished") return kinds;
    expect(reply.kind).toBe("steps");
    kinds.push(...reply.steps.map((step) => step.kind));
    for (const step of reply.steps.filter((each) => each.kind === "exec")) {
      orchestrate(dir.repo, dir.home, ["exec", step.nodeRunId, "--run", name], dir.env);
    }
  }
  throw new Error(`run ${name} never finished`);
};

const BROKEN = `- name: broken
  scope: { type: workflow }
  description: Always throws
  category: quality
  kind: code
  limit: 1
  prefer: lower
  implementation: metrics/broken.ts
`;

test.each<[string, string, readonly string[]]>([
  ["every metric passing", "standard", ["duration", "qa-cycles", "coverage"]],
  ["a metric throwing", "audits/failing.yaml", ["duration", "coverage", "broken"]],
])(
  "SC18, SC9713: with %s, the audit run checks out by exec alone, records the repo's coverage row, and leaves no checkout behind",
  async (_label, ref, metrics) => {
    const skills = tempDir();
    writeStages(skills, { "create-workspace": {} });
    const env = { YOK_SKILLS_DIR: skills };
    const source = `name: task
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: create-workspace, type: agent, stage: create-workspace, input: {} }
`;
    // in a mono project the project's config is the repo's own
    const config = {
      packages: {
        app: { path: ".", commands: { coverage: "cp fixture.lcov {COVERAGE_DIR}/lcov.info" } },
      },
    };
    const { repo, home } = await startedRun(source, config, { workflow: "task" }, { env });
    const dir = { repo, home, env };
    const tree = appRepo();
    const workspace = JSON.stringify({
      branch: "feat",
      repos: [{ name: "app", worktreeDir: tree }],
    });
    const [first] = next(dir, "feat-x").steps;
    if (first === undefined) throw new Error("create-workspace was not handed out");
    const done = orchestrate(
      repo,
      home,
      ["done", first.nodeRunId, "--run", "feat-x", "--summary", "Did it.", "--output", workspace],
      env,
    );
    expect(done.stderr).toBe("");
    expect(next(dir, "feat-x").kind).toBe("finished");

    write(repo, "metrics/metrics.yaml", BROKEN);
    write(
      repo,
      "metrics/broken.ts",
      'export const measure = () => { throw new Error("kaboom"); };\n',
    );
    write(
      repo,
      "audits/failing.yaml",
      `name: failing\ntype: per-run\nworkflows: [task]\nmetrics: [${metrics.join(", ")}]\n`,
    );
    const loaded = await loadAudit(ref, repo, YOK_ROOT);
    if (!loaded.ok) throw new Error(loaded.error);
    const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
    if (!measured.ok) throw new Error(measured.error);
    const name = `${loaded.value.name}-feat-x`;
    const runDir = join(repo, ".yok", name);
    const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
    if (built === null) throw new Error("no metric fits");
    const workflowPath = await writeAuditWorkflow(tempDir(), built.workflow);
    await seedRuns(home, [
      savedRun(repo, {
        id: "r-2",
        workflow: `audit-${loaded.value.name}`,
        workflowPath,
        inputs: JsonObjectSchema.parse(built.input),
        source: "audit",
      }),
    ]);
    expect(orchestrate(repo, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");

    expect(new Set(driveExecs(dir, name))).toEqual(new Set(["exec"]));
    const rows = await withStorage(home, async (storage) => {
      const run = await storage.audits.findByRun("r-2");
      return run === undefined ? [] : storage.audits.listMetrics(run.id);
    });
    expect(rows.find((row) => row.metric === "coverage")).toMatchObject({
      repo: "app",
      value: 66.7,
      status: "failed",
    });
    expect(rows.some((row) => row.metric === "audit-workspace")).toBe(false);
    expect(readdirSync(join(runDir, "checkout"))).toEqual([]);
    expect(git(tree, "worktree", "list")).not.toContain(join(runDir, "checkout"));
  },
  120_000,
);

// Repo NAME inside META, on main from its own bare origin with the fixture lcov, and branch feat
// in a worktree outside it adding the three lines of src/a.ts.
const metaRepo = (meta: string, name: string): string => {
  const root = mkdtempSync(join(tmpdir(), `yok-audit-${name}-`));
  const repo = join(meta, name);
  git(root, "init", "--bare", "-b", "main", join(root, "origin.git"));
  git(root, "clone", join(root, "origin.git"), repo);
  git(repo, "checkout", "-b", "main");
  write(repo, "fixture.lcov", "SF:src/a.ts\nDA:1,1\nDA:2,1\nDA:3,0\nend_of_record\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "main");
  git(repo, "push", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  const tree = join(root, "feat-tree");
  git(repo, "worktree", "add", "-b", "feat", tree);
  write(tree, "src/a.ts", "one\ntwo\nthree\n");
  git(tree, "add", ".");
  git(tree, "commit", "-m", "feat");
  return tree;
};

test("SC9718: a two-repo meta project gets a checkout and a coverage row per repo, and no checkout is left", async () => {
  const skills = tempDir();
  writeStages(skills, { "create-workspace": {} });
  const env = { YOK_SKILLS_DIR: skills };
  const coverage = { coverage: "cp fixture.lcov {COVERAGE_DIR}/lcov.info" };
  const config = {
    workspace: { layout: "multi", path: ".worktrees/{{ branch }}" },
    packages: {
      api: { path: "api", commands: coverage },
      web: { path: "web", commands: coverage },
    },
  };
  const source = `name: task
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: create-workspace, type: agent, stage: create-workspace, input: {} }
`;
  const { repo: meta, home } = await startedRun(source, config, { workflow: "task" }, { env });
  const dir = { repo: meta, home, env };
  const trees = { api: metaRepo(meta, "api"), web: metaRepo(meta, "web") };
  const workspace = JSON.stringify({
    branch: "feat",
    repos: Object.entries(trees).map(([name, worktreeDir]) => ({ name, worktreeDir })),
  });
  const [first] = next(dir, "feat-x").steps;
  if (first === undefined) throw new Error("create-workspace was not handed out");
  const done = orchestrate(
    meta,
    home,
    ["done", first.nodeRunId, "--run", "feat-x", "--summary", "Did it.", "--output", workspace],
    env,
  );
  expect(done.stderr).toBe("");
  expect(next(dir, "feat-x").kind).toBe("finished");

  const loaded = await loadAudit("standard", meta, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const name = "standard-feat-x";
  const runDir = join(meta, ".yok", name);
  const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
  if (built === null) throw new Error("no metric fits");
  await seedRuns(home, [
    savedRun(meta, {
      id: "r-2",
      workflow: "audit-standard",
      workflowPath: await writeAuditWorkflow(tempDir(), built.workflow),
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  expect(orchestrate(meta, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");

  expect(new Set(driveExecs(dir, name))).toEqual(new Set(["exec"]));

  const rows = await withStorage(home, async (storage) => {
    const run = await storage.audits.findByRun("r-2");
    return run === undefined ? [] : storage.audits.listMetrics(run.id);
  });
  expect(rows.filter((row) => row.metric === "coverage")).toEqual([
    expect.objectContaining({ repo: "api", value: 66.7 }),
    expect.objectContaining({ repo: "web", value: 66.7 }),
  ]);
  expect(readdirSync(join(runDir, "checkout"))).toEqual([]);
  for (const tree of Object.values(trees)) {
    expect(git(tree, "worktree", "list")).not.toContain(join(runDir, "checkout"));
  }
}, 120_000);
