/// <reference path="./vendor-sh.d.ts" />
import { homedir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";
import {
  type AgentType,
  type Blocker,
  type Event,
  type HookDeps,
  type PreToolUseHandler,
  readPolicies,
  type State,
  spawn,
  type ToolCall,
  type ToolUse,
  type ToolVerdict,
  yokHome,
} from "@yok/sdk";
import { findRunningLeaf, isStepBlocker, isStillRunning } from "@yok/sdk/internal";
import * as z from "zod";
import BASH_ANTIPATTERNS from "../../vendor/bash-antipatterns.sh" with { type: "text" };
import { orchestrateLine } from "../runs.ts";
import {
  allowQuestionOffer,
  canOpenQuestionGate,
  findSessionRun,
  findSessionState,
  isTriggerRun,
  noAnswerBetweenNodesMessage,
  noAnswerMessage,
  noAnswerSubagentMessage,
  recordRunEvent,
  recordSessionEvent,
} from "./common.ts";
import {
  expandPath,
  type PathBase,
  shellRemovedTargets,
  shellWriteTargets,
} from "./write-targets.ts";

const ALLOW: ToolVerdict = { kind: "allow" };
// SQLite's write-ahead log and shared-memory files are the database as much as yok.db is.
const DATABASE_FILES = [
  "yok.db",
  "yok.db-wal",
  "yok.db-shm",
  "sessions.db",
  "sessions.db-wal",
  "sessions.db-shm",
];
const BASH_ANTIPATTERNS_TIMEOUT_MS = 10_000;

const GLOB = /[*?[]/;

const matchesPath = (target: string, path: string): boolean =>
  GLOB.test(target) ? matchesGlob(path, target) : target === path;

// The absolute path when PATH is one of the database's files, or a wildcard matching one.
export const databaseFileOf = (path: string, base: PathBase): string | undefined => {
  const abs = expandPath(path, base);
  if (abs === undefined) return undefined;
  const files = DATABASE_FILES.map((file) => join(base.yokHome, file));
  return files.some((file) => matchesPath(abs, file)) ? abs : undefined;
};

// The yok home and every folder above it: deleting or moving one takes the database with it.
const foldersHolding = (yokHome: string): readonly string[] =>
  dirname(yokHome) === yokHome ? [yokHome] : [yokHome, ...foldersHolding(dirname(yokHome))];

const databaseRefusal = (path: string, what: string): string =>
  `${path} ${what} yok's database, so this call was refused. Change a run only through ` +
  "`yok orchestrate` (`next`, `exec`, `done`, `emit`, `link-session`). Reading it is fine.";

type Refusal = Readonly<{ path: string; message: string }>;

const writeTargets = (call: ToolCall, base: PathBase): readonly string[] => {
  if (call.kind === "file-write") return [call.path];
  return call.kind === "shell" ? shellWriteTargets(call.command, base) : [];
};

const fileRefusal = (call: ToolCall, base: PathBase): Refusal | undefined => {
  const path = writeTargets(call, base)
    .map((target) => databaseFileOf(target, base))
    .find((found) => found !== undefined);
  if (path === undefined) return undefined;
  return { path, message: databaseRefusal(path, GLOB.test(path) ? "matches" : "is") };
};

const folderRefusal = (call: ToolCall, base: PathBase): Refusal | undefined => {
  if (call.kind !== "shell") return undefined;
  const folders = foldersHolding(resolve(base.yokHome));
  const path = shellRemovedTargets(call.command, base, DATABASE_FILES).find((target) =>
    folders.some((folder) => matchesPath(target, folder)),
  );
  if (path === undefined) return undefined;
  const what = GLOB.test(path) ? "matches the folder that holds" : "holds";
  return { path, message: databaseRefusal(path, what) };
};

// Refuses a call that writes, moves or deletes yok's database.
export const recordGuard: PreToolUseHandler = {
  name: "record-guard",
  run: async (use) => {
    const base = { cwd: use.cwd, home: homedir(), yokHome: yokHome() };
    const refusal = fileRefusal(use.call, base) ?? folderRefusal(use.call, base);
    return refusal === undefined ? ALLOW : { kind: "deny", ...refusal };
  },
};

// The main agent's Bash call or file edit on a blocked run shows it working again, so it closes
// every blocker but the step blockers, such as an approval, which stays open while the agent works
// on the person's comments. A sub-agent shares the session id but may run while the main agent
// waits on the person. Always allows: a failed record must not refuse the call.
export const recordResumed: PreToolUseHandler = {
  name: "record-resumed",
  run: async (use, deps) => {
    if (use.subagent) return ALLOW;
    try {
      const found = await findSessionState(use, deps);
      if (found === undefined) return ALLOW;
      const { run, state } = found;
      const reasons = state.blockers.flatMap((b) => (isStepBlocker(b.reason) ? [] : [b.reason]));
      for (const reason of reasons) {
        const payload = { agent: use.agent, sessionId: use.sessionId, reason, tool: use.toolName };
        // Another call may have closed the blocker since the read above.
        await recordRunEvent(
          run,
          { type: "agent.resumed", payload },
          deps,
          (latest) => latest?.blockers.some((b) => b.reason === reason) === true,
        );
      }
    } catch (error) {
      deps.log.warn({ err: error }, "agent.resumed not recorded");
    }
    return ALLOW;
  },
};

// The vendored script reads a Claude-shaped Bash payload and refuses with exit 2, so any agent's
// shell command is handed to it in that shape. Any other failure allows the call, with a warning.
export const bashAntipatterns: PreToolUseHandler = {
  name: "bash-antipatterns",
  run: async ({ cwd, call }, { log }) => {
    if (call.kind !== "shell") return ALLOW;
    const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: call.command } });
    const result = await spawn("bash", ["-c", BASH_ANTIPATTERNS], {
      cwd,
      input,
      timeoutMs: BASH_ANTIPATTERNS_TIMEOUT_MS,
    });
    if (result.code === 2 && result.stopped === null) {
      return { kind: "deny", message: result.stderr.trim() || "Refused by bash-antipatterns.sh" };
    }
    if (result.code !== 0 || result.stopped !== null) {
      const { code, stopped, stderr } = result;
      log.warn(
        { code, stopped, stderr: stderr.slice(0, 500) },
        "bash-antipatterns.sh failed; allowed",
      );
    }
    return ALLOW;
  },
};

