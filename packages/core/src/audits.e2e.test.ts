import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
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

// The wrapper ROOT's audit REF calls for its metric NAME, by its path from ROOT.
const wrapperOf = async (root: string, ref: string, name: string): Promise<string> => {
  const loaded = await loadAudit(ref, root, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const path = loaded.value.wrappers.get(name)?.path;
  if (path === undefined) throw new Error(`${name} has no wrapper`);
  return relative(root, path);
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
  const kaboom = 'export const measure = () => { throw new Error("kaboom"); };\n';
  write(project, "metrics/broken.ts", kaboom);
  write(
    project,
    "audits/standard.yaml",
    "name: standard\ntype: per-run\nworkflows: [task]\nmetrics: [duration, qa-cycles, broken]\n",
  );
  write(project, await wrapperOf(project, "audits/standard.yaml", "broken"), kaboom);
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
    const kaboom = 'export const measure = () => { throw new Error("kaboom"); };\n';
    write(repo, "metrics/broken.ts", kaboom);
    write(
      repo,
      "audits/failing.yaml",
      `name: failing\ntype: per-run\nworkflows: [task]\nmetrics: [${metrics.join(", ")}]\n`,
    );
    if (metrics.includes("broken")) {
      write(repo, await wrapperOf(repo, "audits/failing.yaml", "broken"), kaboom);
    }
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

const LEAD_TIME = `- name: lead-time
  scope: { type: workflow }
  description: Hours from start to end
  category: time
  kind: code
  limit: 24
  prefer: lower
  implementation: metrics/lead-time.ts
`;

// The wrapper an agent would write for lead-time: it calls leadHours and returns yok's rows.
const LEAD_WRAPPER = `import { leadHours } from "../../metrics/lead-time.ts";
export const measure = (input: { run: unknown }) => [{ value: leadHours(input.run) }];
`;

const CYCLE_TIME = `- name: cycle-time
  scope: { type: workflow }
  description: Hours from first commit to end
  category: time
  kind: code
  limit: 24
  prefer: lower
  implementation: metrics/cycle-time.ts
`;

// A finished task run r-1 named feat-x in a project whose own metric lead-time exports
// leadHours, not measure, and an audit run r-2 of duration and lead-time initialized on it;
// with cycleTime, a second project metric cycle-time with no wrapper is audited too.
const leadTimeAudit = async (wrapper: string | null, cycleTime = false) => {
  const skills = tempDir();
  writeStages(skills, { design: {}, qa: {} });
  const env = { YOK_SKILLS_DIR: skills };
  const { repo, home } = await startedRun(TASK, undefined, { workflow: "task" }, { env });
  const dir = { repo, home, env };
  drive(dir, "feat-x");
  write(repo, "metrics/metrics.yaml", cycleTime ? LEAD_TIME + CYCLE_TIME : LEAD_TIME);
  write(repo, "metrics/lead-time.ts", "export const leadHours = (_run: unknown) => 3;\n");
  write(repo, "metrics/cycle-time.ts", "export const cycleHours = (_run: unknown) => 2;\n");
  const metrics = cycleTime ? "duration, lead-time, cycle-time" : "duration, lead-time";
  write(
    repo,
    "audits/lead.yaml",
    `name: lead\ntype: per-run\nworkflows: [task]\nmetrics: [${metrics}]\n`,
  );
  const wrapperPath = await wrapperOf(repo, "audits/lead.yaml", "lead-time");
  if (wrapper !== null) write(repo, wrapperPath, wrapper);
  const loaded = await loadAudit("audits/lead.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const name = "lead-feat-x";
  const runDir = join(repo, ".yok", name);
  const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
  if (built === null) throw new Error("no metric fits");
  const workflowPath = await writeAuditWorkflow(tempDir(), built.workflow);
  await seedRuns(home, [
    savedRun(repo, {
      id: "r-2",
      workflow: "audit-lead",
      workflowPath,
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  expect(orchestrate(repo, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");
  const rows = () =>
    withStorage(home, async (storage) => {
      const run = await storage.audits.findByRun("r-2");
      return run === undefined ? [] : storage.audits.listMetrics(run.id);
    });
  const state = () => withStorage(home, (storage) => storage.runs.readState("r-2"));
  return { dir, name, repo, wrapperPath, rows, state };
};

test("SC9730: an audit run calls lead-time's existing wrapper with no agent step, and stores the hours leadHours returned", async () => {
  const { dir, name, rows } = await leadTimeAudit(LEAD_WRAPPER);

  expect(new Set(driveExecs(dir, name))).toEqual(new Set(["exec"]));

  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({
    value: 3,
    status: "passed",
  });
  expect(stored.find((row) => row.metric === "duration")?.value).toEqual(expect.any(Number));
}, 120_000);

test("SC9730: a wrapper returning { hours: 3 } fails lead-time on its output, stores no lead-time value, and duration's row is still stored", async () => {
  const { dir, name, rows, state } = await leadTimeAudit(
    "export const measure = () => ({ hours: 3 });\n",
  );

  driveExecs(dir, name);

  expect((await state())?.nodeRuns["lead-time"]?.status).toBe("failed");
  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")?.value ?? null).toBeNull();
  expect(stored.find((row) => row.metric === "duration")?.value).toEqual(expect.any(Number));
}, 120_000);

const WrapInputSchema = z.object({
  input: z.object({
    metrics: z.array(z.object({ name: z.string(), draft: z.string(), artifact: z.string() })),
  }),
});

test("SC9809: wrap-metrics comes out beside duration and writes only lead-time's draft: lead-time is measured through its installed wrapper, cycle-time fails alone, and done lists the wrapper", async () => {
  const { dir, name, repo, wrapperPath, rows, state } = await leadTimeAudit(null, true);
  const [start] = next(dir, name).steps;
  if (start === undefined) throw new Error("audit-start was not handed out");
  finish(dir, name, start);

  const handed = next(dir, name).steps;
  const byNode = Object.fromEntries(handed.map((step) => [step.nodeId, step]));
  expect(Object.keys(byNode).toSorted()).toEqual(["duration", "wrap-metrics"]);
  expect(byNode["wrap-metrics"]?.kind).toBe("agent");
  const duration = byNode.duration;
  if (duration !== undefined) finish(dir, name, duration);
  const waiting = next(dir, name).steps.map((step) => step.nodeId);
  expect(waiting).not.toContain("lead-time");
  expect(waiting).not.toContain("cycle-time");

  // what the agent does when it manages only lead-time: write its draft, copy it to its
  // artifact, and finish with that artifact
  const wrap = byNode["wrap-metrics"];
  if (wrap === undefined) throw new Error("wrap-metrics was not handed out");
  const { metrics } = WrapInputSchema.parse(wrap).input;
  expect(metrics.map((metric) => metric.name)).toEqual(["lead-time", "cycle-time"]);
  const lead = metrics.find((metric) => metric.name === "lead-time");
  if (lead === undefined) throw new Error("wrap-metrics has no lead-time");
  expect(lead.draft).toBe(join(repo, wrapperPath.replace(/\.ts$/, `.${name}.ts`)));
  write(repo, relative(repo, lead.draft), LEAD_WRAPPER);
  mkdirSync(dirname(lead.artifact), { recursive: true });
  copyFileSync(lead.draft, lead.artifact);
  const artifact = relative(join(repo, ".yok", name), lead.artifact);
  const ref = JSON.stringify({ type: "metric-wrapper", name: "lead-time", path: artifact });
  const done = orchestrate(
    repo,
    dir.home,
    [
      "done",
      wrap.nodeRunId,
      "--run",
      name,
      "--summary",
      "Wrote one.",
      "--artifact",
      ref,
      "--output",
      "{}",
    ],
    dir.env,
  );
  expect(done.stderr).toBe("");
  driveExecs(dir, name);

  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({ value: 3 });
  expect(readdirSync(join(repo, ".yok", "wrappers"))).toEqual([basename(wrapperPath)]);
  expect(stored.find((row) => row.metric === "cycle-time")).toMatchObject({
    value: null,
    status: "not_measured",
    reason: expect.stringMatching(
      /^its wrapper \S+cycle-time-\w+\.ts was not written: wrap-metrics wrote no draft for it$/,
    ),
  });
  expect(stored.find((row) => row.metric === "duration")?.value).toEqual(expect.any(Number));
  expect((await state())?.nodeRuns["wrap-metrics"]?.artifacts).toEqual([
    { type: "metric-wrapper", name: "lead-time", path: artifact },
  ]);
}, 120_000);

test("SC9810: wrap-metrics failing still runs install-wrappers, and lead-time alone is not measured with why", async () => {
  const { dir, name, repo, rows, state } = await leadTimeAudit(null);
  const [start] = next(dir, name).steps;
  if (start === undefined) throw new Error("audit-start was not handed out");
  finish(dir, name, start);
  const handed = next(dir, name).steps;
  const wrap = handed.find((step) => step.nodeId === "wrap-metrics");
  if (wrap === undefined) throw new Error("wrap-metrics was not handed out");
  for (const step of handed.filter((each) => each.kind === "exec")) finish(dir, name, step);

  const failed = orchestrate(
    repo,
    dir.home,
    ["done", wrap.nodeRunId, "--run", name, "--error", "the agent timed out"],
    dir.env,
  );
  expect(failed.stderr).toBe("");
  driveExecs(dir, name);

  const nodeRuns = (await state())?.nodeRuns;
  expect(nodeRuns?.["wrap-metrics"]?.status).toBe("failed");
  expect(nodeRuns?.["install-wrappers"]?.status).toBe("completed");
  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({
    value: null,
    status: "not_measured",
    reason: expect.stringMatching(
      /^its wrapper \S+lead-time-\w+\.ts was not written: wrap-metrics failed: the agent timed out$/,
    ),
  });
  expect(stored.find((row) => row.metric === "duration")?.value).toEqual(expect.any(Number));
}, 120_000);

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
