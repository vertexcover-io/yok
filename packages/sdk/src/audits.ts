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

// audits/*.yaml. yok's own audits are started by name, a project's by its file's path.
export const AuditSchema = z
  .strictObject({
    // what audit_runs.audit stores and audit run names start with
    name: SlugSchema,
    type: z.enum(["per-run", "weekly"]),
    trigger: z.union([RunEndTriggerBlockSchema, AuditCronTriggerBlockSchema]).optional(),
    workflows: z.array(SlugSchema).min(1),
    // a metric by name, one by name with its own limit, or one written here in full
    metrics: z
      .array(
        z.union([SlugSchema, z.strictObject({ id: SlugSchema, limit: z.number() }), MetricSchema]),
      )
      .min(1),
  })
  // each metric is one node of the audit run, by its name
  .superRefine((audit, ctx) => {
    const names = audit.metrics.map(refName);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice === undefined) return;
    ctx.addIssue({
      code: "custom",
      path: ["metrics"],
      message: `audit ${audit.name} names metric ${twice} twice`,
    });
  });
export type Audit = z.infer<typeof AuditSchema>;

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
