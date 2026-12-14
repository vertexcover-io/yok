/// <reference path="./vendor-sh.d.ts" />
import { homedir } from "node:os";
import { dirname, join, matchesGlob, resolve } from "node:path";
import {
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
import { findRunningLeaf } from "@yok/sdk/internal";
import * as z from "zod";
import BASH_ANTIPATTERNS from "../../vendor/bash-antipatterns.sh" with { type: "text" };
import { orchestrateLine } from "../runs.ts";
import {
  findSessionRun,
  findSessionState,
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
  run: async (use, deps) => {
    const base = { cwd: use.cwd, home: homedir(), yokHome: yokHome(deps.env) };
    const refusal = fileRefusal(use.call, base) ?? folderRefusal(use.call, base);
    return refusal === undefined ? ALLOW : { kind: "deny", ...refusal };
  },
};

// The main agent's Bash call or file edit on a blocked run shows it working again, so it closes
// the blocker. A sub-agent shares the session id but may run while the main agent waits on the
// person. Always allows: a failed record must not refuse the call.
export const recordResumed: PreToolUseHandler = {
  name: "record-resumed",
  run: async (use, deps) => {
    if (use.subagent) return ALLOW;
    try {
      const found = await findSessionState(use, deps);
      if (found === undefined) return ALLOW;
      const { run, state } = found;
      if (state.status !== "blocked" || state.blocker === undefined) return ALLOW;
      const { reason } = state.blocker;
      const payload = { agent: use.agent, sessionId: use.sessionId, reason, tool: use.toolName };
      // Another call may have closed the blocker since the read above.
      await recordRunEvent(
        run,
        { type: "agent.resumed", payload },
        deps,
        (latest) => latest?.status === "blocked" && latest.blocker?.reason === reason,
      );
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

// Records the questions an agent puts to the person, so the notifier can post them.
export const questionNotice: PreToolUseHandler = {
  name: "question-notice",
  run: async ({ agent, sessionId, toolUseId, call }, deps) => {
    // a question whose input could not be read has nothing to post
    if (call.kind !== "question" || call.questions.length === 0) return ALLOW;
    // question-guard refuses it, so it is never asked and must not mark the run as waiting
    const found = await findSessionState({ agent, sessionId }, deps);
    if (found !== undefined && !readPolicies(found.state.policies).interaction) return ALLOW;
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

// Once the PR exists a person is reviewing, so with interaction off the one question asked while
// the learn offer is open is the offer, and it may be asked.
export const isLearnOfferQuestion = (state: State, events: readonly Event[]): boolean =>
  state.nodeRuns.pr?.status === "completed" && isLearnOfferOpen(events);

// With interaction off no one will answer, so the question is refused before it is shown and the
// agent is told what to do instead; the learn offer after the PR is the one exception. Outside a
// yok run it allows, as before.
export const questionGuard: PreToolUseHandler = {
  name: "question-guard",
  run: async (use, deps) => {
    if (use.call.kind !== "question") return ALLOW;
    const found = await findSessionState(use, deps);
    if (found === undefined || readPolicies(found.state.policies).interaction) return ALLOW;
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
    return { kind: "deny", message: noAnswerMessage(done) };
  },
};

// One shell word with nothing the shell expands: a plain word, a single-quoted string, or a
// double-quoted one with no $, backtick, backslash or !.
const SHELL_WORD = / (?:([A-Za-z0-9_./:=@%+,-]+)|'([^']*)'|"([^"$`\\!]*)")/y;
const QUOTED_HEREDOC = / <<'([A-Za-z_][A-Za-z0-9_]*)'$/;

const shellWords = (line: string): readonly string[] | null => {
  const words: string[] = [];
  SHELL_WORD.lastIndex = 0;
  while (SHELL_WORD.lastIndex < line.length) {
    const match = SHELL_WORD.exec(line);
    if (match === null) return null;
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return words;
};

// The command's words, or null when it is more than one simple command. Its only multi-line form
// is a quoted heredoc, whose body the shell passes on as it is, ending at the one line that
// closes it.
const simpleCommandWords = (command: string): readonly string[] | null => {
  const [head = "", ...body] = command.split("\n");
  const heredoc = QUOTED_HEREDOC.exec(head);
  if (heredoc === null) return body.length === 0 ? shellWords(` ${head}`) : null;
  const tag = heredoc[1];
  if (body.at(-1) !== tag || body.slice(0, -1).includes(tag ?? "")) return null;
  return shellWords(` ${head.slice(0, heredoc.index)}`);
};

const QUESTION_AGENT_COMMANDS: readonly (readonly string[])[] = [
  ["yok", "orchestrate", "history", "show"],
  ["yok", "orchestrate", "history", "search"],
  ["yok", "orchestrate", "history", "read"],
  ["yok", "orchestrate", "comments", "reply"],
];

const READ_ONLY_STATUSES: readonly string[] = ["answered", "declined"];

// A reply claims only an answer or a refusal: the agent changes nothing, so never `changed`.
const hasReadOnlyStatus = (words: readonly string[]): boolean => {
  if (words[3] !== "reply") return true;
  const statusFlags = words.filter((word) => word.startsWith("--status"));
  const status = words[words.indexOf("--status") + 1] ?? "";
  return (
    statusFlags.length === 1 && statusFlags[0] === "--status" && READ_ONLY_STATUSES.includes(status)
  );
};

// One of its commands, naming its own run once with --run-id and no other run flag.
const isQuestionAgentCommand = (command: string, runId: string): boolean => {
  const words = simpleCommandWords(command);
  if (words === null || runId === "") return false;
  const known = QUESTION_AGENT_COMMANDS.some((prefix) => prefix.every((w, i) => words[i] === w));
  const runFlags = words.filter((word) => word.startsWith("--run"));
  const named = words[words.indexOf("--run-id") + 1];
  const ownRun = runFlags.length === 1 && runFlags[0] === "--run-id" && named === runId;
  return known && ownRun && hasReadOnlyStatus(words);
};

const QUESTION_AGENT_REFUSAL =
  "Refused: from here you may run only `yok orchestrate history show|search|read ... --run-id RUN` and `yok orchestrate comments reply --run-id RUN --id ID --status answered|declined --text -` with the answer in a quoted heredoc (<<'ANSWER'), one command per call, with no pipes, redirections or $. Use the Read, Grep and Glob tools to read files.";

// Bash for the agent that answers questions after a run: only its history and reply commands, so
// no shell command can change a file or read past the Read tool's deny rules. Its run is the one
// the hook command names with --run-id; the agent's own YOK_RUN_ID is blank.
export const questionAgentGuard: PreToolUseHandler = {
  name: "question-agent-guard",
  run: async ({ call }, { env }) =>
    call.kind === "shell" && isQuestionAgentCommand(call.command, env.YOK_RUN_ID ?? "")
      ? ALLOW
      : { kind: "deny", message: QUESTION_AGENT_REFUSAL },
};

// The handlers an agent can register, by the name `orchestrate hook pre-tool-use --handler` takes.
export const preToolUseHandlers: Readonly<Record<string, PreToolUseHandler>> = Object.fromEntries(
  [
    recordGuard,
    recordResumed,
    bashAntipatterns,
    questionNotice,
    questionGuard,
    questionAgentGuard,
  ].map((handler) => [handler.name, handler]),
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
