import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import {
  AbsolutePathSchema,
  type IStorage,
  type JsonObject,
  JsonObjectSchema,
  type Metric,
  NonEmptyStringSchema,
  SlugSchema,
  type State,
} from "@yok/sdk";
import type { FailedRow, StoredFix, WeeklyAuditInput } from "@yok/sdk/internal";
import * as z from "zod";
import type { LoadedWeeklyAudit } from "./audits.ts";

// The fix stage that takes every failed row no fixStages entry claims.
export const AUDIT_FIXES = "audit-fixes";
// The name every fix step's output is checked under.
export const FIXES_OUTPUT_SCHEMA = "audit.fixes.v1";
export const COLLECT = "collect";

// The repo's guideline files a fix step may change, beside its stage's skill files.
const GUIDELINE_FILES = ["CLAUDE.md", "AGENTS.md"] as const;

export type Period = Readonly<{ start: string; end: string }>;

export type WeeklyBuildOptions = Readonly<{
  yokRoot: string;
  // the audit run's folder, .yok/RUN
  runDir: string;
  project: string;
  projectRoot: string;
}>;

// One fix step the weekly audit may run: the rows of one stage x workflow, by who fixes them.
const CandidateSchema = z.strictObject({
  // the fix step's node id
  id: NonEmptyStringSchema,
  workflow: SlugSchema,
  // the stage or exec node the rows measured; '' for a workflow metric
  stage: z.string(),
  // the fix stage's folder name, e.g. audit-fixes
  fixer: SlugSchema,
  metrics: z.array(SlugSchema).min(1),
  // the stage's folder, whose files the fix may change; null for an exec node or a workflow metric
  stageDir: AbsolutePathSchema.nullable(),
});
type Candidate = z.infer<typeof CandidateSchema>;

export const CollectInputSchema = z.strictObject({
  project: SlugSchema,
  projectRoot: AbsolutePathSchema,
  yokRoot: AbsolutePathSchema,
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  workflows: z.array(SlugSchema).min(1),
  fixFor: z.array(SlugSchema).min(1),
  // where each fix step's input file goes, as ID.json
  dir: AbsolutePathSchema,
  candidates: z.array(CandidateSchema),
});
export type CollectInput = z.infer<typeof CollectInputSchema>;

export type CollectOutput = Readonly<{
  // every fix step's id: true when collect wrote its input file
  groups: Readonly<Record<string, boolean>>;
  rows: number;
  // failed rows no fix step takes, such as a stage the workflow file no longer has
  unmatched: readonly Readonly<{ id: string; metric: string; workflow: string; stage: string }>[];
}>;

// The fixFor metrics that measure STAGE of WORKFLOW; '' is the workflow itself.
const metricsAt = (metrics: readonly Metric[], workflow: string, stage: string) =>
  metrics
    .filter(({ scope }) => {
      if (scope.workflowLimit.length > 0 && !scope.workflowLimit.includes(workflow)) return false;
      if (scope.type === "workflow") return stage === "";
      return stage !== "" && (scope.stageName === "*" || scope.stageName === stage);
    })
    .map((metric) => metric.name);

const toCandidate = (
  workflow: string,
  stage: string,
  fixer: string,
  metrics: readonly string[],
  stageDir: string | null,
): readonly Candidate[] =>
  metrics.length === 0
    ? []
    : [
        {
          id: ["fix", workflow, stage, fixer].filter((part) => part !== "").join("_"),
          workflow,
          stage,
          fixer,
          metrics: [...metrics],
          stageDir,
        },
      ];

// The fixStages stage takes the metrics it handles; audit-fixes takes the rest.
const candidatesAt = (
  loaded: LoadedWeeklyAudit,
  workflow: string,
  stage: string,
): readonly Candidate[] => {
  const metrics = metricsAt(loaded.metrics, workflow, stage);
  const fixer = loaded.fixers.find((each) => each.stage === stage);
  const handled = metrics.filter((metric) => fixer?.handles.includes(metric) === true);
  const rest = metrics.filter((metric) => !handled.includes(metric));
  const stageDir = Object.hasOwn(loaded.stageDirs, stage)
    ? (loaded.stageDirs[stage] ?? null)
    : null;
  return [
    ...toCandidate(workflow, stage, fixer?.name ?? AUDIT_FIXES, handled, stageDir),
    ...toCandidate(workflow, stage, AUDIT_FIXES, rest, stageDir),
  ];
};

