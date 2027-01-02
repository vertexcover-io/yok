import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import { listStepPaths, readWorkflowFile, type Workflow, type WorkflowNode } from "@yok/core";
import type {
  Blocker,
  Event,
  IStorage,
  ITerminalHost,
  NodeRun,
  SavedPolicies,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { pullRequestRepo, runDirOf, SkipOutputSchema, StateSchema } from "@yok/sdk";
import {
  builtInHandlers,
  findNodeRuns,
  findRunningLeaf,
  findTriggerWait,
  isRunLive,
  isStillRunning,
  listArtifactsNewestFirst,
  NodeIteratedEvent,
  NodeStartedEvent,
  nodePath,
  PullRequestUpdateSchema,
  readQuestionDeadline,
  resolvePolicies,
  type User,
} from "@yok/sdk/internal";
import type { Context } from "hono";
import * as z from "zod";
import { isAgentAlive, readStateOrNull } from "./delivery.ts";

export const RunStatusSchema = z.enum([
  ...StateSchema.shape.status.options,
  "starting",
  "gone",
  "missing",
  "unreadable",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

const isMarkedMerged = (nodeRuns: State["nodeRuns"]): boolean =>
  Object.values(nodeRuns).some(({ nodeType, output, nodes }) => {
    const update = nodeType === "wait" ? PullRequestUpdateSchema.safeParse(output).data : undefined;
    return (
      (update?.state === "merged" && update.setBy !== undefined) || isMarkedMerged(nodes ?? {})
    );
  });

export type RunPullRequest = Readonly<{ repo: string; number: number; url: string }>;

// One repository's own copy of the code, which the run made.
export type RunWorktree = Readonly<{
  repo: string;
  branch: string;
  base: string;
  path: string;
  // the path with ~ for the home folder of the machine yok runs on
  shownPath: string;
}>;

export type RunSummary = Readonly<{
  id: string;
  name: string | null;
  workflow: string;
  project: string;
  folder: string;
  cwd: string;
  prompt: string | null;
  status: RunStatus;
  // stoppedAt: where a failed or cancelled run stopped, counted from 1 among the workflow's steps;
  // null for any other run, and when its workflow cannot be read
  steps: Readonly<{ done: number; total: number | null; stoppedAt: number | null }>;
  current: string | null;
  agent: string | null;
  tier: string | null;
  model: string | null;
  blocker: Blocker | null;
  // where an answer to its question stands on this page; null when only the terminal takes one
  answering: "open" | "sent" | "lost" | null;
  // when yok answers the open question itself; null when it waits for a person
  autoReplyAt: string | null;
  startedAt: string;
  completedAt: string | null;
  // the address of the first of pullRequests
  pr: string | null;
  // one per repo, the newest first
  pullRequests: readonly RunPullRequest[];
  // a person said its pull requests are merged, whatever GitHub shows
  isMarkedMerged: boolean;
  // the repositories its workspace holds, by name; none before it has one
  repositories: readonly string[];
  // none before the run has a workspace, and for one that works in the project's own folder
  worktrees: readonly RunWorktree[];
  // one sentence on what a finished run came to, from its last step that gave one, or the first line
  // of why a failed one stopped
  result: string | null;
  // null for a run started through the API by something other than yok itself, and for a chat's, which
  // no list of runs shows
  source: Exclude<NonNullable<WorkflowRun["source"]>, "api" | "chat"> | null;
  // the path of the outermost loop the current step is in, such as "publish.merge-loop", and its pass
  loop: string | null;
  round: number | null;
  // each policy's value and where it came from
  policies: SavedPolicies;
  // who started the run; null for a run with no owner (API, trigger)
  startedBy: StartedBy | null;
}>;

// user is null for a Slack member linked to no yok user.
export type StartedBy = Readonly<{
  user: string | null;
  name: string;
  login: string | null;
  githubId: number | null;
  email: string | null;
}>;

export type RunFiles = Readonly<{
  state: State | null;
  workflow: Workflow | null;
  hasRunDir: boolean;
}>;

export type ViewedRun =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "starting"; run: WorkflowRun }>
  | Readonly<{ kind: "ready"; run: WorkflowRun; runDir: string }>;

export type ReadyRun = Extract<ViewedRun, { kind: "ready" }>;

export const findViewedRun = async (storage: IStorage, runId: string): Promise<ViewedRun> => {
  const run = await storage.runs.findRun(runId);
  if (run === undefined) return { kind: "missing" };
  if (run.name === null) return { kind: "starting", run };
  return { kind: "ready", run, runDir: runDirOf(run.cwd, run.name) };
};

export const requireReadyRun = async (
  c: Context,
  deps: Readonly<{ storage: IStorage }>,
): Promise<ReadyRun | Response> => {
  const page = await findViewedRun(deps.storage, c.req.param("id") ?? "");
  if (page.kind === "missing") return c.text("not found", 404);
  if (page.kind === "starting") return c.text("run has no name yet", 409);
  return page;
};

type NodeRuns = Readonly<Record<string, NodeRun>>;

const STOPPED = new Set<NodeRun["status"]>(["failed", "interrupted", "cancelled"]);

// Each deepest node that failed, was interrupted or was cancelled, in run order. Stop interrupts
// only the step inside a loop and leaves the loop running, so running containers are searched too.
const listStoppedLeaves = (nodes: NodeRuns, parents: readonly string[]): readonly string[] =>
  Object.entries(nodes).flatMap(([id, run]) => {
    if (!STOPPED.has(run.status) && run.status !== "running") return [];
    const inside = listStoppedLeaves(run.nodes ?? {}, [...parents, id]);
    if (inside.length > 0) return inside;
    return STOPPED.has(run.status) ? [nodePath(parents, id)] : [];
  });

// The step a run stopped at, under its dotted path such as "review-loop.code-review". An
// allowFailure node, such as the retro that runs after every failure, is named only when nothing
// else stopped.
const findStoppedLeaf = (nodes: NodeRuns, workflow: Workflow | null): string | null => {
  const optional = new Set(workflow?.nodes.filter((node) => node.allowFailure).map(({ id }) => id));
  const required = Object.fromEntries(Object.entries(nodes).filter(([id]) => !optional.has(id)));
  return listStoppedLeaves(required, []).at(-1) ?? listStoppedLeaves(nodes, []).at(-1) ?? null;
};

const findStopReason = (nodes: NodeRuns, stopped: string | null): string | null => {
  const path = stopped?.split(".") ?? [];
  const run = findNodeRuns(nodes, path.slice(0, -1))[path.at(-1) ?? ""];
  return run?.status === "failed" ? (reasonOf(run)?.trim().split("\n")[0] ?? null) : null;
};

const promptOf = (inputs: WorkflowRun["inputs"]): string | null => {
  const text = inputs.prompt ?? inputs.task;
  return typeof text === "string" ? text : null;
};

const isHttps = (url: string): boolean => url.startsWith("https://");

// pr-fix runs from before pr-triage listed a pull-request artifact: its output names the PR.
const TriageOutputSchema = z.object({ pr: z.object({ url: z.string().refine(isHttps) }) });

export const PR_NUMBER = /\/(?:pull|pull-requests)\/(\d+)/;

const linkTo = (url: string, name: string): readonly RunPullRequest[] => {
  const number = PR_NUMBER.exec(url)?.[1];
  return number === undefined
    ? []
    : [{ repo: pullRequestRepo(url) ?? name, number: Number(number), url }];
};

// What PATTERN captures on the prompt's last such line: the GitHub Action adds its lines at the end.
const readLastLine = (prompt: string, pattern: RegExp): string | undefined =>
  [...prompt.matchAll(pattern)].at(-1)?.[1];

const PULL_REQUEST_LINE = /^Pull request: (\S+)\s*$/gim;

// The pull request a run was asked to work on, before a step names one: its pr input, or the line a
// /yok comment adds to its prompt.
const listAskedPullRequests = (inputs: WorkflowRun["inputs"]): readonly RunPullRequest[] => {
  const url =
    typeof inputs.pr === "string"
      ? inputs.pr
      : readLastLine(promptOf(inputs) ?? "", PULL_REQUEST_LINE);
  return url === undefined || !isHttps(url) ? [] : linkTo(url, url);
};

// The newest link per repo: a later node's link for the same repo replaces the earlier one.
export const listPullRequestLinks = (state: State): readonly RunPullRequest[] => {
  const listed = listArtifactsNewestFirst("pull-request", state.nodeRuns).flatMap((ref) =>
    "url" in ref && isHttps(ref.url) ? [ref] : [],
  );
  const triaged = TriageOutputSchema.safeParse(state.nodeRuns["pr-triage"]?.output).data?.pr.url;
  const refs =
    listed.length === 0 && triaged !== undefined ? [{ url: triaged, name: triaged }] : listed;
  const links = refs.flatMap(({ url, name }) => linkTo(url, name));
  return links.filter((link, at) => links.findIndex(({ repo }) => repo === link.repo) === at);
};

type LoopPlace = Pick<RunSummary, "loop" | "round">;
const NO_LOOP: LoopPlace = { loop: null, round: null };

const findLoop = (nodes: NodeRuns, path: readonly string[], depth = 1): LoopPlace => {
  const run = nodes[path[depth - 1] ?? ""];
  if (run === undefined) return NO_LOOP;
  if (run.nodeType !== "loop") return findLoop(run.nodes ?? {}, path, depth + 1);
  return { loop: path.slice(0, depth).join("."), round: run.iteration ?? null };
};

const UNLINKED: StartedBy = {
  user: null,
  name: "unlinked Slack member",
  login: null,
  githubId: null,
  email: null,
};

export type UsersById = Readonly<Record<string, User>>;

export const usersById = async (storage: IStorage): Promise<UsersById> =>
  Object.fromEntries(await storage.users.list());

// A user removed since still shows by id, so the run keeps an owner.
const resolveStartedBy = (run: WorkflowRun, users: UsersById): StartedBy | null => {
  const { user } = run;
  if (user === undefined) return run.source === "slack" ? UNLINKED : null;
  const found = users[user];
  if (found === undefined) return { ...UNLINKED, user, name: user };
  return {
    user,
    name: found.name,
    login: found.accounts.github?.login ?? null,
    githubId: found.accounts.github?.id ?? null,
    email: found.email === "" ? null : found.email,
  };
};

// by is a yok user id, GitHub login, GitHub id or email, compared without case.
export const ownerMatches = (owner: StartedBy | null, by: string): boolean => {
  if (owner === null) return false;
  const wanted = by.toLowerCase();
  return [owner.user, owner.login, owner.email, owner.githubId?.toString()].some(
    (key) => key?.toLowerCase() === wanted,
  );
};

const listNodeRuns = (runs: NodeRuns): readonly NodeRun[] =>
  Object.values(runs).flatMap((run) => [run, ...listNodeRuns(run.nodes ?? {})]);

// The retro runs last and tells of yok's own faults, not of what the run came to.
const findLastSummary = (runs: NodeRuns): string | null =>
  listNodeRuns(runs)
    .filter(({ summary, stage }) => summary !== undefined && stage !== "retro")
    .toSorted((a, b) => (a.completedAt ?? "").localeCompare(b.completedAt ?? ""))
    .at(-1)?.summary ?? null;

const isOnlyOrder = (type: string): boolean => type === "group" || type === "parallel";

// The step paths of a run whose folder holds no workflow file, from the steps it started.
const listRunPaths = (runs: NodeRuns, parents: readonly string[] = []): readonly string[] =>
  Object.entries(runs).flatMap(([id, run]) => {
    const path = [...parents, id];
    return isOnlyOrder(run.nodeType) ? listRunPaths(run.nodes ?? {}, path) : [path.join(".")];
  });

// Whether the step at PATH is behind the run: ended, or passed over with the group it is in.
const isFinished = (runs: NodeRuns, [id = "", ...inside]: readonly string[]): boolean => {
  const run = runs[id];
  if (run === undefined) return false;
  const next = run.nodes?.[inside[0] ?? ""];
  if (inside.length > 0 && next !== undefined) return isFinished(run.nodes ?? {}, inside);
  if (inside.length > 0) return run.status === "skipped" || run.status === "completed";
  return run.status !== "running";
};

// Whether one of two step paths is the other or stands inside it.
const isAlong = (a: string, b: string): boolean => `${a}.`.startsWith(`${b}.`) || isInside(b, a);

const shortenHome = (path: string): string => {
  const home = homedir();
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
};

// A run starts out with the project's own folder as its one repository, until a step makes worktrees.
const listWorktrees = ({ workspace }: State, cwd: string): readonly RunWorktree[] =>
  Object.entries(workspace.repositories)
    .filter(([, { path }]) => path !== cwd)
    .map(([repo, { path, git }]) => ({
      repo,
      branch: git.branch,
      base: git.baseBranch,
      path,
      shownPath: shortenHome(path),
    }));

// open: a hook waits for an answer. sent: somebody answered, and the hook handed it to the agent or
// still lives to. lost: the hook died with the answer.
export const readAnswering = (blocker: Blocker | null): RunSummary["answering"] => {
  if (blocker?.reason !== "question" || blocker.details.waiting === undefined) return null;
  const { waiting, submitted, delivered } = blocker.details;
  const isWaiting = isStillRunning(waiting.pid, Date.parse(waiting.since));
  if (submitted === undefined) return isWaiting ? "open" : null;
  return delivered !== undefined || isWaiting ? "sent" : "lost";
};

// The hook that waits for an answer is also what replies, so with none waiting nothing will.
const findAutoReplyAt = (blocker: Blocker | null, { values }: SavedPolicies): string | null =>
  blocker !== null && readAnswering(blocker) === "open"
    ? (readQuestionDeadline(values, blocker.since)?.toISOString() ?? null)
    : null;

// agentAlive is null when tmux was not asked, as for a run that is no longer live.
export const summarizeRun = (
  run: WorkflowRun,
  files: RunFiles,
  agentAlive: boolean | null,
  users: UsersById,
): RunSummary => {
  const asked = listAskedPullRequests(run.inputs);
  const base = {
    id: run.id,
    name: run.name,
    workflow: run.workflow,
    project: run.project,
    folder: basename(run.cwd),
    cwd: run.cwd,
    prompt: promptOf(run.inputs),
    steps: {
      done: 0,
      total: files.workflow === null ? null : listStepPaths(files.workflow.nodes).length,
      stoppedAt: null,
    },
    current: null,
    agent: null,
    tier: null,
    model: null,
    blocker: null,
    answering: null,
    autoReplyAt: null,
    startedAt: run.createdAt,
    completedAt: null,
    pr: asked[0]?.url ?? null,
    pullRequests: asked,
    isMarkedMerged: false,
    repositories: [],
    worktrees: [],
    result: null,
    source:
      run.source === undefined || run.source === "api" || run.source === "chat" ? null : run.source,
    ...NO_LOOP,
    policies: run.policies ?? resolvePolicies({}),
    startedBy: resolveStartedBy(run, users),
  };
  if (run.name === null) return { ...base, status: "starting" };
  const { state } = files;
  if (state === null) return { ...base, status: files.hasRunDir ? "unreadable" : "missing" };
  const paths = files.workflow === null ? null : listStepPaths(files.workflow.nodes);
  const done = (paths ?? listRunPaths(state.nodeRuns)).filter((path) =>
    isFinished(state.nodeRuns, path.split(".")),
  ).length;
  const leaf = findRunningLeaf(state.nodeRuns);
  const isGone =
    isRunLive(state.status) && agentAlive === false && findTriggerWait(state) === undefined;
  const status = isGone ? "gone" : state.status;
  const blocker = status === "blocked" ? (state.blockers.at(-1) ?? null) : null;
  const stopped =
    state.status === "failed" || state.status === "cancelled"
      ? findStoppedLeaf(state.nodeRuns, files.workflow)
      : null;
  const current = stopped ?? leaf?.path ?? null;
  const opened = listPullRequestLinks(state);
  const pullRequests = opened.length > 0 ? opened : asked;
  const policies = state.policies ?? base.policies;
  const at = stopped === null ? -1 : (paths ?? []).findIndex((path) => isAlong(path, stopped));
  return {
    ...base,
    status,
    steps: { ...base.steps, done, stoppedAt: at === -1 ? null : at + 1 },
    current,
    agent: leaf?.run.agentState?.agent ?? null,
    tier: leaf?.run.agentState?.tier ?? null,
    model: leaf?.run.agentState?.model ?? null,
    blocker,
    answering: readAnswering(blocker),
    autoReplyAt: findAutoReplyAt(blocker, policies),
    startedAt: state.startedAt,
    completedAt: state.completedAt,
    pr: pullRequests[0]?.url ?? null,
    pullRequests,
    isMarkedMerged: isMarkedMerged(state.nodeRuns),
    repositories: Object.keys(state.workspace.repositories),
    worktrees: listWorktrees(state, run.cwd),
    result:
      state.status === "completed"
        ? findLastSummary(state.nodeRuns)
        : findStopReason(state.nodeRuns, stopped),
    ...(current === null ? NO_LOOP : findLoop(state.nodeRuns, current.split("."))),
    policies,
  };
};

// By run folder. init copies workflow.yaml once and nothing rewrites it, and a finished run's state
// changes again only through a retry, so the list reads neither twice. A retry and yok rm forget
// the folder here: after yok rm, a new run can take the same name and folder.
const workflows = new Map<string, Workflow>();
const finishedRuns = new Map<string, RunFiles>();

export const forgetFinishedRun = (runDir: string): void => {
  finishedRuns.delete(runDir);
  workflows.delete(runDir);
};

const readWorkflowOnce = async (runDir: string): Promise<Workflow | null> => {
  const kept = workflows.get(runDir);
  if (kept !== undefined) return kept;
  const workflow = await readWorkflowFile(join(runDir, "workflow.yaml")).catch(() => null);
  if (workflow !== null) workflows.set(runDir, workflow);
  return workflow;
};

export const readRunFiles = async (storage: IStorage, run: WorkflowRun): Promise<RunFiles> => {
  if (run.name === null) {
    // no run folder yet, so its workflow is read where it starts from
    const workflow = await readWorkflowFile(run.workflowPath).catch(() => null);
    return { state: null, workflow, hasRunDir: false };
  }
  const runDir = runDirOf(run.cwd, run.name);
  const kept = finishedRuns.get(runDir);
  if (kept !== undefined) return kept;
  const [state, workflow, hasRunDir] = await Promise.all([
    readStateOrNull(storage, run.id),
    readWorkflowOnce(runDir),
    stat(runDir).then(
      (found) => found.isDirectory(),
      () => false,
    ),
  ]);
  const files = { state, workflow, hasRunDir };
  if (state !== null && !isRunLive(state.status)) finishedRuns.set(runDir, files);
  return files;
};

// Only a live run asks tmux, so a long history costs no terminal calls.
const summarizeLive = async (
  storage: IStorage,
  run: WorkflowRun,
  host: ITerminalHost,
  users: UsersById,
): Promise<RunSummary> => {
  const files = await readRunFiles(storage, run);
  const live = files.state !== null && isRunLive(files.state.status);
  return summarizeRun(run, files, live ? await isAgentAlive(run, host) : null, users);
};

export const listRunSummaries = async (
  storage: IStorage,
  host: ITerminalHost,
): Promise<readonly RunSummary[]> => {
  // a chat is a run only underneath: it shows on the Chats page alone
  const runs = (await storage.runs.listRuns())
    .filter(({ source }) => source !== "chat")
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const users = await usersById(storage);
  return Promise.all(runs.map((run) => summarizeLive(storage, run, host, users)));
};

export type Step = Readonly<{
  id: string;
  path: string;
  type: string;
  status: NodeRun["status"] | "pending";
  startedAt: string | null;
  completedAt: string | null;
  iteration: number | null;
  // how many rounds a loop may run; null for anything but a loop
  maxRounds: number | null;
  reason: string | null;
  // what the step said came of it, in one sentence
  summary: string | null;
  // a loop's finished rounds, oldest first; its current round is its children
  rounds: readonly StepRound[];
  children: readonly Step[];
}>;

export type StepRound = Readonly<{
  number: number;
  steps: readonly Step[];
}>;

// inner: the finished rounds of the loops inside this round, by their paths.
type PastRound = Readonly<{ number: number; nodes: NodeRuns; inner: RoundsByLoop }>;
export type RoundsByLoop = ReadonlyMap<string, readonly PastRound[]>;

const NO_ROUNDS: RoundsByLoop = new Map();

const isInside = (path: string, loop: string): boolean => path.startsWith(`${loop}.`);

const forgetLoop = (rounds: RoundsByLoop, path: string): RoundsByLoop =>
  new Map([...rounds].filter(([loop]) => loop !== path && !isInside(loop, path)));

const endRound = (
  rounds: RoundsByLoop,
  { nodeId, payload }: z.infer<typeof NodeIteratedEvent>,
  nodeRuns: NodeRuns,
): RoundsByLoop => {
  const parents = payload.parents ?? [];
  const path = nodePath(parents, nodeId);
  const ended = {
    number: payload.iteration - 1,
    nodes: findNodeRuns(nodeRuns, [...parents, nodeId]),
    inner: new Map([...rounds].filter(([loop]) => isInside(loop, path))),
  };
  return new Map([...forgetLoop(rounds, path), [path, [...(rounds.get(path) ?? []), ended]]]);
};

// Each loop's finished rounds, by the loop's path. node.iterated empties the loop, so its steps are
// read from the state just before that event. A loop that starts again forgets its older rounds, and
// a round that ends takes the rounds of the loops inside it along.
export const foldRounds = (events: readonly Event[], state: State): RoundsByLoop => {
  let rounds = NO_ROUNDS;
  let current: State = { ...state, nodeRuns: {} };
  for (const event of events) {
    if (!event.type.startsWith("workflow.node.")) continue;
    const started = NodeStartedEvent.safeParse(event);
    if (event.type === "workflow.node.started" && started.success) {
      const { nodeId, payload } = started.data;
      rounds = forgetLoop(rounds, nodePath(payload.parents ?? [], nodeId));
    }
    const iterated = NodeIteratedEvent.safeParse(event);
    if (event.type === "workflow.node.iterated" && iterated.success) {
      rounds = endRound(rounds, iterated.data, current.nodeRuns);
    }
    current = builtInHandlers[event.type]?.(current, event) ?? current;
  }
  return rounds;
};

export const skipReason = (output: unknown): string | null => {
  const skip = SkipOutputSchema.safeParse(output);
  if (!skip.success) return null;
  if (skip.data.reason === "when-false")
    return `condition was false: ${skip.data.proof.expression}`;
  if (skip.data.reason === "dependency-skipped") {
    return `skipped because ${skip.data.proof.dependencies.join(", ")} were skipped`;
  }
  if (skip.data.reason === "user-skipped") return "skipped by you";
  return "no case matched";
};

const reasonOf = (run: NodeRun | undefined): string | null => {
  if (run?.status === "skipped") return skipReason(run.output);
  if (run?.status !== "failed" && run?.status !== "cancelled") return null;
  const error = z.object({ message: z.string() }).safeParse(run.output);
  return error.success ? error.data.message : null;
};

type StepNode = Readonly<{
  id: string;
  type: string;
  maxRounds: number | null;
}>;
type StepInside = Readonly<{ rounds: readonly StepRound[]; children: readonly Step[] }>;

const toStep = (
  node: StepNode,
  path: readonly string[],
  run: NodeRun | undefined,
  { rounds, children }: StepInside,
): Step => ({
  ...node,
  path: path.join("."),
  status: run?.status ?? "pending",
  startedAt: run?.startedAt ?? null,
  completedAt: run?.completedAt ?? null,
  iteration: run?.iteration ?? null,
  reason: reasonOf(run),
  summary: run?.summary ?? null,
  rounds,
  children,
});

const listRounds = (
  nodes: readonly WorkflowNode[] | null,
  path: readonly string[],
  rounds: RoundsByLoop,
): readonly StepRound[] =>
  (rounds.get(path.join(".")) ?? []).map((round) => ({
    number: round.number,
    steps: listSteps(nodes, round.nodes, path, round.inner).filter(
      (step) => step.status !== "pending",
    ),
  }));

const caseNodes = (
  node: WorkflowNode,
  run: NodeRun | undefined,
): readonly WorkflowNode[] | null => {
  if (node.type === "loop") return node.nodes;
  if (node.type !== "switch") return null;
  if (run?.branch === undefined) return [];
  if (run.branch === "default") return node.default ?? [];
  return node.cases.find((c) => c.id === run.branch)?.nodes ?? [];
};

// A group is no step of its own, so what ended it is told on its steps: skipped with it, or, when it
// failed with a reason none of them has, by the last one that ran.
const tellOnSteps = (steps: readonly Step[], run: NodeRun | undefined): readonly Step[] => {
  const reason = reasonOf(run);
  if (run?.status === "skipped") {
    return steps.map((step) =>
      step.status === "pending" ? { ...step, status: "skipped", reason } : step,
    );
  }
  if (reason === null || steps.some((step) => step.reason !== null)) return steps;
  const last = steps.findLast((step) => step.status !== "pending") ?? steps[0];
  return steps.map((step) => (step === last ? { ...step, reason } : step));
};

// The run folder holds no copy of an included file, and a run started before written order holds
// a workflow.yaml that no longer parses, so their steps come from state alone.
const stepsFromRuns = (
  runs: NodeRuns,
  parents: readonly string[],
  rounds: RoundsByLoop,
): readonly Step[] =>
  Object.entries(runs).flatMap(([id, run]) => {
    const path = [...parents, id];
    if (isOnlyOrder(run.nodeType)) {
      return tellOnSteps(stepsFromRuns(run.nodes ?? {}, path, rounds), run);
    }
    const node = { id, type: run.nodeType, maxRounds: null };
    return toStep(node, path, run, {
      rounds: listRounds(null, path, rounds),
      children: stepsFromRuns(run.nodes ?? {}, path, rounds),
    });
  });

// The steps NODES lists, in written order, a group's in its place; with no nodes, the steps the runs
// hold.
export const listSteps = (
  nodes: readonly WorkflowNode[] | null,
  runs: NodeRuns,
  parents: readonly string[] = [],
  rounds: RoundsByLoop = NO_ROUNDS,
): readonly Step[] => {
  if (nodes === null) return stepsFromRuns(runs, parents, rounds);
  return nodes.flatMap((node) => {
    const run = runs[node.id];
    const path = [...parents, node.id];
    if (node.type === "group" || node.type === "parallel") {
      return tellOnSteps(listSteps(node.nodes, run?.nodes ?? {}, path, rounds), run);
    }
    const inside = caseNodes(node, run);
    const maxRounds = node.type === "loop" ? node.maxIterations : null;
    return toStep({ id: node.id, type: node.type, maxRounds }, path, run, {
      rounds: listRounds(inside, path, rounds),
      children: listSteps(inside, run?.nodes ?? {}, path, rounds),
    });
  });
};
