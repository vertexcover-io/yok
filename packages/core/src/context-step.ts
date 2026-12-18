import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import {
  type AgentType,
  type ContextOutput,
  ContextStartedEvent,
  type Event,
  type IAgentProvider,
  type ILogger,
  type IStorage,
  type ITerminal,
  type JsonValue,
  type LaunchOptions,
  type NodeRun,
  type RunRef,
  runDirOf,
  SessionReplacedEvent,
  SessionStartCalledEvent,
  type State,
  sessionEnv,
  type TierModel,
  tierLaunch,
} from "@yok/sdk";
import {
  appendRunEvent,
  foldModelSwitch,
  type IRunRepository,
  isProcessAlive,
  pickTierModel,
  runLockPath,
  selfArgv,
  writeShim,
} from "@yok/sdk/internal";
import {
  CLAUDE_CLEAR_INPUT_KEY,
  CLAUDE_ESCAPE_PAUSE_MS,
  CLAUDE_MAX_ESCAPES,
  CLAUDE_NOTHING_TO_COMPACT,
  readClaudeBox,
  readClaudeScreen,
} from "./agents/claude.ts";
import { typeLine, unwrap } from "./agents/common.ts";
import { readPiScreen } from "./agents/pi.ts";
import { completeContextStep, findContextPlanNode, loadSessionEnv } from "./runs.ts";
import { spawnOrchestrateHelper } from "./stage.ts";

const IDLE_TIMEOUT_MS = 30_000;
const IDLE_POLL_MS = 100;
const DONE_POLL_MS = 250;
// how long a new session may take to start, and a compact to finish, before the step fails
const DONE_TIMEOUT_MS = { new: 60_000, compact: 180_000 } as const;
// How long a typed resume line may take to show as the run's `orchestrate resume`, counted over
// continuous time Claude is free, and how long at most in all; and how many times it is typed.
const RESUME_TIMEOUT_MS = 30_000;
const RESUME_CAP_MS = 180_000;
const RESUME_ATTEMPTS = 2;
const SCREEN_TAIL_LINES = 15;
// A long chat can take longer to compact: while Claude shows the compact as busy it may run up
// to the cap, and it fails once Claude has not looked busy for the grace.
const COMPACT_MAX_MS = 600_000;
const COMPACT_GRACE_MS = 30_000;

export const startModelStep = async (run: RunRef, sessionId: string, seq: number): Promise<void> =>
  spawnOrchestrateHelper({ command: "model", id: String(seq), run, sessionId });

export const startContextStep = async (
  run: RunRef,
  sessionId: string,
  nodeRunId: string,
): Promise<void> => spawnOrchestrateHelper({ command: "context", id: nodeRunId, run, sessionId });

// How a helper launches the agent: the parts that are the same for every session of the run.
export type HelperLaunch = Omit<
  LaunchOptions,
  "prompt" | "env" | "model" | "effort" | "resume" | "name"
>;

export type RelaunchOptions = Readonly<{
  run: RunRef;
  storage: IStorage;
  provider: IAgentProvider;
  terminal: ITerminal;
  sessionId: string;
  // the first message, passed as the agent's positional argument
  prompt: string;
  // the model to restart on; the run's current model when undefined
  model?: TierModel;
  launch: HelperLaunch;
  home: string;
}>;

// The run's env, its current model unless another is given, the prompt and the run's name on top
// of how the agent was launched. Throws when the run's env cannot be loaded.
const buildLaunch = async ({
  run,
  storage,
  provider,
  prompt,
  model,
  launch,
  home,
}: Omit<RelaunchOptions, "terminal" | "sessionId">): Promise<LaunchOptions> => {
  const [env, state, events] = await Promise.all([
    loadSessionEnv(storage, run, provider.type),
    storage.runs.readState(run.id),
    storage.runs.readEvents(run.id),
  ]);
  // a switched model outlives the session it was switched in
  const tier = model ?? foldModelSwitch(events, state?.tiers ?? null).current;
  return {
    ...launch,
    ...tierLaunch(tier),
    env: await sessionEnv(storage, unwrap(env), run.id, home, writeShim(selfArgv(), home)),
    prompt,
    name: run.name,
  };
};

