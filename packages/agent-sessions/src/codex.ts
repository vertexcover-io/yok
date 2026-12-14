import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  type CodexHistory,
  type CodexHistoryReader,
  type CodexItemEntry,
  type CodexThread,
  type CodexTurn,
  createCodexHistoryClient,
} from "./codex-history.ts";
import type { ReadOptions } from "./index.ts";
import { appendedLines, parsedCursor, parseLine, redactJson, uuidV5 } from "./jsonl.ts";
import { type FileRecord, MAIN_AGENT, type ResponseRecord, toRows } from "./rows.ts";
import type {
  NormalizedMessage,
  SessionRef,
  SessionRows,
  SubagentRow,
  ToolResultMetadata,
} from "./schema.ts";

const NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const TOOL_TYPES = [
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageView",
  "imageGeneration",
  "sleep",
];
// Their input is fixed when they start, so the call can be sent before the result exists.
const EARLY_CALL_TYPES = ["commandExecution", "mcpToolCall", "dynamicToolCall"];
const TEXT_TYPES = ["agentMessage", "plan", "reasoning", "webSearch", "imageGeneration"];
// items the model wrote as text, linked to the call that wrote them
const MODEL_TYPES = ["agentMessage", "plan", "reasoning"];
const TERMINAL_STATUSES = ["completed", "failed", "declined", "interrupted"];
const objectOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};
const stringOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
const arrayOf = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const redactedEntry = (entry: CodexItemEntry): CodexItemEntry => {
  let input = entry.item.arguments;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      /* Custom tool input need not be JSON. */
    }
  }
  const item = objectOf(
    redactJson({ ...entry.item, ...(input === undefined ? {} : { arguments: input }) }),
  );
  return { ...entry, item: { ...item, id: entry.item.id, type: entry.item.type } };
};
const stamp = (value: number | null | undefined): string | undefined =>
  value === null || value === undefined ? undefined : new Date(value).toISOString();
const invocationId = (threadId: string, entry: CodexItemEntry): string =>
  `codex:${uuidV5(NAMESPACE, JSON.stringify([threadId, entry.turnId, entry.item.id]))}`;

// Codex hands the model its environment and AGENTS.md as user input; the person typed neither.
const isInstructions = (text: string): boolean =>
  ["<environment_context>", "# AGENTS.md instructions for"].some((start) =>
    text.trimStart().startsWith(start),
  );

type Context = { readonly history: CodexHistory; readonly sessionId: string };

const isSpawnCall = (entry: CodexItemEntry): boolean =>
  entry.item.type === "collabAgentToolCall" && entry.item.tool === "spawnAgent";

// Codex 0.162 records spawn_agent only as a subAgentActivity started item. When a spawnAgent call
// names the same child, that call stands for the spawn and this item stays a plain record.
const isSpawnActivity = (entry: CodexItemEntry, history: CodexHistory): boolean =>
  entry.item.type === "subAgentActivity" &&
  entry.item.kind === "started" &&
  !history.items.some(
    (other) =>
      isSpawnCall(other) &&
      arrayOf(other.item.receiverThreadIds).includes(entry.item.agentThreadId),
  );

