import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ReadOptions } from "./index.ts";
import { completeLines, parseJsonLines, redactJson, uuidV5 } from "./lines.ts";
import { EMPTY_ROWS, type FileRecord, toRows } from "./rows.ts";
import {
  type LogFacts,
  LogFactsSchema,
  type NormalizedMessage,
  normalizedMessageSchema,
  type SessionRef,
  type SessionRows,
  type SubagentRow,
  SubagentRowSchema,
  type TokenUsage,
  type ToolCallMetadata,
  type ToolResultMetadata,
} from "./schema.ts";

const SOURCE = "claude_code" as const;
const SCHEMA_VERSION = 1;

const URL_NAMESPACE = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;
const nonnegativeInteger = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
const stableValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort((left, right) => left.localeCompare(right))
      .map((key) => [key, stableValue(value[key])]),
  );
};

export const stableJson = (value: unknown): string => JSON.stringify(stableValue(value));

export type ClaudeLineContext = {
  readonly sessionId: string;
  readonly trackId: string;
  readonly lineNumber: number;
  readonly agentId?: string;
  // false on the second and later lines of one reply, which repeat its usage
  readonly countUsage?: boolean;
};

export const lineUuidFor = (
  context: ClaudeLineContext,
  redactedObject: unknown,
  nativeUuid?: unknown,
): string => {
  if (typeof nativeUuid === "string" && UUID_PATTERN.test(nativeUuid))
    return nativeUuid.toLowerCase();
  return uuidV5(
    URL_NAMESPACE,
    stableJson([SOURCE, context.sessionId, context.trackId, context.lineNumber, redactedObject]),
  );
};

const roleFor = (role: unknown): "user" | "assistant" | "system" | "developer" | "unknown" => {
  if (role === "user" || role === "assistant" || role === "system" || role === "developer")
    return role;
  return "unknown";
};
const providerFor = (model?: string): string | undefined =>
  model?.startsWith("claude-") ? "anthropic" : undefined;

const tokensFrom = (usage: unknown): TokenUsage | undefined => {
  if (!isObject(usage)) return undefined;
  return {
    input: nonnegativeInteger(usage.input_tokens),
    output: nonnegativeInteger(usage.output_tokens),
    cacheRead: nonnegativeInteger(usage.cache_read_input_tokens),
    cacheWrite: nonnegativeInteger(usage.cache_creation_input_tokens),
    thinking: nonnegativeInteger(usage.thinking_tokens),
  };
};

const sourceTimestamp = (value: unknown): string | undefined => {
  const timestamp = stringValue(value);
  if (!timestamp || Number.isNaN(Date.parse(timestamp))) return undefined;
  return /(Z|[+-]\d{2}:\d{2})$/.test(timestamp) ? timestamp : undefined;
};

const fallbackSubtype = (data: Record<string, unknown>): string => {
  const topLevel = stringValue(data.type);
  if (topLevel === "system") return stringValue(data.subtype) ?? "system";
  if (topLevel === "attachment") {
    return isObject(data.attachment)
      ? (stringValue(data.attachment.type) ?? "attachment")
      : "attachment";
  }
  if (topLevel === "progress") {
    return isObject(data.data) ? (stringValue(data.data.type) ?? "progress") : "progress";
  }
  return topLevel ?? "unknown";
};

const contentSubtype = (block: unknown): string =>
  isObject(block) ? (stringValue(block.type) ?? "message.content") : "message.content";

const parseCommonFields = (data: Record<string, unknown>, context: ClaudeLineContext) => {
  const message = isObject(data.message) ? data.message : undefined;
  const model = stringValue(message?.model);
  return {
    sessionId: context.sessionId,
    source: SOURCE,
    sourceSchemaVersion: SCHEMA_VERSION,
    trackId: context.trackId,
    timestamp: sourceTimestamp(data.timestamp),
    parentUuid: stringValue(data.parentUuid),
    model,
    provider: providerFor(model),
    agentId: context.agentId,
    cwd: stringValue(data.cwd),
    gitBranch: stringValue(data.gitBranch),
  };
};

const parsedMessage = (value: unknown): NormalizedMessage => normalizedMessageSchema.parse(value);
const finiteNonnegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const integerValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;
const nonnegativeIntegerValue = (value: unknown): number | undefined => {
  const integer = integerValue(value);
  return integer !== undefined && integer >= 0 ? integer : undefined;
};
const firstString = (...values: ReadonlyArray<unknown>): string | undefined =>
  values.map(stringValue).find((value) => value !== undefined);
/**
 * Copies the transcript's own conversation fields. `deliveryMode` is the one value we
 * derive: queued prompts land on a turn boundary unless the caller knows otherwise.
 */
