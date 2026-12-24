import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { JsonObjectSchema } from "@yok/sdk";
import { withStorage } from "@yok/sdk/internal";
import * as z from "zod";
import { auditRunName, loadWeeklyAudit, writeAuditWorkflow } from "./audits.ts";
import {
  CLI,
  eventsOf,
  orchestrate,
  savedRun,
  seedRuns,
  tempDir,
  tempRepo,
} from "./test-orchestrate.ts";
import { buildWeeklyWorkflow } from "./weekly-audit.ts";

const YOK_ROOT = join(import.meta.dir, "..", "..", "..");

const write = (root: string, file: string, text: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};

const WEEKLY_TWO = `name: weekly-two
type: weekly
workflows: [task, quick]
fixFor: [duration, coverage, review-misses]
fixStages: { code-review: review-misses-fix }
`;

const StepSchema = z.looseObject({
  kind: z.string(),
  nodeRunId: z.string(),
  nodeId: z.string().optional(),
  input: z.unknown().optional(),
});
const ReplySchema = z.looseObject({ kind: z.string(), steps: z.array(StepSchema).default([]) });
const FileInputSchema = z.looseObject({ file: z.string() });
const InputFileSchema = z.looseObject({
  rows: z.array(z.looseObject({ id: z.string(), metric: z.string() })),
  openFixes: z.array(z.looseObject({ id: z.string() })),
  files: z.array(z.looseObject({ repo: z.string(), path: z.string() })),
});

const PERIOD = { start: "2026-12-19T00:00:00.000Z", end: "2026-12-26T00:00:00.000Z" };

type Seed = Readonly<{ runId: string; forRun: string; periodEnd: string }>;

const failed = (metric: string, workflow: string, stage: string) => ({
  repo: "",
  metric,
  workflow,
  stage,
  value: 9,
  status: "failed" as const,
  reason: null,
  details: null,
});

