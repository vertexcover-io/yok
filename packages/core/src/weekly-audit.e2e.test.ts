import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FixRowSchema, JsonObjectSchema, type SavedPolicies } from "@yok/sdk";
import { type AuditRun, withStorage } from "@yok/sdk/internal";
import * as z from "zod";
import { auditRunName, loadWeeklyAudit, writeAuditWorkflow } from "./audits.ts";
import {
  CLI,
  eventsOf,
  orchestrate,
  savedRun,
  seedRuns,
  stateIn,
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

const WEEKLY_ONE = `name: weekly-one
type: weekly
workflows: [task]
fixFor: [duration, review-misses]
fixStages: { code-review: review-misses-fix }
`;

const FixInputFileSchema = z.looseObject({ rows: z.array(z.looseObject({ id: z.string() })) });
const GroupsInputSchema = z.looseObject({ groups: z.array(z.array(z.looseObject({}))) });
const MergeOutputSchema = z.looseObject({
  groups: z.array(z.array(z.looseObject({ metric: z.string() }))),
  singles: z.array(z.looseObject({ metric: z.string() })),
});

const proposal = (metric: string, rows: readonly string[], file: string, problem: string) => ({
  metric,
  repo: "yok",
  rows,
  kind: "skill",
  state: "need approval",
  details: {
    problem,
    proof: {
      rows: rows.map((id) => ({ id, why: "failed" })),
      runs: [],
      sessions: [],
      comments: [],
    },
    solution: { file, diff: `--- a/${file}\n+++ b/${file}\n+${problem}\n` },
  },
});

const AUDITED = {
  project: "repo",
  audit: "standard",
  forRun: "r-t1",
  periodStart: "2026-12-10T00:00:00.000Z",
  periodEnd: "2026-12-20T10:00:00.000Z",
};

// A temp home and repo with one audited task run whose failed rows are a code-review miss, a slow
// code-review step and a slow qa step.
const seedWeekly = async () => {
  const repo = tempRepo();
  const home = tempDir();
  const bin = tempDir();
  write(bin, "yok", `#!/bin/sh\nexec bun --no-env-file ${CLI} "$@"\n`);
  chmodSync(join(bin, "yok"), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}` };
  write(repo, "audits/weekly-one.yaml", WEEKLY_ONE);
  await seedRuns(home, [savedRun(repo, { id: "r-a1", workflow: "task" })]);
  const rowIds = await withStorage(home, async (storage) => {
    const row = await storage.audits.start({ runId: "r-a1", ...AUDITED });
    await storage.audits.saveMetrics(row.id, [
      failed("review-misses", "task", "code-review"),
      failed("duration", "task", "code-review"),
      failed("duration", "task", "qa"),
    ]);
    const rows = await storage.audits.listFailedRows({
      project: "repo",
      workflows: ["task"],
      metrics: ["duration", "review-misses"],
      from: PERIOD.start,
      to: PERIOD.end,
    });
    return Object.fromEntries(rows.map((each) => [`${each.metric}/${each.stage}`, each.id]));
  });
  return { repo, home, env, rowIds };
};

type Seeded = Awaited<ReturnType<typeof seedWeekly>>;

// What the agent running a step answers with: done's flags for the step's node and input.
type Answer = (nodeId: string, input: unknown) => readonly string[] | Promise<readonly string[]>;

// The fix step's answer to its input file: one proposal for its rows, to FILE.
const propose = (
  metric: string,
  file: string,
  problem: string,
  input: unknown,
): readonly string[] => {
  const rows = readFixInput(input).rows.map((row) => row.id);
  return ["--output", JSON.stringify({ fixes: [proposal(metric, rows, file, problem)] })];
};

const readFixInput = (input: unknown) =>
  FixInputFileSchema.parse(JSON.parse(readFileSync(FileInputSchema.parse(input).file, "utf8")));

// Starts a weekly audit run over the seeded period as RUN_ID, and drives it to its end: collect
// and merge are executed, every agent step is answered by ANSWER. Returns the nodes handed to an agent.
const driveWeekly = async (
  { repo, home, env }: Seeded,
  run: { runId: string; hour: number; policies?: SavedPolicies },
  answer: Answer,
) => {
  const loaded = await loadWeeklyAudit("audits/weekly-one.yaml", repo, YOK_ROOT);
  if (!loaded.ok) throw new Error(loaded.error);
  const name = auditRunName("weekly-one", "week", new Date(Date.UTC(2026, 11, 26, run.hour)));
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
      id: run.runId,
      workflow: "audit-weekly-one",
      workflowPath,
      inputs: JsonObjectSchema.parse(built.input),
      source: "audit",
      ...(run.policies === undefined ? {} : { policies: run.policies }),
    }),
  ]);
  expect(orchestrate(repo, home, ["init", name, "--run-id", run.runId], env).stderr).toBe("");

  const handed: string[] = [];
  for (let turn = 0; turn < 10; turn++) {
    const reply = ReplySchema.parse(
      JSON.parse(orchestrate(repo, home, ["next", "--run", name], env).stdout),
    );
    if (reply.kind !== "steps") break;
    for (const step of reply.steps) {
      const nodeId = step.nodeId ?? "";
      const flags = ["--run", name];
      if (nodeId === "collect" || nodeId === "merge") {
        expect(orchestrate(repo, home, ["exec", step.nodeRunId, ...flags], env).stderr).toBe("");
        continue;
      }
      handed.push(nodeId);
      const done = [
        "done",
        step.nodeRunId,
        ...flags,
        "--summary",
        "Answered.",
        ...(await answer(nodeId, step.input)),
      ];
      orchestrate(repo, home, done, env);
    }
  }
  return handed;
};

const MERGE_FIXES = "merge-fixes";

// The merge agent's answer: each fix of the first group, all to the first one's change.
const mergeGroup = (input: unknown): readonly string[] => {
  const [group = []] = GroupsInputSchema.parse(input).groups;
  const [first] = FixRowSchema.array().parse(group);
  const merged = FixRowSchema.array()
    .parse(group)
    .map((each) => ({
      ...each,
      details: { ...each.details, problem: "merged", solution: first?.details.solution ?? null },
    }));
  return ["--output", JSON.stringify({ fixes: merged })];
};

const answerFixSteps: Answer = (nodeId, input) => {
  const code = "skills/code-review/SKILL.md";
  if (nodeId === "fix_task_code-review_review-misses-fix") {
    return propose("review-misses", code, "reviewer misses", input);
  }
  if (nodeId === "fix_task_code-review_audit-fixes")
    return propose("duration", code, "slow review", input);
  if (nodeId === "fix_task_qa_audit-fixes")
    return propose("duration", "skills/qa/SKILL.md", "slow qa", input);
  throw new Error(`unexpected step ${nodeId}`);
};

test("SC9910: a weekly audit run ends with its fixes and their row links saved, two fixes to one file merged per metric, and a second audit leaves the covered rows out", async () => {
  const seeded = await seedWeekly();
  const answer: Answer = (nodeId, input) =>
    nodeId === MERGE_FIXES ? mergeGroup(input) : answerFixSteps(nodeId, input);
  const handed = await driveWeekly(seeded, { runId: "r-week1", hour: 2 }, answer);
  expect(handed.toSorted()).toEqual(
    [
      MERGE_FIXES,
      "fix_task_code-review_audit-fixes",
      "fix_task_code-review_review-misses-fix",
      "fix_task_qa_audit-fixes",
    ].toSorted(),
  );

  const state = await stateIn(seeded.home, "r-week1");
  const split = MergeOutputSchema.parse(state.nodeRuns.merge?.output);
  expect(split.groups.map((group) => group.map((fix) => fix.metric).toSorted())).toEqual([
    ["duration", "review-misses"],
  ]);
  expect(split.singles).toHaveLength(1);

  const { fixes, audit } = await withStorage(seeded.home, async (storage) => ({
    fixes: await storage.audits.listFixes({ project: "repo" }),
    audit: await storage.audits.findByRun("r-week1"),
  }));
  expect(audit?.status).toBe("complete");
  expect(fixes).toHaveLength(3);
  const merged = fixes.filter((fix) => fix.details.problem === "merged");
  expect(merged.map((fix) => fix.metric).toSorted()).toEqual(["duration", "review-misses"]);
  expect(new Set(merged.map((fix) => fix.details.solution?.diff)).size).toBe(1);
  expect(fixes.every((fix) => fix.state === "need approval" && fix.repo === "yok")).toBe(true);
  const linked = (metric: string, problem: string) =>
    fixes.find((fix) => fix.metric === metric && fix.details.problem === problem)?.rows;
  const rowId = (key: string) => seeded.rowIds[key] ?? "";
  expect(linked("review-misses", "merged")).toEqual([rowId("review-misses/code-review")]);
  expect(linked("duration", "merged")).toEqual([rowId("duration/code-review")]);
  expect(linked("duration", "slow qa")).toEqual([rowId("duration/qa")]);

  const second = await driveWeekly(seeded, { runId: "r-week2", hour: 3 }, (nodeId) => {
    throw new Error(`a covered row was handed to ${nodeId}`);
  });
  expect(second).toEqual([]);
  const after = await withStorage(seeded.home, async (storage) => ({
    fixes: await storage.audits.listFixes({ project: "repo" }),
    audit: await storage.audits.findByRun("r-week2"),
  }));
  expect(after.audit?.status).toBe("complete");
  expect(after.fixes.map((fix) => fix.id).toSorted()).toEqual(
    fixes.map((fix) => fix.id).toSorted(),
  );
}, 180_000);

test("SC9911: when the merge agent fails, the grouped rows are saved unmerged as not clear", async () => {
  const seeded = await seedWeekly();
  const answer: Answer = (nodeId, input) =>
    nodeId === MERGE_FIXES ? ["--error", "merge agent broke"] : answerFixSteps(nodeId, input);
  await driveWeekly(seeded, { runId: "r-week1", hour: 2 }, answer);

  const fixes = await withStorage(seeded.home, (storage) =>
    storage.audits.listFixes({ project: "repo" }),
  );
  const byProblem = Object.fromEntries(fixes.map((fix) => [fix.details.problem, fix]));
  expect(fixes).toHaveLength(3);
  expect(byProblem["reviewer misses"]).toMatchObject({ state: "not clear" });
  expect(byProblem["slow review"]).toMatchObject({ state: "not clear" });
  expect(byProblem["slow qa"]).toMatchObject({ state: "need approval" });
  expect(byProblem["slow review"]?.details.solution?.file).toBe("skills/code-review/SKILL.md");
  expect(byProblem["slow review"]?.details.solution?.diff).toContain("+slow review");
}, 180_000);

const answerAll: Answer = (nodeId, input) =>
  nodeId === MERGE_FIXES ? mergeGroup(input) : answerFixSteps(nodeId, input);
const failQa: Answer = (nodeId, input) =>
  nodeId === "fix_task_qa_audit-fixes" ? ["--error", "qa broke"] : answerAll(nodeId, input);

test.each<{
  name: string;
  arrange?: (seeded: Seeded) => Promise<void>;
  answer: (seeded: Seeded) => Answer;
  policies?: SavedPolicies;
  status: AuditRun["status"];
  problems: readonly string[];
}>([
  {
    name: "a row whose stage the workflow no longer has ends it partial, with the other rows' fixes saved",
    arrange: ({ home }) =>
      withStorage(home, async (storage) => {
        const audited = await storage.audits.findByRun("r-a1");
        await storage.audits.saveMetrics(audited?.id ?? "", [failed("duration", "task", "gone")]);
      }),
    answer: () => answerAll,
    status: "partial",
    problems: ["merged", "merged", "slow qa"],
  },
  {
    name: "a failed fix step ends it partial, with the other steps' fixes saved",
    answer: () => failQa,
    status: "partial",
    problems: ["merged", "merged"],
  },
  {
    name: "a fix step's error with interaction off fails the run and the audit, with the other steps' fixes saved",
    answer: () => failQa,
    policies: { values: { interaction: false, learning: true }, sources: { interaction: "cli" } },
    status: "failed",
    problems: ["reviewer misses", "slow review"],
  },
  {
    name: "a save that throws, its rows gone since collect, ends it failed with no fix saved",
    // the audited run is audited again while the weekly audit runs, which deletes its rows
    answer: (seeded) => async (nodeId, input) => {
      if (nodeId === MERGE_FIXES) {
        await seedRuns(seeded.home, [savedRun(seeded.repo, { id: "r-a2", workflow: "task" })]);
        await withStorage(seeded.home, (storage) =>
          storage.audits.start({ runId: "r-a2", ...AUDITED }),
        );
      }
      return answerAll(nodeId, input);
    },
    status: "failed",
    problems: [],
  },
])(
  "a weekly audit run's end: $name",
  async ({ arrange, answer, policies, status, problems }) => {
    const seeded = await seedWeekly();
    await arrange?.(seeded);
    const run = { runId: "r-week1", hour: 2, ...(policies === undefined ? {} : { policies }) };
    await driveWeekly(seeded, run, answer(seeded));

    const { fixes, audit } = await withStorage(seeded.home, async (storage) => ({
      fixes: await storage.audits.listFixes({ project: "repo" }),
      audit: await storage.audits.findByRun("r-week1"),
    }));
    expect(audit?.status).toBe(status);
    expect(fixes.map((fix) => fix.details.problem).toSorted()).toEqual([...problems]);
  },
  180_000,
);
