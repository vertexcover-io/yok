import { findOpenContextRun, type WorkflowAgent, WorkflowAgentSchema } from "@yok/core";
import type {
  IAgentProvider,
  ILogger,
  IStorage,
  ITerminalHost,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { emitRunEvent } from "@yok/sdk";
import {
  appendRunEvent,
  type Comment,
  deliveryMessage,
  findTriggerWait,
  isRunLive,
  RunAnswerDeliveredEvent,
  RunAnsweredEvent,
  workflowSessions,
} from "@yok/sdk/internal";
import { deliverQuestions } from "./chat.ts";
import { checkMenu, stopMenuWatches } from "./menu.ts";

export type DeliveryOutcome =
  | Readonly<{ kind: "delivered"; ids: readonly string[] }>
  | Readonly<{ kind: "waiting"; reason: string }>
  | Readonly<{ kind: "nothing" }>
  | Readonly<{ kind: "failed"; reason: string }>;

export type DeliveryDeps = Readonly<{
  storage: IStorage;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  host: ITerminalHost;
  // the yok home the env and shim of a question's headless call name
  home: string;
  log: ILogger;
  // How long a delivery that waits is put off, in ms; RETRY_MS when left out.
  retryMs?: number;
  // How long yok waits between looks at a menu comments wait behind, and at one it pressed Escape
  // at, in ms; WATCH_MS and CLOSE_LOOK_MS (menu.ts) when left out.
  watchMs?: number;
  closeLookMs?: number;
}>;

const RETRY_MS = 2000;

const waiting = (reason: string): DeliveryOutcome => ({ kind: "waiting", reason });

// Team comments are for people; only an agent comment is typed into an agent.
const isWaitingForAgent = (c: Comment): boolean => c.audience === "agent" && c.status === "sent";

// A stored state that does not parse reads as no state, so one bad engine write blanks nothing.
export const readStateOrNull = (storage: IStorage, runId: string): Promise<State | null> =>
  storage.runs.readState(runId).catch(() => null);

// A run has ended when its state says completed, failed or cancelled. A blocked run is still going,
// and a run with no readable state counts as going.
export const hasRunEnded = (state: State | null): boolean =>
  state !== null && !isRunLive(state.status);

// A run that has ended, or waits on its trigger with its session closed, has no agent to type into:
// its questions go to a headless call.
const needsHeadlessCall = async (storage: IStorage, runId: string): Promise<boolean> => {
  const state = await readStateOrNull(storage, runId);
  return hasRunEnded(state) || (state !== null && findTriggerWait(state) !== undefined);
};

export const isAgentAlive = async (run: WorkflowRun, host: ITerminalHost): Promise<boolean> =>
  run.terminal !== null && (await host.find(run.terminal).isAlive());

// A run names itself in its first minute. One still unnamed 5 minutes after it was started has
// stalled, so it no longer counts as going.
const STARTING_MS = 5 * 60 * 1000;

// since: when the run was started, which decides whether an unnamed run has stalled
export const isRunGoing = async (
  run: WorkflowRun,
  since: string,
  deps: Readonly<{ storage: IStorage; host: ITerminalHost; now: () => Date }>,
): Promise<boolean> => {
  if (!(await isAgentAlive(run, deps.host))) return false;
  if (run.name === null) return deps.now().getTime() - new Date(since).getTime() < STARTING_MS;
  const state = await readStateOrNull(deps.storage, run.id);
  return state === null || isRunLive(state.status);
};

// The agent of a run and the way to give it a message; undefined before its first session is linked.
// The run's agent is the one its first session belongs to; the start hook links it.
const openAgentInput = (run: WorkflowRun, terminal: string, deps: DeliveryDeps) => {
  const agent = WorkflowAgentSchema.safeParse(run.sessions[0]?.agent);
  if (!agent.success) return undefined;
  const provider = deps.providerFor(agent.data);
  const pane = deps.host.find(terminal);
  // Claude drops an inbox message there unless a person allows it, and an open menu hides the mode.
  const bypasses = run.permissionMode === "bypassPermissions";
  const inbox = run.sessions.findLast((session) => session.inbox !== undefined)?.inbox;
  const send: (message: string) => ReturnType<IAgentProvider["sendMessage"]> = async (message) => {
    // A chat can be stopped at any time, and what waits in the inbox behind a menu is lost with it.
    if (run.source === "chat") {
      const screen = await provider.readScreen(pane);
      if (!screen.ok) return screen;
      if (screen.value === null || screen.value.draft === null) {
        return { ok: true, value: "not-ready" };
      }
    }
    return provider.sendMessage(pane, message, bypasses ? undefined : inbox);
  };
  return { provider, pane, send };
};

// The answers to a chat's requests for a run that its agent did not take yet.
const readLeftAnswers = async (storage: IStorage, { id, source }: WorkflowRun) => {
  if (source !== "chat") return [];
  const events = await storage.runs.readEvents(id);
  const taken = new Set(
    events.flatMap((event) =>
      event.type === "agent.run.answer.delivered"
        ? (RunAnswerDeliveredEvent.safeParse(event).data?.payload.answers ?? [])
        : [],
    ),
  );
  return events.flatMap((event) => {
    if (event.type !== "agent.run.answered" || taken.has(event.seq)) return [];
    const answer = RunAnsweredEvent.safeParse(event).data?.payload;
    return answer === undefined ? [] : [{ seq: event.seq, message: answer.message }];
  });
};

// Gives a chat's agent the answers it did not take yet. Those of a chat that is not running wait
// until it is opened again.
const deliverAnswers = async (run: WorkflowRun, deps: DeliveryDeps): Promise<DeliveryOutcome> => {
  const left = await readLeftAnswers(deps.storage, run);
  if (left.length === 0 || run.terminal === null || !(await isAgentAlive(run, deps.host))) {
    return { kind: "nothing" };
  }
  const message = left.map((answer) => answer.message).join("\n");
  const given = await openAgentInput(run, run.terminal, deps)?.send(message);
  if (given === undefined) return waiting("agent session is not linked yet");
  if (!given.ok) return waiting(given.error);
  if (given.value === "not-ready") return waiting("agent has a menu open");
  const answers = left.map(({ seq }) => seq);
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? run.id };
  const stored = await appendRunEvent(deps.storage, ref, {
    type: "agent.run.answer.delivered",
    source: "viewer",
    payload: { answers },
  });
  if (!stored.ok) deps.log.error({ runId: run.id, error: stored.error }, "delivery not stored");
  return { kind: "delivered", ids: [] };
};

