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
  type Comment,
  deliveryMessage,
  findTriggerWait,
  isRunLive,
  workflowSessions,
} from "@yok/sdk/internal";
import { deliverQuestions } from "./chat.ts";

export type DeliveryOutcome =
  | Readonly<{ kind: "delivered"; ids: readonly string[] }>
  | Readonly<{ kind: "waiting"; reason: string }>
  | Readonly<{ kind: "nothing" }>
  | Readonly<{ kind: "failed"; reason: string }>;

export type DeliveryDeps = Readonly<{
  storage: IStorage;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  host: ITerminalHost;
  // the yok home the env and shim of a finished run's question call name
  home: string;
  log: ILogger;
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

export const isAfterRun = async (storage: IStorage, runId: string): Promise<boolean> =>
  hasRunEnded(await readStateOrNull(storage, runId));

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

export const deliverComments = async (
  run: WorkflowRun,
  deps: DeliveryDeps,
): Promise<DeliveryOutcome> => {
  if (run.name === null) return waiting("run has no name yet");
  const sent = (await deps.storage.comments.list(run.id)).filter(isWaitingForAgent);
  if (sent.length === 0) return { kind: "nothing" };
  // An ended run's own agent is never typed into; its questions wait for another answerer.
  if (await isAfterRun(deps.storage, run.id)) return { kind: "nothing" };

  // Not retried: yok resume schedules a delivery once the session is back, the next comment or
  // reply on the run tries again, and once the run ends the minute check hands it on. A run waiting
  // on a trigger has no session by design, and gets the comments when its session opens.
  const state = await readStateOrNull(deps.storage, run.id);
  if (run.terminal === null || !(await isAgentAlive(run, deps.host))) {
    return state !== null && findTriggerWait(state) !== undefined
      ? { kind: "nothing" }
      : { kind: "failed", reason: "agent session is not running" };
  }
  const pane = deps.host.find(run.terminal);
  if (state !== null && findOpenContextRun(state.nodeRuns) !== undefined) {
    return waiting("agent is clearing its context");
  }

  // The run's agent is the one its first session belongs to; the start hook links it.
  const agent = WorkflowAgentSchema.safeParse(run.sessions[0]?.agent);
  if (!agent.success) return waiting("agent session is not linked yet");
  const provider = deps.providerFor(agent.data);
  const message = deliveryMessage(sent, run.name);
  const typed = await provider.promptWhenReady(pane, message, { whileBusy: true });
  if (!typed.ok) return waiting(typed.error);
  if (typed.value === "not-ready") return waiting("agent has a menu open or text in its input box");
  const ids = sent.map((c) => c.id);
  await deps.storage.comments.markDelivered(run.id, sent);
  const logged = await emitRunEvent(
    { id: run.id, cwd: run.cwd, name: run.name },
    {
      type: "artifact.comment.delivered",
      source: "viewer",
      payload: { ids, sessions: workflowSessions(run.sessions) },
    },
    deps.storage,
  );
  if (!logged.ok)
    deps.log.error({ runId: run.id, error: logged.error }, "delivery event not logged");
  return { kind: "delivered", ids };
};

const outcomes = new Map<string, DeliveryOutcome>();
const retries = new Map<string, Timer>();
const attempts = new Map<string, Promise<void>>();

export const lastDelivery = (runId: string): DeliveryOutcome | undefined => outcomes.get(runId);

const attempt = async (runId: string, deps: DeliveryDeps): Promise<void> => {
  const run = await deps.storage.runs.findRun(runId);
  if (run === undefined) return;
  // An ended run's questions are asked in a headless call, never typed into the run's own agent.
  const outcome = (await isAfterRun(deps.storage, runId))
    ? await deliverQuestions(run, deps)
    : await deliverComments(run, deps);
  outcomes.set(runId, outcome);
  if (outcome.kind === "failed")
    deps.log.error({ runId, reason: outcome.reason }, "delivery failed");
  if (outcome.kind !== "waiting" || retries.has(runId)) return;
  retries.set(
    runId,
    setTimeout(() => {
      retries.delete(runId);
      void scheduleDelivery(runId, deps);
    }, RETRY_MS),
  );
};

// Attempts for one run queue behind each other, so a batch posted mid-delivery is not typed twice
// and a finished run's questions are asked one call at a time: a question call lasts its whole
// attempt. A run already waiting on a retry needs no second one. The last attempt in line clears
// the entry.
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
    if (comments.some(isWaitingForAgent)) void scheduleDelivery(run.id, deps);
  }
};

export const ENDED_RUN_CHECK_MS = 60 * 1000;

// Checked once a minute by the server: nothing else schedules a delivery when a run ends, so a
// question the run's agent never got or never answered, or one whose call the server stopped
// during, would wait for the next comment. deliverQuestions picks which open ones are asked.
export const deliverEndedRunQuestions = async (deps: DeliveryDeps): Promise<void> => {
  for (const runId of await deps.storage.comments.listRunsWithOpenAgentComments()) {
    const run = await deps.storage.runs.findRun(runId);
    if (run === undefined || run.name === null) continue;
    if (await isAfterRun(deps.storage, runId)) void scheduleDelivery(runId, deps);
  }
};

export const stopDeliveries = (): void => {
  for (const timer of retries.values()) clearTimeout(timer);
  retries.clear();
};