export const listCandidates = (loaded: LoadedWeeklyAudit): readonly Candidate[] =>
  loaded.audit.workflows.flatMap((workflow) =>
    ["", ...(loaded.workflowRows[workflow] ?? [])].flatMap((stage) =>
      candidatesAt(loaded, workflow, stage),
    ),
  );

const fixInputsDir = (runDir: string): string => join(runDir, "fix-inputs");

const fixNode = (
  candidate: Candidate,
  loaded: LoadedWeeklyAudit,
  options: WeeklyBuildOptions,
): JsonObject => ({
  id: candidate.id,
  type: "agent",
  stage:
    loaded.fixers.find((each) => each.name === candidate.fixer)?.dir ??
    join(options.yokRoot, "skills", AUDIT_FIXES),
  dependsOn: [COLLECT],
  // a group collect found no rows for is skipped
  when: `{{ nodes.${COLLECT}.output.groups.${candidate.id} }}`,
  // one fix step that fails leaves the others to run
  allowFailure: true,
  input: { file: join(fixInputsDir(options.runDir), `${candidate.id}.json`) },
  output: {
    module: join(options.yokRoot, "skills", AUDIT_FIXES, "scripts", "schemas.ts"),
    zodSchema: FIXES_OUTPUT_SCHEMA,
  },
});

const collectNode = (
  loaded: LoadedWeeklyAudit,
  period: Period,
  candidates: readonly Candidate[],
  options: WeeklyBuildOptions,
): JsonObject => ({
  id: COLLECT,
  type: "exec",
  runtime: "sh",
  // the session's PATH holds the yok that started it (ADR 0012); the input arrives on stdin
  script: "yok orchestrate audit collect",
  input: {
    project: options.project,
    projectRoot: options.projectRoot,
    yokRoot: options.yokRoot,
    periodStart: period.start,
    periodEnd: period.end,
    workflows: [...loaded.audit.workflows],
    fixFor: loaded.metrics.map((metric) => metric.name),
    dir: fixInputsDir(options.runDir),
    candidates: candidates.map((candidate) => ({ ...candidate, metrics: [...candidate.metrics] })),
  },
  output: { zodSchema: "Json" },
  notify: false,
});

export type BuiltWeeklyAudit = Readonly<{ workflow: JsonObject; input: WeeklyAuditInput }>;

const STRING = { type: "string", required: true } as const;
const ARRAY = { type: "array", required: true } as const;

// The weekly audit run's workflow and inputs: collect, then every fix step side by side.
export const buildWeeklyWorkflow = (
  loaded: LoadedWeeklyAudit,
  period: Period,
  options: WeeklyBuildOptions,
): BuiltWeeklyAudit => {
  const candidates = listCandidates(loaded);
  const input: WeeklyAuditInput = {
    audit: loaded.name,
    type: "weekly",
    periodStart: period.start,
    periodEnd: period.end,
    workflows: [...loaded.audit.workflows],
    fixFor: loaded.metrics.map((metric) => metric.name),
    fixSteps: candidates.map((candidate) => candidate.id),
  };
  const workflow = JsonObjectSchema.parse({
    name: `audit-${loaded.name}`,
    description: `The ${loaded.name} audit of ${period.start} to ${period.end}`,
    // a thread per audit run would drown the runs it audits
    notifier: { enabled: false },
    inputs: {
      audit: STRING,
      type: STRING,
      periodStart: STRING,
      periodEnd: STRING,
      workflows: ARRAY,
      fixFor: ARRAY,
      fixSteps: ARRAY,
    },
    nodes: [
      collectNode(loaded, period, candidates, options),
      ...candidates.map((candidate) => fixNode(candidate, loaded, options)),
    ],
  });
  return { workflow, input };
};

type FileRef = Readonly<{ repo: string; path: string }>;

// Every file in DIR and below as a path from DIR, tests left out.
const listFiles = async (dir: string): Promise<readonly string[]> =>
  (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && !entry.name.includes(".test."))
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .toSorted();

