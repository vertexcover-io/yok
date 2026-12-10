import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ReadOptions } from "./index.ts";
import { appendedLines, parsedCursor, parseJsonLines, redactJson, uuidV5 } from "./jsonl.ts";
import { EMPTY_ROWS, type FileRecord, type ResponseRef, toRows } from "./rows.ts";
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
    thinking: nonnegativeInteger(
      isObject(usage.output_tokens_details) ? usage.output_tokens_details.thinking_tokens : 0,
    ),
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
  if (type === "hook_blocking_error") {
    const blocking = isObject(data.blockingError) ? data.blockingError : {};
    return detailedMessage(base, "hookCall", {
      phase: "result",
      type,
      status: "failure",
      ...hookAliases(data),
      command: stringValue(blocking.command),
      reason: firstString(blocking.blockingError, data.blockingError),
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
// A ! command the person ran in the prompt: its input, or its output, each on a line of its own.
const handleShellCommandMessage = (content: string, base: CommonFields): NormalizedMessage => {
  const stderr = tagValue(content, "bash-stderr");
  return detailedMessage(base, "localCommand", {
    command: tagValue(content, "bash-input")?.trim() || undefined,
    commandType: "shell",
    status: stderr ? "failure" : "unknown",
    stdout: tagValue(content, "bash-stdout"),
    stderr,
  });
};
const hasShellMarker = (content: string): boolean =>
  ["<bash-input>", "<bash-stdout>", "<bash-stderr>"].some((marker) => content.includes(marker));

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

// A queued prompt the person typed carries no sub-type; a notification or another agent's message does.
const queuedSubType = (attachment: Record<string, unknown>): { subType?: string } => {
  if (isTaskNotificationAttachment(attachment)) return { subType: "taskNotification" };
  const origin = isObject(attachment.origin) ? stringValue(attachment.origin.kind) : undefined;
  const text = typeof attachment.prompt === "string" ? attachment.prompt.trimStart() : "";
  const peer =
    origin === "peer" ||
    origin === "coordinator" ||
    PEER_STARTS.some((start) => text.startsWith(start));
  return peer ? { subType: "peer" } : {};
};

// attachments whose content the Sessions tab shows: instruction files and restored skills
const SHOWN_ATTACHMENTS = new Set(["instructions", "invoked_skills"]);

const handleAttachmentMessage = (
  attachment: Record<string, unknown>,
  common: CommonFields,
): NormalizedMessage => {
  const type = stringValue(attachment.type) ?? "attachment";
  const hook = handleHookMessage(attachment, common);
  if (hook) return hook;

  // The whole line is kept in session_raw; details repeat only what a reader shows.
  const asCustom = buildMessage(common, {
    msgType: "custom",
    subType: type,
    ...(SHOWN_ATTACHMENTS.has(type) ? { details: attachment } : {}),
  });

  switch (type) {
    case "queued_command":
      return typeof attachment.prompt === "string"
        ? buildMessage(common, {
            msgType: "message",
            role: "user",
            ...queuedSubType(attachment),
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
    case "date":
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
  const preserved = isObject(metadata.preservedMessages) ? metadata.preservedMessages.uuids : [];
  return detailedMessage(common, "compaction", {
    type: "boundary",
    trigger: stringValue(metadata.trigger),
    summary: typeof metadata.summary === "string" ? metadata.summary : undefined,
    preTokens: nonnegativeIntegerValue(metadata.preTokens),
    postTokens: nonnegativeIntegerValue(metadata.postTokens),
    droppedTokens: nonnegativeIntegerValue(metadata.cumulativeDroppedTokens),
    durationMs: nonnegativeIntegerValue(metadata.durationMs),
    logicalParentUuid: stringValue(data.logicalParentUuid),
    preservedMessageUuids: Array.isArray(preserved)
      ? preserved.filter((item): item is string => stringValue(item) !== undefined)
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
      return buildMessage(common, {
        msgType: NOTICE_SUBTYPES.has(subType) ? "systemEvent" : "custom",
        subType,
      });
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

/**
 * A `user` line is not always something the user typed: the program running the agent injects skill bodies, task
 * notifications, compaction summaries and reminders under the same role, and they arrive in the
 * hundreds. The transcript already flags each kind, so the classification is recorded once here
 * rather than re-derived by every reader. Absent means a prompt the user actually sent.
 */
// Another agent's message delivered as a user line, in the wordings Claude Code has used for it.
const PEER_STARTS = [
  "Another Claude session sent a message",
  "<agent-message ",
  "<teammate-message ",
];
const firstText = (content: unknown): string => {
  if (typeof content === "string") return content;
  const block = Array.isArray(content) ? content.find(isObject) : undefined;
  return typeof block?.text === "string" ? block.text : "";
};

const injectionSubType = (data: Record<string, unknown>, subagent: boolean): string | undefined => {
  if (data.isCompactSummary === true) return "compactSummary";

  const injected = data.isMeta === true;
  // A tool put this here -- `sourceToolUseID` names the call, which is how a skill body is told
  // apart from the reminders it sits among.
  if (injected && stringValue(data.sourceToolUseID) !== undefined) return "toolInjection";

  const origin = isObject(data.origin) ? stringValue(data.origin.kind) : stringValue(data.origin);
  if (origin === "task-notification") return "taskNotification";
  // another agent's message: a subagent's hand-back, or a coordinator's
  if (origin === "peer" || origin === "coordinator") return "peer";
  const text = firstText(isObject(data.message) ? data.message.content : undefined).trimStart();
  if (PEER_STARTS.some((start) => text.startsWith(start))) return "peer";
  if (injected) return "systemReminder";
  // No person types into a subagent: its prompts are the parent agent's.
  return subagent ? "agentPrompt" : undefined;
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
): readonly [NormalizedMessage, ...NormalizedMessage[]] => {
  const envelope = isObject(data.message) ? data.message : undefined;
  const content = envelope?.content;

  // A slash command is typed by its markers, not by the line's type field.
  if (typeof content === "string" && hasLocalCommandMarker(content)) {
    return [handleLocalCommandMessage(data, content, common)];
  }
  if (typeof content === "string" && hasShellMarker(content)) {
    return [handleShellCommandMessage(content, common)];
  }

  const role = roleFor(envelope?.role);
  const details = conversationDetailsFor(data);
  const injection = injectionSubType(data, common.agentId !== undefined);

  if (typeof content === "string") {
    const conversation = buildMessage(common, {
      msgType: "message",
      role,
      content: { type: "text", value: content },
      details,
    });
    return stampInjection([conversation], injection);
  }

  if (Array.isArray(content)) {
    // An empty content array still yields one message, so the line is never dropped.
    const blocks = content.length === 0 ? [undefined] : content;
    const messages = blocks.map((block, index) =>
      handleContentBlock(block, { line: data, role, common, subIndex: index, details }),
    );
    return stampInjection(nonEmpty(messages), injection);
  }

  return [buildMessage(common, { msgType: "custom", subType: fallbackSubtype(data) })];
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

// AskUserQuestion's result: the questions, the answer to each by its text, and any notes or picked
// preview the person added.
const AskedResultSchema = z.looseObject({
  questions: z.array(z.unknown()),
  answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  annotations: z.record(z.string(), z.looseObject({ notes: z.string().optional() })).optional(),
});

const answersMetadataFor = (toolUseResult: unknown): ToolResultMetadata | undefined => {
  const parsed = AskedResultSchema.safeParse(toolUseResult);
  if (!parsed.success) return undefined;
  const { answers, annotations = {} } = parsed.data;
  const withNotes = Object.entries(answers).map(([question, answer]) => {
    const notes = annotations[question]?.notes;
    return [question, notes ? { answer, notes } : { answer }] as const;
  });
  return { type: "answers", answers: Object.fromEntries(withNotes) };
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
      // Claude Code leaves is_error out on success, as the API does.
      const status = explicit.success
        ? explicit.data
        : block.is_error === true
          ? "failure"
          : "success";
      return parsedMessage({
        ...shared,
        msgType: "toolResult",
        details: {
          callId,
          output: block.content,
          status,
          metadata: wroteMetadataFor(line.toolUseResult) ?? answersMetadataFor(line.toolUseResult),
        },
      });
    }

    default:
      return asCustom();
  }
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

  const type = stringValue(data.type);
  switch (type) {
    case "user":
    case "assistant":
      return handleConversationMessage(data, common);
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
    default:
      return handleConversationMessage(data, common);
  }
};

const TrackStateSchema = z.strictObject({
  path: z.string().min(1),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
  // the last complete line read, and the byte just past it: the next read starts there
  lines: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  // a subagent's .meta.json as last read; a change re-reads it though its log has not moved
  metaMtimeMs: z.number().nonnegative().optional(),
  // a custom-title was read: the name the person gave stands over every later ai-title
  named: z.boolean().optional(),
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
  aiTitle?: string;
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

// Each field is read on its own, so one the agent wrote in an unexpected shape drops only itself.
const sidecarField = <T>(schema: z.ZodType<T>, value: unknown): T | undefined => {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
};

const sidecarPath = (file: TrackFile): string => file.path.replace(/\.jsonl$/, ".meta.json");

// when a subagent's sidecar last changed; undefined for the main log or a missing sidecar
const metaMtime = async (file: TrackFile): Promise<number | undefined> =>
  file.agentId === undefined
    ? undefined
    : stat(sidecarPath(file)).then(
        (info) => info.mtimeMs,
        () => undefined,
      );

const readSubagent = async (file: TrackFile, agentId: string): Promise<SubagentRow> => {
  const meta = await readJson(sidecarPath(file));
  const known = isObject(meta) ? meta : {};
  const id = z.string().min(1);
  return SubagentRowSchema.parse({
    agentId,
    agentType: sidecarField(id, known.agentType),
    description: sidecarField(z.string(), known.description),
    spawnToolUseId: sidecarField(id, known.toolUseId),
    parentAgentId: sidecarField(id, known.parentAgentId),
    spawnDepth: sidecarField(z.number().int().nonnegative(), known.spawnDepth),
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

// One reply is written as one line per content block, each with the reply's id and a copy of its
// usage, so the id names the response. A <synthetic> line is Claude Code's, not a model call.
const responseFrom = (data: Record<string, unknown>, lineUuid: string): ResponseRef | undefined => {
  if (data.type !== "assistant" || !isObject(data.message)) return undefined;
  const model = stringValue(data.message.model);
  if (model === "<synthetic>") return undefined;
  const nativeId = stringValue(data.message.id);
  const tokens = tokensFrom(data.message.usage);
  return {
    key: nativeId ?? lineUuid,
    ...(nativeId === undefined ? {} : { nativeId }),
    ...(model === undefined ? {} : { model }),
    ...(tokens === undefined ? {} : { tokens }),
  };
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
  const read = await appendedLines(file.path, from?.offset ?? 0, info.size, from?.lines ?? 0);
  const records: FileRecord[] = [];
  let cost: Cost | undefined;
  let title: string | undefined;
  let aiTitle: string | undefined;
  for (const { lineNumber, data } of parseJsonLines(read.lines)) {
    if (data.type === "cost-state") cost = costFrom(data) ?? cost;
    if (data.type === "custom-title") title = stringValue(data.customTitle) ?? title;
    if (data.type === "ai-title" && !from?.named) aiTitle = stringValue(data.aiTitle) ?? aiTitle;
    if (typeof data.uuid !== "string") continue;
    const raw = redactJson(data);
    const context: ClaudeLineContext = {
      sessionId,
      trackId: file.trackId,
      lineNumber,
      ...(file.agentId === undefined ? {} : { agentId: file.agentId }),
    };
    const lineUuid = lineUuidFor(context, raw, data.uuid);
    const response = responseFrom(data, lineUuid);
    records.push({
      lineUuid,
      lineNumber,
      raw,
      messages: normalizeClaude(raw, context),
      ...(response === undefined ? {} : { response }),
    });
  }
  const state = TrackStateSchema.parse({
    path: file.path,
    size: info.size,
    mtimeMs: info.mtimeMs,
    lines: read.lines.at(-1)?.lineNumber ?? from?.lines ?? 0,
    offset: read.offset,
    ...(from?.named || title !== undefined ? { named: true } : {}),
  });
  return {
    state,
    records,
    ...(cost === undefined ? {} : { cost }),
    ...(title === undefined ? {} : { title }),
    ...(aiTitle === undefined ? {} : { aiTitle }),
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
    // the name the person gave wins over the one Claude Code generated
    title: main?.title ?? main?.aiTitle,
    cost: main?.cost,
  });
};

export const readClaude = async (
  session: SessionRef,
  cursor: string | undefined,
  options: ReadOptions,
): Promise<Readonly<{ rows: SessionRows; cursor: string | undefined }>> => {
  const previous = parsedCursor(ClaudeCursorSchema, cursor);
  const claudeDir = options.claudeDir ?? join(homedir(), ".claude");
  const mainPath = previous?.path ?? (await findMainLog(claudeDir, session.sessionId));
  if (mainPath === undefined) return { rows: EMPTY_ROWS, cursor };
  const files = await trackFiles(mainPath);
  const passes = await Promise.all(
    files.map((file) => readTrack(session.sessionId, file, previous?.tracks[file.trackId])),
  );
  const metas = await Promise.all(files.map(metaMtime));
  // a subagent is read again when its log moved or its sidecar changed, even after its last line
  const moved = files.map(
    (file, index) =>
      passes[index] !== undefined || metas[index] !== previous?.tracks[file.trackId]?.metaMtimeMs,
  );
  if (previous !== undefined && !moved.some(Boolean)) return { rows: EMPTY_ROWS, cursor };
  const subagents = await Promise.all(
    files.flatMap((file, index) =>
      file.agentId === undefined || !moved[index] ? [] : [readSubagent(file, file.agentId)],
    ),
  );
  const states = files.flatMap((file, index): [string, TrackState][] => {
    const state = passes[index]?.state ?? previous?.tracks[file.trackId];
    const meta = metas[index];
    return state === undefined
      ? []
      : [[file.trackId, { ...state, ...(meta === undefined ? {} : { metaMtimeMs: meta }) }]];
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