// Restarts the agent in its pane on the same session (claude --resume). Throws when it cannot.
export const relaunchSession = async (options: RelaunchOptions): Promise<void> => {
  const { provider, terminal, sessionId } = options;
  const launch = await buildLaunch(options);
  unwrap(await provider.relaunch(terminal, sessionId, { ...launch, resume: true }));
};

export type ContextStepOptions = Readonly<{
  run: RunRef;
  nodeRunId: string;
  // the session whose turn just ended, which a new session replaces
  oldSessionId: string;
  // undefined when the helper was not started inside a tmux pane
  terminal: ITerminal | undefined;
  storage: IStorage;
  provider: IAgentProvider;
  launch: HelperLaunch;
  home: string;
  log: ILogger;
}>;

// Polls until the probe finds something; throws when time runs out.
const pollUntil = async <T>(
  {
    everyMs,
    timeoutMs,
    timeoutError,
  }: Readonly<{ everyMs: number; timeoutMs: number; timeoutError: string }>,
  probe: () => Promise<T | undefined>,
): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() >= deadline) throw new Error(timeoutError);
    await Bun.sleep(everyMs);
  }
};

const isClaudeHeld = (screen: string): boolean => {
  const { kind } = readClaudeScreen(screen);
  return kind === "busy" || kind === "menu";
};

// The helper starts from the stop hook while the agent is still settling its turn. pi runs a typed
// /compact at once, ending a turn still going, so pi is waited on like Claude.
const isHeld = (screen: string, agent: AgentType): boolean =>
  agent === "pi" ? readPiScreen(screen).busy : isClaudeHeld(screen);

const waitForIdle = (terminal: ITerminal, agent: AgentType): Promise<true> =>
  pollUntil(
    {
      everyMs: IDLE_POLL_MS,
      timeoutMs: IDLE_TIMEOUT_MS,
      timeoutError: agent === "pi" ? "pi did not go idle" : "Claude did not go idle",
    },
    async () => (isHeld(unwrap(await terminal.capture()), agent) ? undefined : true),
  );

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// What a step threw, or undefined once it finished.
const failureOf = (step: Promise<void>): Promise<unknown> =>
  step.then(
    () => undefined,
    (error: unknown) => error ?? new Error("step failed"),
  );

// The resume line each agent runs as its next prompt; pi invokes skills with /skill:, Claude with
// the /yok: plugin prefix.
const resumePrompt = (run: RunRef, agent: AgentType): string =>
  agent === "pi"
    ? `/skill:orchestrate --resume ${run.name}`
    : `/yok:orchestrate --resume ${run.name}`;

// The session a line goes to, and the step it is typed for.
type LineTarget = Readonly<{
  run: RunRef;
  storage: IStorage;
  sessionId: string;
  step: string;
  terminal: ITerminal;
  log: ILogger;
  agent: AgentType;
}>;

// C-u empties only the cursor's line, and Backspace at a line's start joins it to the one above, so
// a draft of n lines takes n C-u and n-1 Backspaces. That assumes the cursor ends the draft, so a
// draft still holding a line break afterwards gets no line: the leftover would be sent with it.
const clearAndType = async (
  terminal: ITerminal,
  line: string,
  draft: string,
  log: ILogger,
): Promise<boolean> => {
  const breaks = draft.split("\n").length - 1;
  const keys = Array.from({ length: breaks }, () => [CLAUDE_CLEAR_INPUT_KEY, "BSpace"]).flat();
  unwrap(await terminal.sendKeys([...keys, CLAUDE_CLEAR_INPUT_KEY]));
  if (breaks > 0) {
    const after = readClaudeBox(unwrap(await terminal.capture()));
    if (after.kind !== "ready" || after.text.includes("\n")) {
      log.warn({ line, kind: after.kind }, "line not typed: a draft in Claude's box did not clear");
      return false;
    }
  }
  unwrap(await typeLine(terminal, line));
  return true;
};

