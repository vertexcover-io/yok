import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
