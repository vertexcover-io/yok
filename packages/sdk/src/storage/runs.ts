import { and, asc, desc, eq, getTableColumns, gt, sql } from "drizzle-orm";
import {
  type ArtifactRef,
  ArtifactUpdateSchema,
  type Event,
  EventSchema,
  type NodeRun,
  parseStoredState,
  type Result,
  type State,
} from "../contracts.ts";
import { ArtifactRegisteredEvent } from "../events.ts";
import { pullRequestRepo } from "../git.ts";
import {
  type RunDraft,
  type RunSession,
  type WorkflowRun,
  WorkflowRunSchema,
} from "../registry.ts";
import type { Appended, AppendInput, ImportedRun, IRunRepository } from "../repositories.ts";
import * as tables from "../schema.ts";
import { newArtifactId } from "./artifacts.ts";
import { type Db, IMMEDIATE, now } from "./common.ts";

const runColumns = { ...getTableColumns(tables.runs), cwd: tables.projects.path };

const selectRuns = (db: Db) =>
  db
    .select(runColumns)
    .from(tables.runs)
    .innerJoin(tables.projects, eq(tables.runs.project, tables.projects.name));

type RunRow = ReturnType<ReturnType<typeof selectRuns>["all"]>[number];

const toRun = (row: RunRow): WorkflowRun =>
  WorkflowRunSchema.parse({
    id: row.id,
    project: row.project,
    workflow: row.workflow,
    workflowPath: row.workflowPath,
    inputs: row.inputs,
    cwd: row.cwd,
    sessions: row.sessions,
    name: row.name,
    terminal: row.terminal,
    config: row.config,
    tiers: row.tiers,
    ...(row.policies === null ? {} : { policies: row.policies }),
    ...(row.skips === null ? {} : { skips: row.skips }),
    ...(row.permissionMode === null ? {} : { permissionMode: row.permissionMode }),
    ...(row.systemPrompt === null ? {} : { systemPrompt: row.systemPrompt }),
    ...(row.mcpServers === null ? {} : { mcpServers: row.mcpServers }),
    ...(row.source === null ? {} : { source: row.source }),
    ...(row.userId === null ? {} : { user: row.userId }),
    createdAt: row.createdAt,
  });

const toRunRow = (run: RunDraft) => ({
  id: run.id,
  project: run.project,
  name: run.name,
  workflow: run.workflow,
  workflowPath: run.workflowPath,
  config: run.config,
  terminal: run.terminal,
  permissionMode: run.permissionMode ?? null,
  source: run.source ?? null,
  userId: run.user ?? null,
  inputs: run.inputs,
  sessions: run.sessions,
  tiers: run.tiers,
  policies: run.policies ?? null,
  systemPrompt: run.systemPrompt ?? null,
  mcpServers: run.mcpServers ?? null,
  skips: run.skips ?? null,
  createdAt: run.createdAt,
  updatedAt: now(),
});

// The unique (project, name) key would refuse a clash too; reading first names the project.
const nameTakenError = (db: Db, project: string, name: string): string | undefined =>
  db
    .select({ id: tables.runs.id })
    .from(tables.runs)
    .where(and(eq(tables.runs.project, project), eq(tables.runs.name, name)))
    .get() === undefined
    ? undefined
    : `run name ${name} is taken in project ${project}`;

const initRunIn = (db: Db, runId: string, name: string, state: State): Result<void> =>
  db.transaction((tx): Result<void> => {
    const run = tx
      .select({ project: tables.runs.project })
      .from(tables.runs)
      .where(eq(tables.runs.id, runId))
      .get();
    if (run === undefined) return { ok: false, error: `run ${runId} not found` };
    const taken = nameTakenError(tx, run.project, name);
    if (taken !== undefined) return { ok: false, error: taken };
    tx.update(tables.runs)
      .set({ name, state, lastEventSeq: state.lastEventSeq })
      .where(eq(tables.runs.id, runId))
      .run();
    return { ok: true, value: undefined };
  }, IMMEDIATE);

