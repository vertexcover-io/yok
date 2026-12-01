import * as z from "zod";
import { NonEmptyStringSchema } from "./contracts.ts";

export type MetricInfo = Readonly<{
  unit: "percent" | "count" | "seconds";
  better: "higher" | "lower";
  // a project's own limit replaces it; null is charted and never flagged
  limit: number | null;
}>;

export const TEST_AUDIT_METRIC_NAMES = [
  "coverage",
  "coverageChanged",
  "testCount",
  "testTime",
  "flakyTests",
  "duplicates",
  "duplicatesPct",
  "health",
] as const;
export type TestAuditMetric = (typeof TEST_AUDIT_METRIC_NAMES)[number];

// Percent is stored 0-100 and time in seconds.
export const TEST_AUDIT_METRICS = {
  coverage: { unit: "percent", better: "higher", limit: 80 },
  coverageChanged: { unit: "percent", better: "higher", limit: 80 },
  testCount: { unit: "count", better: "higher", limit: null },
  testTime: { unit: "seconds", better: "lower", limit: 240 },
  flakyTests: { unit: "count", better: "lower", limit: 0 },
  duplicates: { unit: "count", better: "lower", limit: 0 },
  duplicatesPct: { unit: "percent", better: "lower", limit: 2 },
  health: { unit: "percent", better: "higher", limit: 100 },
} as const satisfies Readonly<Record<TestAuditMetric, MetricInfo>>;

// failing: a test that fails on every run, unlike flaky
export const TEST_AUDIT_PROBLEM_TYPES = ["duplicates", "flaky", "slow", "failing"] as const;
export type TestAuditProblemType = (typeof TEST_AUDIT_PROBLEM_TYPES)[number];

export const TEST_TYPES = ["unit", "integration", "e2e"] as const;
const COUNTED_FIELDS = ["all", ...TEST_TYPES, "seconds", "coverage", "coverageChanged"] as const;
type CountedField = (typeof COUNTED_FIELDS)[number];
const CountSchema = z.int().nonnegative().nullable();
const PercentSchema = z.number().min(0).max(100).nullable();
// file and name make a result's id, as they always have
const AuditTestSchema = z.strictObject({
  command: NonEmptyStringSchema,
  file: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  // file | outer > inner > leaf: the name CI logs and local reports share, for matching only
  key: NonEmptyStringSchema,
});

const AuditTestsRepoShape = z.strictObject({
  repo: NonEmptyStringSchema,
  // every test command the audit ran, saved as how its metrics were measured
  commands: z.array(
    z.strictObject({
      name: NonEmptyStringSchema,
      runner: NonEmptyStringSchema.nullable(),
      run: NonEmptyStringSchema,
      tests: CountSchema,
      seconds: z.number().nonnegative().nullable(),
    }),
  ),
  tests: z.strictObject({
    all: CountSchema,
    unit: CountSchema,
    integration: CountSchema,
    e2e: CountSchema,
  }),
  seconds: z.number().nonnegative().nullable(),
  coverage: PercentSchema,
  coverageChanged: PercentSchema,
  // what the test did in each run, in run order
  flaky: z.array(
    AuditTestSchema.extend({
      runs: z.array(z.enum(["pass", "fail", "skip", "missing"])).min(2),
      // local: mixed in the 3 local runs; ci: failed a CI first try and passed its re-run
      source: z.enum(["local", "ci"]),
      // for a ci one: each PR whose re-run proved it, and that run's first try
      ci: z
        .array(
          z.strictObject({
            pr: z.int().positive(),
            url: NonEmptyStringSchema,
            sha: NonEmptyStringSchema,
          }),
        )
        .optional(),
    }),
  ),
  failing: z.array(AuditTestSchema.extend({ message: z.string() })),
  slow: z.array(
    z.strictObject({
      file: NonEmptyStringSchema,
      seconds: z.number().nonnegative(),
      share: z.number().min(0).max(1),
    }),
  ),
  // why each null above was not measured
  notMeasured: z.partialRecord(z.enum(COUNTED_FIELDS), NonEmptyStringSchema),
  // the steps that broke; any one makes the audit partial
  errors: z.array(NonEmptyStringSchema),
});

const countedValue = (
  repo: z.infer<typeof AuditTestsRepoShape>,
  field: CountedField,
): number | null =>
  field === "seconds" || field === "coverage" || field === "coverageChanged"
    ? repo[field]
    : repo.tests[field];