// Types as soon as the box shows, even mid-turn, since Claude queues the line. Escape goes only to
// a popup: at the box it opens Rewind, and while Claude is held it could cancel a compaction or
// reject a permission. false: nothing was typed.
const typeAtInputBox = async (
  terminal: ITerminal,
  line: string,
  log: ILogger,
  agent: AgentType,
): Promise<boolean> => {
  // pi queues a submitted line while it works, so only a draft or a dialog in its box stops it.
  if (agent === "pi") {
    if (!readPiScreen(unwrap(await terminal.capture())).emptyInput) {
      log.warn({ line }, "line not typed: pi's input box holds a draft or a dialog");
      return false;
    }
    unwrap(await typeLine(terminal, line));
    return true;
  }
  const heldUntil = Date.now() + IDLE_TIMEOUT_MS;
  let escapesLeft = CLAUDE_MAX_ESCAPES;
  for (;;) {
    const screen = unwrap(await terminal.capture());
    const box = readClaudeBox(screen);
    if (box.kind === "ready") return clearAndType(terminal, line, box.text, log);
    const { kind } = readClaudeScreen(screen);
    if ((kind === "busy" || kind === "menu") && Date.now() < heldUntil) {
      await Bun.sleep(IDLE_POLL_MS);
      continue;
    }
    if (kind === "popup" && escapesLeft > 0) {
      escapesLeft -= 1;
      unwrap(await terminal.sendKeys(["Escape"]));
      await Bun.sleep(CLAUDE_ESCAPE_PAUSE_MS);
      continue;
    }
    const tail = screen.split("\n").slice(-SCREEN_TAIL_LINES).join("\n");
    log.warn({ line, kind, screen: tail }, "line not typed: Claude's input box did not show");
    return false;
  }
};

const isResumed = async (runs: IRunRepository, runId: string, afterSeq: number): Promise<boolean> =>
  (await runs.readEvents(runId)).some(
    (event) => event.seq > afterSeq && event.type === "orchestrate.resume",
  );

// lost: Claude sat free for RESUME_TIMEOUT_MS without running `orchestrate resume`, so the line
// can be typed again. still-busy: the cap passed with Claude at work or waiting on a person, where
// it may yet take the line, so typing it again could run it twice.
type ResumeWait = "resumed" | "lost" | "still-busy";

// Only unbroken free time counts: Claude holds a line typed during its turn, and may not draw its
// spinner until a moment after Enter.
const waitForResumed = async (
  terminal: ITerminal,
  runs: IRunRepository,
  runId: string,
  afterSeq: number,
  agent: AgentType,
): Promise<ResumeWait> => {
  const cap = Date.now() + RESUME_CAP_MS;
  // pi's pane has no screen yok reads; the --resume skill's own `orchestrate resume` event is the
  // only proof. pi queues a typed line rather than dropping it, so a slow resume is still-busy:
  // typing the line again would resume the run twice.
  if (agent === "pi") {
    for (;;) {
      if (await isResumed(runs, runId, afterSeq)) return "resumed";
      if (Date.now() >= cap) return "still-busy";
      await Bun.sleep(DONE_POLL_MS);
    }
  }
  let freeSince: number | undefined;
  for (;;) {
    if (await isResumed(runs, runId, afterSeq)) return "resumed";
    const now = Date.now();
    const busy = isClaudeHeld(unwrap(await terminal.capture()));
    freeSince = busy ? undefined : (freeSince ?? now);
    if (freeSince !== undefined && now >= freeSince + RESUME_TIMEOUT_MS) return "lost";
    if (now >= cap) return busy ? "still-busy" : "lost";
    await Bun.sleep(DONE_POLL_MS);
  }
};

// The Stop hook starts a helper on every stop while its step is pending; only the first one to
// create the step's lock file goes ahead. The file holds the helper's pid, so yok resume can
// tell a lock whose helper died from one still in use.
const claimLock = async (run: RunRef, name: string): Promise<boolean> => {
  const lock = runLockPath(runDirOf(run.cwd, run.name), name);
  const file = await mkdir(dirname(lock), { recursive: true })
    .then(() => open(lock, "wx"))
    .catch(() => null);
  if (file === null) return false;
  // The lock is claimed once the file exists; a pid that fails to write only leaves yok resume
  // treating the lock as dead.
  await file.writeFile(String(process.pid)).catch(() => {});
  await file.close().catch(() => {});
  return true;
};