test("SC9907: collect marks exactly the groups with rows, writes each fix step's file without covered or out-of-period rows, and the fix steps are handed out with them", async () => {
  const repo = tempRepo();
  const home = tempDir();
  const bin = tempDir();
  // the exec step calls plain yok, which the session's PATH shim resolves to this checkout's CLI
  write(bin, "yok", `#!/bin/sh\nexec bun --no-env-file ${CLI} "$@"\n`);
  chmodSync(join(bin, "yok"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
  write(repo, "audits/weekly-two.yaml", WEEKLY_TWO);
  write(repo, "CLAUDE.md", "# project\n");

  const seeds: readonly Seed[] = [
    { runId: "r-a1", forRun: "r-t1", periodEnd: "2026-12-20T10:00:00.000Z" },
    { runId: "r-a2", forRun: "r-t2", periodEnd: "2026-12-21T10:00:00.000Z" },
    { runId: "r-a3", forRun: "r-q1", periodEnd: "2026-12-22T10:00:00.000Z" },
    { runId: "r-a4", forRun: "r-t0", periodEnd: "2026-12-10T10:00:00.000Z" },
    { runId: "r-w0", forRun: "", periodEnd: "2026-12-12T00:00:00.000Z" },
  ];
  await seedRuns(
    home,
    seeds.map((seed) => savedRun(repo, { id: seed.runId, workflow: "task" })),
  );
  const covered = await withStorage(home, async (storage) => {
    const started = new Map<string, string>();
    for (const seed of seeds) {
      const row = await storage.audits.start({
        runId: seed.runId,
        project: "repo",
        audit: seed.forRun === "" ? "weekly-two" : "standard",
        forRun: seed.forRun,
        periodStart: "2026-12-10T00:00:00.000Z",
        periodEnd: seed.periodEnd,
      });
      started.set(seed.runId, row.id);
    }
    const save = (runId: string, rows: ReturnType<typeof failed>[]) =>
      storage.audits.saveMetrics(started.get(runId) ?? "", rows);
    await save("r-a1", [
      failed("review-misses", "task", "code-review"),
      failed("duration", "task", "code-review"),
      failed("duration", "task", "qa"),
      failed("coverage", "task", ""),
    ]);
    await save("r-a2", [failed("duration", "task", "qa")]);
    await save("r-a3", [failed("duration", "quick", "implement")]);
    await save("r-a4", [failed("duration", "task", "qa")]);
    const rows = await storage.audits.listFailedRows({
      project: "repo",
      workflows: ["task", "quick"],
      metrics: ["duration"],
      from: PERIOD.start,
      to: PERIOD.end,
    });
    const id = rows.find((row) => row.run === "r-t2")?.id ?? "";
    await storage.audits.saveFixes(started.get("r-w0") ?? "", [
      {
        metric: "duration",
        repo: "yok",
        rows: [id],
        kind: "skill",
        state: "not clear",
        details: {
          problem: "slow qa",
          proof: { rows: [{ id, why: "slow" }], runs: [], sessions: [], comments: [] },
          solution: null,
        },
      },
    ]);
    return id;
  });

  const loaded = await loadWeeklyAudit("audits/weekly-two.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const name = auditRunName("weekly-two", "week", new Date(Date.UTC(2026, 11, 26, 2)));
  const runDir = join(repo, ".yok", name);
  const built = buildWeeklyWorkflow(loaded.value, PERIOD, {
    yokRoot: YOK_ROOT,
    runDir,
    project: "repo",
    projectRoot: repo,
  });
  const workflowPath = await writeAuditWorkflow(runDir, built.workflow);
  await seedRuns(home, [
    savedRun(repo, {
      id: "r-week",
      workflow: "audit-weekly-two",
      workflowPath,
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
    }),
  ]);
  expect(orchestrate(repo, home, ["init", name, "--run-id", "r-week"], env).stderr).toBe("");

  const next = () =>
    ReplySchema.parse(JSON.parse(orchestrate(repo, home, ["next", "--run", name], env).stdout));
  const first = next();
  expect(first.steps.map((step) => step.nodeId)).toEqual(["collect"]);
  const [collect] = first.steps;
  const ran = orchestrate(repo, home, ["exec", collect?.nodeRunId ?? "", "--run", name], env);
  expect(ran.stderr).toBe("");

  const handed = next();
  expect(handed.steps.map((step) => step.nodeId).toSorted()).toEqual([
    "fix_quick_implement_audit-fixes",
    "fix_task_audit-fixes",
    "fix_task_code-review_audit-fixes",
    "fix_task_code-review_review-misses-fix",
    "fix_task_qa_audit-fixes",
  ]);
  const read = (nodeId: string) => {
    const step = handed.steps.find((each) => each.nodeId === nodeId);
    const { file } = FileInputSchema.parse(step?.input);
    expect(file).toBe(join(runDir, "fix-inputs", `${nodeId}.json`));
    return InputFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  };
  const misses = read("fix_task_code-review_review-misses-fix");
  expect(misses.rows.map((row) => row.metric)).toEqual(["review-misses"]);
  expect(misses.files.map((file) => file.path)).toEqual(
    expect.arrayContaining(["skills/code-review/SKILL.md", "CLAUDE.md"]),
  );
  expect(read("fix_task_code-review_audit-fixes").rows.map((row) => row.metric)).toEqual([
    "duration",
  ]);
  const qa = read("fix_task_qa_audit-fixes");
  expect(qa.rows).toHaveLength(1);
  expect(qa.rows.map((row) => row.id)).not.toContain(covered);
  expect(qa.openFixes).toHaveLength(1);

  const skipped = (await eventsOf(home, "r-week")).filter(
    (event) => event.type === "workflow.node.skipped",
  );
  expect(skipped).toHaveLength(built.input.fixSteps.length - 5);
  expect(skipped.every((event) => JSON.stringify(event.payload).includes("when-false"))).toBe(true);

  const audit = await withStorage(home, (storage) => storage.audits.findByRun("r-week"));
  expect(audit).toMatchObject({
    forRun: "",
    audit: "weekly-two",
    periodStart: PERIOD.start,
    periodEnd: PERIOD.end,
  });
}, 120_000);
