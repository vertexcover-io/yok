import {
  type AgentAdapter,
  type HookDeps,
  NonEmptyStringSchema,
  type PostToolUseHandler,
  type PreToolUseHandler,
  type Result,
  type SessionStartHandler,
  type StopHandler,
  type ToolCall,
  type ToolResult,
  type ToolUse,
  type ToolVerdict,
} from "@yok/sdk";
import * as z from "zod";
import { parseStdin, runNoReplyHook, runSessionStartHook, stopReply } from "../hooks/common.ts";
import { answerNotice } from "../hooks/post-tool-use.ts";
import {
  bashAntipatterns,
  questionGuard,
  questionNotice,
  recordGuard,
  recordResumed,
  runPreToolUse,
} from "../hooks/pre-tool-use.ts";
import { sessionStartHandlers } from "../hooks/session-start.ts";
import { continueWorkflow, offerLearn, runStop } from "../hooks/stop.ts";
import { OTHER_TOOL, parseQuestionCall, QuestionInputSchema, toolResultAnswers } from "./common.ts";
import { PI_QUESTION_TOOL, PI_WRITE_TOOLS } from "./pi.ts";

// The pi extension computes the transcript from the session entries and sends it with the stop
// input; the adapter only validates the shape it already produced.
const TranscriptEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prompt"), text: z.string() }),
  z.object({ kind: z.literal("command"), command: z.string() }),
  z.object({ kind: z.literal("question") }),
  z.object({ kind: z.literal("tool"), name: z.string() }),
]);

const PiStopInputSchema = z.looseObject({
  session_id: NonEmptyStringSchema,
  last_assistant_message: z.string().optional(),
  // pi reports no in-flight background tasks, so this is always false.
  waiting_on_background: z.boolean().default(false),
  transcript: z.array(TranscriptEntrySchema).default([]),
});

const piStop = async (stdin: string, deps: HookDeps, handler: StopHandler): Promise<string> => {
  const parsed = parseStdin(stdin, PiStopInputSchema);
  if (!parsed.ok) {
    deps.log.warn({ error: parsed.error }, "stop allowed: hook input not understood");
    return "";
  }
  const {
    session_id: sessionId,
    last_assistant_message: lastMessage,
    waiting_on_background: waitingOnBackground,
    transcript,
  } = parsed.value;
  const reply = await runStop(
    {
      agent: "pi",
      sessionId,
      contextSteps: piAdapter.contextSteps,
      waitingOnBackground,
      readTranscript: () => Promise.resolve(transcript),
      ...(lastMessage === undefined ? {} : { lastMessage }),
    },
    handler,
    deps,
  );
  return stopReply(reply);
};

const PiSessionStartInputSchema = z.looseObject({
  session_id: NonEmptyStringSchema,
  source: NonEmptyStringSchema,
  inbox: NonEmptyStringSchema.optional(),
});

const piSessionStart = (
  stdin: string,
  deps: HookDeps,
  handler: SessionStartHandler,
): Promise<string> =>
  runSessionStartHook(
    {
      stdin,
      deps,
      handler,
      event: "session-start",
      schema: PiSessionStartInputSchema,
      toHandlerInput: ({ session_id: sessionId, source, inbox }) => ({
        agent: "pi" as const,
        sessionId,
        source,
        ...(inbox === undefined ? {} : { inbox }),
      }),
    },
    (context) => ({ context }),
  );

const PiPreToolUseInputSchema = z.looseObject({
  session_id: NonEmptyStringSchema,
  tool_name: NonEmptyStringSchema,
  tool_input: z.looseObject({}).default({}),
  tool_call_id: NonEmptyStringSchema.optional(),
  cwd: z.string().optional(),
  // like Claude's agent_id; pi-subagents children load no yok extension, so the main session never
  // sends it
  subagent: z.boolean().default(false),
});

// pi names the command field `command` (bash) and the path field `path` (edit, write), so the
// shared guards see the same ToolCall shapes Claude and Codex produce.
const toToolCall = (toolName: string, toolInput: Readonly<Record<string, unknown>>): ToolCall => {
  if (toolName === "bash") {
    const { command } = toolInput;
    return typeof command === "string" ? { kind: "shell", command } : OTHER_TOOL;
  }
  if (toolName === PI_QUESTION_TOOL) return parseQuestionCall(toolInput);
  if (PI_WRITE_TOOLS.has(toolName)) {
    const path = toolInput.path;
    return typeof path === "string" ? { kind: "file-write", path } : OTHER_TOOL;
  }
  return OTHER_TOOL;
};

