import { randomBytes } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Result } from "../contracts.ts";
import type { ITriggerRepository } from "../repositories.ts";
import * as tables from "../schema.ts";
import {
  type Fire,
  FireSchema,
  type Trigger,
  type TriggerDraft,
  TriggerSchema,
} from "../triggers.ts";
import { type Db, IMMEDIATE, now } from "./common.ts";

type TriggerRow = typeof tables.triggers.$inferSelect;

// The row as its kind's trigger, without the other kind's empty columns.
const toTrigger = (row: TriggerRow): Trigger => {
  const { id, project, name, kind, createdAt } = row;
  if (kind === "audit-cron" || kind === "audit-weekly") {
    return TriggerSchema.parse({
      id,
      project,
      name,
      kind,
      createdAt,
      audit: row.audit,
      workflows: row.workflows,
      cron: row.cron,
      timezone: row.timezone,
      nextFireAt: row.nextFireAt,
    });
  }
  if (kind === "run-end") {
    return TriggerSchema.parse({
      id,
      project,
      name,
      kind,
      createdAt,
      audit: row.audit,
      workflows: row.workflows,
    });
  }
  const { workflow, config, cron, timezone, nextFireAt } = row;
  return TriggerSchema.parse({
    id,
    project,
    name,
    kind,
    createdAt,
    workflow,
    config,
    cron,
    timezone,
    nextFireAt,
  });
};

// What the trigger starts: its workflow, or its audit.
const findTarget = (trigger: TriggerDraft): string =>
  trigger.kind === "cron" ? trigger.workflow : trigger.audit;

// Every column, the other kind's null, so a save replaces the whole row.
const toRow = (trigger: Trigger) => ({
  workflow: null,
  config: null,
  cron: null,
  timezone: null,
  nextFireAt: null,
  audit: null,
  workflows: null,
  ...trigger,
});

const toFire = ({
  reason,
  runId,
  runName,
  forRun,
  ...fire
}: typeof tables.triggerFires.$inferSelect): Fire =>
  FireSchema.parse({
    ...fire,
    ...(reason === null ? {} : { reason }),
    ...(runId === null ? {} : { runId }),
    ...(runName === null ? {} : { runName }),
    ...(forRun === null ? {} : { forRun }),
  });

// In one project, a name belongs to one workflow or audit, and each of those to one name.
const isClash = (stored: Trigger, draft: TriggerDraft): boolean =>
  (stored.name === draft.name) !==
  (stored.kind === draft.kind && findTarget(stored) === findTarget(draft));

// A run-end trigger audits runs that end after it was saved with its workflows, so widening them
// re-dates it: else every past run of an added workflow would be audited at once.
const keepsCreatedAt = (stored: Trigger, draft: TriggerDraft): boolean =>
  stored.kind !== "run-end" ||
  draft.kind !== "run-end" ||
  stored.workflows.join("\n") === draft.workflows.join("\n");

const saveTriggerIn = (db: Db, draft: TriggerDraft, at: string): Result<Trigger, Trigger> =>
  db.transaction((tx): Result<Trigger, Trigger> => {
    const inProject = tx
      .select()
      .from(tables.triggers)
      .where(eq(tables.triggers.project, draft.project))
      .all()
      .map(toTrigger);
    const clash = inProject.find((stored) => isClash(stored, draft));
    if (clash !== undefined) return { ok: false, error: clash };
    const existing = inProject.find((stored) => stored.name === draft.name);
    const trigger = TriggerSchema.parse({
      ...draft,
      id: existing?.id ?? `t-${randomBytes(4).toString("hex")}`,
      createdAt:
        existing !== undefined && keepsCreatedAt(existing, draft) ? existing.createdAt : at,
    });
    if (existing === undefined) {
      tx.insert(tables.triggers)
        .values({ ...toRow(trigger), updatedAt: at })
        .run();
    } else {
      tx.update(tables.triggers)
        .set({ ...toRow(trigger), updatedAt: at })
        .where(eq(tables.triggers.id, trigger.id))
        .run();
    }
    return { ok: true, value: trigger };
  }, IMMEDIATE);

// A removed trigger's fire log went with it, so its late fire is dropped, not refused: a
// foreign-key error would abort the rest of the tick.
const appendFireIn = (db: Db, fire: Fire): void =>
  db.transaction((tx) => {
    const held = tx
      .select({ id: tables.triggers.id })
      .from(tables.triggers)
      .where(eq(tables.triggers.id, fire.triggerId))
      .get();
    if (held !== undefined) tx.insert(tables.triggerFires).values(fire).run();
  }, IMMEDIATE);

// Inserts the fire for its trigger and run unless one is stored, or the trigger was removed.
const claimRunEndIn = (db: Db, fire: Fire): boolean =>
  db.transaction((tx) => {
    const held = tx
      .select({ id: tables.triggers.id })
      .from(tables.triggers)
      .where(eq(tables.triggers.id, fire.triggerId))
      .get();
    if (held === undefined) return false;
    return (
      tx.insert(tables.triggerFires).values(fire).onConflictDoNothing().returning().all().length > 0
    );
  }, IMMEDIATE);

export const triggerRepository = (db: Db): ITriggerRepository => ({
  list: async () => db.select().from(tables.triggers).all().map(toTrigger),
  find: async (project, name) => {
    const row = db
      .select()
      .from(tables.triggers)
      .where(and(eq(tables.triggers.project, project), eq(tables.triggers.name, name)))
      .get();
    return row === undefined ? undefined : toTrigger(row);
  },
  save: async (draft) => saveTriggerIn(db, draft, now()),
  remove: async (id) =>
    db
      .delete(tables.triggers)
      .where(eq(tables.triggers.id, id))
      .returning({ id: tables.triggers.id })
      .all().length > 0,
  // Matching the cron and timezone read leaves alone a trigger re-saved since (ADR 0023). A
  // workflow's and an audit's schedule move on alike.
  setNextFireAt: async (trigger, nextFireAt) =>
    db
      .update(tables.triggers)
      .set({ nextFireAt })
      .where(
        and(
          eq(tables.triggers.id, trigger.id),
          eq(tables.triggers.cron, trigger.cron),
          eq(tables.triggers.timezone, trigger.timezone),
        ),
      )
      .returning({ id: tables.triggers.id })
      .all().length > 0,
  appendFire: async (fire) => appendFireIn(db, FireSchema.parse(fire)),
  claimRunEnd: async (fire) => claimRunEndIn(db, FireSchema.parse(fire)),
  settleRunEnd: async ({ triggerId, forRun, status, reason, runId, runName }) => {
    db.update(tables.triggerFires)
      .set({ status, reason: reason ?? null, runId: runId ?? null, runName: runName ?? null })
      .where(
        and(
          eq(tables.triggerFires.triggerId, triggerId),
          eq(tables.triggerFires.forRun, forRun ?? ""),
        ),
      )
      .run();
  },
  // By rowid, not at: the tick writes a missed-slots fire and its firing with one at.
  readFires: async (triggerId, limit) =>
    db
      .select()
      .from(tables.triggerFires)
      .where(eq(tables.triggerFires.triggerId, triggerId))
      .orderBy(desc(sql`rowid`))
      .limit(limit)
      .all()
      .map(toFire)
      .toReversed(),
  importTrigger: async (trigger) =>
    db
      .insert(tables.triggers)
      .values({ ...toRow(trigger), updatedAt: now() })
      .onConflictDoNothing()
      .returning({ id: tables.triggers.id })
      .all().length > 0
      ? { ok: true, value: undefined }
      : { ok: false, error: `trigger ${trigger.id} is already stored` },
});
