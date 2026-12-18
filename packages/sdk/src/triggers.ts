import * as z from "zod";
import { AbsolutePathSchema, NonEmptyStringSchema, SlugSchema } from "./contracts.ts";

const idFields = {
  id: SlugSchema,
  // the workflow's or audit's name, unique per project
  name: SlugSchema,
  createdAt: z.iso.datetime(),
};

const scheduleFields = {
  config: AbsolutePathSchema.nullable(),
  cron: NonEmptyStringSchema,
  timezone: NonEmptyStringSchema,
  nextFireAt: z.iso.datetime(),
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

// Starts its audit for each run of WORKFLOWS that passes or fails after the trigger was added.
const RunEndTriggerSchema = z.strictObject({
  ...idFields,
  kind: z.literal("run-end"),
  project: SlugSchema,
  // yok's audit by name, or the absolute path of the project's audit file
  audit: NonEmptyStringSchema,
  // the audit's workflows when it was added
  workflows: z.array(SlugSchema).min(1),
});

export const TriggerSchema = z.discriminatedUnion("kind", [CronTriggerSchema, RunEndTriggerSchema]);
export type Trigger = z.infer<typeof TriggerSchema>;
export type CronTrigger = z.infer<typeof CronTriggerSchema>;
export type RunEndTrigger = z.infer<typeof RunEndTriggerSchema>;
export type TriggerDraft =
  | Omit<CronTrigger, "id" | "createdAt">
  | Omit<RunEndTrigger, "id" | "createdAt">;

// Saved in triggers.json before triggers named a project. yok import-files moves each one to
// the project at its cwd; the server neither reads nor fires it.
export const LegacyTriggerSchema = z.strictObject({
  ...idFields,
  ...scheduleFields,
  workflowPath: AbsolutePathSchema,
  cwd: AbsolutePathSchema,
});
export type LegacyTrigger = z.infer<typeof LegacyTriggerSchema>;

export const FireSchema = z.strictObject({
  triggerId: SlugSchema,
  // the cron time this firing is for; for a run-end fire, when the audited run ended
  slot: z.iso.datetime(),
  // starting: a run-end fire whose audit is being started, set started or failed once it is
  status: z.enum(["starting", "started", "skipped", "failed"]),
  reason: z.string().optional(),
  // the run a run-end fire audited
  forRun: z.string().optional(),
  runId: z.string().optional(),
  runName: z.string().optional(),
  at: z.iso.datetime(),
});
export type Fire = z.infer<typeof FireSchema>;
