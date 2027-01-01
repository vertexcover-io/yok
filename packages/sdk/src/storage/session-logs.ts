import { and, asc, desc, eq, getTableColumns, inArray, isNull, ne, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { alias } from "drizzle-orm/sqlite-core";
import * as z from "zod";
import type { JsonValue } from "../contracts.ts";
import type {
  AgentResponse,
  ISessionStore,
  SessionLatest,
  SessionMatch,
  SessionRowsInput,
} from "../session-store.ts";
import * as tables from "../sessions-schema.ts";
import { IMMEDIATE, now } from "./common.ts";

export type SessionsDb = BunSQLiteDatabase<typeof tables>;
type Tx = Parameters<Parameters<SessionsDb["transaction"]>[0]>[0];

// SQLite caps the values one statement may bind; a first read of a long session holds tens of
// thousands of entries.
const CHUNK = 200;

// The entry that carried a tool's result, joined a second time beside the call's own entry.
const resultEntries = alias(tables.sessionEntries, "result_entries");
const responses = tables.agentResponses;

const chunks = <T>(rows: readonly T[]): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, at) =>
    rows.slice(at * CHUNK, (at + 1) * CHUNK),
  );

const definedOnly = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as Partial<T>;

const updateSession = (tx: Tx, sessionId: string, rows: SessionRowsInput, cursor: string): void => {
  const { startedAt, ...facts } = rows.log;
  tx.update(tables.sessions)
    .set({
      ...definedOnly(facts),
      cursor,
      revision: sql`${tables.sessions.revision} + 1`,
      // the first read's start stands; later reads only move last_message_at
      startedAt: sql`coalesce(${tables.sessions.startedAt}, ${startedAt ?? null})`,
    })
    .where(eq(tables.sessions.id, sessionId))
    .run();
};

const responseRow = (sessionId: string, response: AgentResponse) => ({
  id: response.id,
  sessionId,
  agentId: response.agentId,
  nativeId: response.nativeId,
  model: response.model,
  startedAt: response.startedAt,
  endedAt: response.endedAt,
  inputTokens: response.tokens?.input,
  outputTokens: response.tokens?.output,
  cacheReadTokens: response.tokens?.cacheRead,
  cacheWriteTokens: response.tokens?.cacheWrite,
  thinkingTokens: response.tokens?.thinking,
});

// A later report of a stored call: its counts win when it has them and they are no smaller (an
// early Claude line can carry a placeholder), and its span widens the stored one.
const newerCounts = sql`excluded.output_tokens is not null and (${responses.outputTokens} is null or excluded.output_tokens >= ${responses.outputTokens})`;
const counted = (column: string) =>
  sql`case when ${newerCounts} then ${sql.raw(`excluded.${column}`)} else ${sql.raw(`"agent_responses"."${column}"`)} end`;

const upsertResponses = (tx: Tx, sessionId: string, rows: readonly AgentResponse[]): void => {
  for (const response of rows) {
    tx.insert(responses)
      .values(responseRow(sessionId, response))
      .onConflictDoUpdate({
        target: responses.id,
        set: {
          nativeId: sql`coalesce(${responses.nativeId}, excluded.native_id)`,
          model: sql`coalesce(${responses.model}, excluded.model)`,
          startedAt: sql`coalesce(min(${responses.startedAt}, excluded.started_at), ${responses.startedAt}, excluded.started_at)`,
          endedAt: sql`coalesce(max(${responses.endedAt}, excluded.ended_at), ${responses.endedAt}, excluded.ended_at)`,
          inputTokens: counted("input_tokens"),
          outputTokens: counted("output_tokens"),
          cacheReadTokens: counted("cache_read_tokens"),
          cacheWriteTokens: counted("cache_write_tokens"),
          thinkingTokens: counted("thinking_tokens"),
        },
      })
      .run();
  }
};