const conversationDetailsFor = (
  data: Record<string, unknown>,
  deliveryMode: "activeTurn" | "turnBoundary" | undefined = data.promptSource === "queued"
    ? "turnBoundary"
    : undefined,
) => ({
  origin: isObject(data.origin) ? stringValue(data.origin.kind) : stringValue(data.origin),
  promptSource: stringValue(data.promptSource),
  deliveryMode,
  isMeta: typeof data.isMeta === "boolean" ? data.isMeta : undefined,
  sourceMessageId: firstString(data.sourceMessageId, data.messageId),
});

const hookAliases = (data: Record<string, unknown>) => ({
  hookEvent: stringValue(data.hookEvent),
  hookName: stringValue(data.hookName),
  hookId: stringValue(data.hookId),
  toolCallId: firstString(data.toolUseID, data.toolUseId, data.toolCallId),
});
const hookResultFields = (data: Record<string, unknown>) => ({
  ...hookAliases(data),
  processId: firstString(data.processId, data.pid),
  command: typeof data.command === "string" ? data.command : undefined,
  exitCode: integerValue(data.exitCode),
  stdout: typeof data.stdout === "string" ? data.stdout : undefined,
  stderr: typeof data.stderr === "string" ? data.stderr : undefined,
  durationMs: nonnegativeIntegerValue(data.durationMs),
  timedOut: typeof data.timedOut === "boolean" ? data.timedOut : undefined,
  timeoutMs: nonnegativeIntegerValue(data.timeoutMs),
  response: data.response,
});
const asyncHookStatus = (
  data: Record<string, unknown>,
): "success" | "failure" | "cancelled" | "unknown" => {
  if (data.cancelled === true || data.isCancelled === true) return "cancelled";
  const exitCode = integerValue(data.exitCode);
  if (exitCode !== undefined) return exitCode === 0 ? "success" : "failure";
  if (typeof data.success === "boolean") return data.success ? "success" : "failure";
  if (stringValue(data.error) || stringValue(data.stderr)) return "failure";
  return "unknown";
};
type CommonFields = ReturnType<typeof parseCommonFields>;

const buildMessage = (common: CommonFields, fields: Record<string, unknown>): NormalizedMessage =>
  parsedMessage({ ...common, subIndex: 0, ...fields });

const detailedMessage = (
  common: CommonFields,
  msgType: Exclude<NormalizedMessage["msgType"], "custom" | "systemEvent" | "message">,
  details: unknown,
): NormalizedMessage => buildMessage(common, { msgType, details });

/** Validate `data` against `schema`; build a message from it, or fall back to `custom`. */
const buildParsed = <T>(
  schema: z.ZodType<T>,
  data: Record<string, unknown>,
  common: CommonFields,
  subType: string,
  build: (parsed: T) => NormalizedMessage,
): NormalizedMessage => {
  const parsed = schema.safeParse(data);
  return parsed.success
    ? build(parsed.data)
    : buildMessage(common, { msgType: "custom", subType: subType });
};

const hookSummaryEntry = (
  value: unknown,
): { readonly command?: string | undefined; readonly durationMs?: number | undefined } => {
  if (!isObject(value)) return {};
  return {
    command: typeof value.command === "string" ? value.command : undefined,
    durationMs: nonnegativeIntegerValue(value.durationMs),
  };
};
const handleHookMessage = (
  data: Record<string, unknown>,
  base: CommonFields,
): NormalizedMessage | undefined => {
  const type = stringValue(data.type);
  if (type === "hook_progress") {
    return detailedMessage(base, "hookCall", {
      phase: "progress",
      type,
      ...hookAliases(data),
      command: typeof data.command === "string" ? data.command : undefined,
    });
  }
  if (type === "hook_additional_context") {
    if (!("content" in data)) return undefined;
    return detailedMessage(base, "hookCall", {
      phase: "context",
      type,
      hookEvent: stringValue(data.hookEvent),
      hookName: stringValue(data.hookName),
      toolCallId: firstString(data.toolUseID, data.toolUseId, data.toolCallId),
      additionalContext: data.content,
    });
  }
  if (type === "hook_success" || type === "hook_non_blocking_error" || type === "hook_cancelled") {
    const status =
      type === "hook_success" ? "success" : type === "hook_cancelled" ? "cancelled" : "failure";
    return detailedMessage(base, "hookCall", {
      phase: "result",
      type,
      status,
      ...hookResultFields(data),
    });
  }
  if (type === "async_hook_response") {
    return detailedMessage(base, "hookCall", {
      phase: "result",
      type,
      status: asyncHookStatus(data),
      ...hookResultFields(data),
    });
  }
  return undefined;
};

