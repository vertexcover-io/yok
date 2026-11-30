import type * as sessionTables from "./sessions-schema.ts";

// sessions.db's store contract. Apart from repositories.ts so the public types never reach the
// drizzle tables.
type Insert<T extends { $inferInsert: object }> = Omit<T["$inferInsert"], "logId">;

export type SessionLog = typeof sessionTables.sessionLogs.$inferSelect;
export type SessionSubagent = Omit<typeof sessionTables.subagents.$inferSelect, "logId">;
export type SessionEntry = Omit<typeof sessionTables.sessionEntries.$inferSelect, "logId">;

// What one read of a session hands the store. The library's rows (@yok/agent-sessions) fit it.
export type SessionRowsInput = Readonly<{
  // Only the facts a read found; a fact left out keeps its stored value.
  log: Readonly<{
    source?: string | undefined;
    model?: string | undefined;
    cwd?: string | undefined;
    gitBranch?: string | undefined;
    startedAt?: string | undefined;
    lastMessageAt?: string | undefined;
    title?: string | undefined;
    cost?: sessionTables.SessionCost | undefined;
  }>;
  entries: readonly Insert<typeof sessionTables.sessionEntries>[];
  raw: readonly Insert<typeof sessionTables.sessionRaw>[];
  toolCalls: readonly (typeof sessionTables.toolCalls.$inferInsert)[];
  toolResults: readonly (typeof sessionTables.toolResults.$inferInsert)[];
  tokenUsage: readonly Readonly<{
    entryId: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    thinking: number;
  }>[];
  subagents: readonly Insert<typeof sessionTables.subagents>[];
}>;

export type SessionSummary = Omit<SessionLog, "cursor"> &
  Readonly<{ subagents: readonly SessionSubagent[] }>;

// One session's whole log, in line order within each track. Raw lines never leave the store.
export type SessionDetail = Readonly<{
  session: Omit<SessionLog, "cursor">;
  messages: readonly SessionEntry[];
  toolCalls: readonly Readonly<{
    toolId: string;
    entryId: string;
    toolName: string;
    toolInput: sessionTables.ToolJson;
    metadata: sessionTables.ToolJson;
    result: sessionTables.ToolJson;
    status: (typeof sessionTables.TOOL_STATUSES)[number] | null;
    // the timestamp of the entry that carried the result; null until it arrives
    resultAt: string | null;
  }>[];
  subagents: readonly SessionSubagent[];
  tokenUsage: readonly Readonly<{
    entryId: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    thinking: number;
  }>[];
}>;

// sessions.db: the server's alone. Hooks and orchestrate commands never open it.
export interface ISessionStore {
  // a live row for the session; nothing when its id is stored already
  linkLog(log: Readonly<{ id: string; runId: string; agent: SessionLog["agent"] }>): Promise<void>;
  liveLogs(): Promise<readonly SessionLog[]>;
  // when sessions.db was made: runs created before it are never linked
  syncFrom(): Promise<string>;
  // One transaction: the log's facts and cursor, then every row, skipping rows already stored.
  // Writes nothing when the log was removed meanwhile.
  save(logId: string, rows: SessionRowsInput, cursor: string): Promise<void>;
  end(logId: string): Promise<void>;
  // live again: yok resume or retry carried the session on
  reopen(logId: string): Promise<void>;
  // the run's sessions in the order they were linked, each with its subagents
  listForRun(runId: string): Promise<readonly SessionSummary[]>;
  readLog(runId: string, logId: string): Promise<SessionDetail | undefined>;
  removeForRun(runId: string): Promise<void>;
  close(): Promise<void>;
}