const normalized = (entry: CodexItemEntry, context: Context): ReadonlyArray<NormalizedMessage> => {
  const { thread } = context.history;
  const item = objectOf(redactJson(entry.item));
  const subagent = thread.id !== context.sessionId;
  const common = {
    sessionId: context.sessionId,
    source: "codex" as const,
    sourceSchemaVersion: 1,
    trackId: subagent ? `agent:${thread.id}` : "main",
    cwd: stringOf(item.cwd) ?? thread.cwd,
    ...(subagent ? { agentId: thread.id } : {}),
    ...(stamp(entry.startedAtMs) ? { timestamp: stamp(entry.startedAtMs) } : {}),
  };
  const text = (value: string, subIndex = 0, reasoning = false): NormalizedMessage => ({
    ...common,
    subIndex,
    msgType: "message",
    role: "assistant",
    content: { type: reasoning ? "reasoning" : "text", value },
  });
  const custom = (): NormalizedMessage => ({
    ...common,
    subIndex: 0,
    msgType: "custom",
    subType: entry.item.type,
  });
  if (item.type === "userMessage") {
    return arrayOf(item.content).flatMap((part, subIndex): NormalizedMessage[] => {
      const input = objectOf(part);
      if (input.type === "text" && typeof input.text === "string")
        return [
          {
            ...common,
            subIndex,
            msgType: "message",
            role: "user",
            ...(isInstructions(input.text) ? { subType: "instructions" } : {}),
            content: { type: "text", value: input.text },
          },
        ];
      const url = stringOf(input.url);
      if (input.type === "image" && url)
        return [
          {
            ...common,
            subIndex,
            msgType: "message",
            role: "user",
            content: {
              type: "image",
              value: url,
              mediaType: /^data:(image\/[^;,]+)/.exec(url)?.[1] ?? "application/octet-stream",
              encoding: "url",
            },
          },
        ];
      return [{ ...custom(), subIndex }];
    });
  }
  if (item.type === "agentMessage" || item.type === "plan")
    return [text(typeof item.text === "string" ? item.text : "")];
  if (item.type === "reasoning")
    return [
      text(
        [...arrayOf(item.summary), ...arrayOf(item.content)]
          .filter((part): part is string => typeof part === "string")
          .join("\n\n"),
        0,
        true,
      ),
    ];
  if (item.type === "hookPrompt")
    return arrayOf(item.fragments).map((fragment, subIndex) => ({
      ...common,
      subIndex,
      msgType: "message",
      role: "user",
      subType: "toolInjection",
      details: { isMeta: true },
      content: { type: "text", value: stringOf(objectOf(fragment).text) ?? "" },
    }));
  if (item.type === "contextCompaction")
    return [{ ...common, subIndex: 0, msgType: "compaction", details: { type: "boundary" } }];
  if (item.type === "turnCompleted") {
    // A separate observer may project an active external turn as interrupted.
    if (item.status === "interrupted" && item.completedAt === null) return [custom()];
    return [
      {
        ...common,
        subIndex: 0,
        msgType: "turnEvent",
        details: {
          type: item.status === "completed" ? "unknown" : "aborted",
          status: item.status === "completed" ? "completed" : "aborted",
          reason: stringOf(item.status),
        },
      },
    ];
  }
  const spawnActivity = isSpawnActivity(entry, context.history);
  if (!TOOL_TYPES.includes(entry.item.type) && !spawnActivity) return [custom()];
  const callId = invocationId(thread.id, entry);
  const name = spawnActivity
    ? "spawnAgent"
    : item.type === "mcpToolCall"
      ? `mcp__${stringOf(item.server) ?? "unknown"}__${stringOf(item.tool) ?? "unknown"}`
      : (stringOf(item.tool) ?? entry.item.type);
  const shell = item.type === "commandExecution" ? stringOf(item.command) : undefined;
  const call: NormalizedMessage = {
    ...common,
    subIndex: 0,
    msgType: "toolCall",
    details: {
      callId,
      name,
      input: item.arguments ?? (shell ? { command: shell, cwd: common.cwd } : item),
      ...(shell ? { metadata: { type: "shell", command: shell } } : {}),
    },
  };
  const failure =
    item.status === "failed" ||
    item.success === false ||
    (typeof item.exitCode === "number" && item.exitCode !== 0);
  const status = failure
    ? "failure"
    : item.status === "declined" || item.status === "interrupted"
      ? "cancelled"
      : spawnActivity || item.status === "completed" || item.success === true
        ? "success"
        : "unknown";
  let metadata: ToolResultMetadata | undefined;
  if (item.type === "fileChange" && item.status === "completed") {
    const files = arrayOf(item.changes).flatMap((value) => {
      const change = objectOf(value);
      const kind = objectOf(change.kind);
      const path = stringOf(kind.move_path) ?? stringOf(change.path);
      return !path || kind.type === "delete"
        ? []
        : [{ path: resolve(common.cwd, path), created: kind.type === "add" }];
    });
    metadata = { type: "writes", files };
  }
  return [
    call,
    {
      ...common,
      ...(stamp(entry.completedAtMs) ? { timestamp: stamp(entry.completedAtMs) } : {}),
      subIndex: 1,
      msgType: "toolResult",
      details: {
        callId,
        status,
        output:
          item.type === "commandExecution"
            ? (item.aggregatedOutput ?? "")
            : (item.result ?? item.error ?? item.contentItems ?? item),
        ...(metadata ? { metadata } : {}),
      },
    },
  ];
};