const SWITCH_LOCK = /^(model|context)-.+\.lock$/;

// A lock written before the last boot is dead even when its pid is alive: the reboot can have
// handed that pid to another process.
const hasLiveOwner = async (path: string): Promise<boolean> => {
  const [text, info] = await Promise.all([
    readFile(path, "utf8").catch(() => ""),
    stat(path).catch(() => null),
  ]);
  const pid = Number(text.trim());
  const bootedAt = Date.now() - uptime() * 1000;
  if (info === null || info.mtimeMs < bootedAt) return false;
  return Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
};

// A helper keeps its lock after its step ends, so only the lock of a step still open can belong
// to a helper at work: the unanswered model request's, and the running context node's.
const openSwitchLocks = (state: State, events: readonly Event[]): ReadonlySet<string> => {
  const { pending } = foldModelSwitch(events, state.tiers);
  const context = findOpenContextRun(state.nodeRuns);
  return new Set([
    ...(pending === null ? [] : [`model-${pending.seq}.lock`]),
    ...(context === undefined ? [] : [`context-${context.nodeRunId}.lock`]),
  ]);
};

// For yok resume, once the run's session is gone: a model or context lock whose helper died
// would keep the retried step from ever running. Locks of an open step whose helper is alive are
// returned as held.
export const clearDeadSwitchLocks = async (
  runDir: string,
  state: State,
  events: readonly Event[],
): Promise<Readonly<{ removed: readonly string[]; held: readonly string[] }>> => {
  const dir = join(runDir, "locks");
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const locks = entries.filter((entry) => entry.isFile() && SWITCH_LOCK.test(entry.name));
  const open = openSwitchLocks(state, events);
  const owned = await Promise.all(
    locks.map((entry) => open.has(entry.name) && hasLiveOwner(join(dir, entry.name))),
  );
  const names = locks.map((entry) => entry.name);
  const removed = names.filter((_, index) => !owned[index]);
  await Promise.all(removed.map((name) => rm(join(dir, name), { force: true })));
  return { removed, held: names.filter((_, index) => owned[index]) };
};

const replaceSession = (
  { run, storage, provider }: ContextStepOptions,
  previousSessionId: string,
  sessionId: string,
): Promise<unknown> =>
  appendRunEvent(storage, run, {
    type: "workflow.session.replaced",
    source: "orchestrate",
    payload: { agent: provider.type, previousSessionId, sessionId },
  });

const recordStarted = (
  { run, storage, nodeRunId }: ContextStepOptions,
  action: "new" | "compact",
  sessionId: string,
): Promise<unknown> =>
  appendRunEvent(storage, run, {
    type: "workflow.context.started",
    source: "orchestrate",
    payload: { nodeRunId, action, sessionId },
  });

// The SessionStart hook records success (completeContextOnSessionStart); the helper only watches
// for failure: no SessionStart in time, or a compact Claude refuses.
const watchNewSession = ({ run, storage, nodeRunId }: ContextStepOptions): Promise<true> =>
  pollUntil(
    {
      everyMs: DONE_POLL_MS,
      timeoutMs: DONE_TIMEOUT_MS.new,
      timeoutError: `no SessionStart for the new within ${DONE_TIMEOUT_MS.new / 1000} seconds`,
    },
    async () => ((await findContextPlanNode(storage, run, nodeRunId)).ok ? undefined : true),
  );

