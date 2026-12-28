import {
  cancelRun,
  finishTriggerWait,
  listRunPullRequests,
  readFiredUpdate,
  storeFiredUpdate,
  type TriggerSettings,
  unwrap,
} from "@yok/core";
import type {
  Event,
  ILogger,
  IPullRequests,
  PRSnapshot,
  RunRef,
  State,
  WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  findTriggerWait,
  loadRunGitHubEnv,
  type PullRequestItem,
  type PullRequestUpdate,
  TriggerCheckPassedEvent,
  TriggerFiredEvent,
  TriggerRequestedEvent,
  TriggerWaitingEvent,
} from "@yok/sdk/internal";
import { isAgentAlive } from "./delivery.ts";
import { type GitDeps, type RunDeps, relaunchFoundRun, withRunLock } from "./run.ts";

export type WatchDeps = RunDeps & GitDeps & Readonly<{ log: ILogger; now: () => Date }>;

// When each waiting run is checked next, by run id. Kept only in memory, so a server that has just
// started checks every waiting run at once.
const nextChecks = new Map<string, number>();

// When GitHub last said that a commenter may not write, by run id and then by pull request and
// login: a stranger's comment stays unseen, so every check meets it again. A yes is never kept, so
// access taken away counts at once.
const refusedAt = new Map<string, Map<string, number>>();
const REFUSAL_LASTS_MS = 10 * 60_000;

const isCheckDue = (runId: string, now: Date): boolean =>
  now.getTime() >= (nextChecks.get(runId) ?? 0);

// A run woken, stopped or deleted meanwhile; should it wait again, it is checked at once.
const forgetRunsNotWaiting = (waiting: readonly WorkflowRun[]): void => {
  const ids = new Set(waiting.map((run) => run.id));
  for (const id of nextChecks.keys()) if (!ids.has(id)) nextChecks.delete(id);
  for (const id of refusedAt.keys()) if (!ids.has(id)) refusedAt.delete(id);
};

const summarizePullRequests = (snapshots: readonly PRSnapshot[]): PullRequestUpdate => {
  const prs = snapshots.map(({ url, state }) => ({ url, state }));
  const states = new Set(prs.map((pr) => pr.state));
  if (states.has("open")) return { state: "open", prs, items: [] };
  return { state: states.has("merged") ? "merged" : "closed", prs, items: [] };
};

type DecisionInput = Readonly<{
  snapshots: readonly PRSnapshot[];
  // the run's log so far
  events: readonly Event[];
  settings: TriggerSettings;
  // logins that may give the run work
  trusted: ReadonlySet<string>;
  now: number;
}>;
export type Decision = Readonly<{
  // the update to fire, or null to keep waiting
  update: PullRequestUpdate | null;
  // checks that had failed and pass now
  passed: readonly Readonly<{ pr: string; name: string }>[];
}>;

const WAITING = "workflow.trigger.waiting";
const FIRED = "workflow.trigger.fired";
const CHECK_PASSED = "workflow.trigger.check-passed";
const REQUESTED = "workflow.trigger.requested";

const listFiredUpdates = (events: readonly Event[]): readonly PullRequestUpdate[] =>
  events
    .filter((event) => event.type === FIRED)
    .map((event) => TriggerFiredEvent.parse(event).payload);

const listSentIds = (events: readonly Event[]): ReadonlySet<string> =>
  new Set(listFiredUpdates(events).flatMap((update) => update.items.map((item) => item.id)));

// at: the item's own time on GitHub, or null when GitHub gives none
type NewItem = Readonly<{ item: PullRequestItem; at: string | null }>;

type Comment = PRSnapshot["comments"][number];
const buildCommentId = (comment: Comment): string => `comment ${comment.id}`;

// A comment that asks for a run of its own, matched as the GitHub Action does.
const RUN_REQUEST = /^\/yok(\s|$)/i;

// Whoever wrote them: yok's own, those that ask for a run and those already sent are left out.
const listUnseenComments = (snapshot: PRSnapshot, sent: ReadonlySet<string>): readonly Comment[] =>
  snapshot.comments.filter(
    (comment) =>
      !comment.byYok && !RUN_REQUEST.test(comment.body) && !sent.has(buildCommentId(comment)),
  );

