import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type AgentResult,
  type AnsweredQuestion,
  type IAgentProvider,
  type ILogger,
  type ITerminal,
  NonEmptyStringSchema,
  parseJson,
  type Result,
  type SystemPrompt,
  type TerminalSpec,
  type ToolCall,
  type ToolResult,
} from "@yok/sdk";
import * as z from "zod";

// Text given to an agent can come from outside yok (a review comment). A raw ESC or CR in it could
// end a bracketed paste early and press keys of its own, or reach the terminal of whoever watches
// the agent's pane, so only tab and newline survive.
const isControl = (code: number): boolean =>
  (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);

export const withoutControls = (text: string): string =>
  Array.from(text)
    .filter((char) => !isControl(char.codePointAt(0) ?? 0))
    .join("");

// An agent's TUI never returns while it is waiting for Enter to submit; the spike found 150ms reliable.
const SUBMIT_DELAY_MS = 150;

// How often each agent's status line is drawn again.
export const STATUSLINE_REFRESH_S = 5;

export const shellQuote = (arg: string): string => `'${arg.replaceAll("'", `'\\''`)}'`;

// A Result's value, or its error thrown: for a path that handles every failure in one catch.
export const unwrap = <T>(result: Result<T, unknown>): T => {
  if (result.ok) return result.value;
  throw result.error instanceof Error ? result.error : new Error(String(result.error));
};

export const typeLine = async (
  terminal: ITerminal,
  text: string,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<Result<void>> => {
  const typed = await terminal.sendText(text);
  if (!typed.ok) return typed;
  await wait(SUBMIT_DELAY_MS);
  return terminal.sendKeys(["Enter"]);
};

// stdout/stderr can hold the agent's answer text, code, or secrets from the repo, so error
// messages carry only their size and a small prefix, never the full text.
export const summarize = (text: string): string =>
  `(${Buffer.byteLength(text)} bytes): ${text.length > 200 ? `${text.slice(0, 200)}…` : text}`;

export const parseJsonAnswer = <T>(
  agent: string,
  answer: string,
  outputFormat: z.ZodType<T>,
  sessionId: string,
): AgentResult<T> => {
  const json = parseJson(answer);
  if (!json.ok)
    return { ok: false, error: new Error(`${agent} result is not valid JSON`), sessionId };
  const parsed = outputFormat.safeParse(json.value);
  return parsed.success
    ? { ok: true, output: parsed.data, sessionId }
    : {
        ok: false,
        error: new Error(`${agent} result failed schema: ${parsed.error.message}`),
        sessionId,
      };
};

export const promptTerminal = async (
  terminal: ITerminal,
  text: string,
  log: ILogger,
): Promise<Result<void>> => {
  if (!(await terminal.isAlive())) {
    log.error({}, "prompt not sent: the session is not running");
    return { ok: false, error: "the agent's terminal is not running" };
  }
  const submitted = await typeLine(terminal, text);
  if (!submitted.ok) log.error({ err: submitted.error }, "prompt not sent");
  else log.info({ chars: text.length }, "prompt sent");
  return submitted;
};

export const stopTerminal = async (
  agent: string,
  terminal: ITerminal,
  log: ILogger,
): Promise<Result<void>> => {
  const result = await terminal.kill();
  if (result.ok) log.info({}, `${agent} session stopped`);
  else log.error({ err: result.error }, `${agent} session not stopped`);
  return result;
};

export const respawnAgent = async (
  agent: string,
  terminal: ITerminal,
  spec: Omit<TerminalSpec, "name">,
  log: ILogger,
): Promise<Result<void>> => {
  const respawned = await terminal.respawn(spec);
  if (respawned.ok) log.info({}, `${agent} relaunched in its pane`);
  else log.error({ err: respawned.error }, `${agent} not relaunched`);
  return respawned;
};

export const OTHER_TOOL: ToolCall = { kind: "other" };

export const QuestionInputSchema = z.looseObject({
  questions: z
    .array(
      z.looseObject({
        question: NonEmptyStringSchema,
        header: z.string().optional(),
        options: z
          .array(z.looseObject({ label: z.string(), description: z.string().optional() }))
          .default([]),
        multiSelect: z.boolean().optional(),
      }),
    )
    .min(1),
});

export const parseQuestionCall = (toolInput: Readonly<Record<string, unknown>>): ToolCall => {
  const parsed = QuestionInputSchema.safeParse(toolInput);
  if (!parsed.success) return OTHER_TOOL;
  const questions = parsed.data.questions.map(({ question, header, options, multiSelect }) => ({
    question,
    ...(header === undefined ? {} : { header }),
    options: options.map((option) => option.label),
    ...(options.some((option) => option.description)
      ? { descriptions: options.map((option) => option.description ?? "") }
      : {}),
    ...(multiSelect === true ? { multiSelect } : {}),
  }));
  return { kind: "question", questions };
};

// A multi-select question is answered with every picked label, joined like Claude does.
const AnswersSchema = z.looseObject({
  answers: z.record(
    z.string(),
    z.union([z.string(), z.array(z.string()).transform((picked) => picked.join(", "))]),
  ),
});
const AnnotationsSchema = z.looseObject({
  annotations: z.record(z.string(), z.looseObject({ notes: z.string().optional() })),
});

type QuestionCallInput = Readonly<{ tool_input: unknown; tool_response?: unknown }>;

// Answers appear in the tool result; the tool input is read first in case the agent put them there.
const readAnswers = <T>(
  schema: z.ZodType<T>,
  { tool_input, tool_response }: QuestionCallInput,
): T | undefined => schema.safeParse(tool_input).data ?? schema.safeParse(tool_response).data;

// Turns a question tool's input and result into the answered questions yok records, or "other"
// when nothing was answered. Shared by Claude (AskUserQuestion) and pi (ask_user_question).
export const toolResultAnswers = (
  asked: Readonly<{ questions: readonly { question: string }[] }>,
  input: QuestionCallInput,
): ToolResult => {
  const answers = new Map(Object.entries(readAnswers(AnswersSchema, input)?.answers ?? {}));
  const annotations = new Map(
    Object.entries(readAnswers(AnnotationsSchema, input)?.annotations ?? {}),
  );
  const answered: AnsweredQuestion[] = asked.questions.flatMap(({ question }) => {
    const answer = answers.get(question);
    if (answer === undefined) return [];
    const notes = annotations.get(question)?.notes;
    return [{ question, answer, ...(notes ? { notes } : {}) }];
  });
  return answered.length === 0 ? { kind: "other" } : { kind: "answers", answers: answered };
};

// Claude and pi name these two flags alike.
export const systemPromptFlags = (systemPrompt: SystemPrompt | undefined): string[] => {
  if (systemPrompt === undefined) return [];
  const flag = systemPrompt.mode === "replace" ? "--system-prompt" : "--append-system-prompt";
  return [flag, systemPrompt.text];
};

// Claude 2.1.358 keeps showing the empty box for 0.7 seconds before a question open above it takes the
// keyboard, so a look any earlier would take the box for free. Twice that, to be safe.
const CLEARED_MS = 1500;

// Types into the input box and submits, whatever the box held. Ctrl+U deletes up to the cursor and
// Ctrl+K from it on: one press empties a line and the next joins it to its neighbour, and in an
// empty box they do nothing. The box is looked at again after that, since Claude hands the keyboard
// to an open question once the draft under it is gone, and Enter would answer it.
export const typeOver = async (
  terminal: ITerminal,
  text: string,
  readScreen: IAgentProvider["readScreen"],
  // whether text still in the box after clearing can only be the agent's own hint
  { showsHints = false } = {},
): Promise<Result<"typed" | "not-ready">> => {
  const seen = await readScreen(terminal);
  if (!seen.ok) return seen;
  const draft = seen.value?.draft ?? null;
  if (draft === null) return { ok: true, value: "not-ready" };
  if (draft !== "") {
    const presses = 2 * draft.split("\n").length - 1;
    const keys = ["C-k", "C-u"].flatMap((key) => Array<string>(presses).fill(key));
    const cleared = await terminal.sendKeys(keys);
    if (!cleared.ok) return cleared;
    await sleep(CLEARED_MS);
    const now = await readScreen(terminal);
    if (!now.ok) return now;
    const left = now.value?.draft ?? null;
    if (left === null || (left !== "" && !showsHints)) return { ok: true, value: "not-ready" };
  }
  const typed = await typeLine(terminal, text);
  return typed.ok ? { ok: true, value: "typed" } : typed;
};

const INBOX_TIMEOUT_MS = 2000;

// One line of JSON, in the shape Claude Code 2.1.358's own sessions send each other; yok's pi
// extension reads the same. The socket answers nothing, so a line it took counts as sent: a busy
// agent reads it later, and typing the text as well would give it twice.
export const writeToInbox = (path: string, text: string): Promise<Result<void>> =>
  new Promise((resolve) => {
    const message = { role: "user", content: withoutControls(text) };
    const line = { msgV: 1, msg_id: randomUUID(), type: "user", message, priority: "next" };
    const socket = connect(path, () => socket.end(`${JSON.stringify(line)}\n`));
    socket.setTimeout(INBOX_TIMEOUT_MS, () => socket.destroy(new Error("the inbox is stuck")));
    socket.on("error", (error) => resolve({ ok: false, error: error.message }));
    socket.on("finish", () => {
      socket.setTimeout(0);
      resolve({ ok: true, value: undefined });
    });
    // unread bytes from the other end would keep its close from being reported
    socket.resume();
  });