export const deliverComments = async (
  run: WorkflowRun,
  deps: DeliveryDeps,
): Promise<DeliveryOutcome> => {
  if (run.name === null) return waiting("run has no name yet");
  const sent = (await deps.storage.comments.list(run.id)).filter(isWaitingForAgent);
  if (sent.length === 0) return { kind: "nothing" };

  // Not retried: yok resume schedules a delivery once the session is back, the next comment or
  // reply on the run tries again, and once the run ends or waits the next check of left questions hands it on.
  if (run.terminal === null || !(await isAgentAlive(run, deps.host))) {
    return { kind: "failed", reason: "agent session is not running" };
  }
  const state = await readStateOrNull(deps.storage, run.id);
  if (state !== null && findOpenContextRun(state.nodeRuns) !== undefined) {
    return waiting("agent is clearing its context");
  }

  const input = openAgentInput(run, run.terminal, deps);
  if (input === undefined) return waiting("agent session is not linked yet");
  const { provider, pane } = input;
  const message = deliveryMessage(sent, run.name, { isChat: run.source === "chat" });
  const send = () => input.send(message);
  const ref = { id: run.id, cwd: run.cwd, name: run.name };
  const behindMenu = { run: ref, comments: sent, message, terminal: pane, provider };
  const first = await send();
  const isBlocked = first.ok && first.value === "not-ready";
  const isClear = isBlocked && (await checkMenu({ ...behindMenu, isTyped: true }, deps));
  const given = isClear ? await send() : first;
  if (!given.ok) return waiting(given.error);
  if (given.value === "not-ready") return waiting("agent has a menu open");
  const ids = sent.map((c) => c.id);
  await deps.storage.comments.markDelivered(run.id, sent);
  const logged = await emitRunEvent(
    ref,
    {
      type: "artifact.comment.delivered",
      source: "viewer",
      payload: { ids, sessions: workflowSessions(run.sessions) },
    },
    deps.storage,
  );
  if (!logged.ok)
    deps.log.error({ runId: run.id, error: logged.error }, "delivery event not logged");
  // What was typed is read. What went to the inbox waits there behind an open menu, and the next
  // comment is not held up while the model decides.
  if (given.value === "sent") void checkMenu({ ...behindMenu, isTyped: false }, deps);
  return { kind: "delivered", ids };
};