// A separate observer may project an active external turn as interrupted.
const turnEnded = (turn: CodexTurn | undefined): boolean =>
  turn !== undefined &&
  turn.status !== "inProgress" &&
  !(turn.status === "interrupted" && turn.completedAt == null);

const isComplete = (entry: CodexItemEntry, turn: CodexTurn | undefined): boolean => {
  if (turnEnded(turn)) return true;
  const terminal = TERMINAL_STATUSES.includes(stringOf(entry.item.status) ?? "");
  if (TEXT_TYPES.includes(entry.item.type)) return terminal || Boolean(entry.completedAtMs);
  return terminal || !TOOL_TYPES.includes(entry.item.type);
};

const turnEvent = (turn: CodexTurn): CodexItemEntry => ({
  turnId: turn.id,
  item: {
    id: `turn:${turn.id}`,
    type: "turnCompleted",
    status: turn.status,
    completedAt: turn.completedAt ?? null,
  },
  ...(turn.completedAt == null ? {} : { startedAtMs: turn.completedAt * 1000 }),
});

const orderedEntries = (history: CodexHistory): ReadonlyArray<CodexItemEntry> => {
  const byTurn = new Map<string, CodexItemEntry[]>();
  for (const entry of history.items) {
    const items = byTurn.get(entry.turnId);
    if (items) items.push(entry);
    else byTurn.set(entry.turnId, [entry]);
  }
  const turnIds = new Set(history.turns.map((turn) => turn.id));
  return [
    ...history.turns.flatMap((turn) => [
      ...(byTurn.get(turn.id) ?? []),
      ...(turnEnded(turn) ? [turnEvent(turn)] : []),
    ]),
    ...history.items.filter((entry) => !turnIds.has(entry.turnId)),
  ];
};
const PointerSchema = z.strictObject({
  turnId: z.string(),
  itemId: z.string(),
  ordinal: z.number().int().positive(),
});
type Pointer = z.infer<typeof PointerSchema>;

// offset: the byte after the last complete line read, where the next read starts. open: the first
// model item of the call the last record has not closed yet. recent: the call of each model item
// lately read, for a history item that arrives a read after its rollout line. records and counts:
// token_usage_record and token_count lines so far, which tell an old Codex apart.
const RolloutSchema = z.strictObject({
  path: z.string(),
  size: z.number(),
  mtimeMs: z.number(),
  lines: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  open: z.string().optional(),
  recent: z.record(z.string(), z.string()),
  records: z.number().int().nonnegative(),
  counts: z.number().int().nonnegative(),
});
// enough to cover the items of the last few calls
const RECENT_ITEMS = 200;
type Rollout = z.infer<typeof RolloutSchema>;

// end: the last item read. pending: items seen unfinished; partial marks those whose call was
// already stored. updatedAt: the thread's update time once a read saw everything up to it.
const ThreadStateSchema = z.strictObject({
  updatedAt: z.number(),
  end: PointerSchema.optional(),
  pending: z.array(PointerSchema.extend({ partial: z.boolean() })),
  rollout: RolloutSchema.optional(),
});
type ThreadState = z.infer<typeof ThreadStateSchema>;

