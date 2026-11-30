import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { alias } from "drizzle-orm/sqlite-core";
import type { ISessionStore, SessionRowsInput } from "../session-store.ts";
import * as tables from "../sessions-schema.ts";
import { IMMEDIATE, now } from "./common.ts";

export type SessionsDb = BunSQLiteDatabase<typeof tables>;
type Tx = Parameters<Parameters<SessionsDb["transaction"]>[0]>[0];

// SQLite caps the values one statement may bind; a first read of a long session holds tens of
// thousands of entries.
const CHUNK = 200;

// The entry that carried a tool's result, joined a second time beside the call's own entry.
const resultEntries = alias(tables.sessionEntries, "result_entries");

const chunks = <T>(rows: readonly T[]): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, at) =>
    rows.slice(at * CHUNK, (at + 1) * CHUNK),
  );

const definedOnly = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as Partial<T>;

const updateLog = (tx: Tx, logId: string, rows: SessionRowsInput, cursor: string): void => {
  const { startedAt, ...facts } = rows.log;
  tx.update(tables.sessionLogs)
    .set({
      ...definedOnly(facts),
      cursor,
      // the first read's start stands; later reads only move last_message_at
      startedAt: sql`coalesce(${tables.sessionLogs.startedAt}, ${startedAt ?? null})`,
    })
    .where(eq(tables.sessionLogs.id, logId))
    .run();
};

const insertRows = (tx: Tx, logId: string, rows: SessionRowsInput): void => {
  for (const part of chunks(rows.entries)) {
    tx.insert(tables.sessionEntries)
      .values(part.map((entry) => ({ ...entry, logId })))
      .onConflictDoNothing()
      .run();
  }
  for (const part of chunks(rows.raw)) {
    tx.insert(tables.sessionRaw)
      .values(part.map((line) => ({ ...line, logId })))
      .onConflictDoNothing()
      .run();
  }
  for (const part of chunks(rows.toolCalls)) {
    tx.insert(tables.toolCalls)
      .values([...part])
      .onConflictDoNothing()
      .run();
  }
  for (const part of chunks(rows.toolResults)) {
    tx.insert(tables.toolResults)
      .values([...part])
      .onConflictDoNothing()
      .run();
  }
  for (const usage of rows.tokenUsage) {
    const counts = {
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      thinkingTokens: usage.thinking,
    };
    tx.insert(tables.tokenUsage)
      .values({ entryId: usage.entryId, ...counts })
      .onConflictDoUpdate({ target: tables.tokenUsage.entryId, set: counts })
      .run();
  }
  for (const subagent of rows.subagents) {
    tx.insert(tables.subagents)
      .values({ ...subagent, logId })
      .onConflictDoUpdate({
        target: [tables.subagents.logId, tables.subagents.agentId],
        set: definedOnly(subagent),
      })
      .run();
  }
};

// A backgrounded Claude session copies earlier lines, uuids included, into a new file. Those lines
// stay with the session that wrote them first.
const copiedLines = (
  tx: Tx,
  runId: string,
  logId: string,
  rows: SessionRowsInput,
): ReadonlySet<string> => {
  const uuids = [...new Set(rows.entries.map((entry) => entry.lineUuid))];
  const found = chunks(uuids).flatMap((part) =>
    tx
      .select({ lineUuid: tables.sessionEntries.lineUuid })
      .from(tables.sessionEntries)
      .innerJoin(tables.sessionLogs, eq(tables.sessionLogs.id, tables.sessionEntries.logId))
      .where(
        and(
          eq(tables.sessionLogs.runId, runId),
          ne(tables.sessionEntries.logId, logId),
          inArray(tables.sessionEntries.lineUuid, [...part]),
        ),
      )
      .all()
      .map((row) => row.lineUuid),
  );
  return new Set(found);
};

const withoutCopies = (rows: SessionRowsInput, copied: ReadonlySet<string>): SessionRowsInput => {
  if (copied.size === 0) return rows;
  const entries = rows.entries.filter((entry) => !copied.has(entry.lineUuid));
  const kept = new Set(entries.map((entry) => entry.id));
  const lines = new Set(entries.map((entry) => `${entry.trackId}:${entry.lineNumber}`));
  return {
    ...rows,
    entries,
    raw: rows.raw.filter((line) => lines.has(`${line.trackId}:${line.lineNumber}`)),
    toolCalls: rows.toolCalls.filter((call) => kept.has(call.entryId)),
    toolResults: rows.toolResults.filter((result) => kept.has(result.entryId)),
    tokenUsage: rows.tokenUsage.filter((usage) => kept.has(usage.entryId)),
  };
};

const saveIn = (db: SessionsDb, logId: string, rows: SessionRowsInput, cursor: string): void =>
  db.transaction((tx) => {
    const log = tx
      .select({ runId: tables.sessionLogs.runId })
      .from(tables.sessionLogs)
      .where(eq(tables.sessionLogs.id, logId))
      .get();
    // yok rm took the run while this read ran: its rows must not come back.
    if (log === undefined) return;
    updateLog(tx, logId, rows, cursor);
    insertRows(tx, logId, withoutCopies(rows, copiedLines(tx, log.runId, logId, rows)));
  }, IMMEDIATE);

