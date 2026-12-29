import { zstdCompressSync } from "node:zlib";
import { uuidV5 } from "./jsonl.ts";
import {
  type AgentResponseRow,
  AgentResponseRowSchema,
  type EntryRow,
  EntryRowSchema,
  type NormalizedMessage,
  type ParsedRecord,
  type RawRow,
  type Role,
  type SessionRows,
  type TokenUsage,
  type ToolCallRow,
  ToolCallRowSchema,
  type ToolResultRow,
  ToolResultRowSchema,
} from "./schema.ts";

// The model call a line's agent blocks came from. key is what the reader groups the call by: the
// same key on two lines, or in two reads, names one response.
export type ResponseRef = Readonly<{
  key: string;
  nativeId?: string;
  model?: string;
  tokens?: TokenUsage;
}>;
export type FileRecord = ParsedRecord & Readonly<{ response?: ResponseRef }>;
// A model call known from a token record alone, with no line of the conversation behind it.
export type ResponseRecord = ResponseRef & Readonly<{ agentId: string; timestamp?: string }>;
export type LogRows = Omit<SessionRows, "log" | "subagents">;

export const MAIN_AGENT = "main";

export const EMPTY_ROWS: SessionRows = {
  log: {},
  entries: [],
  raw: [],
  toolCalls: [],
  toolResults: [],
  responses: [],
  subagents: [],
};

const ENTRY_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const RESPONSE_NAMESPACE = "6ba7b812-9dad-11d1-80b4-00c04fd430c8";

// A parsed message keeps its unset optional keys as undefined, which a JSON column refuses.
const toJson = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripImage = (block: unknown): unknown => {
  if (!isObject(block)) return block;
  if (block.type === "inputImage") return { type: block.type };
  if (block.type !== "image") return block;
  // Claude keeps the picture in the block's source, an MCP server in the block itself
  const { data: _data, source, ...rest } = block;
  if (!isObject(source)) return rest;
  const { data: _source, ...about } = source;
  return { ...rest, source: about };
};

// A screenshot a tool answered with is up to a megabyte of base64 that nothing shows. The raw copy of
// the line keeps it. Codex wraps an MCP server's blocks in an object.
const stripImageData = (output: unknown): unknown => {
  if (Array.isArray(output)) return output.map(stripImage);
  if (!isObject(output) || !Array.isArray(output.content)) return output;
  return { ...output, content: output.content.map(stripImage) };
};

const entryIdFor = (sessionId: string, lineUuid: string, subIndex: number): string =>
  uuidV5(ENTRY_NAMESPACE, JSON.stringify([sessionId, lineUuid, subIndex]));

export const responseIdFor = (sessionId: string, agentId: string, key: string): string =>
  uuidV5(RESPONSE_NAMESPACE, JSON.stringify([sessionId, agentId, key]));

const agentOf = (message: NormalizedMessage): string => message.agentId ?? MAIN_AGENT;

// An injected turn carries a subType; one without is a prompt the person sent.
const roleOf = (message: NormalizedMessage, modelLine: boolean): Role => {
  switch (message.msgType) {
    case "toolResult":
      return "tool";
    case "toolCall":
      return "agent";
    case "localCommand":
      return "user";
    case "message":
      if (message.role === "assistant") return "agent";
      return message.role === "user" && message.subType === undefined ? "user" : "harness";
    default:
      return modelLine ? "agent" : "harness";
  }
};

const toEntry = (sessionId: string, record: FileRecord, message: NormalizedMessage): EntryRow => {
  const role = roleOf(message, record.response !== undefined);
  const responseId =
    role === "agent" && record.response !== undefined
      ? responseIdFor(sessionId, agentOf(message), record.response.key)
      : undefined;
  return EntryRowSchema.parse({
    id: entryIdFor(sessionId, record.lineUuid, message.subIndex),
    lineUuid: record.lineUuid,
    subIndex: message.subIndex,
    agentId: agentOf(message),
    lineNumber: record.lineNumber,
    timestamp: message.timestamp,
    msgType: message.msgType,
    subType: "subType" in message ? message.subType : undefined,
    role,
    responseId,
    parentUuid: message.parentUuid,
    model: message.model,
    content: message.msgType === "message" ? toJson(message.content) : undefined,
    details: "details" in message ? toJson(message.details) : undefined,
    sourceSchemaVersion: message.sourceSchemaVersion,
  });
};

