import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { readWorkflowFile, type Workflow, type WorkflowNode } from "@yok/core";
import type {
  Blocker,
  IStorage,
  ITerminalHost,
  NodeRun,
  SavedPolicies,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { runDirOf, SkipOutputSchema, StateSchema } from "@yok/sdk";
import {
  findNewestArtifacts,
  findRunningLeaf,
  findTriggerWait,
  isRunLive,
  nodePath,
  resolvePolicies,
  type User,
} from "@yok/sdk/internal";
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

export type RunSummary = Readonly<{
  id: string;
  name: string | null;
  workflow: string;
  project: string;
  folder: string;
  cwd: string;
  prompt: string | null;
  status: RunStatus;
  steps: Readonly<{ done: number; total: number | null }>;
  current: string | null;
  agent: string | null;
  tier: string | null;
  model: string | null;
  blocker: Blocker | null;
  startedAt: string;
  completedAt: string | null;
  pr: string | null;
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

const promptOf = (inputs: WorkflowRun["inputs"]): string | null => {
  const text = inputs.prompt ?? inputs.task;
  return typeof text === "string" ? text : null;
};

const isHttps = (url: string): boolean => url.startsWith("https://");

// pr-fix runs from before pr-triage listed a pull-request artifact: its output names the PR.
const TriageOutputSchema = z.object({ pr: z.object({ url: z.string().refine(isHttps) }) });

// https only, since the page links it.
const findPr = (state: State): string | null =>
  findNewestArtifacts("pull-request", state.nodeRuns)
    .flatMap((ref) => ("url" in ref && isHttps(ref.url) ? [ref.url] : []))
    .at(0) ??
  TriageOutputSchema.safeParse(state.nodeRuns["pr-triage"]?.output).data?.pr.url ??
  null;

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

// agentAlive is null when tmux was not asked, as for a run that is no longer live.
export const summarizeRun = (
  run: WorkflowRun,
  files: RunFiles,
  agentAlive: boolean | null,
  users: UsersById,
): RunSummary => {
  const base = {
    id: run.id,
    name: run.name,
    workflow: run.workflow,
    project: run.project,
    folder: basename(run.cwd),
    cwd: run.cwd,
    prompt: promptOf(run.inputs),
    steps: { done: 0, total: files.workflow?.nodes.length ?? null },
    current: null,
    agent: null,
    tier: null,
    model: null,
    blocker: null,
    startedAt: run.createdAt,
    completedAt: null,
    pr: null,
    policies: run.policies ?? resolvePolicies({}),
    startedBy: resolveStartedBy(run, users),
  };
  if (run.name === null) return { ...base, status: "starting" };
  const { state } = files;
  if (state === null) return { ...base, status: files.hasRunDir ? "unreadable" : "missing" };
  const finished = Object.values(state.nodeRuns).filter((node) => node.status !== "running");
  const leaf = findRunningLeaf(state.nodeRuns);
  const isGone =
    isRunLive(state.status) && agentAlive === false && findTriggerWait(state) === undefined;
  const status = isGone ? "gone" : state.status;
  const stoppedAt =
    state.status === "failed" || state.status === "cancelled"
      ? findStoppedLeaf(state.nodeRuns, files.workflow)
      : null;
  return {
    ...base,
    status,
    steps: { ...base.steps, done: finished.length },
    current: stoppedAt ?? leaf?.path ?? null,
    agent: leaf?.run.agentState?.agent ?? null,
    tier: leaf?.run.agentState?.tier ?? null,
    model: leaf?.run.agentState?.model ?? null,
    blocker: status === "blocked" ? (state.blockers.at(-1) ?? null) : null,
    startedAt: state.startedAt,
    completedAt: state.completedAt,
    pr: findPr(state),
    policies: state.policies ?? base.policies,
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
  if (run.name === null) return { state: null, workflow: null, hasRunDir: false };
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
  const runs = [...(await storage.runs.listRuns())].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
  const users = await usersById(storage);
  return Promise.all(runs.map((run) => summarizeLive(storage, run, host, users)));
};

export type Step = Readonly<{
  id: string;
  path: string;
  type: string;
  stage: string | null;
  status: NodeRun["status"] | "pending";
  startedAt: string | null;
  completedAt: string | null;
  iteration: number | null;
  agent: string | null;
  tier: string | null;
  model: string | null;
  artifacts: readonly string[];
  reason: string | null;
  output: string | null;
  children: readonly Step[];
}>;

const OUTPUT_LIMIT = 4000;

const skipReason = (output: unknown): string | null => {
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

// A step's output can be a whole PR body; the cut keeps the page light.
const outputOf = (run: NodeRun | undefined): string | null => {
  if (run?.status !== "completed" || run.output === undefined) return null;
  const text = typeof run.output === "string" ? run.output : JSON.stringify(run.output, null, 2);
  return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}…` : text;
};

type StepNode = Readonly<{ id: string; type: string; stage: string | null }>;

const toStep = (
  node: StepNode,
  path: readonly string[],
  run: NodeRun | undefined,
  children: readonly Step[],
): Step => ({
  ...node,
  path: path.join("."),
  status: run?.status ?? "pending",
  startedAt: run?.startedAt ?? null,
  completedAt: run?.completedAt ?? null,
  iteration: run?.iteration ?? null,
  agent: run?.agentState?.agent ?? null,
  tier: run?.agentState?.tier ?? null,
  model: run?.agentState?.model ?? null,
  artifacts:
    run?.artifacts.flatMap((artifact) => ("path" in artifact ? [artifact.path] : [])) ?? [],
  reason: reasonOf(run),
  output: outputOf(run),
  children,
});

const caseNodes = (
  node: WorkflowNode,
  run: NodeRun | undefined,
): readonly WorkflowNode[] | null => {
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") return node.nodes;
  if (node.type !== "switch") return null;
  if (run?.branch === undefined) return [];
  if (run.branch === "default") return node.default ?? [];
  return node.cases.find((c) => c.id === run.branch)?.nodes ?? [];
};

// The run folder holds no copy of an included file, and a run started before written order holds
// a workflow.yaml that no longer parses, so their steps come from state alone.
const stepsFromRuns = (runs: NodeRuns, parents: readonly string[]): readonly Step[] =>
  Object.entries(runs).map(([id, run]) => {
    const path = [...parents, id];
    const node = { id, type: run.nodeType, stage: null };
    return toStep(node, path, run, stepsFromRuns(run.nodes ?? {}, path));
  });

// The steps NODES lists, in written order; with no nodes, the steps the runs hold.
export const listSteps = (
  nodes: readonly WorkflowNode[] | null,
  runs: NodeRuns,
  parents: readonly string[] = [],
): readonly Step[] => {
  if (nodes === null) return stepsFromRuns(runs, parents);
  return nodes.map((node) => {
    const run = runs[node.id];
    const path = [...parents, node.id];
    const children = listSteps(caseNodes(node, run), run?.nodes ?? {}, path);
    const stage = node.type === "agent" ? (node.stage ?? null) : null;
    return toStep({ id: node.id, type: node.type, stage }, path, run, children);
  });
};