// A yok stage's files live in yok's repo, as skills/NAME/...; a project stage's in the project's.
const listFixableFiles = async (
  candidate: Candidate,
  input: CollectInput,
): Promise<readonly FileRef[]> => {
  const guidelines = GUIDELINE_FILES.filter((file) =>
    existsSync(join(input.projectRoot, file)),
  ).map((path) => ({ repo: input.project, path }));
  const { stageDir } = candidate;
  if (stageDir === null) return guidelines;
  const yokStage = stageDir.startsWith(join(input.yokRoot, "skills"));
  const prefix = yokStage
    ? join("skills", basename(stageDir))
    : relative(input.projectRoot, stageDir);
  const repo = yokStage ? "yok" : input.project;
  const files = await listFiles(stageDir);
  return [...files.map((path) => ({ repo, path: join(prefix, path) })), ...guidelines];
};

const toFixSummary = ({ id, metric, kind, state, details }: StoredFix) => ({
  id,
  metric,
  kind,
  state,
  details,
});

const writeFixInput = async (
  candidate: Candidate,
  rows: readonly FailedRow[],
  fixes: readonly StoredFix[],
  input: CollectInput,
): Promise<void> => {
  const { workflow, stage, fixer } = candidate;
  const mine = fixes.filter((fix) => candidate.metrics.includes(fix.metric));
  const file = {
    group: { workflow, stage, fixer },
    rows: rows.map(({ id, metric, run, repo, value, details }) => ({
      id,
      metric,
      run,
      repo,
      value,
      details,
    })),
    openFixes: mine.filter((fix) => fix.decision !== "rejected").map(toFixSummary),
    rejectedFixes: mine.filter((fix) => fix.decision === "rejected").map(toFixSummary),
    files: await listFixableFiles(candidate, input),
  };
  await writeFile(join(input.dir, `${candidate.id}.json`), `${JSON.stringify(file, null, 2)}\n`);
};

const takes = (candidate: Candidate, row: FailedRow): boolean =>
  row.workflow === candidate.workflow &&
  row.stage === candidate.stage &&
  candidate.metrics.includes(row.metric);

// The collect step: the period's failed rows, not yet covered by an open or approved fix, one
// input file per fix step that takes any of them. Only this step reads the DB.
export const collectFixInputs = async (
  storage: IStorage,
  input: CollectInput,
): Promise<CollectOutput> => {
  const rows = await storage.audits.listFailedRows({
    project: input.project,
    workflows: input.workflows,
    metrics: input.fixFor,
    from: input.periodStart,
    to: input.periodEnd,
  });
  const fixes = await storage.audits.listFixes({ project: input.project });
  await mkdir(input.dir, { recursive: true });
  const groups = await Promise.all(
    input.candidates.map(async (candidate) => {
      const mine = rows.filter((row) => takes(candidate, row));
      if (mine.length > 0) await writeFixInput(candidate, mine, fixes, input);
      return [candidate.id, mine.length > 0] as const;
    }),
  );
  const unmatched = rows
    .filter((row) => !input.candidates.some((candidate) => takes(candidate, row)))
    .map(({ id, metric, workflow, stage }) => ({ id, metric, workflow, stage }));
  return { groups: Object.fromEntries(groups), rows: rows.length, unmatched };
};

const startWeeklyRow = async (storage: IStorage, state: State, input: WeeklyAuditInput) => {
  const run = await storage.runs.findRun(state.runId);
  if (run === undefined) return;
  await storage.audits.start({
    runId: state.runId,
    project: run.project,
    audit: input.audit,
    forRun: "",
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
  });
};

// failed when the run failed; partial when a fix step failed, so some rows got no fix
const finishWeeklyRow = async (
  storage: IStorage,
  auditRunId: string,
  state: State,
  input: WeeklyAuditInput,
  failed: boolean,
) => {
  const stepFailed = input.fixSteps.some((id) => state.nodeRuns[id]?.status === "failed");
  await storage.audits.finish(auditRunId, failed ? "failed" : stepFailed ? "partial" : "complete");
};

// The weekly audit run's recorder, called by audits.ts's for every event it records.
export const recordWeeklyEvent = async (
  storage: IStorage,
  state: State,
  input: WeeklyAuditInput,
  type: string,
  _nodeId?: string,
) => {
  if (type === "workflow.started") return startWeeklyRow(storage, state, input);
  const audit = await storage.audits.findByRun(state.runId);
  if (audit === undefined) return;
  if (type === "workflow.completed" || type === "workflow.failed") {
    return finishWeeklyRow(storage, audit.id, state, input, type === "workflow.failed");
  }
};
