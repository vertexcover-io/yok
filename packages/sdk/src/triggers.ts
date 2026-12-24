import * as z from "zod";
import { AbsolutePathSchema, NonEmptyStringSchema, SlugSchema } from "./contracts.ts";

const idFields = {
  id: SlugSchema,
  // the workflow's or audit's name, unique per project
  name: SlugSchema,
  createdAt: z.iso.datetime(),
};

const timingFields = {
  cron: NonEmptyStringSchema,
  timezone: NonEmptyStringSchema,
  nextFireAt: z.iso.datetime(),
};

const scheduleFields = {
  ...timingFields,
  config: AbsolutePathSchema.nullable(),
};

// Only the schedule is stored; the workflow file is read again at every firing.
export const CronTriggerSchema = z.strictObject({
  ...idFields,
  ...scheduleFields,
  kind: z.literal("cron"),
  project: SlugSchema,
  // a shipped workflow's name, or the absolute path of a workflow file
  workflow: NonEmptyStringSchema,
});

const auditFields = {
  project: SlugSchema,
  // yok's audit by name, or the absolute path of the project's audit file
  audit: NonEmptyStringSchema,
  // the audit's workflows when it was added
  workflows: z.array(SlugSchema).min(1),
};

// Starts its audit for each run of WORKFLOWS that passes or fails after the trigger was added.
const RunEndTriggerSchema = z.strictObject({
  ...idFields,
  ...auditFields,
  kind: z.literal("run-end"),
});

// At each slot, starts its audit for each run of WORKFLOWS that ended that day or the day before
// and whose PR has an outside comment; once per run, as a run-end trigger.
const AuditCronTriggerSchema = z.strictObject({
  ...idFields,
  ...auditFields,
  ...timingFields,
  kind: z.literal("audit-cron"),
});

// At each slot, starts its weekly audit once, for the 7 days before the slot.
const AuditWeeklyTriggerSchema = z.strictObject({
  ...idFields,
  ...auditFields,
  ...timingFields,
  kind: z.literal("audit-weekly"),
});

export const TriggerSchema = z.discriminatedUnion("kind", [
  CronTriggerSchema,
  RunEndTriggerSchema,
  AuditCronTriggerSchema,
  AuditWeeklyTriggerSchema,
]);
export type Trigger = z.infer<typeof TriggerSchema>;
export type CronTrigger = z.infer<typeof CronTriggerSchema>;
export type RunEndTrigger = z.infer<typeof RunEndTriggerSchema>;
export type AuditCronTrigger = z.infer<typeof AuditCronTriggerSchema>;
// A trigger that fires at cron slots: a workflow's, or an audit's.
export type AuditWeeklyTrigger = z.infer<typeof AuditWeeklyTriggerSchema>;
export type ScheduledTrigger = CronTrigger | AuditCronTrigger | AuditWeeklyTrigger;
export type TriggerDraft =
  | Omit<CronTrigger, "id" | "createdAt">
  | Omit<RunEndTrigger, "id" | "createdAt">
  | Omit<AuditCronTrigger, "id" | "createdAt">
  | Omit<AuditWeeklyTrigger, "id" | "createdAt">;

export const FireSchema = z.strictObject({
  triggerId: SlugSchema,
  // the cron time this firing is for; for a run-end fire, when the audited run ended
  slot: z.iso.datetime(),
  // starting: a run-end or audit-cron fire whose audit is being started, set started or failed once it is
  status: z.enum(["starting", "started", "skipped", "failed"]),
  reason: z.string().optional(),
  // the run a run-end or audit-cron fire audited
  forRun: z.string().optional(),
  runId: z.string().optional(),
  runName: z.string().optional(),
  at: z.iso.datetime(),
});
export type Fire = z.infer<typeof FireSchema>;