const parsePreToolUseInput = (stdin: string): Result<ToolUse> => {
  const parsed = parseStdin(stdin, PiPreToolUseInputSchema);
  if (!parsed.ok) return parsed;
  const {
    session_id: sessionId,
    tool_name: toolName,
    tool_input: toolInput,
    tool_call_id: toolUseId,
    cwd,
    subagent,
  } = parsed.value;
  return {
    ok: true,
    value: {
      agent: "pi",
      sessionId,
      toolName,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      subagent,
      cwd: cwd ?? process.cwd(),
      call: toToolCall(toolName, toolInput),
    },
  };
};

const piPreToolUse = async (
  stdin: string,
  deps: HookDeps,
  handler: PreToolUseHandler,
): Promise<string> => {
  const use = parsePreToolUseInput(stdin);
  if (!use.ok) {
    deps.log.warn({ error: use.error }, "pre-tool-use allowed: hook input not understood");
    return "";
  }
  return piPreToolUseReply(await runPreToolUse(use.value, handler, deps));
};

// pi's tool_call result: the extension blocks with `{ block: true, reason }`, unlike Claude's
// hookSpecificOutput envelope.
const piPreToolUseReply = (verdict: ToolVerdict): string =>
  verdict.kind === "allow" ? "" : `${JSON.stringify({ block: true, reason: verdict.message })}\n`;

const PiPostToolUseInputSchema = z.looseObject({
  session_id: NonEmptyStringSchema,
  tool_name: NonEmptyStringSchema,
  tool_input: z.looseObject({}).default({}),
  // rpiv-ask-user-question's result details: one entry per answered question.
  tool_response: z.unknown().optional(),
  tool_call_id: NonEmptyStringSchema.optional(),
});

const PiAnswersSchema = z.looseObject({
  answers: z.array(
    z.looseObject({
      question: z.string(),
      answer: z.string().nullable(),
      selected: z.array(z.string()).optional(),
      notes: z.string().optional(),
    }),
  ),
});

// Turns the answer list into Claude's { answers, annotations } records, which toolResultAnswers
// reads; a multi-select answer is its picked labels, then any typed text.
const claudeShapedAnswers = (response: unknown): unknown => {
  const parsed = PiAnswersSchema.safeParse(response);
  if (!parsed.success) return response;
  const { answers } = parsed.data;
  return {
    answers: Object.fromEntries(
      answers.map(({ question, answer, selected = [] }) => [
        question,
        [...selected, ...(answer ? [answer] : [])].join(", "),
      ]),
    ),
    annotations: Object.fromEntries(
      answers.flatMap(({ question, notes }) => (notes ? [[question, { notes }]] : [])),
    ),
  };
};

const toToolResult = (input: z.infer<typeof PiPostToolUseInputSchema>): ToolResult => {
  if (input.tool_name !== PI_QUESTION_TOOL) return { kind: "other" };
  const asked = QuestionInputSchema.safeParse(input.tool_input);
  if (!asked.success) return { kind: "other" };
  return toolResultAnswers(asked.data, {
    tool_input: input.tool_input,
    tool_response: claudeShapedAnswers(input.tool_response),
  });
};

const piPostToolUse = (
  stdin: string,
  deps: HookDeps,
  handler: PostToolUseHandler,
): Promise<string> =>
  runNoReplyHook({
    stdin,
    deps,
    handler,
    event: "post-tool-use",
    schema: PiPostToolUseInputSchema,
    toHandlerInput: (input) => ({
      agent: "pi" as const,
      sessionId: input.session_id,
      toolName: input.tool_name,
      ...(input.tool_call_id === undefined ? {} : { toolUseId: input.tool_call_id }),
      result: toToolResult(input),
    }),
  });

// pi's provider events map onto the same five handlers Claude and Codex register; the extension
// chooses which handlers run for each event, exactly as claudeSettings/claudeHooks do.
export const piAdapter: AgentAdapter = {
  contextSteps: true,
  // through the pi-subagents package's `subagent` tool (references/pi.md)
  subagents: true,
  // pi cannot report background work to the stop hook, so steps run one at a time
  parallelSteps: false,
  stop: piStop,
  preToolUse: piPreToolUse,
  postToolUse: piPostToolUse,
  sessionStart: piSessionStart,
  // No StopFailure: pi auto-retries provider errors that pass, and the Stop hook's stuck
  // detection covers persistent failures.
};

// The handlers the extension registers, grouped like claudeHooks but shipped in the extension
// instead of a settings file. Kept exported so a test can assert the adapter and extension agree.
export const piHookHandlers = {
  sessionStart: Object.values(sessionStartHandlers).map((handler) => handler.name),
  stop: [continueWorkflow.name, offerLearn.name],
  preToolUse: {
    writes: [recordGuard.name, recordResumed.name],
    bash: [bashAntipatterns.name],
    question: [questionGuard.name, questionNotice.name],
  },
  postToolUse: { question: [answerNotice.name] },
} as const;
