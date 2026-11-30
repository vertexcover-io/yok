import { type SQL, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  blob,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";
import type { JsonValue } from "./contracts.ts";

// The tables of sessions.db, a file of its own beside yok.db: a session's log is written every few
// seconds while it runs, and those writes must never hold the lock hooks wait on in yok.db.
export const SESSION_AGENTS = ["claude", "codex"] as const;
export const SESSION_STATUSES = ["live", "ended"] as const;
export const ENTRY_TYPES = [
  "message",
  "toolCall",
  "toolResult",
  "progress",
  "hookCall",
  "queueOperation",
  "turnEvent",
  "compaction",
  "localCommand",
  "fileEvent",
  "usage",
  "systemEvent",
  "custom",
] as const;
export const ENTRY_ROLES = ["user", "assistant", "system", "developer", "unknown"] as const;
export const TOOL_STATUSES = ["success", "failure", "cancelled", "unknown"] as const;
// a tool column joined into a session's detail: null for a call with no result yet
export type ToolJson = JsonValue | null;

// what the agent recorded a session cost; typed apart from JsonValue, which the typed API client
// cannot expand
export type SessionCost = Readonly<{ totalUsd: number; byModel: Readonly<Record<string, number>> }>;

const json = (name: string) => text(name, { mode: "json" }).$type<JsonValue>();
const jsonValid = (column: AnySQLiteColumn): SQL => sql`json_valid(${column})`;
const listed = (column: AnySQLiteColumn, values: readonly string[]): SQL =>
  sql`${column} in (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`;
const tokens = (name: string) => integer(name).notNull().default(0);

// run_id names a row in yok.db: another file, so no foreign key. yok rm deletes a run's logs
// itself (removeForRun).
export const sessionLogs = sqliteTable(
  "session_logs",
  {
    // the agent's own session id
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    agent: text("agent", { enum: SESSION_AGENTS }).notNull(),
    // the main log file's path; null until the first read finds it
    source: text("source"),
    status: text("status", { enum: SESSION_STATUSES }).notNull().default("live"),
    // the library's bookmark, opaque here; null until the first read
    cursor: text("cursor"),
    model: text("model"),
    cwd: text("cwd"),
    gitBranch: text("git_branch"),
    startCommit: text("start_commit"),
    startedAt: text("started_at"),
    lastMessageAt: text("last_message_at"),
    // the name the person gave the session (Claude's custom-title line)
    title: text("title"),
    // what the agent recorded the session cost: { totalUsd, byModel } (Claude's cost-state line)
    cost: text("cost", { mode: "json" }).$type<SessionCost>(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("session_logs_run").on(t.runId),
    check("session_logs_agent", listed(t.agent, SESSION_AGENTS)),
    check("session_logs_status", listed(t.status, SESSION_STATUSES)),
    check("session_logs_cost_json", jsonValid(t.cost)),
  ],
);

export const sessionEntries = sqliteTable(
  "session_entries",
  {
    id: text("id").primaryKey(),
    logId: text("log_id")
      .notNull()
      .references(() => sessionLogs.id, { onDelete: "cascade" }),
    lineUuid: text("line_uuid").notNull(),
    subIndex: integer("sub_index").notNull(),
    // which file the line came from: "main", or "agent:<id>" for a subagent's
    trackId: text("track_id").notNull(),
    // its line in session_raw, counted within its track
    lineNumber: integer("line_number").notNull(),
    timestamp: text("timestamp"),
    msgType: text("msg_type", { enum: ENTRY_TYPES }).notNull(),
    subType: text("sub_type"),
    role: text("role", { enum: ENTRY_ROLES }),
    parentUuid: text("parent_uuid"),
    agentId: text("agent_id"),
    model: text("model"),
    content: json("content"),
    details: json("details"),
    sourceSchemaVersion: integer("source_schema_version").notNull(),
  },
  (t) => [
    unique().on(t.logId, t.lineUuid, t.subIndex),
    index("session_entries_line").on(t.logId, t.trackId, t.lineNumber),
    index("session_entries_agent").on(t.logId, t.agentId),
    check("session_entries_type", listed(t.msgType, ENTRY_TYPES)),
    check("session_entries_role", sql`${t.role} is null or ${listed(t.role, ENTRY_ROLES)}`),
    check("session_entries_content_json", jsonValid(t.content)),
    check("session_entries_details_json", jsonValid(t.details)),
  ],
);

// The agent's original line, secrets blanked, zstd-compressed: read only to rebuild entries when
// a parser improves, so it stays out of session_entries.
export const sessionRaw = sqliteTable(
  "session_raw",
  {
    logId: text("log_id")
      .notNull()
      .references(() => sessionLogs.id, { onDelete: "cascade" }),
    trackId: text("track_id").notNull(),
    lineNumber: integer("line_number").notNull(),
    byteOffset: integer("byte_offset"),
    // bytes before compression
    size: integer("size").notNull(),
    // the library hands a Uint8Array (node:zlib's output); bun:sqlite stores it as a blob
    data: blob("data", { mode: "buffer" }).$type<Uint8Array>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.logId, t.trackId, t.lineNumber] })],
);