const CodexCursorSchema = z.strictObject({
  agent: z.literal("codex"),
  threads: z.record(z.string(), ThreadStateSchema),
});
type CodexCursor = z.infer<typeof CodexCursorSchema>;

const TokenRecordSchema = z.looseObject({
  timestamp: z.string().optional(),
  type: z.literal("token_usage_record"),
  payload: z.looseObject({
    response_id: z.string().min(1),
    usage: z.looseObject({
      input_tokens: z.number(),
      cached_input_tokens: z.number().default(0),
      cache_write_input_tokens: z.number().default(0),
      output_tokens: z.number(),
      reasoning_output_tokens: z.number().default(0),
    }),
  }),
});
// a reasoning or reply item the model wrote: the only items whose rollout id the history repeats
const ModelItemSchema = z.looseObject({
  type: z.literal("response_item"),
  payload: z.union([
    z.looseObject({ type: z.literal("reasoning"), id: z.string().min(1) }),
    z.looseObject({
      type: z.literal("message"),
      role: z.literal("assistant"),
      id: z.string().min(1),
    }),
  ]),
});

type Seen = Readonly<{ pointer: Pointer; pending?: ThreadState["pending"][number] }>;
type Spawned = Readonly<{ threadId: string; spawnToolUseId: string }>;
type ThreadRead = Readonly<{
  thread: CodexThread;
  records: readonly FileRecord[];
  responses: readonly ResponseRecord[];
  // the rollout has token_count lines and no token_usage_record: a Codex too old to read tokens of
  oldTokens: boolean;
  state: ThreadState;
  spawned: readonly Spawned[];
}>;

const keyOf = (pointer: { readonly turnId: string; readonly itemId: string }): string =>
  JSON.stringify([pointer.turnId, pointer.itemId]);

// The items after the cursor's end, and those it left pending that have now finished. Ported from
// Samskara's buildTrack; storage skips an item already stored, so reading one twice is harmless.
const threadRecords = (
  history: CodexHistory,
  sessionId: string,
  prev: ThreadState | undefined,
  now: number,
  callOf: ReadonlyMap<string, string>,
): Readonly<{ records: readonly FileRecord[]; state: Omit<ThreadState, "rollout"> }> => {
  const { thread } = history;
  const turns = new Map(history.turns.map((turn) => [turn.id, turn]));
  const entries = orderedEntries(history).map(redactedEntry);
  const keys = entries.map((entry) => keyOf({ turnId: entry.turnId, itemId: entry.item.id }));
  const endIndex = prev?.end ? keys.indexOf(keyOf(prev.end)) : -1;
  const waiting = new Map((prev?.pending ?? []).map((item) => [keyOf(item), item]));
  const finished = new Set<string>();
  const seen: Seen[] = [];
  const records: FileRecord[] = [];
  let ordinal = prev?.end?.ordinal ?? 0;
  const emit = (
    entry: CodexItemEntry,
    lineNumber: number,
    keep: (message: NormalizedMessage) => boolean,
  ): void => {
    const [first, ...rest] = normalized(entry, { history, sessionId }).filter(keep);
    if (!first) return;
    const model = MODEL_TYPES.includes(entry.item.type);
    records.push({
      lineUuid: uuidV5(
        NAMESPACE,
        JSON.stringify(["codex", thread.id, entry.turnId, entry.item.id]),
      ),
      lineNumber,
      raw: redactJson(entry),
      messages: [first, ...rest],
      ...(model
        ? {
            response: {
              key: callOf.get(entry.item.id) ?? entry.item.id,
              ...(thread.model ? { model: thread.model } : {}),
            },
          }
        : {}),
    });
  };
  entries.forEach((entry, index) => {
    const key = keys[index] ?? "";
    const complete = isComplete(entry, turns.get(entry.turnId));
    const saved = waiting.get(key);
    if (saved) {
      if (!complete) return;
      finished.add(key);
      emit(entry, saved.ordinal, (message) => !saved.partial || message.subIndex !== 0);
      return;
    }
    if (index <= endIndex) return;
    const pointer = { turnId: entry.turnId, itemId: entry.item.id, ordinal: ++ordinal };
    if (complete) {
      seen.push({ pointer });
      emit(entry, pointer.ordinal, () => true);
      return;
    }
    const partial = EARLY_CALL_TYPES.includes(entry.item.type);
    seen.push({ pointer, pending: { ...pointer, partial } });
    if (partial) emit(entry, pointer.ordinal, (message) => message.subIndex === 0);
  });
  // A pending item whose turn is gone was rolled back.
  const kept = (prev?.pending ?? []).filter(
    (item) => turns.has(item.turnId) && !finished.has(keyOf(item)),
  );
  const end = seen.at(-1)?.pointer ?? prev?.end;
  return {
    records: records.toSorted((left, right) => left.lineNumber - right.lineNumber),
    state: {
      // updatedAt counts whole seconds: a write later in the second it was read in leaves it as
      // it was, so such a thread keeps its old updatedAt and is read once more next tick.
      updatedAt: thread.updatedAt < now ? thread.updatedAt : (prev?.updatedAt ?? 0),
      ...(end ? { end } : {}),
      pending: [...kept, ...seen.flatMap((item) => (item.pending ? [item.pending] : []))],
    },
  };
};

