import type * as sessionTables from "./sessions-schema.ts";

// sessions.db's store contract. Apart from repositories.ts so the public types never reach the
// drizzle tables.
type Insert<T extends { $inferInsert: object }> = Omit<T["$inferInsert"], "sessionId">;

export type SessionLog = typeof sessionTables.sessions.$inferSelect;
export type SessionSubagent = Omit<typeof sessionTables.subagents.$inferSelect, "sessionId">;
export type SessionEntry = Omit<typeof sessionTables.sessionEntries.$inferSelect, "sessionId">;

type Tokens = Readonly<{
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  thinking: number;
}>;
// One model call. tokens is absent when the agent recorded no count for it.
export type AgentResponse = Readonly<{
  id: string;
  agentId: string;
  nativeId?: string | undefined;
  model?: string | undefined;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
  tokens?: Tokens | undefined;
}>;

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
    tokensUnavailable?: string | undefined;
    cost?: sessionTables.SessionCost | undefined;
  }>;
  entries: readonly Insert<typeof sessionTables.sessionEntries>[];
  raw: readonly Insert<typeof sessionTables.sessionRaw>[];
  toolCalls: readonly (typeof sessionTables.toolCalls.$inferInsert)[];
  toolResults: readonly (typeof sessionTables.toolResults.$inferInsert)[];
  responses: readonly AgentResponse[];
  subagents: readonly Insert<typeof sessionTables.subagents>[];
}>;

export type SessionSummary = Omit<SessionLog, "cursor"> &
  Readonly<{ subagents: readonly SessionSubagent[] }>;

// One message line a search found: its session, when it was written, and who wrote it.
export type SessionMatch = Readonly<{ sessionId: string; at: string; role: string; line: string }>;

// What a session's main agent last said, newest first, and the command it runs now: one with no
// result yet that said what it does.
export type SessionLatest = Readonly<{
  messages: readonly string[];
  command: Readonly<{ description: string; startedAt: string }> | null;
}>;

// One session's whole log: its entries in line order within each agent, and its model calls.
// Raw lines never leave the store.
export type SessionDetail = Readonly<{
  session: Omit<SessionLog, "cursor">;
  entries: readonly SessionEntry[];
  responses: readonly Readonly<{
    id: string;
    agentId: string;
    nativeId: string | null;
    model: string | null;
    startedAt: string | null;
    endedAt: string | null;
    // null when the agent recorded no count for the call
    tokens: Tokens | null;
  }>[];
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
    // what the result says the tool did; null when it says nothing or has not arrived
    resultMetadata: sessionTables.ToolJson;
  }>[];
  subagents: readonly SessionSubagent[];
}>;

// sessions.db: the server writes it; yok orchestrate history only reads it. Hooks never open it.
export interface ISessionStore {
  // a live row for the session; nothing when its id is stored already
  linkLog(log: Readonly<{ id: string; runId: string; agent: SessionLog["agent"] }>): Promise<void>;
  liveLogs(): Promise<readonly SessionLog[]>;
  // when sessions.db was made: runs created before it are never linked
  syncFrom(): Promise<string>;
  // One transaction: the log's facts and cursor, then every row, skipping rows already stored.
  // Writes nothing when the log was removed meanwhile.
  save(sessionId: string, rows: SessionRowsInput, cursor: string): Promise<void>;
  end(sessionId: string): Promise<void>;
  // live again: yok resume or retry carried the session on
  reopen(sessionId: string): Promise<void>;
  // the run's sessions in the order they were linked, each with its subagents
  listForRun(runId: string): Promise<readonly SessionSummary[]>;
  // maxChars, for a screen: each text of a tool's result ends after that many characters, a picture in
  // one loses its data, and the copy of the result in its own entry is left out. A long session's
  // pictures alone can pass 500 MB, more than a browser reads.
  readLog(runId: string, sessionId: string, maxChars?: number): Promise<SessionDetail | undefined>;
  readLatest(sessionId: string): Promise<SessionLatest>;
  // up to `limit` message lines of the run's sessions that hold `text`, oldest first; % and _ in
  // it match only themselves
  search(runId: string, text: string, limit: number): Promise<readonly SessionMatch[]>;
  removeForRun(runId: string): Promise<void>;
  close(): Promise<void>;
}