const releaseRunIn = (db: Db, runId: string): void =>
  db.transaction((tx) => {
    tx.delete(tables.events).where(eq(tables.events.runId, runId)).run();
    tx.delete(tables.artifacts).where(eq(tables.artifacts.runId, runId)).run();
    tx.update(tables.runs)
      .set({ name: null, state: null, lastEventSeq: 0 })
      .where(eq(tables.runs.id, runId))
      .run();
  }, IMMEDIATE);

const linkSessionIn = (db: Db, runId: string, session: RunSession): void =>
  db.transaction((tx) => {
    const run = tx
      .select({ sessions: tables.runs.sessions })
      .from(tables.runs)
      .where(eq(tables.runs.id, runId))
      .get();
    if (run === undefined) return;
    const sessions = WorkflowRunSchema.shape.sessions.parse(run.sessions);
    const at = sessions.findIndex(
      (existing) => existing.agent === session.agent && existing.sessionId === session.sessionId,
    );
    const linked = sessions[at];
    const { inbox } = session;
    if (linked !== undefined && (inbox === undefined || inbox === linked.inbox)) return;
    tx.update(tables.runs)
      .set({
        sessions:
          linked === undefined ? [...sessions, session] : sessions.with(at, { ...linked, inbox }),
      })
      .where(eq(tables.runs.id, runId))
      .run();
  }, IMMEDIATE);

// The run as an older yok left it: name, state and events land together, numbered as they were.
// One insert per event: a run's few thousand events in one statement would pass SQLite's limit
// on bound values.
const importRunIn = (db: Db, { run, state, events }: ImportedRun, at: string): Result<void> =>
  db.transaction((tx): Result<void> => {
    const stored = tx
      .select({ id: tables.runs.id })
      .from(tables.runs)
      .where(eq(tables.runs.id, run.id))
      .get();
    if (stored !== undefined) return { ok: false, error: `run ${run.id} is already stored` };
    const taken = run.name === null ? undefined : nameTakenError(tx, run.project, run.name);
    if (taken !== undefined) return { ok: false, error: taken };
    tx.insert(tables.runs)
      .values({ ...toRunRow(run), state, lastEventSeq: events.length })
      .run();
    for (const event of events) tx.insert(tables.events).values(toEventRow(event)).run();
    const artifacts = toArtifactRows(run.id, state, at);
    if (artifacts.length > 0) {
      tx.insert(tables.artifacts).values(artifacts).onConflictDoNothing().run();
    }
    return { ok: true, value: undefined };
  }, IMMEDIATE);

export const runRepository = (db: Db): IRunRepository => ({
  findRun: async (runId) => {
    const row = selectRuns(db).where(eq(tables.runs.id, runId)).get();
    return row === undefined ? undefined : toRun(row);
  },
  findRunsByName: async (name) =>
    selectRuns(db)
      .where(eq(tables.runs.name, name))
      .orderBy(desc(tables.runs.createdAt))
      .all()
      .map(toRun),
  listRuns: async () => selectRuns(db).orderBy(asc(tables.runs.createdAt)).all().map(toRun),
  listBlockedRuns: async (reason) =>
    selectRuns(db)
      .where(
        sql`exists (select 1 from json_each(${tables.runs.state}, '$.blockers') where json_extract(value, '$.reason') = ${reason})`,
      )
      .orderBy(asc(tables.runs.createdAt))
      .all()
      .map(toRun),
  addRun: async (run) => {
    db.insert(tables.runs).values(toRunRow(run)).run();
  },
  removeRun: async (runId) => {
    db.delete(tables.runs).where(eq(tables.runs.id, runId)).run();
  },
  initRun: async (runId, name, state) => initRunIn(db, runId, name, state),
  releaseRun: async (runId) => releaseRunIn(db, runId),
  setTerminal: async (runId, terminal) =>
    db
      .update(tables.runs)
      .set({ terminal })
      .where(eq(tables.runs.id, runId))
      .returning({ id: tables.runs.id })
      .all().length > 0,
  linkSession: async (runId, session) => linkSessionIn(db, runId, session),
  readEvents: async (runId, afterSeq = 0) => toEvents(db, runId, undefined, afterSeq),
  readEvent: async (runId, eventId) => toEvents(db, runId, eventId)[0],
  readState: async (runId) => readStateIn(db, runId),
  appendEvent: async (runId, input) => appendIn(db, runId, input),
  importRun: async (input) => importRunIn(db, input, now()),
});

