import { type readSession, SessionRefSchema } from "@yok/agent-sessions";
import type { ILogger, IStorage, ITerminalHost, SessionRef, WorkflowRun } from "@yok/sdk";
import {
  type ISessionStore,
  isRunLive,
  type SessionLog,
  workflowSessions,
} from "@yok/sdk/internal";
import { isAgentAlive, readStateOrNull } from "./delivery.ts";

const SYNC_MS = 3_000;

// The agents whose logs the library reads.
const SYNCED_AGENTS: readonly string[] = ["claude", "codex"];

export type SessionSyncDeps = Readonly<{
  storage: IStorage;
  sessions: ISessionStore;
  host: ITerminalHost;
  log: ILogger;
  read: typeof readSession;
  // How long after one tick ends the next starts, in ms; SYNC_MS when left out.
  syncMs?: number;
}>;

const isSynced = (ref: SessionRef): ref is SessionRef & { agent: SessionLog["agent"] } =>
  SYNCED_AGENTS.includes(ref.agent);

// yok resume or retry carries a run's last workflow session on in a live terminal, so an ended log
// of it is read again. Only the last: an earlier one stays ended, as isOver would end it again.
const reopenLast = async (
  run: WorkflowRun,
  live: ReadonlySet<string>,
  deps: SessionSyncDeps,
): Promise<void> => {
  const last = workflowSessions(run.sessions).at(-1);
  if (last === undefined || !isSynced(last) || live.has(last.sessionId)) return;
  if (await isAgentAlive(run, deps.host)) await deps.sessions.reopen(last.sessionId);
};

const linkSessions = async (run: WorkflowRun, deps: SessionSyncDeps): Promise<void> => {
  for (const ref of run.sessions.filter(isSynced)) {
    await deps.sessions.linkLog({ id: ref.sessionId, runId: run.id, agent: ref.agent });
  }
};

// Links the sessions of every run, live or finished, created since sync began, so runs from
// before are left alone and a run that ended while the server was down is still read. A finished
// run is still looked at: yok resume or retry can make it live again. Linking a stored session
// writes nothing, and only live logs are read.
const linkRuns = async (deps: SessionSyncDeps): Promise<void> => {
  const live = new Set((await deps.sessions.liveLogs()).map((log) => log.id));
  const from = await deps.sessions.syncFrom();
  for (const run of await deps.storage.runs.listRuns()) {
    if (run.createdAt < from) continue;
    const state = await readStateOrNull(deps.storage, run.id);
    if (state === null) continue;
    await linkSessions(run, deps);
    if (isRunLive(state.status)) await reopenLast(run, live, deps);
  }
};

// Nothing will write to the session again: the run is over, its terminal closed, or a
// later workflow session took its place (a /clear, or a "new" stage). A chat's call has returned
// by the time it is linked.
const isOver = async (
  log: SessionLog,
  run: WorkflowRun,
  deps: SessionSyncDeps,
): Promise<boolean> => {
  if (workflowSessions(run.sessions).at(-1)?.sessionId !== log.id) return true;
  const state = await readStateOrNull(deps.storage, run.id);
  if (state !== null && !isRunLive(state.status)) return true;
  return !(await isAgentAlive(run, deps.host));
};

// A read that moved the cursor is saved; one that found nothing new may end the session, so its
// last lines are always saved by the read before.
const syncLog = async (log: SessionLog, deps: SessionSyncDeps): Promise<void> => {
  // The library names only the agents it reads; any other is refused here and logged by syncTick.
  const { rows, cursor, changed } = await deps.read(
    SessionRefSchema.parse({ agent: log.agent, sessionId: log.id }),
    log.cursor ?? undefined,
  );
  // Looked up after the read: yok rm may have taken the run while this tick linked or read it,
  // and the session row it left behind would otherwise be filled again.
  const run = await deps.storage.runs.findRun(log.runId);
  if (run === undefined) {
    await deps.sessions.removeForRun(log.runId);
    return;
  }
  if (changed && cursor !== undefined) {
    // once per session: the reason is stored with this save
    if (rows.log.tokensUnavailable !== undefined && log.tokensUnavailable === null) {
      deps.log.warn({ sessionId: log.id, runId: log.runId }, rows.log.tokensUnavailable);
    }
    await deps.sessions.save(log.id, rows, cursor);
    return;
  }
  if (await isOver(log, run, deps)) await deps.sessions.end(log.id);
};

export const syncTick = async (deps: SessionSyncDeps): Promise<void> => {
  await linkRuns(deps);
  for (const log of await deps.sessions.liveLogs()) {
    // one unreadable log must not stop the others
    await syncLog(log, deps).catch((error: unknown) =>
      deps.log.warn({ err: error, sessionId: log.id, runId: log.runId }, "session sync failed"),
    );
  }
};

let timer: Timer | undefined;
let syncing = false;
let current: Promise<void> = Promise.resolve();

// The next tick is scheduled only after this one ends, so a slow read never stacks up behind
// another (setInterval would).
const tickThenWait = (deps: SessionSyncDeps): void => {
  current = syncTick(deps)
    .catch((error: unknown) => deps.log.error({ err: error }, "session sync tick failed"))
    .then(() => {
      if (syncing) timer = setTimeout(tickThenWait, deps.syncMs ?? SYNC_MS, deps);
    });
};

export const startSessionSync = (deps: SessionSyncDeps): void => {
  syncing = true;
  tickThenWait(deps);
};

export const stopSessionSync = (): Promise<void> => {
  syncing = false;
  clearTimeout(timer);
  timer = undefined;
  return current;
};