const buildCommentItem = (pr: string, comment: Comment): NewItem => {
  const { url, author, bot, body, path, line, createdAt } = comment;
  const id = buildCommentId(comment);
  return { item: { type: "comment", id, pr, url, author, bot, body, path, line }, at: createdAt };
};

// How often the check failed in a row, as far as the run was told. A person's comment starts the
// count again, and comes before a failure sent beside it.
const countFailures = (events: readonly Event[], pr: string, name: string): number =>
  events.reduce((count, event) => {
    if (event.type === CHECK_PASSED) {
      const { payload } = TriggerCheckPassedEvent.parse(event);
      return payload.pr === pr && payload.name === name ? 0 : count;
    }
    if (event.type !== FIRED) return count;
    const items = TriggerFiredEvent.parse(event).payload.items.filter((item) => item.pr === pr);
    const failed = items.filter((item) => item.type === "check" && item.name === name).length;
    const commented = items.some((item) => item.type === "comment" && !item.bot);
    return (commented ? 0 : count) + failed;
  }, 0);

const BOT_ROUNDS = 3;

// The fired updates with a comment by this bot since the last one with a person's comment.
const countBotRounds = (updates: readonly PullRequestUpdate[], bot: string): number => {
  const lastPerson = updates.findLastIndex(({ items }) =>
    items.some((item) => item.type === "comment" && !item.bot),
  );
  return updates
    .slice(lastPerson + 1)
    .filter(({ items }) =>
      items.some((item) => item.type === "comment" && item.bot && item.author === bot),
    ).length;
};

// Whether the bot had its rounds when it wrote this. Judged by the comment's own time, so one that
// was dropped stays dropped after a person's comment starts the count again.
const isPastBotLimit = (
  comment: Comment,
  events: readonly Event[],
  peopleComments: readonly Comment[],
): boolean => {
  const writtenAt = Date.parse(comment.createdAt);
  if (peopleComments.some((one) => Date.parse(one.createdAt) <= writtenAt)) return false;
  const earlier = events.filter((event) => Date.parse(event.ts) <= writtenAt);
  return countBotRounds(listFiredUpdates(earlier), comment.author) >= BOT_ROUNDS;
};

// The work people asked this run for and it was not sent yet. A link typed in another letter case
// gives the pull request's own link.
const listNewRequests = (
  events: readonly Event[],
  snapshots: readonly PRSnapshot[],
): readonly NewItem[] => {
  const sent = listSentIds(events);
  return events
    .filter((event) => event.type === REQUESTED)
    .map((event): NewItem => {
      const { pr: asked, prompt, url } = TriggerRequestedEvent.parse(event).payload;
      const named = snapshots.find((one) => one.url.toLowerCase() === asked.toLowerCase());
      const item = { id: `request ${event.id}`, pr: named?.url ?? asked, url, prompt };
      return { item: { type: "request", ...item }, at: event.ts };
    })
    .filter(({ item }) => !sent.has(item.id));
};

type News = Readonly<{ found: readonly NewItem[]; passed: Decision["passed"] }>;

const STUCK_EVERY = 3;

const readNews = (
  snapshot: PRSnapshot,
  events: readonly Event[],
  // the new comments of people who may give work, on any of the run's pull requests
  peopleComments: readonly Comment[],
): News => {
  const { url: pr, head, base, baseHead } = snapshot;
  const sent = listSentIds(events);
  const comments = listUnseenComments(snapshot, sent).filter((comment) =>
    comment.bot
      ? !isPastBotLimit(comment, events, peopleComments)
      : peopleComments.includes(comment),
  );
  const personWrote = comments.some((comment) => !comment.bot);
  const countSoFar = (name: string): number => (personWrote ? 0 : countFailures(events, pr, name));

  const checkItems = snapshot.checks
    .filter((check) => check.state === "failed")
    .map(({ name, url, at }): NewItem => {
      const failures = countSoFar(name) + 1;
      const id = `check ${name} ${head} ${url}`;
      const stuck = failures % STUCK_EVERY === 0;
      return { item: { type: "check", id, pr, url, name, commit: head, failures, stuck }, at };
    });
  const conflict: NewItem = {
    item: { type: "conflict", id: `conflict ${head} ${baseHead}`, pr, url: pr, base },
    at: snapshot.headAt,
  };
  const shown = [
    ...checkItems,
    ...(snapshot.conflicting ? [conflict] : []),
    ...comments.map((comment) => buildCommentItem(pr, comment)),
  ];
  return {
    found: shown.filter(({ item }) => !sent.has(item.id)),
    passed: snapshot.checks
      .filter((check) => check.state === "passed" && countSoFar(check.name) > 0)
      .map(({ name }) => ({ pr, name })),
  };
};