// Reads what the rollout gained for the model calls it records. A token_usage_record closes one
// call: the reasoning and reply items written since the last record are that call's, keyed by the
// first of them, so the history's items of the call land on the same response; the open call and
// recent items are kept in the cursor, so a call split across reads keeps its key. A call with no
// such item is keyed by its own response id. Tool items carry ids the rollout does not repeat, so
// they stay unlinked. Codex counts cached tokens inside input_tokens and Claude does not, so
// input is stored without them.
const readRollout = async (
  thread: CodexThread,
  agentId: string,
  prev: Rollout | undefined,
): Promise<
  Readonly<{
    responses: readonly ResponseRecord[];
    callOf: ReadonlyMap<string, string>;
    oldTokens: boolean;
    rollout?: Rollout;
  }>
> => {
  if (!thread.path) {
    return {
      responses: [],
      callOf: new Map(),
      oldTokens: false,
      ...(prev ? { rollout: prev } : {}),
    };
  }
  const file = await stat(thread.path);
  const restart = prev?.path !== thread.path || file.size < prev.size;
  const from = restart ? undefined : prev;
  const unchanged = from?.size === file.size && from.mtimeMs === file.mtimeMs;
  const read = unchanged
    ? { lines: [], offset: from.offset }
    : await appendedLines(thread.path, from?.offset ?? 0, file.size, from?.lines ?? 0);
  const callOf = new Map(Object.entries(from?.recent ?? {}));
  const responses: ResponseRecord[] = [];
  let open = from?.open;
  let records = from?.records ?? 0;
  let counts = from?.counts ?? 0;
  for (const { text } of read.lines) {
    if (text.includes('"token_count"')) counts += 1;
    if (text.includes('"response_item"')) {
      const item = ModelItemSchema.safeParse(parseLine(text));
      if (item.success) {
        open ??= item.data.payload.id;
        callOf.set(item.data.payload.id, open);
      }
      continue;
    }
    if (!text.includes('"token_usage_record"')) continue;
    const record = TokenRecordSchema.safeParse(parseLine(text));
    if (!record.success) continue;
    records += 1;
    const { response_id: nativeId, usage } = record.data.payload;
    responses.push({
      key: open ?? nativeId,
      agentId,
      nativeId,
      ...(thread.model ? { model: thread.model } : {}),
      ...(record.data.timestamp ? { timestamp: record.data.timestamp } : {}),
      tokens: {
        input: Math.max(0, usage.input_tokens - usage.cached_input_tokens),
        output: usage.output_tokens,
        cacheRead: usage.cached_input_tokens,
        cacheWrite: usage.cache_write_input_tokens,
        thinking: usage.reasoning_output_tokens,
      },
    });
    open = undefined;
  }
  const rollout = RolloutSchema.parse({
    path: thread.path,
    size: file.size,
    mtimeMs: file.mtimeMs,
    lines: read.lines.at(-1)?.lineNumber ?? from?.lines ?? 0,
    offset: read.offset,
    ...(open === undefined ? {} : { open }),
    recent: Object.fromEntries([...callOf].slice(-RECENT_ITEMS)),
    records,
    counts,
  });
  return { responses, callOf, oldTokens: records === 0 && counts > 0, rollout };
};

