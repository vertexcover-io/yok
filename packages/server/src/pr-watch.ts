import { zValidator } from "@hono/zod-validator";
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
  IStorage,
  PRSnapshot,
  Result,
  RunRef,
  State,
  WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  CommentResolvedEvent,
  describeThread,
  findTriggerWait,
  loadRunGitHubEnv,
  type Comment as PageComment,
  type PullRequestItem,
  type PullRequestUpdate,
  RequestsStartedEvent,
  TriggerCheckPassedEvent,
  TriggerFiredEvent,
  TriggerWaitingEvent,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import * as z from "zod";
import type { Vars } from "./api.ts";
import { closedReason, declineComments } from "./chat.ts";
import { isAgentAlive } from "./delivery.ts";
import { refuseBody } from "./projects.ts";
import {
  conflict,
  type GitDeps,
  type LaunchError,
  noSuchRun,
  type RunDeps,
  refusalResponse,
  refuseOtherOwner,
  relaunchFoundRun,
  withRunLock,
} from "./run.ts";

export type WatchDeps = RunDeps & GitDeps & Readonly<{ log: ILogger; now: () => Date }>;

// When each waiting run is checked next, by run id. Kept only in memory, so a server that has just
// started checks every waiting run at once.
const nextChecks = new Map<string, number>();

// The runs whose last check failed with a request pending: they keep to the schedule, so a GitHub
// that is down is not asked at every tick.
const failedWithRequest = new Set<string>();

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
  for (const id of failedWithRequest) if (!ids.has(id)) failedWithRequest.delete(id);
};

const summarizePullRequests = (snapshots: readonly PRSnapshot[]): PullRequestUpdate => {
  const prs = snapshots.map(({ url, state }) => ({ url, state }));
  const states = new Set(prs.map((pr) => pr.state));
  if (states.has("open")) return { state: "open", prs, items: [] };
  return { state: states.has("merged") ? "merged" : "closed", prs, items: [] };
};