const findLastWait = (events: readonly Event[]): Event => {
  const waiting = events.findLast((event) => event.type === WAITING);
  if (waiting === undefined) throw new Error("the run has no stored wait");
  return waiting;
};

// Whether everything is in: every check has ended and nobody is still writing.
const isSettled = (
  open: readonly PRSnapshot[],
  found: readonly NewItem[],
  { settings, now }: Pick<DecisionInput, "settings" | "now">,
): boolean =>
  open.every(
    ({ checks, conflicting }) =>
      conflicting !== null && checks.every((check) => check.state !== "pending"),
  ) &&
  found.every(({ item, at }) => {
    if (item.type !== "comment" || at === null) return true;
    const quietMs = item.bot ? settings.checkEveryMs : settings.waitAfterCommentMs;
    return now - Date.parse(at) >= quietMs;
  });

const MAX_ITEM_WAIT_MS = 30 * 60_000;

// What came up while the run was busy counts from the start of this wait, so CI gets time to run
// on the commit just pushed.
const hasWaitedLongEnough = (
  found: readonly NewItem[],
  { events, now }: Pick<DecisionInput, "events" | "now">,
): boolean => {
  const start = Date.parse(findLastWait(events).ts);
  return found.some(
    ({ at }) => now - Math.max(start, at === null ? start : Date.parse(at)) >= MAX_ITEM_WAIT_MS,
  );
};

export const decideUpdate = (input: DecisionInput): Decision => {
  const summary = summarizePullRequests(input.snapshots);
  if (summary.state !== "open") return { update: summary, passed: [] };
  const open = input.snapshots.filter((snapshot) => snapshot.state === "open");
  const { events, trusted } = input;
  const sent = listSentIds(events);
  const peopleComments = open
    .flatMap((snapshot) => listUnseenComments(snapshot, sent))
    .filter((comment) => !comment.bot && trusted.has(comment.author));
  const news = open.map((snapshot) => readNews(snapshot, events, peopleComments));
  const found = [...news.flatMap((one) => one.found), ...listNewRequests(events, input.snapshots)];
  const passed = news.flatMap((one) => one.passed);
  const wakes =
    found.length > 0 && (isSettled(open, found, input) || hasWaitedLongEnough(found, input));
  return {
    update: wakes ? { ...summary, items: found.map(({ item }) => item) } : null,
    passed,
  };
};

// The people who may write to the repo of every pull request they left an unseen comment on. A
// lookup that fails leaves its person out for now: the comment is unseen at the next check too.
const findTrustedLogins = async (
  runId: string,
  snapshots: readonly PRSnapshot[],
  events: readonly Event[],
  host: IPullRequests,
  { log, now }: Pick<WatchDeps, "log" | "now">,
): Promise<ReadonlySet<string>> => {
  const sent = listSentIds(events);
  const refusals = refusedAt.get(runId) ?? new Map<string, number>();
  refusedAt.set(runId, refusals);
  const askAbout = async (pr: string, login: string) => {
    const key = `${pr} ${login}`;
    const at = now().getTime();
    if (at - (refusals.get(key) ?? Number.NEGATIVE_INFINITY) < REFUSAL_LASTS_MS) {
      return { login, allowed: false };
    }
    const allowed = await host.hasPermission(pr, login, "write");
    if (!allowed.ok) {
      log.warn({ pr, login, err: allowed.error }, "commenter's access not read");
      return { login, allowed: false };
    }
    if (!allowed.value) refusals.set(key, at);
    return { login, allowed: allowed.value };
  };
  const answers = await Promise.all(
    snapshots
      .filter((snapshot) => snapshot.state === "open")
      .flatMap((snapshot) => {
        const people = listUnseenComments(snapshot, sent).filter((comment) => !comment.bot);
        const logins = new Set(people.map((comment) => comment.author));
        return [...logins].map((login) => askAbout(snapshot.url, login));
      }),
  );
  const refused = new Set(answers.filter(({ allowed }) => !allowed).map(({ login }) => login));
  return new Set(answers.map(({ login }) => login).filter((login) => !refused.has(login)));
};