const watchCompact = async (
  { run, storage, nodeRunId, provider }: ContextStepOptions,
  terminal: ITerminal,
): Promise<void> => {
  // pi compacts in place and completes the node through session_compact (which the extension
  // reports as a session-start with source "compact"); its screen has no spinner to watch, so only
  // the node's own completion (or the cap) ends the wait. A compact that never completes is not an
  // emergency: recover records it as not applied and the run goes on in a fuller session.
  if (provider.type === "pi") {
    const deadline = Date.now() + COMPACT_MAX_MS;
    for (;;) {
      if (!(await findContextPlanNode(storage, run, nodeRunId)).ok) return;
      if (Date.now() >= deadline) {
        throw new Error(`no compact completion within ${COMPACT_MAX_MS / 1000} seconds`);
      }
      await Bun.sleep(DONE_POLL_MS);
    }
  }
  const startedAt = Date.now();
  let busyAt = startedAt;
  for (;;) {
    if (!(await findContextPlanNode(storage, run, nodeRunId)).ok) return;
    // Only watching: one failed read must not end a compaction that is under way.
    const captured = await terminal.capture();
    const screen = captured.ok ? captured.value : "";
    if (screen.includes(CLAUDE_NOTHING_TO_COMPACT)) throw new Error(CLAUDE_NOTHING_TO_COMPACT);
    const now = Date.now();
    if (readClaudeScreen(screen).kind === "busy") busyAt = now;
    const waited = now - startedAt;
    if (waited >= COMPACT_MAX_MS) {
      throw new Error(`no SessionStart for the compact within ${COMPACT_MAX_MS / 1000} seconds`);
    }
    if (now >= Math.max(startedAt + DONE_TIMEOUT_MS.compact, busyAt + COMPACT_GRACE_MS)) {
      const seconds = Math.round(waited / 1000);
      throw new Error(
        `no SessionStart for the compact within ${seconds} seconds, and Claude no longer looks busy`,
      );
    }
    await Bun.sleep(DONE_POLL_MS);
  }
};

// The new session is linked and swapped in before the relaunch, so the run's hooks recognize it
// from its first moment. A relaunch that fails leaves the old session in the pane, so the swap is
// undone and the step fails, which resumes the old session.
const startNewSession = async (options: ContextStepOptions, terminal: ITerminal): Promise<void> => {
  const { run, storage, provider, oldSessionId, log } = options;
  const launch = await buildLaunch({ ...options, prompt: resumePrompt(run, provider.type) });
  await waitForIdle(terminal, provider.type);
  const sessionId = randomUUID();
  await storage.runs.linkSession(run.id, { agent: provider.type, sessionId });
  await replaceSession(options, oldSessionId, sessionId);
  await recordStarted(options, "new", sessionId);
  const relaunch = await failureOf(
    provider.relaunch(terminal, sessionId, launch).then((relaunched) => unwrap(relaunched)),
  );
  if (relaunch !== undefined) {
    await replaceSession(options, sessionId, oldSessionId);
    throw relaunch;
  }
  log.info({ sessionId }, "Claude relaunched on a new session");
  await watchNewSession(options);
  log.info({ sessionId }, "node completed by the new session's SessionStart");
};

const UNREAD = "Claude's input box not read before the relaunch";

// A relaunch ends the Claude in the pane, and with it whatever sits in its input box. Only the
// draft's size is logged, never its text.
export const logDraft = async (terminal: ITerminal, log: ILogger): Promise<void> => {
  const captured = await terminal.capture();
  if (!captured.ok) return log.warn({ error: captured.error }, UNREAD);
  const box = readClaudeBox(captured.value);
  if (box.kind !== "ready") return log.warn({ kind: box.kind }, UNREAD);
  if (box.text !== "") {
    const lines = box.text.split("\n").length;
    log.warn(
      { chars: box.text.length, lines },
      "draft in Claude's input box dropped by the relaunch",
    );
  }
};

// The same session is relaunched with /compact as its first message, so no popup or draft can
// swallow it; its id stays, so nothing is linked or swapped.
const compact = async (
  options: ContextStepOptions,
  target: LineTarget,
  prompt: string | undefined,
): Promise<void> => {
  const { provider, log } = options;
  await recordStarted(options, "compact", target.sessionId);
  await waitForIdle(target.terminal, provider.type);
  await logDraft(target.terminal, log);
  const command = prompt === undefined ? "/compact" : `/compact ${prompt}`;
  if (provider.type === "pi") {
    // pi compacts in place, so the command is typed once into the running session: a retype could
    // start a second compaction.
    if (!(await typeAtInputBox(target.terminal, command, log, target.agent))) {
      throw new Error("Could not reach pi's input");
    }
    log.info({ command }, "compact typed");
  } else {
    await relaunchSession({
      ...options,
      terminal: target.terminal,
      sessionId: target.sessionId,
      prompt: command,
    });
    log.info({ command }, "Claude relaunched with the compact");
  }
  await watchCompact(options, target.terminal);
  log.info({}, "node completed by the compact");
  // Typed here, not in the completion hook: Claude holds a typed prompt until its SessionStart
  // hooks end, so the hook could never see the prompt arrive.
  await resumeRun(target);
};