const tagValue = (content: string, tag: string): string | undefined => {
  const opening = `<${tag}>`;
  const closing = `</${tag}>`;
  const start = content.indexOf(opening);
  if (start < 0) return undefined;
  const valueStart = start + opening.length;
  const end = content.indexOf(closing, valueStart);
  return end < 0 ? undefined : content.slice(valueStart, end);
};
const handleLocalCommandMessage = (
  data: Record<string, unknown>,
  content: string,
  base: CommonFields,
): NormalizedMessage => {
  const command =
    tagValue(content, "command-name") ??
    tagValue(content, "command-message") ??
    (typeof data.command === "string" ? data.command : undefined);
  const exitCode = integerValue(data.exitCode);
  const status = exitCode === undefined ? "unknown" : exitCode === 0 ? "success" : "failure";
  // A bare invocation still writes the tag, so an empty one means no arguments were given.
  const args = tagValue(content, "command-args")?.trim();
  return detailedMessage(base, "localCommand", {
    command,
    args: args === "" ? undefined : args,
    commandType: command?.startsWith("/") ? "slash" : "unknown",
    status,
    stdout:
      tagValue(content, "local-command-stdout") ??
      (typeof data.stdout === "string" ? data.stdout : undefined),
    stderr:
      tagValue(content, "local-command-stderr") ??
      (typeof data.stderr === "string" ? data.stderr : undefined),
    exitCode,
  });
};
/**
 * Output tags count as much as the invocation ones: a line carrying only a command's stdout is
 * still the command speaking, and without them it reads as a prompt the user typed.
 */
const hasLocalCommandMarker = (content: string): boolean =>
  [
    "<local-command-caveat>",
    "<command-name>",
    "<command-message>",
    "<local-command-stdout>",
    "<local-command-stderr>",
  ].some((marker) => content.includes(marker));

const optionalString = z.string().min(1).optional();
const nonnegativeNumber = z.number().finite().nonnegative();
const nonnegativeInt = z.number().int().nonnegative();
/** Builds a fileEvent, or undefined when the attachment names no path. */
const fileEventMessage = (
  attachment: Record<string, unknown>,
  common: CommonFields,
  type: string,
  fields: Record<string, unknown>,
): NormalizedMessage | undefined => {
  const path = firstString(attachment.filename, attachment.path);
  return path ? detailedMessage(common, "fileEvent", { type, path, ...fields }) : undefined;
};

const budgetSchema = z.object({
  used: nonnegativeNumber,
  total: nonnegativeNumber,
  remaining: nonnegativeNumber,
});
const selectedLinesSchema = z.object({ lineStart: nonnegativeInt, lineEnd: nonnegativeInt });

/**
 * The shape a Claude Code before 2.1.23x wrote a task notification as. Newer versions put
 * `origin.kind` on the `user` line itself, which `injectionSubType` reads. Both the reader below
 * and the server's ingest transformer match on this, so the rule lives here rather than in each.
 */
export const isTaskNotificationAttachment = (attachment: unknown): boolean =>
  isObject(attachment) &&
  stringValue(attachment.type) === "queued_command" &&
  stringValue(attachment.commandMode) === "task-notification";

/** The same rule against a whole transcript line, which is what a stored `raw` holds. */
export const isTaskNotificationLine = (line: unknown): boolean =>
  isObject(line) &&
  stringValue(line.type) === "attachment" &&
  isTaskNotificationAttachment(line.attachment);

const handleAttachmentMessage = (
  attachment: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const type = stringValue(attachment.type) ?? "attachment";
  const hook = handleHookMessage(attachment, common);
  if (hook) return hook;

  const asCustom = buildMessage(common, { msgType: "custom", subType: type, details: attachment });

  switch (type) {
    case "queued_command":
      return typeof attachment.prompt === "string"
        ? buildMessage(common, {
            msgType: "message",
            role: "user",
            ...(isTaskNotificationAttachment(attachment) ? { subType: "taskNotification" } : {}),
            content: { type: "text", value: attachment.prompt },
            details: {
              ...conversationDetailsFor(attachment, "activeTurn"),
              promptSource: "queued",
            },
          })
        : asCustom;
    case "read_truncation_notice":
      return detailedMessage(common, "progress", {
        progressType: "readTruncation",
        callId: stringValue(attachment.toolUseID),
        stdout: typeof attachment.banner === "string" ? attachment.banner : undefined,
      });
    case "date_change":
    case "auto_mode":
      return buildMessage(common, { msgType: "systemEvent", subType: type });
    case "budget_usd":
      return buildParsed(budgetSchema, attachment, common, type, ({ used, total, remaining }) =>
        detailedMessage(common, "usage", {
          type: "budget",
          usedUsd: used,
          totalUsd: total,
          remainingUsd: remaining,
        }),
      );
    case "edited_text_file":
      return (
        fileEventMessage(attachment, common, "edited", {
          snippet: typeof attachment.snippet === "string" ? attachment.snippet : undefined,
        }) ?? asCustom
      );
    case "file":
    case "already_read_file":
      return (
        fileEventMessage(attachment, common, "attached", {
          displayPath:
            typeof attachment.displayPath === "string" ? attachment.displayPath : undefined,
          value: attachment.value,
          alreadyRead: type === "already_read_file" || undefined,
        }) ?? asCustom
      );
    case "opened_file_in_ide":
      return fileEventMessage(attachment, common, "openedInIde", {}) ?? asCustom;
    case "selected_lines_in_ide":
      return buildParsed(
        selectedLinesSchema,
        attachment,
        common,
        type,
        (lines) =>
          fileEventMessage(attachment, common, "selectedInIde", {
            ...lines,
            value: firstString(attachment.content, attachment.value),
          }) ?? asCustom,
      );
    default:
      return asCustom;
  }
};

