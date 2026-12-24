import * as z from "zod";
import { JsonObjectSchema, NodeTypeSchema, NonEmptyStringSchema, SlugSchema } from "./contracts.ts";

const ScopeNameSchema = z.union([z.literal("*"), SlugSchema]);

// Only in these workflows, by their name:; empty means every workflow.
const WorkflowLimitSchema = z.array(SlugSchema).default([]);

// Where a metric applies: one stage ("*" for every stage) or the whole run.
const ScopeSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("stage"),
    stageName: ScopeNameSchema,
    workflowLimit: WorkflowLimitSchema,
  }),
  z.strictObject({ type: z.literal("workflow"), workflowLimit: WorkflowLimitSchema }),
]);

export const MetricSchema = z.strictObject({
  name: SlugSchema,
  scope: ScopeSchema,
  description: NonEmptyStringSchema,
  category: z.enum(["quality", "human", "time", "cost"]),
  limit: z.number(),
  prefer: z.enum(["higher", "lower"]),
  // the metric's code, relative to the folder holding metrics/ and audits/: any file an agent can
  // run, such as a TypeScript module or a shell script. The audit run's agent runs it as it is.
  implementation: NonEmptyStringSchema,
  // stages that run before this metric, each added once to the audit run however many metrics
  // need it: a bare name is yok's skill, a path the project's own; input templates read inputs.run
  needs: z
    .array(z.strictObject({ stage: NonEmptyStringSchema, input: JsonObjectSchema }))
    .default([]),
});
export type Metric = z.infer<typeof MetricSchema>;

// metrics/metrics.yaml
export const MetricsFileSchema = z.array(MetricSchema);

// An audit's trigger: start when a run of one of its workflows passes or fails.
export const RunEndTriggerBlockSchema = z.strictObject({ on: z.literal("run-end") });

// Or: at each cron slot, audit the runs of its workflows that ended that day or the day before.
export const AuditCronTriggerBlockSchema = z.strictObject({
  cron: NonEmptyStringSchema,
  // the zone the cron and "that day" are read in; the server's own when absent
  timezone: NonEmptyStringSchema.optional(),
});

type MetricRef = string | Readonly<{ id: string }> | Readonly<{ name: string }>;

const refName = (ref: MetricRef): string =>
  typeof ref === "string" ? ref : "id" in ref ? ref.id : ref.name;

const auditFields = {
  // what audit_runs.audit stores and audit run names start with
  name: SlugSchema,
  workflows: z.array(SlugSchema).min(1),
};

// Measures each run of its workflows: one node per metric.
const PerRunAuditSchema = z.strictObject({
  ...auditFields,
  type: z.literal("per-run"),
  trigger: z.union([RunEndTriggerBlockSchema, AuditCronTriggerBlockSchema]).optional(),
  // a metric by name, one by name with its own limit, or one written here in full
  metrics: z
    .array(
      z.union([SlugSchema, z.strictObject({ id: SlugSchema, limit: z.number() }), MetricSchema]),
    )
    .min(1),
});

// Turns a period's failed rows of its fixFor metrics into proposed fixes.
const WeeklyAuditSchema = z.strictObject({
  ...auditFields,
  type: z.literal("weekly"),
  trigger: AuditCronTriggerBlockSchema.optional(),
  fixFor: z.array(SlugSchema).min(1),
  // a stage of the audited workflows: the fix stage that takes the rows of the metrics it handles;
  // a bare name is yok's skills/NAME, a path the project's own stage folder. Unlisted: audit-fixes.
  fixStages: z.record(SlugSchema, NonEmptyStringSchema).default({}),
});

const listNames = (audit: z.infer<typeof PerRunAuditSchema | typeof WeeklyAuditSchema>) =>
  audit.type === "per-run" ? audit.metrics.map(refName) : audit.fixFor;

// audits/*.yaml. yok's own audits are started by name, a project's by its file's path.
export const AuditSchema = z
  .discriminatedUnion("type", [PerRunAuditSchema, WeeklyAuditSchema])
  // each metric is one node of a per-run audit, and one fixFor entry of a weekly one
  .superRefine((audit, ctx) => {
    const names = listNames(audit);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice === undefined) return;
    ctx.addIssue({
      code: "custom",
      path: [audit.type === "per-run" ? "metrics" : "fixFor"],
      message: `audit ${audit.name} names metric ${twice} twice`,
    });
  });
export type Audit = z.infer<typeof AuditSchema>;
export type WeeklyAudit = Extract<Audit, { type: "weekly" }>;

// The same values as samskara's FIX_TYPES.
export const FIX_KINDS = [
  "skill",
  "code",
  "project_guidelines",
  "knowledge_base",
  "human",
] as const;
// need approval: a proposed change a person must accept; not clear: the cause is not proven
export const FIX_STATES = ["auto", "need approval", "not clear"] as const;