const spawnedIds = (entry: CodexItemEntry, history: CodexHistory): ReadonlyArray<unknown> => {
  if (isSpawnCall(entry)) return arrayOf(entry.item.receiverThreadIds);
  if (isSpawnActivity(entry, history)) return [entry.item.agentThreadId];
  return [];
};

// The threads an item of this read spawned, each with the id of the call that spawned it.
const spawnedThreads = (history: CodexHistory): readonly Spawned[] =>
  history.items.flatMap((entry) =>
    spawnedIds(entry, history).flatMap((id) =>
      typeof id === "string"
        ? [{ threadId: id, spawnToolUseId: invocationId(history.thread.id, entry) }]
        : [],
    ),
  );

const historySince = async (
  client: CodexHistoryReader,
  threadId: string,
  prev: ThreadState | undefined,
): Promise<CodexHistory> => {
  const fromTurnId = prev?.pending[0]?.turnId ?? prev?.end?.turnId;
  const history = await client.readThread(threadId, {
    ...(fromTurnId ? { fromTurnId } : {}),
    ...(prev ? { unchangedSince: prev.updatedAt } : {}),
  });
  const end = prev?.end;
  if (history.turns.length === 0 || !end || history.turns.some((turn) => turn.id === end.turnId)) {
    return history;
  }
  // The saved end turn is gone, so Codex rewound the thread: read it whole.
  return client.readThread(threadId);
};

const readThread = async (
  client: CodexHistoryReader,
  sessionId: string,
  threadId: string,
  prev: ThreadState | undefined,
  now: number,
): Promise<ThreadRead> => {
  const history = await historySince(client, threadId, prev);
  const agentId = history.thread.id === sessionId ? MAIN_AGENT : history.thread.id;
  const unchanged = prev !== undefined && history.thread.updatedAt === prev.updatedAt;
  const calls = await readRollout(history.thread, agentId, prev?.rollout);
  const rollout = calls.rollout ? { rollout: calls.rollout } : {};
  const tokens = { responses: calls.responses, oldTokens: calls.oldTokens };
  if (unchanged) {
    return {
      thread: history.thread,
      records: [],
      ...tokens,
      state: { ...prev, ...rollout },
      spawned: [],
    };
  }
  const { records, state } = threadRecords(history, sessionId, prev, now, calls.callOf);
  return {
    thread: history.thread,
    records,
    ...tokens,
    state: { ...state, ...rollout },
    spawned: spawnedThreads(history),
  };
};

// The main thread, then every thread the cursor knows, then each thread this read saw spawned.
const readFamily = async (
  client: CodexHistoryReader,
  sessionId: string,
  prev: CodexCursor,
  now: number,
  queue: readonly string[],
  done: readonly ThreadRead[] = [],
): Promise<readonly ThreadRead[]> => {
  const [threadId, ...rest] = queue;
  if (threadId === undefined) return done;
  if (done.some((read) => read.thread.id === threadId)) {
    return readFamily(client, sessionId, prev, now, rest, done);
  }
  const read = await readThread(client, sessionId, threadId, prev.threads[threadId], now);
  const next = [...rest, ...read.spawned.map((spawn) => spawn.threadId)];
  return readFamily(client, sessionId, prev, now, next, [...done, read]);
};