/** `system` subtypes that carry no payload — recorded as bare timeline events. */
const NOTICE_SUBTYPES = new Set([
  "away_summary",
  "scheduled_task_fire",
  "informational",
  "model_refusal_fallback",
  "bridge_status",
  "date_change",
  "auto_mode",
]);

const stopHookSummaryMessage = (
  data: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const hookInfos = Array.isArray(data.hookInfos) ? data.hookInfos.map(hookSummaryEntry) : [];
  return detailedMessage(common, "hookCall", {
    phase: "summary",
    type: "stop_hook_summary",
    hookCount: nonnegativeIntegerValue(data.hookCount) ?? hookInfos.length,
    hookInfos,
    hookErrors: Array.isArray(data.hookErrors) ? data.hookErrors : [],
    preventedContinuation: data.preventedContinuation === true,
    stopReason: typeof data.stopReason === "string" ? data.stopReason : undefined,
    hasOutput: typeof data.hasOutput === "boolean" ? data.hasOutput : undefined,
  });
};

const turnDurationMessage = (
  data: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const aborted = data.status === "aborted" || data.status === "interrupted";
  return detailedMessage(common, "turnEvent", {
    type: aborted ? "aborted" : "duration",
    status: aborted ? "aborted" : "completed",
    durationMs: nonnegativeIntegerValue(data.durationMs),
    messageCount: nonnegativeIntegerValue(data.messageCount),
    pendingBackgroundAgentCount: nonnegativeIntegerValue(data.pendingBackgroundAgentCount),
    pendingWorkflowCount: nonnegativeIntegerValue(data.pendingWorkflowCount),
    reason: typeof data.reason === "string" ? data.reason : undefined,
  });
};

const compactBoundaryMessage = (
  data: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const metadata = isObject(data.compactMetadata) ? data.compactMetadata : data;
  return detailedMessage(common, "compaction", {
    type: "boundary",
    trigger: stringValue(metadata.trigger),
    summary: typeof metadata.summary === "string" ? metadata.summary : undefined,
    preTokens: nonnegativeIntegerValue(metadata.preTokens),
    postTokens: nonnegativeIntegerValue(metadata.postTokens),
    droppedTokens: nonnegativeIntegerValue(metadata.droppedTokens),
    durationMs: nonnegativeIntegerValue(metadata.durationMs),
    logicalParentUuid: stringValue(metadata.logicalParentUuid),
    preservedMessageUuids: Array.isArray(metadata.preservedMessageUuids)
      ? metadata.preservedMessageUuids.filter(
          (item): item is string => stringValue(item) !== undefined,
        )
      : undefined,
  });
};

const handleSystemMessage = (
  data: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const subType = stringValue(data.subtype) ?? "system";
  switch (subType) {
    case "stop_hook_summary":
      return stopHookSummaryMessage(data, common);
    case "turn_duration":
      return turnDurationMessage(data, common);
    case "compact_boundary":
      return compactBoundaryMessage(data, common);
    case "local_command":
      return handleLocalCommandMessage(
        data,
        typeof data.content === "string" ? data.content : "",
        common,
      );
    default:
      return NOTICE_SUBTYPES.has(subType)
        ? buildMessage(common, { msgType: "systemEvent", subType: subType, details: data })
        : buildMessage(common, { msgType: "custom", subType: subType, details: data });
  }
};