const FixDetailsSchema = z.strictObject({
  problem: NonEmptyStringSchema,
  // pointers, never copies: one line per row on why this cause explains it
  proof: z.strictObject({
    rows: z.array(z.strictObject({ id: NonEmptyStringSchema, why: NonEmptyStringSchema })).min(1),
    runs: z.array(NonEmptyStringSchema).default([]),
    sessions: z.array(NonEmptyStringSchema).default([]),
    comments: z.array(NonEmptyStringSchema).default([]),
  }),
  // null when no change is proposed: a cause not proven, or one only a person can fix
  solution: z
    .strictObject({
      // the file the change is to, from its repo's root
      file: NonEmptyStringSchema,
      // a unified diff of that file
      diff: NonEmptyStringSchema,
    })
    .nullable(),
});

const fixFields = {
  // the one metric this fix is for; a fix for two metrics is two rows
  metric: SlugSchema,
  repo: NonEmptyStringSchema,
  kind: z.enum(FIX_KINDS),
  state: z.enum(FIX_STATES),
  details: FixDetailsSchema,
};

// One fix a fix step proposes: the metric rows it explains, by their audit_metrics ids.
export const FixRowSchema = z
  .strictObject({ ...fixFields, rows: z.array(NonEmptyStringSchema).min(1) })
  .refine((fix) => fix.state !== "need approval" || fix.details.solution !== null, {
    path: ["details", "solution"],
    message: "a fix that needs approval proposes a change",
  })
  // nothing applies a fix yet, so no fix step may claim one is safe to apply on its own
  .refine((fix) => fix.state !== "auto", {
    path: ["state"],
    message: "a fix step states need approval or not clear, never auto",
  })
  // a proof line for every row, and for no other, so dropping a row never empties the proof
  .superRefine((fix, context) => {
    const proved = new Set(fix.details.proof.rows.map((row) => row.id));
    const missing = fix.rows.filter((id) => !proved.has(id));
    const extra = [...proved].filter((id) => !fix.rows.includes(id));
    if (missing.length === 0 && extra.length === 0) return;
    context.addIssue({
      code: "custom",
      path: ["details", "proof", "rows"],
      message: `proof.rows names every row of rows and no other; missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"}`,
    });
  });
export type FixRow = z.infer<typeof FixRowSchema>;

// What every fix step, and the merge agent, finishes with: audit.fixes.v1.
export const AuditFixesSchema = z.strictObject({ fixes: z.array(FixRowSchema) });

// A saved fix with its rows and where its decisions stand: open until a person accepts
// (approved) or rejects it.
export const StoredFixSchema = z.strictObject({
  ...fixFields,
  id: NonEmptyStringSchema,
  auditRunId: NonEmptyStringSchema,
  project: SlugSchema,
  rows: z.array(NonEmptyStringSchema),
  decision: z.enum(["open", "approved", "rejected"]),
  createdAt: z.iso.datetime(),
});
export type StoredFix = z.infer<typeof StoredFixSchema>;

// A failed metric row a weekly audit looks at: the run is the run its audit measured.
export const FailedRowSchema = z.strictObject({
  id: NonEmptyStringSchema,
  metric: SlugSchema,
  workflow: NonEmptyStringSchema,
  stage: z.string(),
  repo: z.string(),
  run: NonEmptyStringSchema,
  value: z.number().nullable(),
  details: z.json().nullable(),
});
export type FailedRow = z.infer<typeof FailedRowSchema>;

// A weekly audit run's inputs.
export const WeeklyAuditInputSchema = z.strictObject({
  audit: SlugSchema,
  type: z.literal("weekly"),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  workflows: z.array(SlugSchema).min(1),
  fixFor: z.array(SlugSchema).min(1),
  // the fix steps' node ids, so the recorder knows whose output is a fix list
  fixSteps: z.array(NonEmptyStringSchema),
});
export type WeeklyAuditInput = z.infer<typeof WeeklyAuditInputSchema>;

const MetricRowSchema = z
  .strictObject({
    // the stage or exec node a "*" stage metric measured, e.g. implement or run_tests: a node id
    // may hold _ and capitals, which a stage name may not
    stage: NonEmptyStringSchema.optional(),
    // the repo a per-repo metric measured, e.g. web
    repo: NonEmptyStringSchema.optional(),
    // null when this row could not be measured; reason says why
    value: z.number().nullable(),
    reason: NonEmptyStringSchema.optional(),
    // there was nothing to measure, such as no changed lines: stored as skipped, not not_measured
    skip: z.boolean().optional(),
    details: z.json().optional(),
  })
  .refine((row) => (row.value === null) === (row.reason !== undefined), {
    path: ["reason"],
    message: "a row has a value, or a null value and a reason",
  })
  .refine((row) => row.skip !== true || row.value === null, {
    path: ["skip"],
    message: "a skipped row has a null value",
  });
export type MetricRow = z.infer<typeof MetricRowSchema>;