const insertRows = (tx: Tx, sessionId: string, rows: SessionRowsInput): void => {
  // before the entries that point at them
  upsertResponses(tx, sessionId, rows.responses);
  for (const part of chunks(rows.entries)) {
    tx.insert(tables.sessionEntries)
      .values(part.map((entry) => ({ ...entry, sessionId })))
      .onConflictDoNothing()
      .run();
  }
  // A line read again replaces its copy: a Codex item is stored half-finished, then whole.
  for (const line of rows.raw) {
    tx.insert(tables.sessionRaw)
      .values({ ...line, sessionId })
      .onConflictDoUpdate({
        target: [tables.sessionRaw.sessionId, tables.sessionRaw.lineUuid],
        set: { data: line.data },
      })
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
  for (const subagent of rows.subagents) {
    tx.insert(tables.subagents)
      .values({ ...subagent, sessionId })
      .onConflictDoUpdate({
        target: [tables.subagents.sessionId, tables.subagents.agentId],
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
  sessionId: string,
  rows: SessionRowsInput,
): ReadonlySet<string> => {
  const uuids = [...new Set(rows.entries.map((entry) => entry.lineUuid))];
  const found = chunks(uuids).flatMap((part) =>
    tx
      .select({ lineUuid: tables.sessionEntries.lineUuid })
      .from(tables.sessionEntries)
      .innerJoin(tables.sessions, eq(tables.sessions.id, tables.sessionEntries.sessionId))
      .where(
        and(
          eq(tables.sessions.runId, runId),
          ne(tables.sessionEntries.sessionId, sessionId),
          inArray(tables.sessionEntries.lineUuid, [...part]),
        ),
      )
      .all()
      .map((row) => row.lineUuid),
  );
  return new Set(found);
};

// A response only copied lines point at was paid for by the session that wrote them; one no line
// of this read points at (a Codex token record) stays.
const withoutCopies = (rows: SessionRowsInput, copied: ReadonlySet<string>): SessionRowsInput => {
  if (copied.size === 0) return rows;
  const entries = rows.entries.filter((entry) => !copied.has(entry.lineUuid));
  const kept = new Set(entries.map((entry) => entry.id));
  const pointed = new Set(rows.entries.map((entry) => entry.responseId));
  const keptPointed = new Set(entries.map((entry) => entry.responseId));
  return {
    ...rows,
    entries,
    raw: rows.raw.filter((line) => !copied.has(line.lineUuid)),
    toolCalls: rows.toolCalls.filter((call) => kept.has(call.entryId)),
    toolResults: rows.toolResults.filter((result) => kept.has(result.entryId)),
    responses: rows.responses.filter((r) => keptPointed.has(r.id) || !pointed.has(r.id)),
  };
};

const saveIn = (db: SessionsDb, sessionId: string, rows: SessionRowsInput, cursor: string): void =>
  db.transaction((tx) => {
    const session = tx
      .select({ runId: tables.sessions.runId })
      .from(tables.sessions)
      .where(eq(tables.sessions.id, sessionId))
      .get();
    // yok rm took the run while this read ran: its rows must not come back.
    if (session === undefined) return;
    updateSession(tx, sessionId, rows, cursor);
    insertRows(tx, sessionId, withoutCopies(rows, copiedLines(tx, session.runId, sessionId, rows)));
  }, IMMEDIATE);

const subagentsOf = (db: SessionsDb, sessionIds: readonly string[]) =>
  sessionIds.length === 0
    ? []
    : db
        .select()
        .from(tables.subagents)
        .where(inArray(tables.subagents.sessionId, [...sessionIds]))
        .all();

const withoutSession = <T extends { sessionId: string }>({ sessionId: _id, ...rest }: T) => rest;

const listForRunIn = (db: SessionsDb, runId: string) => {
  const found = db
    .select()
    .from(tables.sessions)
    .where(eq(tables.sessions.runId, runId))
    // linked in the order the run started them
    .orderBy(sql`rowid`)
    .all();
  const subs = subagentsOf(
    db,
    found.map((session) => session.id),
  );
  return found.map(({ cursor: _cursor, ...session }) => ({
    ...session,
    subagents: subs.filter((sub) => sub.sessionId === session.id).map(withoutSession),
  }));
};

// what the result says the tool did, such as the person's answers to the agent's questions
const responsesOf = (db: SessionsDb, sessionId: string) =>
  db
    .select()
    .from(responses)
    .where(eq(responses.sessionId, sessionId))
    .orderBy(asc(responses.startedAt))
    .all()
    .map((row) => ({
      id: row.id,
      agentId: row.agentId,
      nativeId: row.nativeId,
      model: row.model,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      tokens:
        row.outputTokens === null
          ? null
          : {
              input: row.inputTokens ?? 0,
              output: row.outputTokens,
              cacheRead: row.cacheReadTokens ?? 0,
              cacheWrite: row.cacheWriteTokens ?? 0,
              thinking: row.thinkingTokens ?? 0,
            },
    }));

const toJson = (text: unknown): tables.ToolJson =>
  typeof text === "string" ? (JSON.parse(text) as JsonValue) : null;

const shortenText = (text: ReturnType<typeof sql>, at: number) =>
  sql`case when length(${text}) > ${at} then substr(${text}, 1, ${at}) || char(10) || '… (' || (length(${text}) - ${at}) || ' more characters)' else ${text} end`;

const shortenBlocks = (blocks: ReturnType<typeof sql>, maxChars: number) => {
  const text = sql`json_extract(block.value, '$.text')`;
  return sql`(
    select json_group_array(json(case
      when block.type <> 'object' then json_quote(block.value)
      when json_extract(block.value, '$.type') in ('image', 'inputImage') then '{"type":"image"}'
      when json_type(block.value, '$.text') = 'text'
        then json_set(block.value, '$.text', ${shortenText(text, maxChars)})
      else block.value end))
    from json_each(${blocks}) as block)`;
};

// SQLite shortens the results, so the pictures' data never reaches this process. The page shows an
// object as its JSON text, so a long one is sent as the start of that.
const shortenResult = (maxChars: number) => {
  const result = sql`${tables.toolResults.result}`;
  const object = sql`(case json_type(${result}, '$.content') when 'array'
    then json_set(${result}, '$.content', json(${shortenBlocks(sql`json_extract(${result}, '$.content')`, maxChars)}))
    else ${result} end)`;
  return sql`case json_type(${result})
    when 'text' then json_quote(${shortenText(sql`json_extract(${result}, '$')`, maxChars)})
    when 'array' then ${shortenBlocks(result, maxChars)}
    when 'object' then case when length(${object}) > ${maxChars}
      then json_quote(${shortenText(object, maxChars)}) else ${object} end
    else ${result} end`.mapWith(toJson);
};

const readLogIn = (db: SessionsDb, runId: string, sessionId: string, maxChars?: number) => {
  const found = db
    .select()
    .from(tables.sessions)
    .where(and(eq(tables.sessions.id, sessionId), eq(tables.sessions.runId, runId)))
    .get();
  if (found === undefined) return undefined;
  const { cursor: _cursor, ...session } = found;
  const { details } = tables.sessionEntries;
  const shownDetails =
    maxChars === undefined
      ? details
      : sql`case ${tables.sessionEntries.msgType} when 'toolResult' then null else ${details} end`.mapWith(
          toJson,
        );
  const entries = db
    .select({ ...getTableColumns(tables.sessionEntries), details: shownDetails })
    .from(tables.sessionEntries)
    .where(eq(tables.sessionEntries.sessionId, sessionId))
    .orderBy(
      asc(tables.sessionEntries.agentId),
      asc(tables.sessionEntries.lineNumber),
      asc(tables.sessionEntries.subIndex),
    )
    .all()
    .map(withoutSession);
  const toolCalls = db
    .select({
      toolId: tables.toolCalls.toolId,
      entryId: tables.toolCalls.entryId,
      toolName: tables.toolCalls.toolName,
      toolInput: tables.toolCalls.toolInput,
      metadata: tables.toolCalls.metadata,
      result: maxChars === undefined ? tables.toolResults.result : shortenResult(maxChars),
      status: tables.toolResults.status,
      // when the result's line was written, so the viewer can show how long the call took
      resultAt: resultEntries.timestamp,
      resultMetadata: sql`${resultEntries.details} -> '$.metadata'`.mapWith(toJson),
    })
    .from(tables.toolCalls)
    .innerJoin(tables.sessionEntries, eq(tables.sessionEntries.id, tables.toolCalls.entryId))
    // a result of this session only: another session may reuse a tool id
    .leftJoin(
      tables.toolResults,
      and(
        eq(tables.toolResults.toolId, tables.toolCalls.toolId),
        // looked up by its id: a list of the session's entries would be gone through for every call
        sql`exists (select 1 from session_entries as own where own.id = ${tables.toolResults.entryId} and own.session_id = ${sessionId})`,
      ),
    )
    .leftJoin(resultEntries, eq(resultEntries.id, tables.toolResults.entryId))
    .where(eq(tables.sessionEntries.sessionId, sessionId))
    .all()
    .map((call) => ({
      ...call,
      toolInput: call.toolInput ?? null,
      metadata: call.metadata ?? null,
      result: call.result ?? null,
      resultMetadata: call.resultMetadata ?? null,
    }));
  return {
    session,
    entries,
    responses: responsesOf(db, sessionId),
    toolCalls,
    subagents: subagentsOf(db, [sessionId]).map(withoutSession),
  };
};

// Messages that only mark a step are skipped over by the reader, so it is given a few.
const LATEST_MESSAGES = 10;
const DescribedSchema = z.object({ description: z.string().trim().min(1) });

const readLatestIn = (db: SessionsDb, sessionId: string): SessionLatest => {
  const entries = tables.sessionEntries;
  const ofMain = and(eq(entries.sessionId, sessionId), eq(entries.agentId, "main"));
  const messages = db
    .select({ content: entries.content })
    .from(entries)
    .where(
      and(
        ofMain,
        eq(entries.msgType, "message"),
        eq(entries.role, "agent"),
        sql`json_extract(${entries.content}, '$.type') = 'text'`,
      ),
    )
    .orderBy(desc(entries.lineNumber), desc(entries.subIndex))
    .limit(LATEST_MESSAGES)
    .all()
    .flatMap(({ content }) => messageText(content ?? null) ?? []);
  // A call its session was closed under never gets a result; what was written after it says so.
  const lastMessage = sql`(select coalesce(max(line_number), 0) from session_entries
    where session_id = ${sessionId} and agent_id = 'main' and msg_type = 'message')`;
  const command = db
    .select({ input: tables.toolCalls.toolInput, startedAt: entries.timestamp })
    .from(entries)
    .innerJoin(tables.toolCalls, eq(tables.toolCalls.entryId, entries.id))
    .leftJoin(tables.toolResults, eq(tables.toolResults.toolId, tables.toolCalls.toolId))
    .where(
      and(
        ofMain,
        isNull(tables.toolResults.toolId),
        sql`${entries.lineNumber} >= ${lastMessage}`,
        sql`json_extract(${tables.toolCalls.metadata}, '$.type') = 'shell'`,
      ),
    )
    .orderBy(desc(entries.lineNumber), desc(entries.subIndex))
    .all()
    .flatMap(({ input, startedAt }) => {
      const described = DescribedSchema.safeParse(input).data;
      return described === undefined || startedAt === null ? [] : [{ ...described, startedAt }];
    })
    .at(0);
  return { messages, command: command ?? null };
};

const LINE_LIMIT = 300;

// LIKE reads % and _ as wildcards; a backslash before each makes it match only itself.
const likePattern = (words: string): string =>
  `%${words.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

// A message entry's words; null for reasoning, images and every other kind of entry.
export const messageText = (content: JsonValue | null): string | null => {
  const parsed = z.object({ type: z.literal("text"), value: z.string() }).safeParse(content);
  return parsed.success ? parsed.data.value : null;
};

// The line of a message that holds the words, cut short; null when the words span two lines or
// the entry is not text. LIKE matches ASCII letters in either case, so this does too.
const matchingLine = (text: string, words: string): string | null => {
  const wanted = words.toLowerCase();
  const line = text.split("\n").find((candidate) => candidate.toLowerCase().includes(wanted));
  if (line === undefined) return null;
  return line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line;
};

const searchIn = (
  db: SessionsDb,
  runId: string,
  words: string,
  limit: number,
): readonly SessionMatch[] =>
  db
    .select({
      sessionId: tables.sessionEntries.sessionId,
      at: tables.sessionEntries.timestamp,
      role: tables.sessionEntries.role,
      content: tables.sessionEntries.content,
    })
    .from(tables.sessionEntries)
    .innerJoin(tables.sessions, eq(tables.sessions.id, tables.sessionEntries.sessionId))
    .where(
      and(
        eq(tables.sessions.runId, runId),
        eq(tables.sessionEntries.msgType, "message"),
        sql`json_extract(${tables.sessionEntries.content}, '$.type') = 'text'`,
        sql`json_extract(${tables.sessionEntries.content}, '$.value') like ${likePattern(words)} escape '\\'`,
      ),
    )
    .orderBy(asc(tables.sessionEntries.timestamp))
    .limit(limit)
    .all()
    .flatMap((row) => {
      const line = matchingLine(messageText(row.content ?? null) ?? "", words);
      return line === null
        ? []
        : [{ sessionId: row.sessionId, at: row.at ?? "", role: row.role, line }];
    });

export const sessionLogStore = (db: SessionsDb, close: () => void): ISessionStore => ({
  linkLog: async ({ id, runId, agent }) => {
    db.insert(tables.sessions)
      .values({ id, runId, agent, createdAt: now() })
      .onConflictDoNothing()
      .run();
  },
  liveLogs: async () =>
    db.select().from(tables.sessions).where(eq(tables.sessions.status, "live")).all(),
  syncFrom: async () =>
    db.select({ createdAt: tables.syncFrom.createdAt }).from(tables.syncFrom).get()?.createdAt ??
    "",
  save: async (sessionId, rows, cursor) => saveIn(db, sessionId, rows, cursor),
  end: async (sessionId) => {
    db.update(tables.sessions)
      .set({ status: "ended" })
      .where(eq(tables.sessions.id, sessionId))
      .run();
  },
  reopen: async (sessionId) => {
    db.update(tables.sessions)
      .set({ status: "live" })
      .where(eq(tables.sessions.id, sessionId))
      .run();
  },
  listForRun: async (runId) => listForRunIn(db, runId),
  readLog: async (runId, sessionId, maxChars) => readLogIn(db, runId, sessionId, maxChars),
  readLatest: async (sessionId) => readLatestIn(db, sessionId),
  search: async (runId, text, limit) => searchIn(db, runId, text, limit),
  // every row under the sessions goes by cascade
  removeForRun: async (runId) => {
    db.delete(tables.sessions).where(eq(tables.sessions.runId, runId)).run();
  },
  close: async () => close(),
});