const toRaw = (record: FileRecord): RawRow => ({
  lineUuid: record.lineUuid,
  data: zstdCompressSync(JSON.stringify(record.raw)),
});

const toolCallsOf = (entry: EntryRow, message: NormalizedMessage): ToolCallRow[] => {
  if (message.msgType !== "toolCall") return [];
  const { callId, name, input, metadata } = message.details;
  return [
    ToolCallRowSchema.parse({
      toolId: callId,
      entryId: entry.id,
      toolName: name,
      toolInput: toJson(input) ?? null,
      metadata: toJson(metadata),
    }),
  ];
};

const toolResultsOf = (entry: EntryRow, message: NormalizedMessage): ToolResultRow[] => {
  if (message.msgType !== "toolResult") return [];
  const { callId, output, status } = message.details;
  return [
    ToolResultRowSchema.parse({
      toolId: callId,
      entryId: entry.id,
      result: toJson(output) ?? null,
      status,
    }),
  ];
};

const responseOf = (sessionId: string, record: ResponseRecord): AgentResponseRow =>
  AgentResponseRowSchema.parse({
    id: responseIdFor(sessionId, record.agentId, record.key),
    agentId: record.agentId,
    nativeId: record.nativeId,
    model: record.model,
    startedAt: record.timestamp,
    endedAt: record.timestamp,
    tokens: record.tokens,
  });

const earliest = (a?: string, b?: string): string | undefined =>
  a === undefined || (b !== undefined && b < a) ? b : a;
const latest = (a?: string, b?: string): string | undefined =>
  a === undefined || (b !== undefined && b > a) ? b : a;

// Two reports of one call: the span of both, and the larger output count, since an early line can
// carry a placeholder.
export const mergeResponses = (
  left: AgentResponseRow,
  right: AgentResponseRow,
): AgentResponseRow => {
  const tokens =
    left.tokens === undefined || (right.tokens?.output ?? -1) > left.tokens.output
      ? right.tokens
      : left.tokens;
  return AgentResponseRowSchema.parse({
    ...left,
    nativeId: left.nativeId ?? right.nativeId,
    model: left.model ?? right.model,
    startedAt: earliest(left.startedAt, right.startedAt),
    endedAt: latest(left.endedAt, right.endedAt),
    tokens,
  });
};

const mergedById = (rows: readonly AgentResponseRow[]): AgentResponseRow[] => [
  ...rows
    .reduce((byId, row) => {
      const known = byId.get(row.id);
      return byId.set(row.id, known === undefined ? row : mergeResponses(known, row));
    }, new Map<string, AgentResponseRow>())
    .values(),
];

const stripResultImages = (message: NormalizedMessage): NormalizedMessage =>
  message.msgType === "toolResult"
    ? {
        ...message,
        details: { ...message.details, output: stripImageData(message.details.output) },
      }
    : message;

export const toRows = (
  sessionId: string,
  records: readonly FileRecord[],
  responseRecords: readonly ResponseRecord[] = [],
): LogRows => {
  const blocks = records.flatMap((record) =>
    record.messages
      .map(stripResultImages)
      .map((message) => ({ message, entry: toEntry(sessionId, record, message) })),
  );
  const fromLines = records.flatMap((record): ResponseRecord[] => {
    const first = record.messages[0];
    return record.response === undefined
      ? []
      : [
          {
            ...record.response,
            agentId: agentOf(first),
            ...(first.timestamp === undefined ? {} : { timestamp: first.timestamp }),
          },
        ];
  });
  return {
    entries: blocks.map(({ entry }) => entry),
    raw: records.map(toRaw),
    toolCalls: blocks.flatMap(({ entry, message }) => toolCallsOf(entry, message)),
    toolResults: blocks.flatMap(({ entry, message }) => toolResultsOf(entry, message)),
    responses: mergedById(
      [...fromLines, ...responseRecords].map((record) => responseOf(sessionId, record)),
    ),
  };
};
