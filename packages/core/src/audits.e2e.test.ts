import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JsonObjectSchema } from "@yok/sdk";
import { withStorage } from "@yok/sdk/internal";
import {
  auditRunName,
  buildAuditWorkflow,
  loadAudit,
  readMeasuredRun,
  writeAuditWorkflow,
} from "./audits.ts";
import {
  orchestrate,
  parseStep,
  savedRun,
  seedRuns,
  startedRun,
  tempDir,
} from "./test-orchestrate.ts";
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

// Hands out and finishes every step of the run NAME until it is finished.
const drive = (dir: Dir, name: string): void => {
  for (let guard = 0; guard < 40; guard++) {
    const step = parseStep(
      orchestrate(dir.repo, dir.home, ["next", "--run", name], dir.env).stdout,
    );
    if (step.kind === "finished") return;
    const args =
      step.kind === "exec"
        ? ["exec", step.nodeRunId, "--run", name]
        : ["done", step.nodeRunId, "--run", name, "--summary", "Did it.", "--output", "{}"];
    const reply = orchestrate(dir.repo, dir.home, args, dir.env);
    expect(reply.stderr).toBe("");
  }
  throw new Error(`run ${name} never finished`);
};

test("SC13: an audit run records duration, qa-cycles and a failed metric's rows, and a second audit replaces them", async () => {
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
  scope: { type: workflow, name: "*" }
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
    "type: per-run\nworkflows: [task]\nmetrics: [duration, qa-cycles, broken]\n",
  );
  const loaded = await loadAudit("standard", [project], YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const built = buildAuditWorkflow(
    loaded.value,
    measured.value,
    join(YOK_ROOT, "metrics", "schemas.ts"),
  );
  if (built === null) throw new Error("no metric fits");

  const audit = async (id: string, minute: number): Promise<void> => {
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
    drive(dir, name);
  };
  const read = (id: string) =>
    withStorage(home, async (storage) => {
      const run = await storage.audits.findByRun(id);
      return { run, metrics: run === undefined ? [] : await storage.audits.listMetrics(run.id) };
    });

  await audit("r-2", 1);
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

const CHECKOUT_SCRIPT = join(YOK_ROOT, "skills", "audit-workspace", "scripts", "checkout.ts");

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

test("SC18: an audit run records a coverage row for the repo after the duration rows, and audit-workspace records none", async () => {
  const skills = tempDir();
  writeStages(skills, { "create-workspace": {}, "audit-workspace": {} });
  const env = { YOK_SKILLS_DIR: skills };
  const source = `name: task
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: create-workspace, type: agent, stage: create-workspace, input: {} }
`;
  const { repo, home } = await startedRun(source, undefined, { workflow: "task" }, { env });
  const tree = appRepo();
  const workspace = JSON.stringify({ branch: "feat", repos: [{ name: "app", worktreeDir: tree }] });
  const first = parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout);
  const done = (nodeRunId: string, name: string, output: string) =>
    orchestrate(
      repo,
      home,
      ["done", nodeRunId, "--run", name, "--summary", "Did it.", "--output", output],
      env,
    );
  expect(done(first.nodeRunId, "feat-x", workspace).stderr).toBe("");
  expect(parseStep(orchestrate(repo, home, ["next", "--run", "feat-x"], env).stdout).kind).toBe(
    "finished",
  );

  const loaded = await loadAudit("standard", [], YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const measured = await withStorage(home, (storage) => readMeasuredRun(storage, "r-1"));
  if (!measured.ok) throw new Error(measured.error);
  const built = buildAuditWorkflow(
    loaded.value,
    measured.value,
    join(YOK_ROOT, "metrics", "schemas.ts"),
  );
  if (built === null) throw new Error("no metric fits");
  const workflowPath = await writeAuditWorkflow(tempDir(), built.workflow);
  await seedRuns(home, [
    savedRun(repo, {
      id: "r-2",
      workflow: "audit-standard",
      workflowPath,
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  const name = "standard-feat-x";
  expect(orchestrate(repo, home, ["init", name, "--run-id", "r-2"], env).stderr).toBe("");

  for (let guard = 0; guard < 20; guard++) {
    const step = parseStep(orchestrate(repo, home, ["next", "--run", name], env).stdout);
    if (step.kind === "finished") break;
    if (step.kind === "exec") {
      expect(orchestrate(repo, home, ["exec", step.nodeRunId, "--run", name], env).stderr).toBe("");
      continue;
    }
    expect(step.nodeId).toBe("audit-workspace");
    const { branch, repos } = step.input;
    const args = repos.map(
      (each: { name: string; worktreeDir: string }) => `--repo=${each.name}=${each.worktreeDir}`,
    );
    const ran = spawnSync(
      "bun",
      [
        CHECKOUT_SCRIPT,
        `--dir=${join(repo, ".yok", name, "checkout")}`,
        `--branch=${branch}`,
        ...args,
      ],
      { encoding: "utf8" },
    );
    expect(ran.status).toBe(0);
    expect(done(step.nodeRunId, name, ran.stdout.trim()).stderr).toBe("");
  }

  const rows = await withStorage(home, async (storage) => {
    const run = await storage.audits.findByRun("r-2");
    return run === undefined ? [] : storage.audits.listMetrics(run.id);
  });
  expect(rows.map((row) => row.metric)).toEqual(["duration", "qa-cycles", "coverage"]);
  expect(rows[2]).toMatchObject({ repo: "app", value: 66.7, status: "failed" });
  expect(rows.some((row) => row.metric === "audit-workspace")).toBe(false);
}, 120_000);