const handleProgressMessage = (
  data: Record<string, unknown>,
  base: CommonFields,
): NormalizedMessage => {
  const progress = isObject(data.data) ? data.data : undefined;
  if (!progress) return buildMessage(base, { msgType: "custom", subType: "progress" });
  const type = stringValue(progress.type);
  if (!type) return buildMessage(base, { msgType: "custom", subType: "progress" });
  const hook = handleHookMessage(progress, base);
  if (hook) return hook;
  const callId = firstString(progress.toolUseID, progress.toolUseId, progress.toolCallId);
  const stdout = typeof progress.stdout === "string" ? progress.stdout : undefined;
  const stderr = typeof progress.stderr === "string" ? progress.stderr : undefined;
  const elapsedMs =
    nonnegativeIntegerValue(progress.elapsedMs) ??
    (() => {
      const seconds = finiteNonnegative(progress.elapsedTimeSeconds);
      const converted = seconds === undefined ? undefined : seconds * 1000;
      return converted !== undefined && Number.isInteger(converted) ? converted : undefined;
    })();
  if (!callId && stdout === undefined && stderr === undefined && elapsedMs === undefined) {
    return buildMessage(base, { msgType: "custom", subType: type });
  }
  return detailedMessage(base, "progress", {
    progressType: type,
    callId,
    stdout,
    stderr,
    elapsedMs,
  });
};

const queueOperationSchema = z.object({
  operation: z.enum(["enqueue", "dequeue", "remove", "popAll"]).catch("unknown" as never),
  taskId: optionalString,
  status: optionalString,
  summary: z.string().optional(),
  outputFile: optionalString,
  value: z.string().optional(),
});
const frameLinkSchema = z
  .object({ path: optionalString, url: optionalString, title: z.string().optional() })
  .refine((value) => value.path !== undefined || value.url !== undefined);

/**
 * Renders a line from its `message.content` — `user` and `assistant` lines, plus
 * any other type that carries conversational content.
 */
/**
 * A `user` line is not always something the user typed: the harness injects skill bodies, task
 * notifications, compaction summaries and reminders under the same role, and they arrive in the
 * hundreds. The transcript already flags each kind, so the classification is recorded once here
 * rather than re-derived by every reader. Absent means a prompt the user actually sent.
 */
const injectionSubType = (data: Record<string, unknown>): string | undefined => {
  if (data.isCompactSummary === true) return "compactSummary";

  const injected = data.isMeta === true;
  // A tool put this here -- `sourceToolUseID` names the call, which is how a skill body is told
  // apart from the reminders it sits among.
  if (injected && stringValue(data.sourceToolUseID) !== undefined) return "toolInjection";

  const origin = isObject(data.origin) ? stringValue(data.origin.kind) : stringValue(data.origin);
  if (origin === "task-notification") return "taskNotification";

  return injected ? "systemReminder" : undefined;
};

/** Stamps the line's injection kind onto its user messages; tool rows carry their own types. */
const stampInjection = (
  messages: readonly [NormalizedMessage, ...NormalizedMessage[]],
  subType: string | undefined,
): readonly [NormalizedMessage, ...NormalizedMessage[]] =>
  subType === undefined
    ? messages
    : nonEmpty(
        messages.map((message) =>
          message.msgType === "message" && message.role === "user"
            ? { ...message, subType }
            : message,
        ),
      );

const handleConversationMessage = (
  data: Record<string, unknown>,
  common: CommonFields,
  countUsage: boolean,
): readonly [NormalizedMessage, ...NormalizedMessage[]] => {
  const envelope = isObject(data.message) ? data.message : undefined;
  const content = envelope?.content;

  // A slash command is typed by its markers, not by the line's type field.
  if (typeof content === "string" && hasLocalCommandMarker(content)) {
    return [handleLocalCommandMessage(data, content, common)];
  }

  const role = roleFor(envelope?.role);
  const usage = countUsage ? tokensFrom(envelope?.usage) : undefined;
  const details = conversationDetailsFor(data);
  const injection = injectionSubType(data);

  if (typeof content === "string") {
    const conversation = buildMessage(common, {
      msgType: "message",
      role,
      content: { type: "text", value: content },
      details,
    });
    return stampInjection(nonEmpty(withEmbeddedUsage([conversation], usage, common)), injection);
  }

  if (Array.isArray(content)) {
    // An empty content array still yields one message, so the line is never dropped.
    const blocks = content.length === 0 ? [undefined] : content;
    const messages = blocks.map((block, index) =>
      handleContentBlock(block, { line: data, role, common, subIndex: index, details }),
    );
    return stampInjection(nonEmpty(withEmbeddedUsage(messages, usage, common)), injection);
  }

  return [
    buildMessage(common, { msgType: "custom", subType: fallbackSubtype(data), details: data }),
  ];
};

const shellMetadataFor = (name: string, input: unknown): ToolCallMetadata | undefined => {
  const command = name === "Bash" && isObject(input) ? stringValue(input.command) : undefined;
  return command === undefined ? undefined : { type: "shell", command };
};

/**
 * What a write did lives beside the `tool_result` block, at line level: Write, Edit, MultiEdit and
 * NotebookEdit all record the file as a top-level `filePath` (Read nests its own under `file`),
 * so that key is the discriminator. A failed write records no such object, so absence means
 * nothing was written.
 */