type DecisionInput = Readonly<{
  snapshots: readonly PRSnapshot[];
  // the changes a person started on the run's page and that were not sent yet
  requests: readonly StartedRequest[];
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

// Whoever wrote them: yok's own and those already sent are left out.
const listUnseenComments = (snapshot: PRSnapshot, sent: ReadonlySet<string>): readonly Comment[] =>
  snapshot.comments.filter((comment) => !comment.byYok && !sent.has(buildCommentId(comment)));

const buildCommentItem = (pr: string, comment: Comment): NewItem => {
  const { url, author, bot, body, path, line, createdAt } = comment;
  const id = buildCommentId(comment);
  return { item: { type: "comment", id, pr, url, author, bot, body, path, line }, at: createdAt };
};

const findRequestPosition = ({ thread }: PageComment): number =>
  thread.findLastIndex((entry) => entry.by === "user");

// The request is the last thing a person wrote on the thread, so a follow-up is a new one.
export const buildRequestId = (comment: PageComment): string =>
  `request ${comment.id} ${findRequestPosition(comment)}`;

// It counts as written when it was started: that is when a person set the run to work.
const buildRequestItem = ({ comment, startedAt }: StartedRequest): NewItem => {
  const position = findRequestPosition(comment);
  const id = buildRequestId(comment);
  const body = describeThread({ ...comment, thread: comment.thread.slice(0, position + 1) });
  return {
    item: { type: "request", id, comment: comment.id, body },
    at: startedAt,
  };
};

// startedAt: when a person pressed Start on the change the comment asks for
type StartedRequest = Readonly<{ comment: PageComment; startedAt: string }>;
type UnsentRequests = Readonly<{
  started: readonly StartedRequest[];
  saved: readonly PageComment[];
}>;

// When the change a comment asks for was started; resolving the thread takes the press back.
const findStart = (comment: PageComment, events: readonly Event[]): string | undefined => {
  const last = events.findLast(({ type, payload }) => {
    if (type === "artifact.comment.started") {
      return RequestsStartedEvent.parse({ payload }).payload.requests.includes(
        buildRequestId(comment),
      );
    }
    if (type !== "artifact.comment.resolved") return false;
    const { id, resolved } = CommentResolvedEvent.parse({ payload }).payload;
    return id === comment.id && resolved;
  });
  return last?.type === "artifact.comment.started" ? last.ts : undefined;
};

// The changes asked for on the run's page that no update held yet. Resolving a thread withdraws its
// request until a reply reopens it.
// Started: a person pressed Start on them, so they may wake the run; the saved ones wait for that.
const sortUnsentRequests = (
  comments: readonly PageComment[],
  events: readonly Event[],
): UnsentRequests => {
  const requested = comments.filter(
    (comment) => comment.status === "requested" && comment.resolvedAt === undefined,
  );
  const sent = listSentIds(events);
  const unsent = requested
    .filter((comment) => !sent.has(buildRequestId(comment)))
    .map((comment) => ({ comment, startedAt: findStart(comment, events) }));
  return {
    started: unsent.flatMap(({ comment, startedAt }) =>
      startedAt === undefined ? [] : [{ comment, startedAt }],
    ),
    saved: unsent.flatMap(({ comment, startedAt }) => (startedAt === undefined ? [comment] : [])),
  };
};

// The changes the page lists, and the only ones Start takes.
export const listSavedRequestIds = (
  comments: readonly PageComment[],
  events: readonly Event[],
): ReadonlySet<string> => new Set(sortUnsentRequests(comments, events).saved.map(buildRequestId));

const readUnsentRequests = async (runId: string, storage: IStorage): Promise<UnsentRequests> => {
  const comments = await storage.comments.list(runId);
  // every tick asks this of every waiting run, and few hold a request: the log is not read for the rest
  const hasRequest = comments.some((comment) => comment.status === "requested");
  return sortUnsentRequests(comments, hasRequest ? await storage.runs.readEvents(runId) : []);
};

const isFromPerson = (item: PullRequestItem): boolean =>
  item.type === "request" || (item.type === "comment" && !item.bot);

// How often the check failed in a row, as far as the run was told. A person's comment on the pull
// request, or a request on the run's page, starts the count again, and comes before a failure sent
// beside it.
const countFailures = (events: readonly Event[], pr: string, name: string): number =>
  events.reduce((count, event) => {
    if (event.type === CHECK_PASSED) {
      const { payload } = TriggerCheckPassedEvent.parse(event);
      return payload.pr === pr && payload.name === name ? 0 : count;
    }
    if (event.type !== FIRED) return count;
    const items = TriggerFiredEvent.parse(event).payload.items.filter(
      (item) => item.type === "request" || item.pr === pr,
    );
    const failed = items.filter((item) => item.type === "check" && item.name === name).length;
    return (items.some(isFromPerson) ? 0 : count) + failed;
  }, 0);

const BOT_ROUNDS = 3;

// The fired updates with a comment by this bot since the last one with a person's comment.
const countBotRounds = (updates: readonly PullRequestUpdate[], bot: string): number => {
  const lastPerson = updates.findLastIndex(({ items }) => items.some(isFromPerson));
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
  peopleWroteAt: readonly string[],
): boolean => {
  const writtenAt = Date.parse(comment.createdAt);
  if (peopleWroteAt.some((at) => Date.parse(at) <= writtenAt)) return false;
  const earlier = events.filter((event) => Date.parse(event.ts) <= writtenAt);
  return countBotRounds(listFiredUpdates(earlier), comment.author) >= BOT_ROUNDS;
};

type News = Readonly<{ found: readonly NewItem[]; passed: Decision["passed"] }>;

const STUCK_EVERY = 3;

const readNews = (
  snapshot: PRSnapshot,
  events: readonly Event[],
  // the new comments of people who may give work, on any of the run's pull requests
  peopleComments: readonly Comment[],
  // when each new request on the run's page was written
  requestedAt: readonly string[],
): News => {
  const { url: pr, head, base, baseHead } = snapshot;
  const peopleWroteAt = [...peopleComments.map((comment) => comment.createdAt), ...requestedAt];
  const sent = listSentIds(events);
  const comments = listUnseenComments(snapshot, sent).filter((comment) =>
    comment.bot
      ? !isPastBotLimit(comment, events, peopleWroteAt)
      : peopleComments.includes(comment),
  );
  const personWrote = requestedAt.length > 0 || comments.some((comment) => !comment.bot);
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

// Whether whoever wrote the item has been quiet since; what is no comment never waits for that.
const isQuiet = (
  { item, at }: NewItem,
  { settings, now }: Pick<DecisionInput, "settings" | "now">,
): boolean => {
  if (item.type !== "comment" || at === null) return true;
  const quietMs = item.bot ? settings.checkEveryMs : settings.waitAfterCommentMs;
  return now - Date.parse(at) >= quietMs;
};

// Whether everything is in: every check has ended and nobody is still writing.
const isSettled = (
  open: readonly PRSnapshot[],
  found: readonly NewItem[],
  input: Pick<DecisionInput, "settings" | "now">,
): boolean =>
  open.every(
    ({ checks, conflicting }) =>
      conflicting !== null && checks.every((check) => check.state !== "pending"),
  ) && found.every((one) => isQuiet(one, input));

// What a request takes along when not everything is in. People's comments stay together: a later one
// may take back an earlier one.
const listReady = (
  found: readonly NewItem[],
  input: Pick<DecisionInput, "settings" | "now">,
): readonly NewItem[] => {
  const isPersonWriting = found.some((one) => isFromPerson(one.item) && !isQuiet(one, input));
  return found.filter((one) => isQuiet(one, input) && !(isPersonWriting && isFromPerson(one.item)));
};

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
  const requests = input.requests.map(buildRequestItem);
  const requestedAt = requests.flatMap(({ at }) => (at === null ? [] : [at]));
  const news = open.map((snapshot) => readNews(snapshot, events, peopleComments, requestedAt));
  const found = news.flatMap((one) => one.found);
  const passed = news.flatMap((one) => one.passed);
  const isAllIn = isSettled(open, found, input) || hasWaitedLongEnough(found, input);
  // a request does not wait for the rest
  const ready = isAllIn ? found : requests.length > 0 ? listReady(found, input) : [];
  const items = [...ready, ...requests].map(({ item }) => item);
  return { update: items.length > 0 ? { ...summary, items } : null, passed };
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
  // Read after GitHub answered: a follow-up written meanwhile takes its thread back to the call.
  const { started: requests } = await readUnsentRequests(run.id, deps.storage);
  const now = deps.now().getTime();
  return decideUpdate({ snapshots, requests, events, settings, trusted, now });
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
// start it again. The caller holds the run's lock and has seen that it still waits.
const endWait = async (
  run: WorkflowRun & RunRef,
  nodeRunId: string,
  update: PullRequestUpdate,
  deps: WatchDeps,
): Promise<Result<unknown, LaunchError>> => {
  if (update.state !== "open") {
    const { started, saved } = await readUnsentRequests(run.id, deps.storage);
    await declineComments(
      run,
      [...started.map(({ comment }) => comment), ...saved],
      closedReason(update.state),
      deps,
    );
  }
  if (update.state === "closed") {
    unwrap(await storeFiredUpdate(deps.storage, run, nodeRunId, update));
    unwrap(await cancelRun(deps.storage, run));
    return { ok: true, value: null };
  }
  unwrap(await finishTriggerWait(deps.storage, run, nodeRunId, update));
  return relaunchFoundRun(deps, deps.log, run.id);
};

const wakeRun = async (
  run: WorkflowRun & RunRef,
  nodeRunId: string,
  update: PullRequestUpdate,
  deps: WatchDeps,
): Promise<void> => {
  const ended = await withRunLock<unknown>(run.id, async () =>
    (await isStillWaiting(run, nodeRunId, deps))
      ? endWait(run, nodeRunId, update, deps)
      : { ok: true, value: null },
  );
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
  if (stored !== undefined) return wakeRun(waiting, nodeRunId, stored, deps);

  const { update, passed } = await readDecision(run, state, events, settings, deps);
  for (const payload of passed) {
    const event = { type: CHECK_PASSED, source: "workflow", payload };
    unwrap(await appendRunEvent(deps.storage, waiting, event));
  }
  if (update !== null) await wakeRun(waiting, nodeRunId, update, deps);
};

// A change a person started on the run's page does not wait for the run's next check.
const checkIfDue = async (run: WorkflowRun, deps: WatchDeps): Promise<void> => {
  const { started } = await readUnsentRequests(run.id, deps.storage);
  const hasRequest = started.length > 0;
  const isAskedFor = hasRequest && !failedWithRequest.has(run.id);
  if (!isAskedFor && !isCheckDue(run.id, deps.now())) return;
  try {
    await checkWaitingRun(run, deps);
    failedWithRequest.delete(run.id);
  } catch (error) {
    if (hasRequest) failedWithRequest.add(run.id);
    throw error;
  }
};

// The runs whose check has not ended yet, by id. A slow one is left to finish.
const underCheck = new Set<string>();

// Called on every tick of the trigger loop, which does not wait for it, so two calls may overlap.
// Runs are checked side by side, and one run's error never stops the others.
export const checkWaitingRuns = async (deps: WatchDeps): Promise<void> => {
  const waiting = await deps.storage.runs.listBlockedRuns("trigger");
  forgetRunsNotWaiting(waiting);
  const idle = waiting.filter((run) => !underCheck.has(run.id));
  await Promise.all(
    idle.map(async (run) => {
      underCheck.add(run.id);
      try {
        await checkIfDue(run, deps);
      } catch (error) {
        deps.log.error({ err: error, runId: run.id }, "waiting run not checked");
      } finally {
        underCheck.delete(run.id);
      }
    }),
  );
};

const PullRequestStateBodySchema = z.strictObject({ state: z.enum(["merged", "closed"]) });
type EndState = z.infer<typeof PullRequestStateBodySchema>["state"];

// A person's word for how the pull requests of a waiting run ended, for work merged by hand, which
// GitHub shows as closed, or a pull request yok cannot read. The caller holds the run's lock.
const setPullRequestState = async (
  id: string,
  end: EndState,
  user: string | null,
  deps: WatchDeps,
): Promise<Result<unknown, LaunchError>> => {
  const run = await deps.storage.runs.findRun(id);
  if (run === undefined) return noSuchRun(id);
  const state = run.name === null ? null : await deps.storage.runs.readState(id);
  const wait = state === null ? undefined : findTriggerWait(state);
  if (state === null || wait === undefined || run.name === null) {
    return conflict(`run ${run.name ?? id} does not wait for its pull request`);
  }
  if (await isAgentAlive(run, deps.host)) {
    return conflict(`the agent of run ${run.name} is still closing; try again in a moment`);
  }
  const { nodeRunId } = wait.details;
  const said: PullRequestUpdate = {
    state: end,
    prs: listRunPullRequests(state).map((url) => ({ url, state: end })),
    items: [],
    setBy: { user },
  };
  // what a server that stopped halfway had already stored stands
  const update = (await readFiredUpdate(deps.storage, id, nodeRunId)) ?? said;
  return endWait({ ...run, name: run.name }, nodeRunId, update, deps);
};

// Mounted at /runs by app.ts.
export const pullRequestStateRoutes = (deps: Omit<WatchDeps, "log">) =>
  new Hono<{ Variables: Vars }>().post(
    "/:id/pull-request",
    zValidator("json", PullRequestStateBodySchema, (result, c) =>
      result.success ? undefined : refuseBody(c, result.error),
    ),
    async (c) => {
      const id = c.req.param("id");
      const caller = c.get("caller")?.userId;
      const log = c.get("log");
      const { state } = c.req.valid("json");
      const set = await withRunLock<unknown>(
        id,
        async () =>
          (await refuseOtherOwner(deps, id, caller)) ??
          setPullRequestState(id, state, caller ?? null, { ...deps, log }),
      );
      if (!set.ok) return refusalResponse(c, set.error);
      log.child({ component: "runs", runId: id }).info({ state }, "pull request state set by hand");
      return c.json({ run: id, state }, 200);
    },
  );
