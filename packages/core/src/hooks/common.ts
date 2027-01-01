import {
  type AgentType,
  type Event,
  type HookDeps,
  type HookReply,
  type JsonValue,
  parseJson,
  type Result,
  type RunRef,
  type RunSession,
  type SessionStartInput,
  type State,
  type ToolVerdict,
} from "@yok/sdk";
import { appendRunEventIf, processEnv } from "@yok/sdk/internal";
import * as z from "zod";
import { orchestrateLine } from "../runs.ts";

// The initialized run that YOK_RUN_ID names, whichever session is asking. A session that
// starts before init has no named run yet.
export const findEnvRun = async (
  deps: HookDeps,
  runId: string | undefined = processEnv().YOK_RUN_ID,
): Promise<Readonly<{ ref: RunRef; sessions: readonly RunSession[] }> | undefined> => {
  if (!runId) return undefined;
  const run = await deps.storage.runs.findRun(runId);
  if (run === undefined || run.name === null) return undefined;
  return { ref: { id: run.id, cwd: run.cwd, name: run.name }, sessions: run.sessions };
};

// The run this agent session works on, or undefined when it is not one of a yok run's workflow
// sessions: a chat that answers questions after the run is held to none of the run's hooks.
export const findSessionRun = async (
  input: Readonly<{ agent: AgentType; sessionId: string }>,
  deps: HookDeps,
): Promise<RunRef | undefined> => {
  const run = await findEnvRun(deps);
  const linked = run?.sessions.some(
    (session) =>
      session.mode !== "chat" &&
      session.agent === input.agent &&
      session.sessionId === input.sessionId,
  );
  return linked ? run?.ref : undefined;
};

// The run this agent session belongs to and its state; undefined outside a yok run.
export const findSessionState = async (
  input: Readonly<{ agent: AgentType; sessionId: string }>,
  deps: HookDeps,
): Promise<Readonly<{ run: RunRef; state: State }> | undefined> => {
  const run = await findSessionRun(input, deps);
  if (run === undefined) return undefined;
  const state = await deps.storage.runs.readState(run.id);
  return state === null ? undefined : { run, state };
};

// Codex registers no question notice and no answer hook, so a question it asked through the gate
// would never mark the run as waiting, and nothing would close the gate.
export const canOpenQuestionGate = (agent: AgentType): boolean => agent !== "codex";

export const isTriggerRun = async (run: RunRef, deps: HookDeps): Promise<boolean> =>
  (await deps.storage.runs.findRun(run.id))?.source === "trigger";

// The allow-question command a refused agent is offered, or none where the gate cannot help it: on
// Codex, and in a run a trigger started, where allow-question refuses.
export const allowQuestionOffer = (
  run: RunRef,
  agent: AgentType,
  fromTrigger: boolean,
): string | undefined =>
  canOpenQuestionGate(agent) && !fromTrigger
    ? orchestrateLine({ verb: "allow-question", run })
    : undefined;

// What an agent is told when it tries to reach a person in a run with interaction off. Without
// `allowQuestion` it is not offered the gate. Only code-review, qa and fix may open it; any other
// stage treats the question as a blocker, as the interaction policy says.
export const noAnswerMessage = (done: string, allowQuestion: string | undefined): string =>
  "No one will answer in this run. If a sensible default exists, use it and record it as an " +
  "assumption. " +
  (allowQuestion === undefined
    ? ""
    : "In a code-review, qa or fix step, if you truly cannot decide, run " +
      `\`${allowQuestion} --reason TEXT\`, then ask once in one question call; the run waits ` +
      "for the answer. ") +
  `If it's a blocker, fail the run with \`${done} --error -\` and list the question.`;

// The same, to a subagent: only the main session can open the gate, so the subagent sends its
// question there.
export const noAnswerSubagentMessage =
  "No one will answer in this run. If a sensible default exists, use it and record it as an " +
  "assumption. If you truly cannot decide, send the question to the main session and wait for " +
  "its answer. If it's a blocker, stop and end with a `YOK-ERROR` line followed by the question " +
  "and why it blocks you.";

// The same, when no agent node is open for done to fail.
export const noAnswerBetweenNodesMessage = (next: string): string =>
  "No one will answer in this run. Use a sensible default, record it as an assumption, and go " +
  `on with \`${next}\`.`;