const wroteMetadataFor = (toolUseResult: unknown): ToolResultMetadata | undefined => {
  if (!isObject(toolUseResult)) return undefined;
  const path = stringValue(toolUseResult.filePath);
  if (path === undefined) return undefined;
  const base =
    typeof toolUseResult.originalFile === "string" ? toolUseResult.originalFile : undefined;
  return {
    type: "wrote",
    path,
    created: toolUseResult.type === "create",
    ...(base === undefined ? {} : { base }),
  };
};

type BlockContext = {
  readonly line: Record<string, unknown>;
  readonly role: ReturnType<typeof roleFor>;
  readonly common: CommonFields;
  readonly subIndex: number;
  readonly details: ReturnType<typeof conversationDetailsFor>;
};

const handleContentBlock = (block: unknown, ctx: BlockContext): NormalizedMessage => {
  const { line, role, common, subIndex, details } = ctx;
  const shared = { ...common, subIndex };
  if (!isObject(block)) {
    return parsedMessage({ ...shared, msgType: "custom", subType: "message.content" });
  }

  // Every arm falls back to this when the block is the right type but malformed.
  const asCustom = () =>
    parsedMessage({ ...shared, msgType: "custom", subType: contentSubtype(block) });

  switch (stringValue(block.type)) {
    case "text":
      return typeof block.text === "string"
        ? parsedMessage({
            ...shared,
            msgType: "message",
            role,
            content: { type: "text", value: block.text },
            details,
          })
        : asCustom();

    case "thinking":
      return parsedMessage({
        ...shared,
        msgType: "message",
        role: "assistant",
        content: {
          type: "reasoning",
          value: typeof block.thinking === "string" ? block.thinking : undefined,
          signature: typeof block.signature === "string" ? block.signature : undefined,
        },
        details,
      });

    case "image": {
      const source = isObject(block.source) ? block.source : undefined;
      const mediaType = firstString(source?.media_type, source?.mediaType);
      const encoding =
        source?.type === "base64" || source?.type === "url" ? source.type : undefined;
      const value = firstString(source?.data, source?.url);
      return mediaType && encoding && value
        ? parsedMessage({
            ...shared,
            msgType: "message",
            role,
            content: { type: "image", value, mediaType, encoding },
            details,
          })
        : asCustom();
    }

    case "fallback":
      return parsedMessage({ ...shared, msgType: "systemEvent", subType: "fallback" });

    case "tool_use": {
      const callId = stringValue(block.id);
      const name = stringValue(block.name);
      return callId && name
        ? parsedMessage({
            ...shared,
            msgType: "toolCall",
            details: {
              callId,
              name,
              input: block.input,
              metadata: shellMetadataFor(name, block.input),
            },
          })
        : asCustom();
    }

    case "tool_result": {
      const callId = stringValue(block.tool_use_id);
      if (!callId) return asCustom();
      const explicit = z
        .enum(["success", "failure", "cancelled", "unknown"])
        .safeParse(stringValue(block.status));
      const status = explicit.success
        ? explicit.data
        : block.is_error === true
          ? "failure"
          : block.is_error === false
            ? "success"
            : "unknown";
      return parsedMessage({
        ...shared,
        msgType: "toolResult",
        details: {
          callId,
          output: block.content,
          status,
          metadata: wroteMetadataFor(line.toolUseResult),
        },
      });
    }

    default:
      return asCustom();
  }
};

const withEmbeddedUsage = (
  messages: ReadonlyArray<NormalizedMessage>,
  usage: TokenUsage | undefined,
  base: CommonFields,
): ReadonlyArray<NormalizedMessage> => {
  if (!usage) return messages;
  const assistantIndex = messages.findIndex(
    (message) => message.msgType === "message" && message.role === "assistant",
  );
  if (assistantIndex < 0) {
    return [
      ...messages,
      parsedMessage({
        ...base,
        subIndex: messages.length,
        msgType: "usage",
        details: { type: "tokens", tokens: usage },
      }),
    ];
  }
  return messages.map((message, index) =>
    index === assistantIndex ? parsedMessage({ ...message, tokens: usage }) : message,
  );
};

const nonEmpty = (
  messages: ReadonlyArray<NormalizedMessage>,
): readonly [NormalizedMessage, ...NormalizedMessage[]] => {
  const [first, ...rest] = messages;
  if (!first) throw new Error("normalizeClaude produced no messages");
  return [first, ...rest];
};

