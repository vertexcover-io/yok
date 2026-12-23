import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  type AuditMetric,
  AuditMetricSchema,
  type AuditRun,
  type AuditRunDraft,
  AuditRunSchema,
} from "../audits.ts";
import type { IAuditRepository } from "../repositories.ts";
import * as tables from "../schema.ts";
import { type Db, IMMEDIATE, now } from "./common.ts";

const toAuditRun = ({
  updatedAt: _updatedAt,
  ...row
}: typeof tables.auditRuns.$inferSelect): AuditRun => AuditRunSchema.parse(row);

const toAuditMetric = ({
  id: _id,
  auditRunId: _auditRunId,
  createdAt: _createdAt,
  ...row
}: typeof tables.auditMetrics.$inferSelect): AuditMetric => AuditMetricSchema.parse(row);

const newId = (prefix: string): string => `${prefix}-${randomBytes(4).toString("hex")}`;

const startIn = (db: Db, draft: AuditRunDraft, at: string): AuditRun =>
  db.transaction((tx) => {
    const { auditRuns } = tables;
    tx.delete(auditRuns)
      .where(
        and(
          eq(auditRuns.project, draft.project),
          eq(auditRuns.audit, draft.audit),
          eq(auditRuns.forRun, draft.forRun),
          eq(auditRuns.periodStart, draft.periodStart),
          eq(auditRuns.periodEnd, draft.periodEnd),
        ),
      )
      .run();
    const row = { ...draft, id: newId("a"), status: "running" as const, createdAt: at };
    tx.insert(auditRuns)
      .values({ ...row, updatedAt: at })
      .run();
    return AuditRunSchema.parse(row);
  }, IMMEDIATE);

const saveMetricsIn = (
  db: Db,
  auditRunId: string,
  metrics: readonly AuditMetric[],
  at: string,
): void =>
  db.transaction((tx) => {
    const { auditMetrics } = tables;
    for (const metric of metrics) {
      const row = { ...AuditMetricSchema.parse(metric), auditRunId, createdAt: at };
      tx.insert(auditMetrics)
        .values({ ...row, id: newId("m") })
        .onConflictDoUpdate({
          target: [
            auditMetrics.auditRunId,
            auditMetrics.repo,
            auditMetrics.metric,
            auditMetrics.workflow,
            auditMetrics.stage,
          ],
          set: row,
        })
        .run();
    }
  }, IMMEDIATE);

export const auditRepository = (db: Db): IAuditRepository => ({
  start: async (draft) => startIn(db, draft, now()),
  findByRun: async (runId) => {
    const row = db.select().from(tables.auditRuns).where(eq(tables.auditRuns.runId, runId)).get();
    return row === undefined ? undefined : toAuditRun(row);
  },
  hasAudit: async (project, audit, forRun) =>
    db
      .select({ id: tables.auditRuns.id })
      .from(tables.auditRuns)
      .where(
        and(
          eq(tables.auditRuns.project, project),
          eq(tables.auditRuns.audit, audit),
          eq(tables.auditRuns.forRun, forRun),
        ),
      )
      .get() !== undefined,
  saveMetrics: async (auditRunId, metrics) => saveMetricsIn(db, auditRunId, metrics, now()),
  finish: async (auditRunId, status) => {
    db.update(tables.auditRuns).set({ status }).where(eq(tables.auditRuns.id, auditRunId)).run();
  },
  listMetrics: async (auditRunId) =>
    db
      .select()
      .from(tables.auditMetrics)
      .where(eq(tables.auditMetrics.auditRunId, auditRunId))
      .all()
      .map(toAuditMetric),
});
