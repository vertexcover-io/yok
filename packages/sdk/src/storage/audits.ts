import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, lt, ne, notInArray } from "drizzle-orm";
import {
  type AuditMetric,
  AuditMetricSchema,
  type AuditRun,
  type AuditRunDraft,
  AuditRunSchema,
  type FailedRow,
  FailedRowSchema,
  type FixRow,
  type StoredFix,
  StoredFixSchema,
} from "../audits.ts";
import type { FailedRowQuery, FixQuery, IAuditRepository } from "../repositories.ts";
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
    const { auditRuns, auditMetrics, auditFixRows } = tables;
    // A weekly audit (for_run '') never replaces an earlier one: that would delete its fixes.
    const replaced =
      draft.forRun === ""
        ? undefined
        : tx
            .select({ id: auditRuns.id })
            .from(auditRuns)
            .where(
              and(
                eq(auditRuns.project, draft.project),
                eq(auditRuns.audit, draft.audit),
                eq(auditRuns.forRun, draft.forRun),
                eq(auditRuns.periodStart, draft.periodStart),
                eq(auditRuns.periodEnd, draft.periodEnd),
              ),
            )
            .get();
    const row = {
      ...draft,
      id: replaced?.id ?? newId("a"),
      status: "running" as const,
      createdAt: at,
    };
    // A run audited again keeps its id and the rows a fix explains, so the fix keeps its proof;
    // saveMetrics then writes the new values onto those rows.
    tx.delete(auditMetrics)
      .where(
        and(
          eq(auditMetrics.auditRunId, row.id),
          notInArray(auditMetrics.id, tx.select({ id: auditFixRows.rowId }).from(auditFixRows)),
        ),
      )
      .run();
    tx.insert(auditRuns)
      .values({ ...row, updatedAt: at })
      .onConflictDoUpdate({ target: auditRuns.id, set: { ...row, updatedAt: at } })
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

// The newest decision event wins; with none, or after an undo, the fix is open.
const DECISIONS: Readonly<Record<string, StoredFix["decision"]>> = {
  accepted: "approved",
  rejected: "rejected",
};

const listFixesIn = (db: Db, query: FixQuery): readonly StoredFix[] => {
  const { auditFixes, auditRuns, auditFixRows, auditResultEvents } = tables;
  const fixes = db
    .select({ fix: auditFixes, project: auditRuns.project })
    .from(auditFixes)
    .innerJoin(auditRuns, eq(auditFixes.auditRunId, auditRuns.id))
    .where(
      and(
        query.project === undefined ? undefined : eq(auditRuns.project, query.project),
        query.metric === undefined ? undefined : eq(auditFixes.metricId, query.metric),
        query.state === undefined ? undefined : eq(auditFixes.state, query.state),
      ),
    )
    .orderBy(desc(auditFixes.createdAt), asc(auditFixes.id))
    .all();
  const ids = fixes.map(({ fix }) => fix.id);
  const links = db.select().from(auditFixRows).where(inArray(auditFixRows.fixId, ids)).all();
  const events = db
    .select()
    .from(auditResultEvents)
    .where(inArray(auditResultEvents.fixId, ids))
    .orderBy(asc(auditResultEvents.ts))
    .all();
  return fixes.map(({ fix, project }) => {
    const newest = events.filter((event) => event.fixId === fix.id).at(-1);
    return StoredFixSchema.parse({
      id: fix.id,
      auditRunId: fix.auditRunId,
      project,
      metric: fix.metricId,
      repo: fix.repo,
      kind: fix.kind,
      state: fix.state,
      details: fix.details,
      rows: links.filter((link) => link.fixId === fix.id).map((link) => link.rowId),
      decision: (newest === undefined ? undefined : DECISIONS[newest.type]) ?? "open",
      createdAt: fix.createdAt,
    });
  });
};

const findFixIn = (db: Db, id: string) => {
  const { auditFixes, auditMetrics: m, auditRuns: r } = tables;
  const owner = db
    .select({ project: r.project })
    .from(auditFixes)
    .innerJoin(r, eq(auditFixes.auditRunId, r.id))
    .where(eq(auditFixes.id, id))
    .get();
  if (owner === undefined) return undefined;
  const fix = listFixesIn(db, { project: owner.project }).find((each) => each.id === id);
  if (fix === undefined) return undefined;
  const rows = db
    .select({
      id: m.id,
      metric: m.metric,
      workflow: m.workflow,
      stage: m.stage,
      repo: m.repo,
      run: r.forRun,
      value: m.value,
      details: m.details,
    })
    .from(m)
    .innerJoin(r, eq(m.auditRunId, r.id))
    .where(inArray(m.id, fix.rows))
    .orderBy(asc(m.id))
    .all()
    .map((row) => FailedRowSchema.parse(row));
  return { fix, rows };
};

const listFailedRowsIn = (db: Db, query: FailedRowQuery): readonly FailedRow[] => {
  const { auditMetrics: m, auditRuns: r } = tables;
  const covered = new Set(
    listFixesIn(db, { project: query.project })
      .filter((fix) => fix.decision !== "rejected")
      .flatMap((fix) => fix.rows),
  );
  return db
    .select({
      id: m.id,
      metric: m.metric,
      workflow: m.workflow,
      stage: m.stage,
      repo: m.repo,
      run: r.forRun,
      value: m.value,
      details: m.details,
    })
    .from(m)
    .innerJoin(r, eq(m.auditRunId, r.id))
    .where(
      and(
        eq(r.project, query.project),
        // a weekly audit's own rows measure no run
        ne(r.forRun, ""),
        gte(r.periodEnd, query.from),
        lt(r.periodEnd, query.to),
        eq(m.status, "failed"),
        inArray(m.metric, [...query.metrics]),
        inArray(m.workflow, [...query.workflows]),
      ),
    )
    .orderBy(asc(r.periodEnd), asc(m.id))
    .all()
    .filter((row) => !covered.has(row.id))
    .map((row) => FailedRowSchema.parse(row));
};

const saveFixesIn = (db: Db, auditRunId: string, fixes: readonly FixRow[], at: string): void =>
  db.transaction((tx) => {
    const { auditFixes, auditFixRows } = tables;
    const saved = tx
      .select({ id: auditFixes.id })
      .from(auditFixes)
      .where(eq(auditFixes.auditRunId, auditRunId))
      .get();
    if (saved !== undefined) return;
    for (const { metric, rows, ...fix } of fixes) {
      const id = newId("f");
      tx.insert(auditFixes)
        .values({ ...fix, id, auditRunId, metricId: metric, createdAt: at })
        .run();
      tx.insert(auditFixRows)
        .values(rows.map((rowId) => ({ fixId: id, rowId })))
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
  listFailedRows: async (query) => listFailedRowsIn(db, query),
  listFixes: async (query) => listFixesIn(db, query),
  saveFixes: async (auditRunId, fixes) => saveFixesIn(db, auditRunId, fixes, now()),
  findFix: async (id) => findFixIn(db, id),
});