export const AuditTestsRepoSchema = AuditTestsRepoShape.refine(
  (repo) =>
    COUNTED_FIELDS.every(
      (field) => countedValue(repo, field) !== null || repo.notMeasured[field] !== undefined,
    ),
  "every null value has its reason in notMeasured",
);
export type AuditTestsRepo = z.infer<typeof AuditTestsRepoSchema>;

// What sort-tests hands audit-sort, the fix stage and audit-publish.
export const AuditTestsSchema = z.strictObject({ repos: z.array(AuditTestsRepoSchema).min(1) });
export type AuditTests = z.infer<typeof AuditTestsSchema>;

// One merged pull request yok opened, judged on the first try of the CI run on its last commit.
export const HealthPrSchema = z.strictObject({
  pr: z.int().positive(),
  url: NonEmptyStringSchema,
  title: z.string(),
  mergedAt: z.iso.datetime({ offset: true }),
  result: z.enum(["green", "red", "not_checked"]),
  // why a PR was not checked, or what made it red when no test did
  reason: z.string().nullable(),
  // the red first try's CI run page
  ci: z.string().nullable(),
  // the failing tests' keys; null when the PR is red and the log named none
  failed: z.array(NonEmptyStringSchema).nullable(),
  // tests that failed on a first try and passed on a re-run of the same commit
  flaky: z.array(NonEmptyStringSchema),
  flakyOn: z.string().nullable(),
});
export type HealthPr = z.infer<typeof HealthPrSchema>;

// A test CI proved flaky, with the parts of its key the sort matches on.
export const CiFlakySchema = z.strictObject({
  key: NonEmptyStringSchema,
  file: z.string().nullable(),
  path: z.array(z.string()).nullable(),
  leaf: NonEmptyStringSchema,
  pr: z.int().positive(),
  url: NonEmptyStringSchema,
  sha: NonEmptyStringSchema,
});
export type CiFlaky = z.infer<typeof CiFlakySchema>;

export const HealthRepoSchema = z.strictObject({
  repo: NonEmptyStringSchema,
  provider: NonEmptyStringSchema,
  // no_data: no yok PR merged, or none could be checked
  status: z.enum(["measured", "not_measured", "no_data"]),
  reason: z.string().nullable(),
  // green / (green + red), 0-100
  value: z.number().min(0).max(100).nullable(),
  green: z.int().nonnegative(),
  red: z.int().nonnegative(),
  notChecked: z.int().nonnegative(),
  prs: z.array(HealthPrSchema),
  flaky: z.array(CiFlakySchema),
});
export type HealthRepo = z.infer<typeof HealthRepoSchema>;

export const HealthOutputSchema = z.strictObject({ repos: z.array(HealthRepoSchema) });
export type HealthOutput = z.infer<typeof HealthOutputSchema>;

// A periodic audit of one project. The period is the window it looks at, of any length.
export const AuditRunSchema = z.strictObject({
  id: NonEmptyStringSchema,
  runId: NonEmptyStringSchema,
  project: NonEmptyStringSchema,
  audit: z.enum(["test", "qa", "review"]),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  // repo name to the commit audited, such as { web: "8c38b2c" }
  commits: z.record(z.string(), NonEmptyStringSchema),
  status: z.enum(["running", "complete", "partial", "failed"]),
  createdAt: z.iso.datetime(),
});
export type AuditRun = z.infer<typeof AuditRunSchema>;
export type AuditName = AuditRun["audit"];

export const AuditStartSchema = AuditRunSchema.omit({
  id: true,
  status: true,
  createdAt: true,
}).refine((start) => Date.parse(start.periodStart) < Date.parse(start.periodEnd), {
  message: "periodStart must be before periodEnd",
  path: ["periodStart"],
});
export type AuditStart = z.infer<typeof AuditStartSchema>;

export const AuditMetricSchema = z.strictObject({
  repo: NonEmptyStringSchema,
  // a new audit adds its own names beside the test audit's
  metric: z.enum(TEST_AUDIT_METRIC_NAMES),
  // '' for the whole suite, else a layer such as unit or e2e, or a code area such as packages/sdk
  scope: z.string(),
  // no_data: measured, and there was nothing to count, such as no merge in the week
  status: z.enum(["measured", "not_measured", "no_data"]),
  reason: z.string().nullable(),
  value: z.number().nullable(),
  // how the value was measured
  how: z.record(z.string(), z.json()),
  // the list behind the value, such as Health's one row per pull request
  details: z.json().nullable().default(null),
});
export type AuditMetric = z.infer<typeof AuditMetricSchema>;