type HookEvent = Readonly<{ type: string; payload: JsonValue }>;

// Stores an event from the agent's hooks, if `allowed` passes on the state under the run's lock.
// Never throws: a hook only observes, so a failed record is logged and returns undefined rather
// than breaking the agent's session.
export const recordRunEvent = async (
  run: RunRef,
  event: HookEvent,
  deps: HookDeps,
  allowed: (state: State | null) => boolean = () => true,
): Promise<Event | undefined> => {
  try {
    const stored = await appendRunEventIf(
      deps.storage,
      run,
      { ...event, source: "hooks" },
      allowed,
    );
    if (stored.ok) return stored.value.event;
    if (stored.error === "condition-failed") return undefined;
    deps.log.warn({ error: stored.error }, `${event.type} not recorded`);
  } catch (error) {
    deps.log.warn({ err: error }, `${event.type} not recorded`);
  }
  return undefined;
};

// Stores an event from the agent's hooks in the run the session belongs to. Undefined when the
// session is no run's, or when the event could not be stored, which is logged.
export const recordSessionEvent = async (
  session: Readonly<{ agent: AgentType; sessionId: string }>,
  event: HookEvent,
  deps: HookDeps,
): Promise<Readonly<{ run: RunRef; event: Event }> | undefined> => {
  const run = await findSessionRun(session, deps);
  if (run === undefined) return undefined;
  const stored = await recordRunEvent(run, event, deps);
  return stored === undefined ? undefined : { run, event: stored };
};

export const parseStdin = <T>(stdin: string, schema: z.ZodType<T>): Result<T> => {
  const json = parseJson(stdin);
  if (!json.ok) return { ok: false, error: `hook input: ${json.error}` };
  const parsed = schema.safeParse(json.value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error) };
};

// The agent ends the turn on empty output, and keeps going with `reason` on a block (Claude and Codex agree).
export const stopReply = (reply: HookReply): string =>
  reply.kind === "allow" ? "" : `${JSON.stringify({ decision: "block", reason: reply.message })}\n`;

type HandlerHook<AgentInput, HandlerInput, Reply> = Readonly<{
  stdin: string;
  deps: HookDeps;
  // the hook's name in log lines
  event: string;
  schema: z.ZodType<AgentInput>;
  toHandlerInput: (parsed: AgentInput) => HandlerInput;
  handler: Readonly<{
    name: string;
    run: (input: HandlerInput, deps: HookDeps) => Promise<Reply>;
  }>;
}>;

// Bad input or a failing handler is only logged: a hook that throws could break the session.
const runHandler = async <AgentInput, HandlerInput, Reply>(
  hook: HandlerHook<AgentInput, HandlerInput, Reply>,
): Promise<Reply | undefined> => {
  const { deps, event, handler } = hook;
  const parsed = parseStdin(hook.stdin, hook.schema);
  if (!parsed.ok) {
    deps.log.warn({ error: parsed.error }, `${event} ignored: hook input not understood`);
    return undefined;
  }
  try {
    return await handler.run(hook.toHandlerInput(parsed.value), deps);
  } catch (error) {
    deps.log.error({ err: error }, `${event}: ${handler.name} failed`);
    return undefined;
  }
};

// For hooks that send the agent no reply, such as StopFailure.
export const runNoReplyHook = async <AgentInput, HandlerInput>(
  hook: HandlerHook<AgentInput, HandlerInput, void>,
): Promise<string> => {
  await runHandler(hook);
  return "";
};

// Prints what the handler adds to the session's context. Claude and Codex read the same shape.
export const runSessionStartHook = async <AgentInput>(
  hook: HandlerHook<AgentInput, SessionStartInput, string | undefined>,
  toReply = (context: string): object => ({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
  }),
): Promise<string> => {
  const context = await runHandler(hook);
  return context === undefined ? "" : `${JSON.stringify(toReply(context))}\n`;
};

// The agent runs its own permission prompt on empty output, so a call is never answered "allow".
export const preToolUseReply = (verdict: ToolVerdict): string =>
  verdict.kind === "allow"
    ? ""
    : `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.message,
        },
      })}\n`;
