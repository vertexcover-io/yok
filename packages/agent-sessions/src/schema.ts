import { z } from "zod";

export const MSG_TYPES = [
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

export const SESSION_SOURCES = ["claude_code", "opencode", "codex"] as const;
export type SessionSource = (typeof SESSION_SOURCES)[number];

export const repoIdentitySchema = z
  .object({
    host: z.string().min(1),
    owner: z.string().min(1),
    repoName: z.string().min(1),
  })
  .strict();

export const tokenUsageSchema = z
  .object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
    thinking: z.number().int().nonnegative(),
  })
  .strict();

export const normalizedContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), value: z.string() }).strict(),
  z
    .object({
      type: z.literal("reasoning"),
      value: z.string().optional(),
      signature: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("image"),
      value: z.string().min(1),
      mediaType: z.string().min(1),
      encoding: z.enum(["base64", "url"]),
    })
    .strict(),
]);

const commonShape = {
  subIndex: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  source: z.enum(SESSION_SOURCES),
  sourceSchemaVersion: z.number().int().positive(),
  trackId: z.string().min(1),
  timestamp: z.string().datetime({ offset: true }).optional(),
  parentUuid: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  repo: repoIdentitySchema.optional(),
  gitBranch: z.string().min(1).optional(),
  gitCommit: z.string().min(1).optional(),
};

/** Conversation fields are copied from the transcript as-is, not mapped to our own vocabulary. */
const conversationDetailsSchema = z
  .object({
    origin: z.string().min(1).optional(),
    promptSource: z.string().min(1).optional(),
    deliveryMode: z.enum(["activeTurn", "turnBoundary"]).optional(),
    isMeta: z.boolean().optional(),
    sourceMessageId: z.string().min(1).optional(),
  })
  .strict();

/**
 * What a tool *did*, in this library's own vocabulary, beside `input`/`output` which is what the tool
 * *said* in the agent's own words. Each reader maps its agent's tool names into these kinds, so no
 * consumer needs to know that a shell is `Bash` in one agent and `bash` in another. The union is closed
 * and every member strict: it grows by kind of effect, never by an agent's key.
 */
export const toolCallMetadataSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("shell"), command: z.string().min(1) }).strict(),
]);
export const toolResultMetadataSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("writes"),
      files: z
        .array(
          z
            .object({
              path: z.string().min(1),
              created: z.boolean(),
              base: z.string().optional(),
            })
            .strict(),
        )
        .readonly(),
    })
    .strict(),
  z
    .object({
      type: z.literal("wrote"),
      path: z.string().min(1),
      created: z.boolean(),
      // The file's content before this session touched it; absent when the agent did not keep it.
      base: z.string().optional(),
    })
    .strict(),
  // The person's answers to the agent's questions, by question text. A multi-select answer may be
  // the picked labels or one string joining them, as the agent recorded it.
  z
    .object({
      type: z.literal("answers"),
      answers: z.record(
        z.string(),
        z
          .object({
            answer: z.union([z.string(), z.array(z.string()).readonly()]),
            notes: z.string().optional(),
          })
          .strict(),
      ),
    })
    .strict(),
]);

const toolCallDetailsSchema = z
  .object({
    callId: z.string().min(1),
    name: z.string().min(1),
    input: z.unknown(),
    metadata: toolCallMetadataSchema.optional(),
  })
  .strict();
const toolResultDetailsSchema = z
  .object({
    callId: z.string().min(1),
    output: z.unknown(),
    status: z.enum(["success", "failure", "cancelled", "unknown"]),
    metadata: toolResultMetadataSchema.optional(),
  })
  .strict();
const progressDetailsSchema = z
  .object({
    progressType: z.string().min(1),
    callId: z.string().min(1).optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    elapsedMs: z.number().int().nonnegative().optional(),
  })
  .strict();

