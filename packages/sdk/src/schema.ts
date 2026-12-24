import { type SQL, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { FIX_KINDS, FIX_STATES } from "./audits.ts";

const createdAt = () => text("created_at").notNull();
const updatedAt = () =>
  text("updated_at")
    .notNull()
    .$onUpdate(() => new Date().toISOString());
const json = (name: string) => text(name, { mode: "json" });
const jsonValid = (column: AnySQLiteColumn): SQL => sql`json_valid(${column})`;

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull(),
  // set when a GitHub sign-in is refused; the user keeps their runs but no cookie or token works
  accessRevokedAt: text("access_revoked_at"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

// A user's account at another service: GitHub signs them in, Slack is linked afterwards.
export const userAccounts = sqliteTable(
  "user_accounts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    // the provider's permanent id for the person
    providerId: text("provider_id").notNull(),
    // their name there; it can change, so it is never matched on
    username: text("username"),
    // only for a provider yok acts through, such as GitHub
    token: text("token"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] }), unique().on(t.provider, t.providerId)],
);

// A CLI token: only its SHA-256 is kept, so a copy of yok.db cannot sign anyone in.
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: createdAt(),
  lastUsedAt: text("last_used_at"),
});

export const projects = sqliteTable("projects", {
  name: text("name").primaryKey(),
  // the project's folder on this machine
  path: text("path").notNull(),
  git: text("git"),
  // where the request came from: cli, server, api or slack
  channel: text("channel").notNull(),
  addedBy: text("added_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    project: text("project")
      .notNull()
      .references(() => projects.name, { onDelete: "restrict" }),
    // null until init
    name: text("name"),
    workflow: text("workflow").notNull(),
    workflowPath: text("workflow_path").notNull(),
    config: text("config"),
    terminal: text("terminal"),
    permissionMode: text("permission_mode"),
    // api, slack or trigger
    source: text("source"),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    inputs: json("inputs").notNull(),
    // the agent sessions the run started
    sessions: json("sessions").notNull(),
    tiers: json("tiers"),
    policies: json("policies"),
    // null until init
    state: json("state"),
    lastEventSeq: integer("last_event_seq").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique().on(t.project, t.name),
    check("runs_inputs_json", jsonValid(t.inputs)),
    check("runs_sessions_json", jsonValid(t.sessions)),
    check("runs_tiers_json", jsonValid(t.tiers)),
    check("runs_policies_json", jsonValid(t.policies)),
    check("runs_state_json", jsonValid(t.state)),
  ],
);

export const events = sqliteTable(
  "events",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    id: text("id").notNull(),
    ts: text("ts").notNull(),
    type: text("type").notNull(),
    source: text("source").notNull(),
    nodeId: text("node_id"),
    nodeRunId: text("node_run_id"),
    stage: text("stage"),
    schemaVersion: integer("schema_version").notNull(),
    payload: json("payload").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.seq] }),
    unique().on(t.runId, t.id),
    check("events_payload_json", jsonValid(t.payload)),
  ],
);

export const artifacts = sqliteTable(
  "artifacts",
  {
    // "a" and 16 hex characters
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // the step that produced it; all three null on the row a file's first comment made
    nodeRunId: text("node_run_id"),
    type: text("type"),
    name: text("name"),
    // a file, relative to the run folder
    path: text("path"),
    // or a link, such as a pull request
    url: text("url"),
    // written only by an artifact.updated event; a pull request's row holds the commits its PR tab
    // diffs
    metadata: json("metadata"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("artifacts_step_unique").on(t.runId, t.nodeRunId, t.type, t.name),
    check("artifacts_path_or_url", sql`(${t.path} IS NULL) <> (${t.url} IS NULL)`),
    check("artifacts_metadata_json", jsonValid(t.metadata)),
  ],
);

export const comments = sqliteTable(
  "comments",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    // null for a comment on the whole run
    artifactId: text("artifact_id").references(() => artifacts.id, { onDelete: "cascade" }),
    // agent or team
    audience: text("audience").notNull().default("agent"),
    // who wrote it; null on a server with no sign-in
    userId: text("user_id"),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    status: text("status").notNull(),
    deliveredAt: text("delivered_at"),
    anchor: json("anchor"),
    thread: json("thread").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.id] }),
    check("comments_anchor_json", jsonValid(t.anchor)),
    check("comments_thread_json", jsonValid(t.thread)),
  ],
);