const subagentRow = (
  read: ThreadRead,
  sessionId: string,
  spawnIds: ReadonlyMap<string, string>,
): SubagentRow => {
  const { thread } = read;
  const spawnToolUseId = spawnIds.get(thread.id);
  return {
    agentId: thread.id,
    ...(thread.agentRole ? { agentType: thread.agentRole } : {}),
    ...(thread.agentNickname ? { description: thread.agentNickname } : {}),
    ...(spawnToolUseId ? { spawnToolUseId } : {}),
    ...(thread.parentThreadId && thread.parentThreadId !== sessionId
      ? { parentAgentId: thread.parentThreadId }
      : {}),
    ...(thread.path ? { sourcePath: thread.path } : {}),
  };
};

const DEFAULT_COMMAND = ["codex", "app-server", "--listen", "stdio://"] as const;
// One history service for the process, started by the first Codex read and kept while in use.
let reader: Readonly<{ key: string; client: CodexHistoryReader }> | undefined;

const codexReader = async (options: ReadOptions): Promise<CodexHistoryReader> => {
  const home = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const [command = "codex", ...args] = options.codexCommand ?? DEFAULT_COMMAND;
  const key = JSON.stringify([home, command, args]);
  if (reader?.key === key) return reader.client;
  await reader?.client.close();
  reader = { key, client: createCodexHistoryClient({ home, command, args }) };
  return reader.client;
};

export const closeCodexReader = async (): Promise<void> => {
  const current = reader;
  reader = undefined;
  await current?.client.close();
};

export const readCodex = async (
  session: SessionRef,
  cursor: string | undefined,
  options: ReadOptions,
): Promise<Readonly<{ rows: SessionRows; cursor: string }>> => {
  const prev: CodexCursor = parsedCursor(CodexCursorSchema, cursor) ?? {
    agent: "codex",
    threads: {},
  };
  const client = await codexReader(options);
  const now = Math.floor(Date.now() / 1000);
  const queue = [session.sessionId, ...Object.keys(prev.threads)];
  const reads = await readFamily(client, session.sessionId, prev, now, queue);
  const main = reads[0]?.thread;
  if (main === undefined) throw new Error(`codex thread ${session.sessionId} was not read`);
  const spawnIds = new Map(
    reads.flatMap((read) =>
      read.spawned.map((spawn) => [spawn.threadId, spawn.spawnToolUseId] as const),
    ),
  );
  const subagents = reads
    .filter(
      (read) => read.thread.id !== session.sessionId && prev.threads[read.thread.id] === undefined,
    )
    .map((read) => subagentRow(read, session.sessionId, spawnIds));
  const next = CodexCursorSchema.parse({
    agent: "codex",
    threads: Object.fromEntries(reads.map((read) => [read.thread.id, read.state])),
  });
  return {
    rows: {
      log: {
        source: main.path ?? `codex/${main.id}`,
        ...(reads.some((read) => read.oldTokens)
          ? { tokensUnavailable: "Codex too old: token counts need Codex 0.153 or later" }
          : {}),
        cwd: main.cwd,
        startedAt: new Date(main.createdAt * 1000).toISOString(),
        // a subagent's write leaves the main thread's updatedAt alone, so the newest thread counts
        lastMessageAt: new Date(
          Math.max(...reads.map((read) => read.thread.updatedAt)) * 1000,
        ).toISOString(),
        ...(main.model ? { model: main.model } : {}),
      },
      ...toRows(
        session.sessionId,
        reads.flatMap((read) => read.records),
        reads.flatMap((read) => read.responses),
      ),
      subagents,
    },
    cursor: JSON.stringify(next),
  };
};