export const AuditResultSchema = z.strictObject({
  // AUDIT_RUN_ID:repo:problemType:slug, chosen by the caller so a retried publish names the
  // same finding again
  id: NonEmptyStringSchema,
  repo: NonEmptyStringSchema,
  problemType: z.enum(TEST_AUDIT_PROBLEM_TYPES),
  state: z.enum(["auto_fixed", "needs_approval", "needs_work"]),
  title: NonEmptyStringSchema,
  proof: z.record(z.string(), z.json()),
  fix: z
    .strictObject({
      summary: NonEmptyStringSchema,
      diff: z.string().optional(),
      prompt: z.string().optional(),
      commit: z.string().optional(),
      pr: z.string().optional(),
      // why the apply run could not apply or revert it
      error: z.string().optional(),
      // when setFix last wrote commit, pr or error
      at: z.iso.datetime().optional(),
    })
    .nullable(),
});
export type AuditResult = z.infer<typeof AuditResultSchema>;
export type AuditFix = NonNullable<AuditResult["fix"]>;

// What the apply run writes onto a result's fix: what it applied, or why it could not. clear
// removes all of it after a revert.
export const AuditFixPatchSchema = z.union([
  z.strictObject({ clear: z.literal(true) }),
  z
    .strictObject({
      commit: NonEmptyStringSchema.optional(),
      pr: NonEmptyStringSchema.optional(),
      error: NonEmptyStringSchema.optional(),
    })
    .refine(
      (patch) => Object.values(patch).some((value) => value !== undefined),
      "a fix patch sets commit, pr or error",
    ),
]);
export type AuditFixPatch = z.infer<typeof AuditFixPatchSchema>;

// What a finished audit publishes; a retried publish sends the whole report again.
export const AuditReportSchema = z.strictObject({
  status: z.enum(["complete", "partial", "failed"]),
  metrics: z.array(AuditMetricSchema),
  results: z.array(AuditResultSchema),
});
export type AuditReport = z.infer<typeof AuditReportSchema>;

export type AuditRecord = Readonly<{
  run: AuditRun;
  metrics: readonly AuditMetric[];
  results: readonly AuditResult[];
}>;

// from and to keep the audit runs whose period lies inside them; limit keeps the newest
export type AuditRunFilter = Readonly<{ from?: string; to?: string; limit?: number }>;

// A person's choice on a result; the newest is the result's decision.
export const AUDIT_CLICK_TYPES = ["accepted", "rejected", "undone"] as const;
// Written by yok, who "yok", when it starts the apply run that acts on the newest click.
export const AUDIT_RUN_START_TYPES = ["apply_started", "revert_started"] as const;

const eventFields = {
  resultId: NonEmptyStringSchema,
  who: NonEmptyStringSchema,
  payload: z.union([z.strictObject({ feedback: NonEmptyStringSchema }), z.strictObject({})]),
};
const clickFields = { ...eventFields, type: z.enum(AUDIT_CLICK_TYPES), startedRunId: z.null() };
const runStartFields = {
  ...eventFields,
  type: z.enum(AUDIT_RUN_START_TYPES),
  who: z.literal("yok"),
};
const stamp = { id: z.uuid(), ts: z.iso.datetime() };

// Append-only: a later click or run start is a new event.
export const AuditResultEventSchema = z.union([
  z.strictObject({ ...stamp, ...clickFields }),
  // startedRunId turns null when that run is removed
  z.strictObject({ ...stamp, ...runStartFields, startedRunId: NonEmptyStringSchema.nullable() }),
]);
export type AuditResultEvent = z.infer<typeof AuditResultEventSchema>;

export const AuditResultEventDraftSchema = z.union([
  z.strictObject(clickFields),
  z.strictObject({ ...runStartFields, startedRunId: NonEmptyStringSchema }),
]);
export type AuditResultEventDraft = z.infer<typeof AuditResultEventDraftSchema>;

// A result an apply run owes work: apply its fix, or revert the commit it applied.
export type AuditPendingWork = Readonly<{
  auditRunId: string;
  result: AuditResult;
  event: AuditResultEvent;
  action: "apply" | "revert";
}>;

// A result handed to an apply run that has written nothing for it since: started is the result's
// newest apply_started or revert_started.
export type AuditAwaitingOutcome = Readonly<{ result: AuditResult; started: AuditResultEvent }>;