type EventRow = typeof tables.events.$inferSelect;

const toEvent = (row: EventRow): Event =>
  EventSchema.parse({
    schemaVersion: row.schemaVersion,
    seq: row.seq,
    id: row.id,
    ts: row.ts,
    type: row.type,
    source: row.source,
    runId: row.runId,
    ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
    ...(row.nodeRunId === null ? {} : { nodeRunId: row.nodeRunId }),
    ...(row.stage === null ? {} : { stage: row.stage }),
    payload: row.payload,
  });

const toEventRow = (event: Event) => ({
  runId: event.runId,
  seq: event.seq,
  id: event.id,
  ts: event.ts,
  type: event.type,
  source: event.source,
  nodeId: event.nodeId ?? null,
  nodeRunId: event.nodeRunId ?? null,
  stage: event.stage ?? null,
  schemaVersion: event.schemaVersion,
  // Drizzle writes a JS null as SQL NULL, which the NOT NULL payload column refuses.
  payload: event.payload === null ? sql`'null'` : event.payload,
});

const collectNodeRuns = (runs: Readonly<Record<string, NodeRun>>): readonly NodeRun[] =>
  Object.values(runs).flatMap((run) => [run, ...collectNodeRuns(run.nodes ?? {})]);

const getPRMetadata = (artifact: ArtifactRef) => {
  if (artifact.type !== "pull-request" || !("url" in artifact)) return null;
  const repo = pullRequestRepo(artifact.url);
  return repo === undefined ? null : { repo };
};

// One row per artifact a node run lists in the state, nested node runs too.
const toArtifactRows = (runId: string, state: State | null, createdAt: string) =>
  collectNodeRuns(state?.nodeRuns ?? {}).flatMap((nodeRun) =>
    nodeRun.artifacts.map((artifact) => ({
      id: newArtifactId(),
      runId,
      nodeRunId: nodeRun.nodeRunId,
      type: artifact.type,
      name: artifact.name,
      path: "path" in artifact ? artifact.path : "files" in artifact ? artifact.files : null,
      url: "url" in artifact ? artifact.url : null,
      metadata: getPRMetadata(artifact),
      internal: "internal" in artifact && artifact.internal === true,
      status: "final" as const,
      createdAt,
    })),
  );

// A draft row for each file or group a step registered, unless the step has one for that path.
const addDrafts = (db: Db, event: Event): void => {
  if (event.type !== "artifact.registered") return;
  const { nodeRunId, payload } = ArtifactRegisteredEvent.parse(event);
  for (const draft of payload.artifacts) {
    const path = "files" in draft ? draft.files : draft.path;
    const stored = db
      .select({ id: tables.artifacts.id })
      .from(tables.artifacts)
      .where(
        and(
          eq(tables.artifacts.runId, event.runId),
          eq(tables.artifacts.nodeRunId, nodeRunId),
          eq(tables.artifacts.path, path),
        ),
      )
      .get();
    if (stored !== undefined) continue;
    const row = {
      id: newArtifactId(),
      runId: event.runId,
      nodeRunId,
      type: draft.type,
      name: "files" in draft ? draft.name : null,
      path,
      internal: draft.internal === true,
      status: "draft" as const,
      createdAt: event.ts,
    };
    db.insert(tables.artifacts).values(row).onConflictDoNothing().run();
  }
};