const hookCommonShape = {
  type: z.string().min(1),
  hookEvent: z.string().min(1).optional(),
  hookName: z.string().min(1).optional(),
  toolCallId: z.string().min(1).optional(),
};
const hookCallDetailsSchema = z.discriminatedUnion("phase", [
  z
    .object({
      ...hookCommonShape,
      phase: z.literal("progress"),
      hookId: z.string().min(1).optional(),
      command: z.string().optional(),
    })
    .strict(),
  z
    .object({
      ...hookCommonShape,
      phase: z.literal("result"),
      status: z.enum(["success", "failure", "cancelled", "unknown"]),
      hookId: z.string().min(1).optional(),
      processId: z.string().min(1).optional(),
      command: z.string().optional(),
      exitCode: z.number().int().optional(),
      stdout: z.string().optional(),
      stderr: z.string().optional(),
      durationMs: z.number().int().nonnegative().optional(),
      timedOut: z.boolean().optional(),
      timeoutMs: z.number().int().nonnegative().optional(),
      // what a blocking hook told the agent
      reason: z.string().optional(),
      response: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      ...hookCommonShape,
      phase: z.literal("context"),
      additionalContext: z.unknown(),
    })
    .strict(),
  z
    .object({
      phase: z.literal("summary"),
      type: z.string().min(1),
      hookCount: z.number().int().nonnegative(),
      hookInfos: z.array(
        z
          .object({
            command: z.string().optional(),
            durationMs: z.number().int().nonnegative().optional(),
          })
          .strict(),
      ),
      hookErrors: z.array(z.unknown()),
      preventedContinuation: z.boolean(),
      stopReason: z.string().optional(),
      hasOutput: z.boolean().optional(),
    })
    .strict(),
]);

const queueOperationDetailsSchema = z
  .object({
    operation: z.enum(["enqueue", "dequeue", "remove", "popAll", "unknown"]),
    taskId: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    summary: z.string().optional(),
    outputFile: z.string().min(1).optional(),
    value: z.string().optional(),
  })
  .strict();
const turnEventDetailsSchema = z
  .object({
    type: z.enum(["duration", "aborted", "unknown"]),
    status: z.enum(["completed", "aborted", "unknown"]),
    durationMs: z.number().int().nonnegative().optional(),
    messageCount: z.number().int().nonnegative().optional(),
    pendingBackgroundAgentCount: z.number().int().nonnegative().optional(),
    pendingWorkflowCount: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
  })
  .strict();
const compactionDetailsSchema = z
  .object({
    type: z.enum(["boundary", "summary", "unknown"]),
    trigger: z.string().min(1).optional(),
    summary: z.string().optional(),
    preTokens: z.number().int().nonnegative().optional(),
    postTokens: z.number().int().nonnegative().optional(),
    droppedTokens: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    logicalParentUuid: z.string().min(1).optional(),
    preservedMessageUuids: z.array(z.string().min(1)).optional(),
  })
  .strict();
const localCommandDetailsSchema = z
  .object({
    command: z.string().optional(),
    // Everything typed after the command name -- for a slash command that opens a session, this
    // is the entire request. Absent when the command was invoked bare.
    args: z.string().min(1).optional(),
    commandType: z.enum(["slash", "shell", "unknown"]).optional(),
    status: z.enum(["success", "failure", "cancelled", "unknown"]).optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    exitCode: z.number().int().optional(),
  })
  .strict();

const fileEventDetailsSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("snapshot"),
      messageId: z.string().min(1).optional(),
      isUpdate: z.boolean().optional(),
      snapshot: z.unknown(),
    })
    .strict(),
  z
    .object({
      type: z.literal("delta"),
      messageId: z.string().min(1).optional(),
      snapshotMessageId: z.string().min(1).optional(),
      path: z.string().min(1),
      backup: z.unknown(),
    })
    .strict(),
  z
    .object({ type: z.literal("edited"), path: z.string().min(1), snippet: z.string().optional() })
    .strict(),
  z.object({ type: z.literal("openedInIde"), path: z.string().min(1) }).strict(),
  z
    .object({
      type: z.literal("selectedInIde"),
      path: z.string().min(1),
      lineStart: z.number().int().nonnegative(),
      lineEnd: z.number().int().nonnegative(),
      value: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("attached"),
      path: z.string().min(1),
      displayPath: z.string().optional(),
      value: z.unknown().optional(),
      alreadyRead: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("artifact"),
      path: z.string().min(1).optional(),
      url: z.string().min(1).optional(),
      title: z.string().optional(),
    })
    .strict(),
]);
const usageDetailsSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("budget"),
      usedUsd: z.number().nonnegative(),
      totalUsd: z.number().nonnegative(),
      remainingUsd: z.number().nonnegative(),
    })
    .strict(),
]);

export const normalizedMessageSchema = z.discriminatedUnion("msgType", [
  z
    .object({
      ...commonShape,
      msgType: z.literal("message"),
      role: z.enum(["user", "assistant", "system", "developer", "unknown"]),
      // Set only when the agent's program injected the turn rather than the user typing it -- a skill
      // body, a task notification, a compaction summary. Absent means a real prompt.
      subType: z.string().min(1).optional(),
      content: normalizedContentSchema,
      details: conversationDetailsSchema.optional(),
    })
    .strict(),
  z
    .object({ ...commonShape, msgType: z.literal("toolCall"), details: toolCallDetailsSchema })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("toolResult"),
      details: toolResultDetailsSchema,
    })
    .strict(),
  z
    .object({ ...commonShape, msgType: z.literal("progress"), details: progressDetailsSchema })
    .strict(),
  z
    .object({ ...commonShape, msgType: z.literal("hookCall"), details: hookCallDetailsSchema })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("queueOperation"),
      details: queueOperationDetailsSchema,
    })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("turnEvent"),
      details: turnEventDetailsSchema,
    })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("compaction"),
      details: compactionDetailsSchema,
    })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("localCommand"),
      details: localCommandDetailsSchema,
    })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("fileEvent"),
      details: fileEventDetailsSchema,
    })
    .strict(),
  z.object({ ...commonShape, msgType: z.literal("usage"), details: usageDetailsSchema }).strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("systemEvent"),
      subType: z.string().min(1),
      details: z.unknown().optional(),
    })
    .strict(),
  z
    .object({
      ...commonShape,
      msgType: z.literal("custom"),
      subType: z.string().min(1),
      details: z.unknown().optional(),
    })
    .strict(),
]);

export const parsedRecordSchema = z
  .object({
    lineUuid: z.string().uuid(),
    lineNumber: z.number().int().positive(),
    raw: z.unknown(),
    messages: z.tuple([normalizedMessageSchema], normalizedMessageSchema).readonly(),
  })
  .strict();

export type MsgType = (typeof MSG_TYPES)[number];
export type TokenUsage = z.infer<typeof tokenUsageSchema>;
export type NormalizedContent = z.infer<typeof normalizedContentSchema>;
export type NormalizedMessage = z.infer<typeof normalizedMessageSchema>;
export type ToolCallMetadata = z.infer<typeof toolCallMetadataSchema>;
export type ToolResultMetadata = z.infer<typeof toolResultMetadataSchema>;
export type ParsedRecord = z.infer<typeof parsedRecordSchema>;

export const SessionRefSchema = z.strictObject({
  agent: z.enum(["claude", "codex"]),
  // the id becomes part of a file path, so it holds no separator or dot
  sessionId: z.string().regex(/^[A-Za-z0-9_-]+$/),
});
export type SessionRef = z.infer<typeof SessionRefSchema>;

// who wrote a row: a person, the model, a tool's output, or the program running the model
export const ROLES = ["user", "agent", "tool", "harness"] as const;
export type Role = (typeof ROLES)[number];