export const normalizeClaude = (
  value: unknown,
  context: ClaudeLineContext = { sessionId: "unknown", trackId: "main", lineNumber: 1 },
): readonly [NormalizedMessage, ...NormalizedMessage[]] => {
  const data = isObject(value) ? value : {};
  const common = parseCommonFields(data, context);
  const countUsage = context.countUsage !== false;

  const type = stringValue(data.type);
  switch (type) {
    case "user":
    case "assistant":
      return handleConversationMessage(data, common, countUsage);
    case "attachment":
      return [
        isObject(data.attachment)
          ? handleAttachmentMessage(data.attachment, common)
          : buildMessage(common, { msgType: "custom", subType: "attachment" }),
      ];
    case "system":
      return [handleSystemMessage(data, common)];
    case "progress":
      return [handleProgressMessage(data, common)];
    case "summary":
      return [buildMessage(common, { msgType: "systemEvent", subType: type })];
    case "queue-operation":
      return [
        buildParsed(queueOperationSchema, data, common, type, (details) =>
          detailedMessage(common, "queueOperation", details),
        ),
      ];
    // Nothing reads the backup pointer these carry; kept as bare events for shape only.
    case "file-history-snapshot":
    case "file-history-delta":
      return [buildMessage(common, { msgType: "systemEvent", subType: type })];
    case "frame-link":
      return [
        buildParsed(frameLinkSchema, data, common, type, (details) =>
          detailedMessage(common, "fileEvent", { type: "artifact", ...details }),
        ),
      ];
    default:
      return handleConversationMessage(data, common, countUsage);
  }
};

const TrackStateSchema = z.strictObject({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  // the last complete line read
  lines: z.number().int().nonnegative(),
  lastReplyId: z.string().min(1).optional(),
});
type TrackState = z.infer<typeof TrackStateSchema>;

const ClaudeCursorSchema = z.strictObject({
  agent: z.literal("claude"),
  path: z.string().min(1),
  tracks: z.record(z.string(), TrackStateSchema),
});

type TrackFile = Readonly<{ path: string; trackId: string; agentId?: string }>;
type Cost = NonNullable<LogFacts["cost"]>;
type TrackPass = Readonly<{
  state: TrackState;
  records: readonly FileRecord[];
  cost?: Cost;
  title?: string;
}>;

const CostStateSchema = z.object({
  totalCostUSD: z.number().nonnegative(),
  modelUsage: z.record(z.string(), z.object({ costUSD: z.number().nonnegative() })).optional(),
});

const costFrom = (data: Record<string, unknown>): Cost | undefined => {
  const parsed = CostStateSchema.safeParse(data);
  if (!parsed.success) return undefined;
  const byModel = Object.entries(parsed.data.modelUsage ?? {}).map(([model, usage]) => [
    model,
    usage.costUSD,
  ]);
  return { totalUsd: parsed.data.totalCostUSD, byModel: Object.fromEntries(byModel) };
};

const SidecarSchema = z.object({
  agentType: z.string().min(1).optional(),
  description: z.string().optional(),
  toolUseId: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).optional(),
  spawnDepth: z.number().int().nonnegative().optional(),
});

const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
};

const readSubagent = async (file: TrackFile, agentId: string): Promise<SubagentRow> => {
  const meta = SidecarSchema.safeParse(await readJson(file.path.replace(/\.jsonl$/, ".meta.json")));
  const known = meta.success ? meta.data : {};
  return SubagentRowSchema.parse({
    agentId,
    agentType: known.agentType,
    description: known.description,
    spawnToolUseId: known.toolUseId,
    parentAgentId: known.parentAgentId,
    spawnDepth: known.spawnDepth,
    sourcePath: file.path,
  });
};

const findMainLog = async (claudeDir: string, sessionId: string): Promise<string | undefined> => {
  const projects = join(claudeDir, "projects");
  const folders = await readdir(projects).catch((): string[] => []);
  const found = await Promise.all(
    folders.map((folder) => {
      const path = join(projects, folder, `${sessionId}.jsonl`);
      return stat(path).then(
        () => path,
        () => undefined,
      );
    }),
  );
  return found.find((path) => path !== undefined);
};

const SUBAGENT_LOG = /(^|\/)agent-([^/]+)\.jsonl$/;

const trackFiles = async (mainPath: string): Promise<readonly TrackFile[]> => {
  const folder = join(mainPath.slice(0, -".jsonl".length), "subagents");
  const names = await readdir(folder, { recursive: true }).catch((): string[] => []);
  const subagents = names.sort().flatMap((name): TrackFile[] => {
    const agentId = SUBAGENT_LOG.exec(name)?.[2];
    if (agentId === undefined) return [];
    return [{ path: join(folder, name), trackId: `agent:${agentId}`, agentId }];
  });
  return [{ path: mainPath, trackId: "main" }, ...subagents];
};