const outcomes = new Map<string, DeliveryOutcome>();
const retries = new Map<string, Timer>();
const attempts = new Map<string, Promise<void>>();

export const lastDelivery = (runId: string): DeliveryOutcome | undefined => outcomes.get(runId);

const attempt = async (runId: string, deps: DeliveryDeps): Promise<void> => {
  const run = await deps.storage.runs.findRun(runId);
  if (run === undefined) return;
  const answered = await deliverAnswers(run, deps);
  const outcome = (await needsHeadlessCall(deps.storage, runId))
    ? await deliverQuestions(run, deps)
    : await deliverComments(run, deps);
  outcomes.set(runId, outcome);
  if (outcome.kind === "failed")
    deps.log.error({ runId, reason: outcome.reason }, "delivery failed");
  const isWaiting = outcome.kind === "waiting" || answered.kind === "waiting";
  if (!isWaiting || retries.has(runId)) return;
  retries.set(
    runId,
    setTimeout(() => {
      retries.delete(runId);
      void scheduleDelivery(runId, deps);
    }, deps.retryMs ?? RETRY_MS),
  );
};

// Attempts for one run queue behind each other, so a batch posted mid-delivery is not typed twice
// and a run's questions are asked one call at a time: a question call lasts its whole attempt. A run
// already waiting on a retry needs no second one. The last attempt in line clears the entry.
export const scheduleDelivery = (runId: string, deps: DeliveryDeps): Promise<void> => {
  if (retries.has(runId)) return Promise.resolve();
  const next: Promise<void> = (attempts.get(runId) ?? Promise.resolve())
    .then(() => attempt(runId, deps))
    .catch((error: unknown) => deps.log.error({ runId, err: error }, "delivery threw"))
    .finally(() => {
      if (attempts.get(runId) === next) attempts.delete(runId);
    });
  attempts.set(runId, next);
  return next;
};

export const resumeDeliveries = async (deps: DeliveryDeps): Promise<void> => {
  for (const run of await deps.storage.runs.listRuns()) {
    if (run.name === null) continue;
    const comments = await deps.storage.comments.list(run.id);
    const isLeft =
      comments.some(isWaitingForAgent) || (await readLeftAnswers(deps.storage, run)).length > 0;
    if (isLeft) void scheduleDelivery(run.id, deps);
  }
};

// Called on every tick of the trigger loop: nothing else schedules a delivery when a run ends or starts
// to wait, so a question the run's agent never got or never answered, or one whose call the server
// stopped during, would wait for the next comment. deliverQuestions picks which open ones are asked,
// and declines the requests an ended run left.
export const deliverLeftQuestions = async (deps: DeliveryDeps): Promise<void> => {
  for (const runId of await deps.storage.comments.listRunsWithOpenAgentComments()) {
    const run = await deps.storage.runs.findRun(runId);
    if (run === undefined || run.name === null) continue;
    if (await needsHeadlessCall(deps.storage, runId)) void scheduleDelivery(runId, deps);
  }
};

export const stopDeliveries = (): void => {
  for (const timer of retries.values()) clearTimeout(timer);
  retries.clear();
  stopMenuWatches();
};