const subagentsOf = (db: SessionsDb, logIds: readonly string[]) =>
  logIds.length === 0
    ? []
    : db
        .select()
        .from(tables.subagents)
        .where(inArray(tables.subagents.logId, [...logIds]))
        .all();

const withoutLog = <T extends { logId: string }>({ logId: _logId, ...rest }: T) => rest;

const listForRunIn = (db: SessionsDb, runId: string) => {
  const logs = db
    .select()
    .from(tables.sessionLogs)
    .where(eq(tables.sessionLogs.runId, runId))
    // linked in the order the run started them
    .orderBy(sql`rowid`)
    .all();
  const subs = subagentsOf(
    db,
    logs.map((log) => log.id),
  );
  return logs.map(({ cursor: _cursor, ...log }) => ({
    ...log,
    subagents: subs.filter((sub) => sub.logId === log.id).map(withoutLog),
  }));
};

const readLogIn = (db: SessionsDb, runId: string, logId: string) => {
  const log = db
    .select()
    .from(tables.sessionLogs)
    .where(and(eq(tables.sessionLogs.id, logId), eq(tables.sessionLogs.runId, runId)))
    .get();
  if (log === undefined) return undefined;
  const { cursor: _cursor, ...session } = log;
  const messages = db
    .select()
    .from(tables.sessionEntries)
    .where(eq(tables.sessionEntries.logId, logId))
    .orderBy(
      asc(tables.sessionEntries.trackId),
      asc(tables.sessionEntries.lineNumber),
      asc(tables.sessionEntries.subIndex),
    )
    .all()
    .map(withoutLog);
  const toolCalls = db
    .select({
      toolId: tables.toolCalls.toolId,
      entryId: tables.toolCalls.entryId,
      toolName: tables.toolCalls.toolName,
      toolInput: tables.toolCalls.toolInput,
      metadata: tables.toolCalls.metadata,
      result: tables.toolResults.result,
      status: tables.toolResults.status,
      // when the result's line was written, so the viewer can show how long the call took
      resultAt: resultEntries.timestamp,
    })
    .from(tables.toolCalls)
    .innerJoin(tables.sessionEntries, eq(tables.sessionEntries.id, tables.toolCalls.entryId))
    .leftJoin(tables.toolResults, eq(tables.toolResults.toolId, tables.toolCalls.toolId))
    .leftJoin(resultEntries, eq(resultEntries.id, tables.toolResults.entryId))
    .where(eq(tables.sessionEntries.logId, logId))
    .all()
    .map((call) => ({
      ...call,
      toolInput: call.toolInput ?? null,
      metadata: call.metadata ?? null,
      result: call.result ?? null,
    }));
  const tokenUsage = db
    .select({
      entryId: tables.tokenUsage.entryId,
      input: tables.tokenUsage.inputTokens,
      output: tables.tokenUsage.outputTokens,
      cacheRead: tables.tokenUsage.cacheReadTokens,
      cacheWrite: tables.tokenUsage.cacheWriteTokens,
      thinking: tables.tokenUsage.thinkingTokens,
    })
    .from(tables.tokenUsage)
    .where(
      sql`${tables.tokenUsage.entryId} in (select id from session_entries where log_id = ${logId})`,
    )
    .all();
  return {
    session,
    messages,
    toolCalls,
    subagents: subagentsOf(db, [logId]).map(withoutLog),
    tokenUsage,
  };
};

export const sessionLogStore = (db: SessionsDb, close: () => void): ISessionStore => ({
  linkLog: async ({ id, runId, agent }) => {
    db.insert(tables.sessionLogs)
      .values({ id, runId, agent, createdAt: now() })
      .onConflictDoNothing()
      .run();
  },
  liveLogs: async () =>
    db.select().from(tables.sessionLogs).where(eq(tables.sessionLogs.status, "live")).all(),
  syncFrom: async () =>
    db.select({ createdAt: tables.syncFrom.createdAt }).from(tables.syncFrom).get()?.createdAt ??
    "",
  save: async (logId, rows, cursor) => saveIn(db, logId, rows, cursor),
  end: async (logId) => {
    db.update(tables.sessionLogs)
      .set({ status: "ended" })
      .where(eq(tables.sessionLogs.id, logId))
      .run();
  },
  reopen: async (logId) => {
    db.update(tables.sessionLogs)
      .set({ status: "live" })
      .where(eq(tables.sessionLogs.id, logId))
      .run();
  },
  listForRun: async (runId) => listForRunIn(db, runId),
  readLog: async (runId, logId) => readLogIn(db, runId, logId),
  // every row under the logs goes by cascade
  removeForRun: async (runId) => {
    db.delete(tables.sessionLogs).where(eq(tables.sessionLogs.runId, runId)).run();
  },
  close: async () => close(),
});