export const findOpenContextRun = (
  nodeRuns: Readonly<Record<string, NodeRun>>,
): NodeRun | undefined => {
  for (const nodeRun of Object.values(nodeRuns)) {
    if (nodeRun.status !== "running") continue;
    if (nodeRun.nodeType === "context") return nodeRun;
    const inside = nodeRun.nodes === undefined ? undefined : findOpenContextRun(nodeRun.nodes);
    if (inside !== undefined) return inside;
  }
  return undefined;
};

// The action the helper began for this node run, from its workflow.context.started event.
const findStartedAction = async (storage: IStorage, run: RunRef, nodeRunId: string) => {
  const events = await storage.runs.readEvents(run.id);
  const started = events
    .filter((event) => event.type === "workflow.context.started")
    .map((event) => ContextStartedEvent.safeParse(event))
    .findLast((parsed) => parsed.success && parsed.data.payload.nodeRunId === nodeRunId);
  return started?.success ? started.data.payload : undefined;
};

// Claude runs SessionStart hooks after a new session starts or a compact ends, before its next
// prompt, so that is when the action is done; it counts only if it matches the action the helper
// began. pi's extension reports compaction the same way, with "compact-failed" for a compact it
// refused (such as "Nothing to compact"), which completes the node as not applied.
export const completeContextOnSessionStart = async (
  storage: IStorage,
  run: RunRef,
  sessionId: string,
  source: string,
): Promise<void> => {
  const state = await storage.runs.readState(run.id);
  const open = state === null ? undefined : findOpenContextRun(state.nodeRuns);
  if (open === undefined) return;
  const started = await findStartedAction(storage, run, open.nodeRunId);
  if (started === undefined || started.sessionId !== sessionId) return;
  const matches =
    (started.action === "new" && source === "startup") ||
    (started.action === "compact" && source === "compact");
  if (matches) {
    await completeContextStep(storage, run, open.nodeRunId, {
      action: started.action,
      applied: true,
      sessionId,
    });
    return;
  }
  if (started.action === "compact" && source === "compact-failed") {
    await completeContextStep(storage, run, open.nodeRunId, {
      action: "compact",
      applied: false,
      reason: "the agent could not compact the session",
    });
  }
};

// Resumes the session in the pane; the --resume skill runs `orchestrate resume` first, which is
// the proof. Only a line never typed on any try pings a person: nobody drives the run. Once typed,
// a notice asking the person to type it could resume twice, so that is only logged.
const resumeRun = async (
  { run, storage, sessionId, step, terminal, log, agent }: LineTarget,
  // set when the session was launched with the line as its prompt: it is then never typed
  launchedAfterSeq?: number,
): Promise<void> => {
  const line = resumePrompt(run, agent);
  let typedOnce = false;
  try {
    const afterSeq = launchedAfterSeq ?? (await storage.runs.readEvents(run.id)).at(-1)?.seq ?? 0;
    const attempts = launchedAfterSeq === undefined ? RESUME_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (launchedAfterSeq === undefined) {
        if (!(await typeAtInputBox(terminal, line, log, agent))) continue;
        typedOnce = true;
      }
      const wait = await waitForResumed(terminal, storage.runs, run.id, afterSeq, agent);
      if (wait === "resumed") return;
      if (wait === "still-busy") {
        return log.warn(
          { line, waitedS: RESUME_CAP_MS / 1000 },
          "resume line not confirmed: the agent is still busy and may yet take it, so it is not typed again",
        );
      }
      log.warn(
        { line, attempt, idleS: RESUME_TIMEOUT_MS / 1000 },
        "resume line lost: Claude sat idle without running orchestrate resume",
      );
    }
    if (typedOnce) {
      return log.error(
        { line, attempts: RESUME_ATTEMPTS },
        "resume line never confirmed: open the session and check whether the run is going on",
      );
    }
  } catch (error) {
    log.error({ err: error, line }, "error while sending resume prompt");
  }
  if (typedOnce) return;
  await appendRunEvent(storage, run, {
    type: "agent.input.unreachable",
    source: "orchestrate",
    payload: { agent, sessionId, step, line },
  });
};

