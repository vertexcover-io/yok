import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

// A test skills folder with the given fake stages and yok's real measure-metric stage, linked so
// its schema module still resolves @yok/sdk from the repo.
const testSkills = (stages: Parameters<typeof writeStages>[1]): string => {
  const skills = tempDir();
  writeStages(skills, stages);
  symlinkSync(join(YOK_ROOT, "skills", "measure-metric"), join(skills, "measure-metric"));
  return skills;
};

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

const StepSchema = z.looseObject({
  kind: z.string(),
  nodeRunId: z.string(),
  nodeId: z.string().optional(),
  input: z.unknown().optional(),
});
type Step = z.infer<typeof StepSchema>;
const ReplySchema = z.looseObject({ kind: z.string(), steps: z.array(StepSchema).default([]) });

const next = (dir: Dir, name: string) =>
  ReplySchema.parse(
    JSON.parse(orchestrate(dir.repo, dir.home, ["next", "--run", name], dir.env).stdout),
  );

const finish = (dir: Dir, name: string, step: Step): void => {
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

const MetricStepInputSchema = z.looseObject({
  implementation: z.string(),
  runFile: z.string(),
  needs: z.unknown(),
});

// What a metric node's agent answers: rows as its output, or the error it finishes with.
type Answer = Readonly<{ output: unknown } | { error: string }>;

// What the metric node's agent does, as its prompt says: runs the implementation as it is from
// the project root and returns what it printed as rows. yok's TypeScript metrics export main, so
// they run through yok orchestrate script, read { run, needs } on stdin and print their rows;
// these tests' project metrics are shell or plain bun scripts that print one number.
const runMetric = (dir: Dir, step: Step): Answer => {
  const { implementation, runFile, needs } = MetricStepInputSchema.parse(step.input);
  const stdin = JSON.stringify({ run: JSON.parse(readFileSync(runFile, "utf8")), needs });
  const exportsMain = /export (const|async function|function) main\b/.test(
    readFileSync(implementation, "utf8"),
  );
  if (!exportsMain) {
    const runner = implementation.endsWith(".sh") ? "sh" : "bun";
    const ran = spawnSync(runner, [implementation], {
      cwd: dir.repo,
      input: stdin,
      encoding: "utf8",
    });
    if (ran.status !== 0) return { error: ran.stderr.trim() || `exited ${ran.status}` };
    return { output: { value: Number(ran.stdout.trim()) } };
  }
  const ran = orchestrate(dir.repo, dir.home, ["script", implementation], dir.env, stdin);
  if (ran.code !== 0) return { error: ran.stderr.trim() || `exited ${ran.code}` };
  return { output: JSON.parse(ran.stdout) };
};

// Finishes the agent step with ANSWER, sent again as an agent would until done takes it or
// fails the node, and returns each done's exit code.
const answerStep = (dir: Dir, name: string, step: Step, answer: Answer): readonly number[] => {
  const base = ["done", step.nodeRunId, "--run", name];
  if ("error" in answer) {
    const failed = orchestrate(dir.repo, dir.home, [...base, "--error", answer.error], dir.env);
    return [failed.code ?? -1];
  }
  const output = JSON.stringify(answer.output);
  const codes: number[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const done = orchestrate(
      dir.repo,
      dir.home,
      [...base, "--summary", "Measured it.", "--output", output],
      dir.env,
    );
    codes.push(done.code ?? -1);
    if (done.code === 0 || !/"retryable":\s*true/.test(done.stderr)) return codes;
  }
  return codes;
};

// Runs every step of the audit run NAME until it is finished, as the session would: exec steps
// by exec, each metric's measure-metric step answered by ANSWER (by default, running its implementation).
// Returns every step handed out.
const driveAudit = (
  dir: Dir,
  name: string,
  answer: (step: Step) => Answer = (step) => runMetric(dir, step),
): readonly Step[] => {
  const handed: Step[] = [];
  for (let guard = 0; guard < 30; guard++) {
    const reply = next(dir, name);
    if (reply.kind === "finished") return handed;
    expect(reply.kind).toBe("steps");
    handed.push(...reply.steps);
    for (const step of reply.steps) {
      if (step.kind === "exec") {
        orchestrate(dir.repo, dir.home, ["exec", step.nodeRunId, "--run", name], dir.env);
      } else {
        answerStep(dir, name, step, answer(step));
      }
    }
  }
  throw new Error(`run ${name} never finished`);
};

// A project metric NAME of the workflow whose implementation is metrics/NAME.sh.
const shellMetric = (name: string, limit = 24, file = `${name}.sh`): string => `- name: ${name}
  scope: { type: workflow }
  description: ${name} of the run
  category: time
  limit: ${limit}
  prefer: lower
  implementation: metrics/${file}
`;

test("SC13, SC9702: one next hands out duration and qa-cycles together as measure-metric steps, the agent runs each implementation, the run records their rows and a failing script's, and a second audit replaces them", async () => {
  const skills = testSkills({ design: {}, qa: {} });
  const env = { YOK_SKILLS_DIR: skills };
  const { repo, home } = await startedRun(TASK, undefined, { workflow: "task" }, { env });
  const dir = { repo, home, env };
  drive(dir, "feat-x");

  write(repo, "metrics/metrics.yaml", shellMetric("broken", 1));
  write(repo, "metrics/broken.sh", "echo kaboom >&2\nexit 1\n");
  write(
    repo,
    "audits/standard.yaml",
    "name: standard\ntype: per-run\nworkflows: [task]\nmetrics: [duration, qa-cycles, broken]\n",
  );
  const loaded = await loadAudit("audits/standard.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const runDir = tempDir();
  const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
  if (built === null) throw new Error("no metric fits");

  const audit = async (
    id: string,
    minute: number,
    beforeDrive: (name: string) => void = () => {},
  ): Promise<void> => {
    const name = auditRunName("standard", "feat-x", new Date(Date.UTC(2026, 11, 12, 10, minute)));
    const workflowPath = await writeAuditWorkflow(runDir, built.workflow, measured.value);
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
    driveAudit(dir, name);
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
    expect(Object.keys(byNode).toSorted()).toEqual(["broken", "duration", "qa-cycles"]);
    for (const id of ["duration", "qa-cycles", "broken"]) {
      expect(byNode[id]).toMatchObject({
        kind: "stage",
        stage: "measure-metric",
        mode: "subagent",
      });
    }
    expect(byNode.duration?.input).toMatchObject({
      name: "duration",
      implementation: join(YOK_ROOT, "metrics", "duration.ts"),
      runFile: join(runDir, "measured-run.json"),
      needs: {},
    });
    for (const step of metrics.steps) answerStep(dir, name, step, runMetric(dir, step));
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

test.each<[string, string, readonly string[]]>([
  ["every metric passing", "standard", ["duration", "qa-cycles", "coverage"]],
  ["a metric failing", "audits/failing.yaml", ["duration", "coverage", "broken"]],
])(
  "SC18, SC9713: with %s, the audit run checks out by exec, runs each metric as a measure-metric step, records the repo's coverage row, and leaves no checkout behind",
  async (_label, ref, metrics) => {
    const skills = testSkills({ "create-workspace": {} });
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

    write(repo, "metrics/metrics.yaml", shellMetric("broken", 1));
    write(repo, "metrics/broken.sh", "echo kaboom >&2\nexit 1\n");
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
    const workflowPath = await writeAuditWorkflow(runDir, built.workflow, measured.value);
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

    const handed = driveAudit(dir, name);
    const kinds = Object.fromEntries(handed.map((step) => [step.nodeId, step.kind]));
    expect(kinds).toMatchObject({ "audit-workspace": "exec", "audit-cleanup": "exec" });
    // qa-cycles has no qa stage to measure in this run, so it is skipped, not handed out
    for (const metric of ["duration", "coverage"]) expect(kinds[metric]).toBe("stage");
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

const LEAD_TIME_SH = {
  file: "lead-time.sh",
  code: "#!/bin/sh\n# the run's hours, start to end\necho 3\n",
};

const JUDGE_STAGE = `---
name: judge
description: judges the run
mode: inline
allowed-tools: [Bash]
protocols: []
scopes: []
---
# judge
`;

// A finished task run r-1 named feat-x in a project whose own metric lead-time is a script that
// prints the run's hours (a shell script unless LEAD says otherwise), and an audit run r-2 of
// duration and lead-time initialized on it.
// With JUDGE, the audit also has the project metric judge, whose implementation is the project's
// stage folder stages/judge (inline, no outputs).
const leadTimeAudit = async (lead = LEAD_TIME_SH, judge = false) => {
  const skills = testSkills({ design: {}, qa: {} });
  const env = { YOK_SKILLS_DIR: skills };
  const { repo, home } = await startedRun(TASK, undefined, { workflow: "task" }, { env });
  const dir = { repo, home, env };
  drive(dir, "feat-x");
  write(repo, "metrics/metrics.yaml", shellMetric("lead-time", 24, lead.file));
  write(repo, `metrics/${lead.file}`, lead.code);
  if (judge) {
    write(repo, "stages/judge/SKILL.md", JUDGE_STAGE);
    write(
      repo,
      "metrics/metrics.yaml",
      `${shellMetric("lead-time", 24, lead.file)}${shellMetric("judge", 1, "x").replace("metrics/x", "stages/judge")}`,
    );
  }
  write(
    repo,
    "audits/lead.yaml",
    `name: lead\ntype: per-run\nworkflows: [task]\nmetrics: [duration, lead-time${judge ? ", judge" : ""}]\n`,
  );
  const loaded = await loadAudit("audits/lead.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const name = "lead-feat-x";
  const runDir = join(repo, ".yok", name);
  const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
  if (built === null) throw new Error("no metric fits");
  const workflowPath = await writeAuditWorkflow(runDir, built.workflow, measured.value);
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
  return { dir, name, repo, rows, state };
};

test("the measure-metric stage runs the project's shell-script metric lead-time as it is and returns the 3 it printed as its row, beside yok's duration", async () => {
  const { dir, name, rows, state } = await leadTimeAudit();

  const handed = driveAudit(dir, name);

  const lead = handed.find((step) => step.nodeId === "lead-time");
  expect(lead).toMatchObject({
    kind: "stage",
    stage: "measure-metric",
    input: { name: "lead-time" },
  });
  expect(String(MetricStepInputSchema.parse(lead?.input).implementation)).toEndWith(
    "metrics/lead-time.sh",
  );
  expect(handed.map((step) => step.nodeId)).not.toContain("wrap-metrics");
  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({
    value: 3,
    status: "passed",
  });
  expect(stored.find((row) => row.metric === "duration")?.value).toEqual(expect.any(Number));
  expect((await state())?.status).toBe("completed");
}, 120_000);

test("qa-2 03: a project TypeScript metric written as a plain bun script, with no main export, is run as its author runs it and its printed 3 is stored", async () => {
  const code = "// the run's hours\nif (import.meta.main) console.log(3);\n";
  const { dir, name, rows, state } = await leadTimeAudit({ file: "lead-time.ts", code });

  driveAudit(dir, name);

  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({
    value: 3,
    status: "passed",
  });
  expect((await state())?.status).toBe("completed");
}, 120_000);

test("a wrong-shaped answer, { hours: 3 }, is refused by the output check until lead-time fails alone; duration's rows are still stored", async () => {
  const { dir, name, rows, state } = await leadTimeAudit();

  driveAudit(dir, name, (step) =>
    step.nodeId === "lead-time" ? { output: { hours: 3 } } : runMetric(dir, step),
  );

  const nodeRuns = (await state())?.nodeRuns;
  expect(nodeRuns?.["lead-time"]?.status).toBe("failed");
  expect(nodeRuns?.duration?.status).toBe("completed");
  const stored = await rows();
  expect(stored.find((row) => row.metric === "lead-time")).toMatchObject({
    value: null,
    status: "not_measured",
    reason: expect.stringContaining("rejected 3 times"),
  });
  expect(stored.find((row) => row.metric === "duration")?.status).toBe("passed");
}, 120_000);

test("SC9814: a stage-folder metric's right answer is stored as its row, and a wrong-shaped one fails only that metric while duration stays passed", async () => {
  const right = await leadTimeAudit(LEAD_TIME_SH, true);
  const handed = driveAudit(right.dir, right.name, (step) =>
    step.nodeId === "judge"
      ? { output: { value: 0.5, details: { n: 2 } } }
      : runMetric(right.dir, step),
  );
  const judgeStep = handed.find((step) => step.nodeId === "judge");
  expect(judgeStep?.input).not.toHaveProperty("implementation");
  expect((await right.rows()).find((row) => row.metric === "judge")).toMatchObject({
    value: 0.5,
    details: { n: 2 },
    status: "passed",
  });

  const wrong = await leadTimeAudit(LEAD_TIME_SH, true);
  driveAudit(wrong.dir, wrong.name, (step) =>
    step.nodeId === "judge" ? { output: { hours: 3 } } : runMetric(wrong.dir, step),
  );
  const stored = await wrong.rows();
  expect(stored.find((row) => row.metric === "judge")).toMatchObject({
    value: null,
    status: "not_measured",
    reason: expect.stringContaining("rejected 3 times"),
  });
  expect(stored.find((row) => row.metric === "duration")?.status).toBe("passed");
}, 180_000);

test("SC9827: an audit run measures review-misses end to end and stores the row with its counts and every comment", async () => {
  const skills = testSkills({ design: {}, "code-review": {} });
  symlinkSync(join(YOK_ROOT, "skills", "review-misses"), join(skills, "review-misses"));
  const env = { YOK_SKILLS_DIR: skills };
  const task = TASK.replace(/ {2}- id: qa-loop[\s\S]*$/, "").concat(
    "  - { id: code-review, type: agent, stage: code-review, dependsOn: [design], input: {} }\n",
  );
  const { repo, home } = await startedRun(task, undefined, { workflow: "task" }, { env });
  const dir = { repo, home, env };
  drive(dir, "feat-x");
  write(
    repo,
    "audits/rm.yaml",
    "name: rm\ntype: per-run\nworkflows: [task]\nmetrics: [review-misses]\n",
  );
  const loaded = await loadAudit("audits/rm.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const name = "rm-feat-x";
  const runDir = join(repo, ".yok", name);
  const built = buildAuditWorkflow(loaded.value, measured.value, { yokRoot: YOK_ROOT, runDir });
  if (built === null) throw new Error("no metric fits");
  const workflowPath = await writeAuditWorkflow(runDir, built.workflow, measured.value);
  await seedRuns(home, [
    savedRun(repo, {
      id: "r-2",
      workflow: "audit-rm",
      workflowPath,
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  expect(orchestrate(repo, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");
  const judged = (id: string, real: string) => ({
    id,
    source: "xhawk",
    title: id,
    severity: "High",
    category: "Defects: general",
    where: "a.ts:1",
    real,
    ourReview: "missed",
    whyMissed: real === "yes" ? { reason: "not-opened", note: "no reviewer read it" } : null,
  });
  const answer = (step: Step): Answer => {
    const { runFile } = z.looseObject({ runFile: z.string() }).parse(step.input);
    const file = join(dirname(runFile), "judged.json");
    writeFileSync(
      file,
      JSON.stringify({
        ourFindings: 2,
        externalReviewedCommit: null,
        reviewRun: "feat-x",
        reviewSessions: [],
        comments: [judged("c1", "yes"), judged("c2", "yes"), judged("c3", "no")],
      }),
    );
    const ran = orchestrate(
      repo,
      home,
      ["skill", "run", "review-misses.score", "score", file],
      env,
    );
    if (ran.code !== 0) return { error: ran.stderr.trim() || `exited ${ran.code}` };
    return { output: JSON.parse(ran.stdout) };
  };

  driveAudit(dir, name, answer);

  const run = await withStorage(home, (storage) => storage.audits.findByRun("r-2"));
  const rows =
    run === undefined ? [] : await withStorage(home, (s) => s.audits.listMetrics(run.id));
  const row = rows.find((r) => r.metric === "review-misses");
  expect(row).toMatchObject({ value: 0.5, status: "failed", details: { missed: 2 } });
  expect(JSON.stringify(row?.details)).toContain("c3");
  expect(JSON.stringify(row)).toContain('"code-review"');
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
  const skills = testSkills({ "create-workspace": {} });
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
      workflowPath: await writeAuditWorkflow(runDir, built.workflow, measured.value),
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  expect(orchestrate(meta, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");

  driveAudit(dir, name);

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
