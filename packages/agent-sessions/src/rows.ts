import { zstdCompressSync } from "node:zlib";
import { uuidV5 } from "./lines.ts";
import {
  type EntryRow,
  EntryRowSchema,
  type NormalizedMessage,
  type ParsedRecord,
  type RawRow,
  RawRowSchema,
  type SessionRows,
  type TokenUsage,
  type TokenUsageRow,
  type ToolCallRow,
  ToolCallRowSchema,
  type ToolResultRow,
  ToolResultRowSchema,
} from "./schema.ts";

// byteOffset: where the line starts in its file; a record read from a service has none
export type FileRecord = ParsedRecord & Readonly<{ byteOffset?: number }>;
export type LogRows = Omit<SessionRows, "log" | "subagents">;

export const EMPTY_ROWS: SessionRows = {
  log: {},
  entries: [],
  raw: [],
  toolCalls: [],
  toolResults: [],
  tokenUsage: [],
  subagents: [],
};

const ENTRY_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";

// A parsed message keeps its unset optional keys as undefined, which a JSON column refuses.
const toJson = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

const entryIdFor = (sessionId: string, lineUuid: string, subIndex: number): string =>
  uuidV5(ENTRY_NAMESPACE, JSON.stringify([sessionId, lineUuid, subIndex]));

const tokensOf = (message: NormalizedMessage): TokenUsage | undefined => {
  if (message.msgType !== "usage") return "tokens" in message ? message.tokens : undefined;
  return message.details.type === "tokens" ? message.details.tokens : undefined;
};

const toEntry = (entryId: string, record: FileRecord, message: NormalizedMessage): EntryRow =>
  EntryRowSchema.parse({
    id: entryId,
    lineUuid: record.lineUuid,
    subIndex: message.subIndex,
    trackId: message.trackId,
    lineNumber: record.lineNumber,
    timestamp: message.timestamp,
    msgType: message.msgType,
    subType: "subType" in message ? message.subType : undefined,
    role: message.msgType === "message" ? message.role : undefined,
    parentUuid: message.parentUuid,
    agentId: message.agentId,
    model: message.model,
    content: message.msgType === "message" ? toJson(message.content) : undefined,
    details: "details" in message ? toJson(message.details) : undefined,
    sourceSchemaVersion: message.sourceSchemaVersion,
  });

const toRaw = (record: FileRecord): RawRow => {
  const line = JSON.stringify(record.raw);
  return RawRowSchema.parse({
    trackId: record.messages[0].trackId,
    lineNumber: record.lineNumber,
    byteOffset: record.byteOffset,
    size: Buffer.byteLength(line),
    data: zstdCompressSync(line),
  });
};

const toolCallsOf = (entryId: string, message: NormalizedMessage): ToolCallRow[] => {
  if (message.msgType !== "toolCall") return [];
  const { callId, name, input, metadata } = message.details;
  return [
    ToolCallRowSchema.parse({
      toolId: callId,
      entryId,
      toolName: name,
      toolInput: toJson(input) ?? null,
      metadata: toJson(metadata),
    }),
  ];
};

const toolResultsOf = (entryId: string, message: NormalizedMessage): ToolResultRow[] => {
  if (message.msgType !== "toolResult") return [];
  const { callId, output, status } = message.details;
  return [
    ToolResultRowSchema.parse({ toolId: callId, entryId, result: toJson(output) ?? null, status }),
  ];
};

const usageOf = (entryId: string, message: NormalizedMessage): TokenUsageRow[] => {
  const tokens = tokensOf(message);
  return tokens === undefined ? [] : [{ entryId, ...tokens }];
};

export const toRows = (sessionId: string, records: readonly FileRecord[]): LogRows => {
  const messages = records.flatMap((record) =>
    record.messages.map((message) => ({
      record,
      message,
      entryId: entryIdFor(sessionId, record.lineUuid, message.subIndex),
    })),
  );
  return {
    entries: messages.map(({ entryId, record, message }) => toEntry(entryId, record, message)),
    raw: records.map(toRaw),
    toolCalls: messages.flatMap(({ entryId, message }) => toolCallsOf(entryId, message)),
    toolResults: messages.flatMap(({ entryId, message }) => toolResultsOf(entryId, message)),
    tokenUsage: messages.flatMap(({ entryId, message }) => usageOf(entryId, message)),
  };
};