// A completed step's drafts become final in place, so the comments on them stay: each file it
// handed over, under the type and name it gave, and every group. A file it left out stays a draft.
const finalizeDrafts = (db: Db, event: Event, handed: ReturnType<typeof toArtifactRows>): void => {
  const { runId, nodeRunId } = event;
  if (event.type !== "workflow.node.completed" || nodeRunId === undefined) return;
  const isDraftOfStep = and(
    eq(tables.artifacts.runId, runId),
    eq(tables.artifacts.nodeRunId, nodeRunId),
    eq(tables.artifacts.status, "draft"),
  );
  for (const { type, name, path, internal } of handed.filter((r) => r.nodeRunId === nodeRunId)) {
    if (path === null) continue;
    db.update(tables.artifacts)
      .set({ type, name, status: "final", ...(internal ? { internal } : {}) })
      .where(and(isDraftOfStep, eq(tables.artifacts.path, path)))
      .run();
  }
  db.update(tables.artifacts)
    .set({ status: "final" })
    .where(and(isDraftOfStep, eq(tables.artifacts.type, "files")))
    .run();
};

// Once a row is made, artifact.updated is the one writer of its metadata, and replaces it whole.
// An event that names no row of its run throws, so the transaction stores neither.
const applyArtifactUpdate = (db: Db, event: Event): void => {
  if (event.type !== "artifact.updated") return;
  const { artifactId, metadata } = ArtifactUpdateSchema.parse(event.payload);
  const updated = db
    .update(tables.artifacts)
    .set({ metadata })
    .where(and(eq(tables.artifacts.id, artifactId), eq(tables.artifacts.runId, event.runId)))
    .returning({ id: tables.artifacts.id })
    .all();
  if (updated.length === 0) {
    throw new Error(`artifact ${artifactId} is not a row of run ${event.runId}`);
  }
};

// The event lands only while the run's last stored seq is the one the caller folded from, so two
// writers never store the same seq, and no state misses an event stored before it.
const appendIn = (db: Db, runId: string, { event, state, expectedSeq }: AppendInput): Appended =>
  db.transaction((tx): Appended => {
    const stored = tx
      .select()
      .from(tables.events)
      .where(and(eq(tables.events.runId, runId), eq(tables.events.id, event.id)))
      .get();
    if (stored !== undefined) return { kind: "exists", event: toEvent(stored) };
    const run = tx
      .select({ lastEventSeq: tables.runs.lastEventSeq })
      .from(tables.runs)
      .where(eq(tables.runs.id, runId))
      .get();
    if (run === undefined) throw new Error(`run ${runId} not found`);
    if (run.lastEventSeq !== expectedSeq) return { kind: "conflict" };
    tx.insert(tables.events).values(toEventRow(event)).run();
    tx.update(tables.runs)
      .set(state === null ? { lastEventSeq: event.seq } : { lastEventSeq: event.seq, state })
      .where(eq(tables.runs.id, runId))
      .run();
    addDrafts(tx, event);
    const artifacts = toArtifactRows(runId, state, event.ts);
    finalizeDrafts(tx, event, artifacts);
    if (artifacts.length > 0) {
      tx.insert(tables.artifacts).values(artifacts).onConflictDoNothing().run();
    }
    applyArtifactUpdate(tx, event);
    return { kind: "stored", event };
  }, IMMEDIATE);

const toEvents = (db: Db, runId: string, eventId?: string, afterSeq = 0): readonly Event[] =>
  db
    .select()
    .from(tables.events)
    .where(
      eventId === undefined
        ? and(eq(tables.events.runId, runId), gt(tables.events.seq, afterSeq))
        : and(eq(tables.events.runId, runId), eq(tables.events.id, eventId)),
    )
    .orderBy(asc(tables.events.seq))
    .all()
    .map(toEvent);

const readStateIn = (db: Db, runId: string): State | null => {
  const row = db
    .select({ state: tables.runs.state })
    .from(tables.runs)
    .where(eq(tables.runs.id, runId))
    .get();
  const state = row?.state ?? null;
  return state === null ? null : parseStoredState(state);
};