export const toolCalls = sqliteTable(
  "tool_calls",
  {
    toolId: text("tool_id").notNull(),
    entryId: text("entry_id")
      .notNull()
      .references(() => sessionEntries.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    toolInput: json("tool_input"),
    metadata: json("metadata"),
  },
  (t) => [
    primaryKey({ columns: [t.toolId, t.entryId] }),
    index("tool_calls_entry").on(t.entryId),
    index("tool_calls_tool").on(t.toolId),
    check("tool_calls_input_json", jsonValid(t.toolInput)),
    check("tool_calls_metadata_json", jsonValid(t.metadata)),
  ],
);

// A result arrives on a later line than its call, often minutes later and sometimes never, so it
// is a row of its own: a new line never edits an earlier row, which keeps re-reading safe.
export const toolResults = sqliteTable(
  "tool_results",
  {
    toolId: text("tool_id").notNull(),
    entryId: text("entry_id")
      .notNull()
      .references(() => sessionEntries.id, { onDelete: "cascade" }),
    result: json("result"),
    status: text("status", { enum: TOOL_STATUSES }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.toolId, t.entryId] }),
    index("tool_results_entry").on(t.entryId),
    index("tool_results_tool").on(t.toolId),
    check("tool_results_status", listed(t.status, TOOL_STATUSES)),
    check("tool_results_result_json", jsonValid(t.result)),
  ],
);

export const tokenUsage = sqliteTable(
  "token_usage",
  {
    entryId: text("entry_id")
      .primaryKey()
      .references(() => sessionEntries.id, { onDelete: "cascade" }),
    inputTokens: tokens("input_tokens"),
    outputTokens: tokens("output_tokens"),
    cacheReadTokens: tokens("cache_read_tokens"),
    cacheWriteTokens: tokens("cache_write_tokens"),
    thinkingTokens: tokens("thinking_tokens"),
  },
  (t) => [
    check(
      "token_usage_nonnegative",
      sql`${t.inputTokens} >= 0 and ${t.outputTokens} >= 0 and ${t.cacheReadTokens} >= 0 and ${t.cacheWriteTokens} >= 0 and ${t.thinkingTokens} >= 0`,
    ),
  ],
);

export const subagents = sqliteTable(
  "subagents",
  {
    logId: text("log_id")
      .notNull()
      .references(() => sessionLogs.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    agentType: text("agent_type"),
    description: text("description"),
    spawnToolUseId: text("spawn_tool_use_id"),
    parentAgentId: text("parent_agent_id"),
    spawnDepth: integer("spawn_depth"),
    sourcePath: text("source_path"),
  },
  (t) => [
    primaryKey({ columns: [t.logId, t.agentId] }),
    index("subagents_parent").on(t.parentAgentId),
  ],
);

// One row: the moment this table was made. Runs created before it, when no session was copied yet,
// are never linked.
export const syncFrom = sqliteTable(
  "sync_from",
  {
    id: integer("id").primaryKey(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [check("sync_from_one_row", sql`${t.id} = 1`)],
);