// A question reaches the person when interaction is on, or when allow-question opened the gate for
// the running agent step. A subagent has no step of its own, so its question never uses the gate.
// Neither hook closes the gate: they run at the same time, so the answer or the step's end does.
export const isQuestionAllowed = (
  state: State,
  use: Readonly<{ agent: AgentType; subagent: boolean }>,
): boolean => {
  if (readPolicies(state.policies).interaction) return true;
  if (use.subagent || !canOpenQuestionGate(use.agent)) return false;
  if (state.questionAllowed === undefined) return false;
  const leaf = findRunningLeaf(state.nodeRuns);
  return leaf?.run.nodeType === "agent" && leaf.run.nodeRunId === state.questionAllowed.nodeRunId;
};

// Whether the person dismissed this question, which the agent never reports. Claude kills the hook
// that waits on it, and one with no hook yet was asked in the same message as the next. Another
// agent has no such hook, so its newest question is the one that counts.
const isDismissed = (
  { details }: Extract<Blocker, { reason: "question" }>,
  agent: AgentType,
): boolean => {
  if (details.submitted !== undefined) return false;
  const { waiting } = details;
  if (waiting === undefined) return agent !== "claude";
  return !isStillRunning(waiting.pid, Date.parse(waiting.since));
};

const listDismissedCalls = (state: State, agent: AgentType): readonly (string | undefined)[] =>
  state.blockers.flatMap((b) =>
    b.reason === "question" && isDismissed(b, agent) ? [b.details.toolUseId] : [],
  );

// Records the questions an agent puts to the person, so the notifier can post them. A dismissed one
// from before is over, or it would come back once this one is answered; one still waiting stays open.
export const questionNotice: PreToolUseHandler = {
  name: "question-notice",
  run: async ({ agent, sessionId, toolName, toolUseId, call, subagent }, deps) => {
    // a question whose input could not be read has nothing to post
    if (call.kind !== "question" || call.questions.length === 0) return ALLOW;
    // question-guard refuses it, so it is never asked and must not mark the run as waiting
    const found = await findSessionState({ agent, sessionId }, deps);
    if (found !== undefined && !isQuestionAllowed(found.state, { agent, subagent })) return ALLOW;
    if (found !== undefined) {
      for (const dismissed of listDismissedCalls(found.state, agent)) {
        const resumed = {
          agent,
          sessionId,
          reason: "question",
          tool: toolName,
          ...(dismissed === undefined ? {} : { toolUseId: dismissed }),
        };
        await recordRunEvent(
          found.run,
          { type: "agent.resumed", payload: resumed },
          deps,
          (latest) => latest !== null && listDismissedCalls(latest, agent).includes(dismissed),
        );
      }
    }
    const payload = {
      agent,
      sessionId,
      ...(toolUseId === undefined ? {} : { toolUseId }),
      questions: call.questions.map(({ header, ...question }) =>
        header === undefined ? question : { ...question, header },
      ),
    };
    await recordSessionEvent({ agent, sessionId }, { type: "agent.question.asked", payload }, deps);
    return ALLOW;
  },
};

const LEARN_OFFER_ASKED = "learn-offer-asked";
const OfferEndedEvent = z.object({
  type: z.literal("policy.applied"),
  payload: z.object({ effect: z.enum([LEARN_OFFER_ASKED, "learn-offer-closed"]) }),
});