// Lines without a uuid are bookkeeping: api-request copies of the conversation, queue
// operations, titles and cost. Only the last two are read, into the session's facts.
const readTrack = async (
  sessionId: string,
  file: TrackFile,
  previous: TrackState | undefined,
): Promise<TrackPass | undefined> => {
  const info = await stat(file.path);
  if (previous?.size === info.size && previous.mtimeMs === info.mtimeMs) return undefined;
  // A file shorter than last time was rewritten or cut, so it is read again from its first line.
  const from = previous !== undefined && info.size >= previous.size ? previous : undefined;
  const lines = completeLines(await readFile(file.path, "utf8"));
  const seenReplies = new Set(from?.lastReplyId === undefined ? [] : [from.lastReplyId]);
  const records: FileRecord[] = [];
  let lastReplyId = from?.lastReplyId;
  let cost: Cost | undefined;
  let title: string | undefined;
  for (const { lineNumber, byteOffset, data } of parseJsonLines(lines)) {
    if (lineNumber <= (from?.lines ?? 0)) continue;
    if (data.type === "cost-state") cost = costFrom(data) ?? cost;
    if (data.type === "custom-title") title = stringValue(data.customTitle) ?? title;
    if (typeof data.uuid !== "string") continue;
    const replyId =
      data.type === "assistant" && isObject(data.message)
        ? stringValue(data.message.id)
        : undefined;
    const countUsage = replyId === undefined || !seenReplies.has(replyId);
    if (replyId !== undefined) {
      seenReplies.add(replyId);
      lastReplyId = replyId;
    }
    const raw = redactJson(data);
    const context: ClaudeLineContext = {
      sessionId,
      trackId: file.trackId,
      lineNumber,
      countUsage,
      ...(file.agentId === undefined ? {} : { agentId: file.agentId }),
    };
    records.push({
      lineUuid: lineUuidFor(context, raw, data.uuid),
      lineNumber,
      byteOffset,
      raw,
      messages: normalizeClaude(raw, context),
    });
  }
  const state = TrackStateSchema.parse({
    path: file.path,
    size: info.size,
    mtimeMs: info.mtimeMs,
    lines: lines.at(-1)?.lineNumber ?? 0,
    lastReplyId,
  });
  return {
    state,
    records,
    ...(cost === undefined ? {} : { cost }),
    ...(title === undefined ? {} : { title }),
  };
};

const factsFrom = (
  source: string,
  passes: readonly (TrackPass | undefined)[],
  firstRead: boolean,
): LogFacts => {
  const main = passes[0];
  const mainMessages: NormalizedMessage[] = (main?.records ?? []).flatMap((record) => [
    ...record.messages,
  ]);
  const stamps = passes
    .flatMap((pass) => pass?.records ?? [])
    .flatMap((record) => record.messages)
    .flatMap((message) => (message.timestamp === undefined ? [] : [message.timestamp]))
    .sort();
  const models = mainMessages.flatMap((message) =>
    message.model === undefined || message.model === "<synthetic>" ? [] : [message.model],
  );
  return LogFactsSchema.parse({
    source,
    model: models.at(-1),
    cwd: mainMessages.find((message) => message.cwd !== undefined)?.cwd,
    gitBranch: mainMessages.findLast((message) => message.gitBranch !== undefined)?.gitBranch,
    startedAt: firstRead ? stamps[0] : undefined,
    lastMessageAt: stamps.at(-1),
    title: main?.title,
    cost: main?.cost,
  });
};

export const readClaude = async (
  session: SessionRef,
  cursor: string | undefined,
  options: ReadOptions,
): Promise<Readonly<{ rows: SessionRows; cursor: string }>> => {
  const previous = cursor === undefined ? undefined : ClaudeCursorSchema.parse(JSON.parse(cursor));
  const claudeDir = options.claudeDir ?? join(homedir(), ".claude");
  const mainPath = previous?.path ?? (await findMainLog(claudeDir, session.sessionId));
  if (mainPath === undefined) return { rows: EMPTY_ROWS, cursor: cursor ?? "" };
  const files = await trackFiles(mainPath);
  const passes = await Promise.all(
    files.map((file) => readTrack(session.sessionId, file, previous?.tracks[file.trackId])),
  );
  if (cursor !== undefined && passes.every((pass) => pass === undefined)) {
    return { rows: EMPTY_ROWS, cursor };
  }
  const subagents = await Promise.all(
    files.flatMap((file, index) =>
      file.agentId === undefined || passes[index] === undefined
        ? []
        : [readSubagent(file, file.agentId)],
    ),
  );
  const states = files.flatMap((file, index): [string, TrackState][] => {
    const state = passes[index]?.state ?? previous?.tracks[file.trackId];
    return state === undefined ? [] : [[file.trackId, state]];
  });
  const records = passes.flatMap((pass) => pass?.records ?? []);
  return {
    rows: {
      log: factsFrom(mainPath, passes, previous === undefined),
      ...toRows(session.sessionId, records),
      subagents,
    },
    cursor: JSON.stringify({ agent: "claude", path: mainPath, tracks: Object.fromEntries(states) }),
  };
};
