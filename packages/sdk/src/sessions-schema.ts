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
// who wrote a row: a person, the model, a tool's output, or the program running the model
export const ENTRY_ROLES = ["user", "agent", "tool", "harness"] as const;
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
// null: the agent recorded no count for the call
const tokens = (name: string) => integer(name);

// run_id names a row in yok.db: another file, so no foreign key. yok rm deletes a run's sessions
// itself (removeForRun).
export const sessions = sqliteTable(
  "sessions",
  {
    // the agent's own session id
    id: text("session_id").primaryKey(),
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
    // the name the person gave the session, else the one Claude Code generated
    title: text("title"),
    // what the agent recorded the session cost: { totalUsd, byModel } (Claude's cost-state line)
    cost: text("cost", { mode: "json" }).$type<SessionCost>(),
    // why the session has no token counts, as for a Codex too old to record them
    tokensUnavailable: text("tokens_unavailable"),
    createdAt: text("created_at").notNull(),
    // raised by every save, so a change to any detail changes the session's summary
    revision: integer("revision").notNull().default(0),
  },
  (t) => [
    index("sessions_run").on(t.runId),
    check("sessions_agent", listed(t.agent, SESSION_AGENTS)),
    check("sessions_status", listed(t.status, SESSION_STATUSES)),
    check("sessions_cost_json", jsonValid(t.cost)),
  ],
);

// One model call, with what it cost. The id is the library's, so it exists before the agent's own
// id (native_id) arrives, and stays the same across reads. Prompts, tool output and events have no
// row here: each is one line, which line_uuid already groups.
export const agentResponses = sqliteTable(
  "agent_responses",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    // "main", or the subagent's id
    agentId: text("agent_id").notNull(),
    // msg_... (Claude) or resp_... (Codex, once its token record is read)
    nativeId: text("native_id"),
    model: text("model"),
    startedAt: text("started_at"),
    endedAt: text("ended_at"),
    inputTokens: tokens("input_tokens"),
    outputTokens: tokens("output_tokens"),
    cacheReadTokens: tokens("cache_read_tokens"),
    cacheWriteTokens: tokens("cache_write_tokens"),
    thinkingTokens: tokens("thinking_tokens"),
  },
  (t) => [
    index("agent_responses_session").on(t.sessionId, t.agentId),
    index("agent_responses_native").on(t.sessionId, t.nativeId),
    check(
      "agent_responses_nonnegative",
      sql`coalesce(${t.inputTokens}, 0) >= 0 and coalesce(${t.outputTokens}, 0) >= 0 and coalesce(${t.cacheReadTokens}, 0) >= 0 and coalesce(${t.cacheWriteTokens}, 0) >= 0 and coalesce(${t.thinkingTokens}, 0) >= 0`,
    ),
  ],
);

// One block of a line: a prompt, a reply's text or thinking, a tool call or its result, an event.
export const sessionEntries = sqliteTable(
  "session_entries",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    lineUuid: text("line_uuid").notNull(),
    subIndex: integer("sub_index").notNull(),
    // "main", or the subagent's id
    agentId: text("agent_id").notNull(),
    // the line's place within its agent's log
    lineNumber: integer("line_number").notNull(),
    timestamp: text("timestamp"),
    msgType: text("msg_type", { enum: ENTRY_TYPES }).notNull(),
    subType: text("sub_type"),
    role: text("role", { enum: ENTRY_ROLES }).notNull(),
    // the model call an agent row came from, when the agent's log says which
    responseId: text("response_id").references(() => agentResponses.id),
    parentUuid: text("parent_uuid"),
    model: text("model"),
    content: json("content"),
    details: json("details"),
    sourceSchemaVersion: integer("source_schema_version").notNull(),
  },
  (t) => [
    unique().on(t.sessionId, t.lineUuid, t.subIndex),
    index("session_entries_order").on(t.sessionId, t.agentId, t.lineNumber),
    index("session_entries_response").on(t.responseId),
    check("session_entries_type", listed(t.msgType, ENTRY_TYPES)),
    check("session_entries_role", listed(t.role, ENTRY_ROLES)),
    check("session_entries_content_json", jsonValid(t.content)),
    check("session_entries_details_json", jsonValid(t.details)),
  ],
);

// The agent's original line, secrets blanked, zstd-compressed, matched to its entries by line_uuid:
// read only to rebuild entries when a parser improves, so it stays out of session_entries.
export const sessionRaw = sqliteTable(
  "session_raw",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    lineUuid: text("line_uuid").notNull(),
    // the library hands a Uint8Array (node:zlib's output); bun:sqlite stores it as a blob
    data: blob("data", { mode: "buffer" }).$type<Uint8Array>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.lineUuid] })],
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

export const subagents = sqliteTable(
  "subagents",
  {
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    agentType: text("agent_type"),
    description: text("description"),
    spawnToolUseId: text("spawn_tool_use_id"),
    parentAgentId: text("parent_agent_id"),
    spawnDepth: integer("spawn_depth"),
    sourcePath: text("source_path"),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.agentId] }),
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