// The offer hook's latest learning.offered stays open until its question is asked or the next
// stop closes it.
export const isLearnOfferOpen = (events: readonly Event[]): boolean =>
  events.findLast(
    (event) => event.type === "learning.offered" || OfferEndedEvent.safeParse(event).success,
  )?.type === "learning.offered";

// Whether a node run named `pr` has completed at any depth: task.yaml holds it in its publish
// group, quick and regression at the top.
export const isPrCompleted = (nodeRuns: State["nodeRuns"]): boolean =>
  Object.entries(nodeRuns).some(
    ([id, run]) => (id === "pr" && run.status === "completed") || isPrCompleted(run.nodes ?? {}),
  );

// Once the PR exists a person is reviewing, so with interaction off the one question asked while
// the learn offer is open is the offer, and it may be asked.
export const isLearnOfferQuestion = (state: State, events: readonly Event[]): boolean =>
  isPrCompleted(state.nodeRuns) && isLearnOfferOpen(events);

// With interaction off no one will answer, so the question is refused before it is shown and the
// agent is told what to do instead; the learn offer after the PR is the one exception. Outside a
// yok run it allows, as before.
export const questionGuard: PreToolUseHandler = {
  name: "question-guard",
  run: async (use, deps) => {
    if (use.call.kind !== "question") return ALLOW;
    const found = await findSessionState(use, deps);
    if (found === undefined || isQuestionAllowed(found.state, use)) return ALLOW;
    const events = await deps.storage.runs.readEvents(found.run.id);
    if (!use.subagent && isLearnOfferQuestion(found.state, events)) {
      const payload = { policy: "interaction", effect: LEARN_OFFER_ASKED };
      await recordRunEvent(found.run, { type: "policy.applied", payload }, deps);
      return ALLOW;
    }
    // done finishes only an agent node; a loop waiting between its children is not one. The
    // running leaf is the session's, so a subagent's question names none.
    const leaf = use.subagent ? undefined : findRunningLeaf(found.state.nodeRuns);
    const node = leaf?.run.nodeType === "agent" ? leaf : undefined;
    const payload = {
      policy: "interaction",
      effect: "question-refused",
      ...(node === undefined ? {} : { nodeId: node.path.slice(node.path.lastIndexOf(".") + 1) }),
    };
    await recordRunEvent(found.run, { type: "policy.applied", payload }, deps);
    if (use.subagent) return { kind: "deny", message: noAnswerSubagentMessage };
    if (node === undefined) {
      const next = orchestrateLine({ verb: "next", run: found.run });
      return { kind: "deny", message: noAnswerBetweenNodesMessage(next) };
    }
    const done = orchestrateLine({ verb: "done", run: found.run, nodeRunId: node.run.nodeRunId });
    const offer = allowQuestionOffer(found.run, use.agent, await isTriggerRun(found.run, deps));
    return { kind: "deny", message: noAnswerMessage(done, offer) };
  },
};

// The handlers an agent can register, by the name `orchestrate hook pre-tool-use --handler` takes.
export const preToolUseHandlers: Readonly<Record<string, PreToolUseHandler>> = Object.fromEntries(
  [recordGuard, recordResumed, bashAntipatterns, questionNotice, questionGuard].map((handler) => [
    handler.name,
    handler,
  ]),
);

const calledEvent = (use: ToolUse, handler: string, verdict: ToolVerdict) => ({
  type: "hooks.pre-tool-use.called",
  payload: {
    agent: use.agent,
    sessionId: use.sessionId,
    tool: use.toolName,
    handler,
    decision: verdict.kind,
    ...(verdict.kind === "deny" ? { message: verdict.message } : {}),
    ...(verdict.kind === "deny" && verdict.path !== undefined ? { path: verdict.path } : {}),
  },
});

const logCall = async (
  use: ToolUse,
  handler: string,
  verdict: ToolVerdict,
  deps: HookDeps,
): Promise<void> => {
  const run = await findSessionRun(use, deps).catch((error: unknown) => {
    deps.log.warn({ err: error }, "pre-tool-use call not recorded");
    return undefined;
  });
  if (run !== undefined) await recordRunEvent(run, calledEvent(use, handler, verdict), deps);
};

// A handler that fails lets the call through, or it could trap the session.
export const runPreToolUse = async (
  use: ToolUse,
  handler: PreToolUseHandler,
  deps: HookDeps,
): Promise<ToolVerdict> => {
  const verdict = await handler.run(use, deps).catch((error: unknown): ToolVerdict => {
    deps.log.error({ err: error }, `pre-tool-use allowed: ${handler.name} failed`);
    return ALLOW;
  });
  if (verdict.kind === "allow") return verdict;
  await logCall(use, handler.name, verdict, deps);
  return verdict;
};