const readDecision = async (
  run: WorkflowRun,
  state: State,
  events: readonly Event[],
  settings: TriggerSettings,
  deps: WatchDeps,
): Promise<Decision> => {
  const env = await loadRunGitHubEnv(deps.storage, {}, run.id, deps.home);
  const host = unwrap(await deps.gitHost(run.cwd, env));
  const snapshots = await Promise.all(
    listRunPullRequests(state).map(async (url) => unwrap(await host.watch(url))),
  );
  const trusted = await findTrustedLogins(run.id, snapshots, events, host, deps);
  return decideUpdate({ snapshots, events, settings, trusted, now: deps.now().getTime() });
};

// A person may have resumed or stopped the run while GitHub answered.
const isStillWaiting = async (
  run: WorkflowRun,
  nodeRunId: string,
  deps: WatchDeps,
): Promise<boolean> => {
  const state = await deps.storage.runs.readState(run.id);
  const wait = state === null ? undefined : findTriggerWait(state);
  return wait?.details.nodeRunId === nodeRunId && !(await isAgentAlive(run, deps.host));
};

// Ends the step before the session opens: a session opened first would interrupt the wait and
// start it again.
const endWait = async (
  run: WorkflowRun & RunRef,
  nodeRunId: string,
  update: PullRequestUpdate,
  deps: WatchDeps,
): Promise<void> => {
  const ended = await withRunLock<unknown>(run.id, async () => {
    if (!(await isStillWaiting(run, nodeRunId, deps))) return { ok: true, value: null };
    if (update.state === "closed") {
      unwrap(await storeFiredUpdate(deps.storage, run, nodeRunId, update));
      unwrap(await cancelRun(deps.storage, run));
      return { ok: true, value: null };
    }
    unwrap(await finishTriggerWait(deps.storage, run, nodeRunId, update));
    return relaunchFoundRun(deps, deps.log, run.id);
  });
  if (!ended.ok) {
    deps.log.error({ runId: run.id, err: ended.error.message }, "waiting run not woken");
  }
};

const checkWaitingRun = async (run: WorkflowRun, deps: WatchDeps): Promise<void> => {
  // The turn that started the wait may still be closing its session; the next tick looks again.
  if (await isAgentAlive(run, deps.host)) return;
  const state = await deps.storage.runs.readState(run.id);
  const wait = state === null ? undefined : findTriggerWait(state);
  if (state === null || wait === undefined || run.name === null) return;
  const { nodeRunId } = wait.details;
  const waiting = { ...run, name: run.name };
  const events = await deps.storage.runs.readEvents(run.id);
  const settings = TriggerWaitingEvent.parse(findLastWait(events)).payload;
  nextChecks.set(run.id, deps.now().getTime() + settings.checkEveryMs);
  // A server that stopped after deciding and before finishing left its answer stored.
  const stored = await readFiredUpdate(deps.storage, run.id, nodeRunId);
  if (stored !== undefined) return endWait(waiting, nodeRunId, stored, deps);

  const { update, passed } = await readDecision(run, state, events, settings, deps);
  for (const payload of passed) {
    const event = { type: CHECK_PASSED, source: "workflow", payload };
    unwrap(await appendRunEvent(deps.storage, waiting, event));
  }
  if (update !== null) await endWait(waiting, nodeRunId, update, deps);
};

// The runs whose check has not ended yet, by id. A slow one is left to finish.
const underCheck = new Set<string>();

// Called on every tick of the trigger loop, which does not wait for it, so two calls may overlap.
// Runs are checked side by side, and one run's error never stops the others.
export const checkWaitingRuns = async (deps: WatchDeps): Promise<void> => {
  const waiting = await deps.storage.runs.listBlockedRuns("trigger");
  forgetRunsNotWaiting(waiting);
  const due = waiting.filter((run) => isCheckDue(run.id, deps.now()) && !underCheck.has(run.id));
  await Promise.all(
    due.map(async (run) => {
      underCheck.add(run.id);
      try {
        await checkWaitingRun(run, deps);
      } catch (error) {
        deps.log.error({ err: error, runId: run.id }, "waiting run not checked");
      } finally {
        underCheck.delete(run.id);
      }
    }),
  );
};