// A context step that did not happen still completes, so the steps after it run.
const completeNotApplied = async (
  { run, storage, nodeRunId, log }: ContextStepOptions,
  action: ContextOutput["action"],
  reason: string,
): Promise<void> => {
  const output = { action, applied: false as const, reason };
  const failed = await failureOf(
    completeContextStep(storage, run, nodeRunId, output).then(
      (completed) => void unwrap(completed),
    ),
  );
  if (failed !== undefined) log.error({ err: failed }, "context node not completed");
};

// The session in the pane carries on. A new session that is there already holds the resume line
// as its first prompt, so it is never typed again: yok only waits for the proof.
const recover = async (
  options: ContextStepOptions,
  target: LineTarget,
  action: ContextOutput["action"],
  failure: unknown,
  pane: PaneSession,
): Promise<void> => {
  options.log.error({ err: failure, action }, "context step not applied");
  await completeNotApplied(options, action, messageOf(failure));
  await resumeRun({ ...target, sessionId: pane.sessionId }, pane.launchedAfterSeq);
};

// Runs after the Stop hook that found a context node open: starts a new session in the agent's
// pane, or compacts the one it has, then lets the run carry on.
export const runContextStep = async (options: ContextStepOptions): Promise<void> => {
  const { run, storage, nodeRunId, terminal, log } = options;
  if (!(await claimLock(run, `context-${nodeRunId}`))) {
    return log.info({ nodeRunId }, "another helper has this node");
  }
  const planNode = await findContextPlanNode(storage, run, nodeRunId);
  if (!planNode.ok) return log.info({ nodeRunId, reason: planNode.error }, "no open context node");
  const { action, prompt, id: step } = planNode.value;
  log.info({ nodeRunId, action }, "context step started");
  if (terminal === undefined) return completeNotApplied(options, action, "not inside tmux");
  const target = {
    run,
    storage,
    sessionId: options.oldSessionId,
    step,
    terminal,
    log,
    agent: options.provider.type,
  };
  const failure = await failureOf(
    action === "new" ? startNewSession(options, terminal) : compact(options, target, prompt),
  );
  if (failure === undefined) return;
  const pane = await sessionInPane(storage, run, options.oldSessionId);
  await recover(options, target, action, failure, pane);
};

// The session in the pane after a step; launchedAfterSeq is set when a new session was launched
// with the resume line as its prompt: events after it show whether that prompt ran.
type PaneSession = Readonly<{ sessionId: string; launchedAfterSeq?: number }>;

// A new session's relaunch swaps it in, and a relaunch that fails swaps OLD back, so the last swap
// involving OLD says which is there. A log that cannot be read leaves the old session assumed.
const sessionInPane = async (
  storage: IStorage,
  run: RunRef,
  oldSessionId: string,
): Promise<PaneSession> => {
  const events = await storage.runs.readEvents(run.id).catch(() => []);
  const swap = events
    .filter((event) => event.type === "workflow.session.replaced")
    .map((event) => ({
      seq: event.seq,
      payload: SessionReplacedEvent.safeParse(event).data?.payload,
    }))
    .findLast(
      ({ payload }) =>
        payload?.previousSessionId === oldSessionId || payload?.sessionId === oldSessionId,
    );
  if (swap?.payload === undefined || swap.payload.sessionId === oldSessionId) {
    return { sessionId: oldSessionId };
  }
  return { sessionId: swap.payload.sessionId, launchedAfterSeq: swap.seq };
};

export type ModelStepOptions = Readonly<{
  run: RunRef;
  // seq of the workflow.model.requested event this helper carries out
  seq: number;
  // the session whose turn just ended; it is resumed on the new model
  sessionId: string;
  terminal: ITerminal | undefined;
  provider: IAgentProvider;
  launch: HelperLaunch;
  storage: IStorage;
  home: string;
  log: ILogger;
}>;