export const triggers = sqliteTable(
  "triggers",
  {
    id: text("id").primaryKey(),
    project: text("project")
      .notNull()
      .references(() => projects.name, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["cron", "run-end", "audit-cron", "audit-weekly"] }).notNull(),
    name: text("name").notNull(),
    workflow: text("workflow"),
    config: text("config"),
    cron: text("cron"),
    timezone: text("timezone"),
    nextFireAt: text("next_fire_at"),
    audit: text("audit"),
    workflows: text("workflows", { mode: "json" }).$type<string[]>(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique().on(t.project, t.name),
    check(
      "triggers_kind_fields",
      sql`(${t.kind} = 'cron' AND ${t.workflow} IS NOT NULL AND ${t.cron} IS NOT NULL AND ${t.timezone} IS NOT NULL AND ${t.nextFireAt} IS NOT NULL) OR (${t.kind} = 'run-end' AND ${t.audit} IS NOT NULL AND json_valid(${t.workflows})) OR (${t.kind} IN ('audit-cron', 'audit-weekly') AND ${t.audit} IS NOT NULL AND json_valid(${t.workflows}) AND ${t.cron} IS NOT NULL AND ${t.timezone} IS NOT NULL AND ${t.nextFireAt} IS NOT NULL)`,
    ),
  ],
);

export const triggerFires = sqliteTable(
  "trigger_fires",
  {
    triggerId: text("trigger_id")
      .notNull()
      .references(() => triggers.id, { onDelete: "cascade" }),
    slot: text("slot").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    runName: text("run_name"),
    forRun: text("for_run"),
    at: text("at").notNull(),
  },
  (t) => [
    index("trigger_fires_by_trigger").on(t.triggerId, t.at),
    uniqueIndex("trigger_fires_once_per_run").on(t.triggerId, t.forRun),
  ],
);

// One audit of a project. A per-run audit names the run it measured in for_run, and its period is
// that run's start and end; a weekly audit's for_run is ''. Its own run holds it until removed.
export const auditRuns = sqliteTable(
  "audit_runs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .unique()
      .references(() => runs.id, { onDelete: "cascade" }),
    project: text("project")
      .notNull()
      .references(() => projects.name, { onDelete: "restrict" }),
    // the audit file's name, e.g. standard
    audit: text("audit").notNull(),
    forRun: text("for_run").notNull(),
    // the window the audit looks at
    periodStart: text("period_start").notNull(),
    periodEnd: text("period_end").notNull(),
    // running, complete, partial or failed
    status: text("status").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("audit_runs_per_run_period_unique")
      .on(t.project, t.audit, t.periodStart, t.periodEnd, t.forRun)
      .where(sql`${t.forRun} <> ''`),
  ],
);

// No limit column: the status already says how the value stood against the metric's limit.
export const auditMetrics = sqliteTable(
  "audit_metrics",
  {
    id: text("id").primaryKey(),
    auditRunId: text("audit_run_id")
      .notNull()
      .references(() => auditRuns.id, { onDelete: "cascade" }),
    // '' when the metric is not per repo
    repo: text("repo").notNull(),
    metric: text("metric").notNull(),
    workflow: text("workflow").notNull(),
    // '' for a workflow metric
    stage: text("stage").notNull(),
    value: real("value"),
    // passed, failed, skipped or not_measured
    status: text("status").notNull(),
    reason: text("reason"),
    details: json("details"),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.auditRunId, t.repo, t.metric, t.workflow, t.stage),
    check("audit_metrics_details_json", jsonValid(t.details)),
  ],
);

// One proposed fix for one metric, written once by its weekly audit run and never updated: a
// decision on it is a row in audit_result_events.
export const auditFixes = sqliteTable(
  "audit_fixes",
  {
    id: text("id").primaryKey(),
    auditRunId: text("audit_run_id")
      .notNull()
      .references(() => auditRuns.id, { onDelete: "cascade" }),
    metricId: text("metric_id").notNull(),
    repo: text("repo").notNull(),
    kind: text("kind", { enum: FIX_KINDS }).notNull(),
    state: text("state", { enum: FIX_STATES }).notNull(),
    // { problem, proof, solution }
    details: json("details").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_fixes_by_audit_run").on(t.auditRunId),
    check("audit_fixes_details_json", jsonValid(t.details)),
  ],
);

// The metric rows a fix explains: one fix, one metric, many rows.
export const auditFixRows = sqliteTable(
  "audit_fix_rows",
  {
    fixId: text("fix_id")
      .notNull()
      .references(() => auditFixes.id, { onDelete: "cascade" }),
    rowId: text("row_id")
      .notNull()
      .references(() => auditMetrics.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.fixId, t.rowId] }), index("audit_fix_rows_by_row").on(t.rowId)],
);

// Append-only: a later click is a new row, and the newest row is the result's decision.
export const auditResultEvents = sqliteTable(
  "audit_result_events",
  {
    id: text("id").primaryKey(),
    fixId: text("fix_id")
      .notNull()
      .references(() => auditFixes.id, { onDelete: "cascade" }),
    // accepted, rejected or undone
    type: text("type").notNull(),
    who: text("who").notNull(),
    ts: text("ts").notNull(),
    // the apply or revert run the click started, not the audit's own run
    startedRunId: text("started_run_id").references(() => runs.id, { onDelete: "set null" }),
    payload: json("payload").notNull(),
  },
  (t) => [
    index("audit_result_events_by_fix").on(t.fixId),
    check("audit_result_events_payload_json", jsonValid(t.payload)),
  ],
);