export const EntryRowSchema = z.strictObject({
  // uuidV5 over [sessionId, lineUuid, subIndex]: the same line read twice gets the same id
  id: z.string().min(1),
  lineUuid: z.string().min(1),
  subIndex: z.number().int().nonnegative(),
  // "main", or the subagent's id; lineNumber counts within it
  agentId: z.string().min(1),
  lineNumber: z.number().int().positive(),
  timestamp: z.string().datetime({ offset: true }).optional(),
  msgType: z.enum(MSG_TYPES),
  subType: z.string().min(1).optional(),
  role: z.enum(ROLES),
  // the model call this block came from; only on an agent row whose call is known
  responseId: z.string().min(1).optional(),
  parentUuid: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  content: z.json().optional(),
  details: z.json().optional(),
  sourceSchemaVersion: z.number().int().positive(),
});
export type EntryRow = z.infer<typeof EntryRowSchema>;

export const RawRowSchema = z.strictObject({
  lineUuid: z.string().min(1),
  // the redacted line as JSON text, zstd-compressed
  data: z.instanceof(Uint8Array),
});
export type RawRow = z.infer<typeof RawRowSchema>;

export const ToolCallRowSchema = z.strictObject({
  toolId: z.string().min(1),
  entryId: z.string().min(1),
  toolName: z.string().min(1),
  toolInput: z.json(),
  metadata: z.json().optional(),
});
export type ToolCallRow = z.infer<typeof ToolCallRowSchema>;

export const ToolResultRowSchema = z.strictObject({
  toolId: z.string().min(1),
  entryId: z.string().min(1),
  result: z.json(),
  status: z.enum(["success", "failure", "cancelled", "unknown"]),
});
export type ToolResultRow = z.infer<typeof ToolResultRowSchema>;

// One model call. Its id is ours, so it exists before the agent's own id arrives and stays the
// same across reads. Token counts are absent when the agent recorded none for the call.
export const AgentResponseRowSchema = z.strictObject({
  id: z.string().min(1),
  agentId: z.string().min(1),
  nativeId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  startedAt: z.string().datetime({ offset: true }).optional(),
  endedAt: z.string().datetime({ offset: true }).optional(),
  tokens: tokenUsageSchema.optional(),
});
export type AgentResponseRow = z.infer<typeof AgentResponseRowSchema>;

export const SubagentRowSchema = z.strictObject({
  agentId: z.string().min(1),
  agentType: z.string().min(1).optional(),
  description: z.string().optional(),
  spawnToolUseId: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).optional(),
  spawnDepth: z.number().int().nonnegative().optional(),
  sourcePath: z.string().min(1).optional(),
});
export type SubagentRow = z.infer<typeof SubagentRowSchema>;

export const LogFactsSchema = z.strictObject({
  // the main log file; absent until the agent has written one
  source: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  gitBranch: z.string().min(1).optional(),
  // only on the first read
  startedAt: z.string().datetime({ offset: true }).optional(),
  lastMessageAt: z.string().datetime({ offset: true }).optional(),
  // the name the person gave the session
  title: z.string().min(1).optional(),
  // why the session has no token counts, when the agent wrote them in a form not read
  tokensUnavailable: z.string().min(1).optional(),
  cost: z
    .strictObject({
      totalUsd: z.number().nonnegative(),
      byModel: z.record(z.string(), z.number().nonnegative()),
    })
    .optional(),
});
export type LogFacts = z.infer<typeof LogFactsSchema>;

export const SessionRowsSchema = z.strictObject({
  log: LogFactsSchema,
  entries: z.array(EntryRowSchema).readonly(),
  raw: z.array(RawRowSchema).readonly(),
  toolCalls: z.array(ToolCallRowSchema).readonly(),
  toolResults: z.array(ToolResultRowSchema).readonly(),
  responses: z.array(AgentResponseRowSchema).readonly(),
  subagents: z.array(SubagentRowSchema).readonly(),
});
export type SessionRows = z.infer<typeof SessionRowsSchema>;