// Restarts the same session in its pane on the target model: flags apply to this session only,
// where /model and /effort would also become the user's default for every new session.
const resumeOnModel = async (
  options: ModelStepOptions,
  terminal: ITerminal,
  target: TierModel,
): Promise<void> => {
  const { run, provider, sessionId, storage } = options;
  await waitForIdle(terminal, provider.type);
  const afterSeq = (await storage.runs.readEvents(run.id)).at(-1)?.seq ?? 0;
  const prompt = resumePrompt(run, provider.type);
  await relaunchSession({ ...options, terminal, prompt, model: target });
  await waitForResume({
    runs: storage.runs,
    runId: run.id,
    sessionId,
    afterSeq,
    agent: provider.type,
    after: `after resuming on ${target.model}`,
  });
};

// A relaunch only proves tmux respawned the pane: the switch happened once the resumed session's
// SessionStart arrives, which an agent that rejects the model never sends. pi reopens the session
// on --session-id and reports reason "startup", not Claude's "resume".
export const waitForResume = ({
  runs,
  runId,
  sessionId,
  afterSeq,
  agent,
  after,
}: Readonly<{
  runs: IRunRepository;
  runId: string;
  sessionId: string;
  // only a SessionStart after this event counts
  afterSeq: number;
  agent: AgentType;
  // ends the timeout error, saying what the session was resumed for
  after: string;
}>): Promise<true> =>
  pollUntil(
    {
      everyMs: DONE_POLL_MS,
      timeoutMs: DONE_TIMEOUT_MS.new,
      timeoutError: `no SessionStart within ${DONE_TIMEOUT_MS.new / 1000} seconds ${after}`,
    },
    async () => {
      const events = await runs.readEvents(runId);
      const resumed = events.some((event) => {
        if (event.seq <= afterSeq || event.type !== "hooks.session-start.called") return false;
        const parsed = SessionStartCalledEvent.safeParse(event);
        const payload = parsed.success ? parsed.data.payload : undefined;
        return (
          payload?.sessionId === sessionId &&
          payload.source === (agent === "pi" ? "startup" : "resume")
        );
      });
      return resumed ? true : undefined;
    },
  );

const recordModelApplied = (storage: IStorage, run: RunRef, payload: JsonValue) =>
  appendRunEvent(storage, run, { type: "workflow.model.applied", source: "orchestrate", payload });

// Runs after the Stop hook that found a model switch requested: switches the session's model,
// records how it went, and resumes the run. A failed switch is recorded, and next fails the stage.
export const runModelStep = async (options: ModelStepOptions): Promise<void> => {
  const { run, storage, seq, terminal, log } = options;
  const lock = `model-${seq}`;
  if (!(await claimLock(run, lock))) return log.info({ seq }, "another helper has this switch");
  const runDir = runDirOf(run.cwd, run.name);
  const [state, events] = await Promise.all([
    storage.runs.readState(run.id),
    storage.runs.readEvents(run.id),
  ]);
  const { pending } = foldModelSwitch(events, state?.tiers ?? null);
  if (pending?.seq !== seq) return log.info({ seq }, "no open model switch");
  const target = pickTierModel(pending);
  const failure: unknown =
    terminal === undefined
      ? new Error("not inside tmux")
      : await failureOf(resumeOnModel(options, terminal, target));
  const request = { requestSeq: seq, node: pending.node, ...target };
  const stored = await recordModelApplied(
    storage,
    run,
    failure === undefined
      ? { ...request, applied: true }
      : { ...request, applied: false, reason: messageOf(failure) },
  );
  // Unstored, the request stays open; without its lock, the next stop's helper tries again.
  if (!stored.ok) {
    log.error({ err: stored.error, seq }, "model switch result not stored");
    await rm(runLockPath(runDir, lock), { force: true });
  }
  if (failure === undefined) {
    return log.info({ target, sessionId: options.sessionId }, "session resumed on the new model");
  }
  log.error({ err: failure, target }, "model switch failed");
  if (terminal !== undefined) {
    const target = {
      run,
      storage,
      sessionId: options.sessionId,
      step: pending.node,
      terminal,
      log,
      agent: options.provider.type,
    };
    await resumeRun(target);
  }
};