// What a metric node returns: one row, or one per stage or repo.
export const MetricOutputSchema = z.union([MetricRowSchema, z.array(MetricRowSchema).min(1)]);

// One pass of one node of the measured run: a node inside a loop has one per pass.
const PassSchema = z.strictObject({
  // the node's ids from the top of the workflow, joined by ".", e.g. qa-loop.qa
  path: NonEmptyStringSchema,
  // the kind of node, from its workflow.node.started event: duration rows exec nodes and stages
  nodeType: NodeTypeSchema,
  stage: SlugSchema.optional(),
  // how the pass ended, or running when no end was recorded
  status: NonEmptyStringSchema,
  start: z.iso.datetime(),
  end: z.iso.datetime().nullable(),
});
export type Pass = z.infer<typeof PassSchema>;

// The run an audit measures, handed to every metric as inputs.run.
export const MeasuredRunSchema = z.strictObject({
  id: NonEmptyStringSchema,
  name: SlugSchema,
  workflow: NonEmptyStringSchema,
  status: z.enum(["completed", "failed"]),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime(),
  // each top-level node by its id: how it ended and what it returned
  nodes: z.record(
    NonEmptyStringSchema,
    z.strictObject({
      status: NonEmptyStringSchema,
      stage: SlugSchema.optional(),
      output: z.json().optional(),
    }),
  ),
  // from the events, since the state keeps only a loop's last pass
  passes: z.array(PassSchema),
});
export type MeasuredRun = z.infer<typeof MeasuredRunSchema>;

// What a metric's code is handed: the measured run and its needed stages' outputs.
export const MetricInputSchema = z.strictObject({
  run: MeasuredRunSchema,
  // each needed stage's output, by its node id
  needs: z.record(NonEmptyStringSchema, z.json()),
});
export type MetricInput = z.infer<typeof MetricInputSchema>;

// What the recording subscriber needs to judge one metric's rows.
const JudgedMetricSchema = z.strictObject({
  name: SlugSchema,
  limit: z.number(),
  prefer: z.enum(["higher", "lower"]),
  // the stage a metric scoped to one named stage measures; absent for "*" and workflow metrics
  stage: SlugSchema.optional(),
  // the node ids of the stages it needs, so a failed one can say why the metric never ran
  needs: z.array(NonEmptyStringSchema).optional(),
});
export type JudgedMetric = z.infer<typeof JudgedMetricSchema>;

// An audit run's inputs. The measured run itself is the workflow's `run` input default, so the
// agent's first prompt, which carries these inputs, stays small.
export const AuditRunInputSchema = z.strictObject({
  audit: SlugSchema,
  forRun: NonEmptyStringSchema,
  // the measured run's workflow
  workflow: NonEmptyStringSchema,
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  metrics: z.array(JudgedMetricSchema),
  // the audit's metrics the builder left out, each with why
  skipped: z.array(
    z.strictObject({
      metric: SlugSchema,
      stage: SlugSchema.optional(),
      reason: NonEmptyStringSchema,
    }),
  ),
});
export type AuditRunInput = z.infer<typeof AuditRunInputSchema>;

export const AuditRunSchema = z.strictObject({
  id: NonEmptyStringSchema,
  // the audit's own run
  runId: NonEmptyStringSchema,
  project: SlugSchema,
  audit: SlugSchema,
  // the run a per-run audit measured; '' for a weekly audit
  forRun: z.string(),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  // Set from the audit run's own workflow.completed or workflow.failed. A cancelled audit run,
  // or one whose session died, records neither, so its row stays running: read running as
  // "not settled", and check the audit run's own status before taking it as still going.
  status: z.enum(["running", "complete", "partial", "failed"]),
  createdAt: z.iso.datetime(),
});
export type AuditRun = z.infer<typeof AuditRunSchema>;

export const AuditRunDraftSchema = AuditRunSchema.omit({ id: true, status: true, createdAt: true });
export type AuditRunDraft = z.infer<typeof AuditRunDraftSchema>;

export const AuditMetricSchema = z.strictObject({
  // '' when the metric is not per repo
  repo: z.string(),
  metric: SlugSchema,
  workflow: NonEmptyStringSchema,
  // '' for a workflow metric
  stage: z.string(),
  value: z.number().nullable(),
  // skipped: nothing to measure; not_measured: it could not be measured, so the audit is partial
  status: z.enum(["passed", "failed", "skipped", "not_measured"]),
  reason: z.string().nullable(),
  details: z.json().nullable(),
});
export type AuditMetric = z.infer<typeof AuditMetricSchema>;

// A value equal to the limit passes.
export const judgeValue = (
  value: number | null,
  limit: number,
  prefer: JudgedMetric["prefer"],
): AuditMetric["status"] => {
  if (value === null) return "not_measured";
  const passed = prefer === "higher" ? value >= limit : value <= limit;
  return passed ? "passed" : "failed";
};
