import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type AgentAdapter,
  type AgentType,
  AgentTypeSchema,
  type ArtifactRef,
  type CheckoutConfig,
  type Config,
  type ContextOutput,
  createGit,
  type EmitInput,
  type EnvLayer,
  type Event,
  type EventHandlerRefs,
  eventError,
  type FileArtifact,
  type IAgentProvider,
  type IGit,
  type ILogger,
  type IStorage,
  type ITerminal,
  type JsonObject,
  type JsonValue,
  loadEnv,
  loadRecordedConfig,
  loadRunConfig,
  loadStartConfig,
  NodeIteratedEvent,
  type NodeRun,
  NodeStartedEvent,
  type Policies,
  type ResolvedTiers,
  type Result,
  type RunRef,
  readPolicies,
  runDirOf,
  type SessionRef,
  SessionRefSchema,
  SlugSchema,
  type State,
  SUBSCRIBER_TIMEOUT_S,
  type SubscriberEntry,
  type SubscriberRef,
  type SubscriberRefs,
  type Subscribers,
  stackOf,
  type VerifierRun,
  type WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  appendRunEventIf,
  createState,
  type DoneStatus,
  findApproval,
  findNodeRuns,
  findRunningLeaf as findRunningNode,
  foldModelSwitch,
  isRunLive,
  nodePath,
  type ProgressAttachments,
  type PullRequestUpdate,
  processEnv,
  type StartRunRequest,
  type StepOutcome,
  type StepReport,
  syncState,
  uniqueNames,
  VERSION,
  workflowSessions,
} from "@yok/sdk/internal";
import * as z from "zod";
import { unwrap } from "./agents/common.ts";
import { buildNotifierSubscribers, pickNotifier } from "./notifier-subscriber.ts";
import { PLAN_PAGE_PATH, writePlanPage } from "./plan-page.ts";
import { type AgentMode, extensionPath, own } from "./stage.ts";
import {
  buildWaitingId,
  buildWaitingPayload,
  type ExecReport,
  storeFiredUpdate,
} from "./trigger-wait.ts";
import {
  checkSkips,
  compileRunWorkflow,
  compileWorkflow,
  listWorkflows,
  readWorkflowFile,
} from "./workflow/compile.ts";
import {
  type CompletionIssue,
  CompletionIssueSchema,
  findArtifactFileIssue,
  findConsumedArtifacts,
  findDefaultIssues,
  markArtifacts,
  readOutput,
  summaryIssues,
} from "./workflow/done.ts";
import { resolveValue } from "./workflow/evaluate.ts";
import { runStepLeaf } from "./workflow/exec.ts";
import {
  buildParentsField,
  type Decision,
  decideNext,
  type Emit,
  findRetryTargets,
  findRunningLeaf,
  findRunningLeaves,
  findStuckContainer,
  isLeaf,
  NeedsInputSchema,
  pickNodeTier,
  type RetryTarget,
  type RunningLeaf,
  type StartedLeaf,
} from "./workflow/next.ts";
import {
  type ContextNode,
  type NodeRecord,
  type PlanAgentNode,
  type PlanContextNode,
  type PlanNode,
  type WaitNode,
  type WorkflowAgent,
  WorkflowAgentSchema,
  WorkflowError,
  type WorkflowPlan,
} from "./workflow/types.ts";
import { artifactPaths, issuesOf, resolveArtifacts, runVerifiers } from "./workflow/verifiers.ts";

export type InitOptions = Readonly<{
  storage: IStorage;
  runId: string;
  name: string;
  git: IGit;
  log: ILogger;
  // the agent's terminal, when init runs inside one
  terminal?: ITerminal | undefined;
  // the provider of the agent in that terminal
  provider?: IAgentProvider | undefined;
  // the agents whose session yok can switch to another model between stages
  modelSwitchAgents: ReadonlySet<AgentType>;
  // the Slack thread the run's updates reply in
  notifyThread?: NotifyThread | undefined;
}>;

type NotifyThread = Readonly<{ threadId: string; channel?: string; user?: string }>;

// The Slack thread a run started from chat replies in. The server hands it to the run's first
// session as YOK_SLACK_THREAD, with the thread's channel and the requester laid over SLACK_CHANNEL_ID
// and SLACK_MEMBER_ID; init keeps all three in the run's events, which every later session reads.
export const notifyThreadFromEnv = (): NotifyThread | undefined => {
  const {
    YOK_SLACK_THREAD: threadId,
    SLACK_CHANNEL_ID: channel,
    SLACK_MEMBER_ID: user,
  } = processEnv();
  if (!threadId) return undefined;
  return { threadId, ...(channel ? { channel } : {}), ...(user ? { user } : {}) };
};

export const terminalName = (agent: string, runName: string, runId: string): string =>
  `${agent}-${runName}-${runId.slice(-4)}`;

const firstAgent = (run: WorkflowRun): AgentType => run.sessions[0]?.agent ?? "claude";

// A failed rename is only logged: the run works, its tmux session just keeps the old name.
const renameTerminal = async (run: WorkflowRun, options: InitOptions): Promise<void> => {
  const { terminal, storage, name, log } = options;
  if (terminal === undefined) return;
  const sessionName = terminalName(firstAgent(run), name, run.id);
  try {
    const renamed = await terminal.rename(sessionName);
    if (!renamed.ok) {
      log.warn({ runId: run.id, err: renamed.error }, "tmux session not renamed");
      return;
    }
    await storage.runs.setTerminal(run.id, sessionName);
  } catch (error) {
    log.warn({ runId: run.id, err: error }, "tmux session not renamed");
  }
};

// Claude (where /name is an alias) and Codex both run /rename at once, even mid-turn, instead of
// queueing it. pi has no /rename and is named by --name at launch. Like the tmux name, a session
// left unnamed is only logged.
const nameSession = async (run: WorkflowRun, options: InitOptions): Promise<void> => {
  const { terminal, provider, name, log } = options;
  if (terminal === undefined || provider === undefined || provider.type === "pi") return;
  try {
    const named = unwrap(await provider.sendMessage(terminal, `/rename ${name}`, undefined));
    if (named === "not-ready")
      log.warn({ runId: run.id }, "session not named: its input box is not free");
  } catch (error) {
    log.warn({ runId: run.id, err: error }, "session not named");
  }
};

type CheckedInit = Readonly<{
  run: WorkflowRun;
  eventHandlers: EventHandlerRefs;
  subscribers: SubscriberRefs;
  config: NonNullable<State["config"]>;
}>;

const resolveSubscriber = (entry: SubscriberEntry, base: string): SubscriberRef => {
  const blocking = entry.blocking ?? true;
  const fields = {
    name: entry.name,
    blocking,
    timeoutSeconds:
      entry.timeoutSeconds ?? SUBSCRIBER_TIMEOUT_S[blocking ? "blocking" : "detached"],
  };
  if ("module" in entry) {
    return { ...fields, module: resolve(base, entry.module), handler: entry.handler };
  }
  return { ...fields, command: entry.command, cwd: resolve(base, entry.cwd ?? ".") };
};

const resolveSubscribers = (subscribers: Subscribers, base: string): SubscriberRefs =>
  Object.fromEntries(
    Object.entries(subscribers).map(([type, list]) => [
      type,
      list.map((entry) => resolveSubscriber(entry, base)),
    ]),
  );

// A subscriber named twice for one event would run once: its call id would already exist.
const concatSubscribers = (first: SubscriberRefs, second: SubscriberRefs): SubscriberRefs => {
  const types = [...new Set([...Object.keys(first), ...Object.keys(second)])];
  return Object.fromEntries(
    types.map((type) => [type, [...(first[type] ?? []), ...(second[type] ?? [])]]),
  );
};

const mergeSubscribers = (
  first: SubscriberRefs,
  second: SubscriberRefs,
): Result<SubscriberRefs> => {
  const merged = concatSubscribers(first, second);
  const clash = Object.entries(merged).find(([, list]) => !uniqueNames(list));
  if (clash === undefined) return { ok: true, value: merged };
  return {
    ok: false,
    error: `subscribers for ${clash[0]}: the config and the workflow name the same subscriber`,
  };
};

// The workflow's notifier block replaces the config's whole. Relative paths resolve against the
// file that declares them.
export const freezeSubscribers = async (
  run: WorkflowRun,
  config: Config,
  root: string,
): Promise<Result<SubscriberRefs>> => {
  const workflow = await readWorkflowFile(run.workflowPath);
  const project = mergeSubscribers(
    resolveSubscribers(config.subscribers, root),
    resolveSubscribers(workflow.subscribers, dirname(run.workflowPath)),
  );
  if (!project.ok) return project;
  // The notifier's name is reserved from project subscribers, so it never clashes.
  const notifier = buildNotifierSubscribers(pickNotifier(workflow.notifier, config.notifier));
  return { ok: true, value: concatSubscribers(project.value, notifier) };
};

const frozenHandlers = (config: Config, root: string): EventHandlerRefs =>
  Object.fromEntries(
    Object.entries(config.eventHandlers).map(([type, list]) => [
      type,
      list.map((ref) => ({ ...ref, module: resolve(root, ref.module) })),
    ]),
  );

// The run's folder and first state. Nothing is stored yet, so a failure here leaves no run.
const fillRunDir = async (checked: CheckedInit, options: InitOptions): Promise<State> => {
  const { run, eventHandlers, subscribers, config } = checked;
  const dir = runDirOf(run.cwd, options.name);
  await copyFile(run.workflowPath, join(dir, "workflow.yaml"));
  return createState({
    runId: run.id,
    runDir: dir,
    version: VERSION,
    eventHandlers,
    subscribers,
    config,
    tiers: run.tiers,
    ...(run.policies === undefined ? {} : { policies: run.policies }),
    ...(run.skips === undefined ? {} : { skips: run.skips }),
  });
};

// The run's first events, stored once initRun has saved its name and first state.
const recordRunStart = async (run: WorkflowRun, options: InitOptions): Promise<State> => {
  const { storage, name } = options;
  const ref = { id: run.id, cwd: run.cwd, name };
  // Before workflow.started, whose notice is the notifier's first post: it finds the thread set.
  if (options.notifyThread !== undefined) {
    const seeded = await appendRunEvent(storage, ref, {
      type: "notification.thread.started",
      source: "orchestrate",
      payload: { provider: "slack", ...options.notifyThread },
    });
    if (!seeded.ok) throw new Error(seeded.error);
  }
  const appended = await appendRunEvent(storage, ref, {
    id: "workflow-started",
    type: "workflow.started",
    source: "orchestrate",
    payload: {
      workflow: run.workflow,
      inputs: run.inputs,
      activeSessions: workflowSessions(run.sessions),
    },
  });
  if (!appended.ok) throw new Error(appended.error);
  const { state } = appended.value;
  if (state === null) throw new Error(`run ${run.id} has no state after init`);
  options.log.debug({ runId: run.id, lastEventSeq: state.lastEventSeq }, "run started");
  return state;
};

// Every agent node the plan can run, inside every container and included workflow too.
const collectAgentNodes = (nodes: readonly PlanNode[]): readonly PlanAgentNode[] =>
  nodes.flatMap((node) => {
    switch (node.type) {
      case "agent":
        return [node];
      case "loop":
      case "parallel":
      case "group":
        return collectAgentNodes(node.nodes);
      case "include":
        return collectAgentNodes(node.plan.nodes);
      case "switch":
        return collectAgentNodes([...node.cases.flatMap((c) => c.nodes), ...(node.default ?? [])]);
      default:
        return [];
    }
  });

// The tiers a run switches its session between before each agent node; null when it never
// switches, because its agent cannot or because it was registered with no tiers.
const pickSwitchTiers = (
  agent: AgentType,
  tiers: ResolvedTiers | null,
  modelSwitchAgents: ReadonlySet<AgentType>,
): ResolvedTiers | null => (tiers !== null && modelSwitchAgents.has(agent) ? tiers : null);

// A run that switches models needs one for every agent node's tier, so a tier with none fails at
// init, not mid-run.
const checkNodeTiers = async (
  run: WorkflowRun,
  config: CheckoutConfig,
  modelSwitchAgents: ReadonlySet<AgentType>,
): Promise<Result<void>> => {
  const plan = await compileWorkflow(run.workflowPath, { cwd: run.cwd, config });
  const tiers = pickSwitchTiers(plan.agent, run.tiers, modelSwitchAgents);
  if (tiers === null) return { ok: true, value: undefined };
  const unmapped = new Set(
    collectAgentNodes(plan.nodes)
      .map((node) => pickNodeTier(node, tiers.default))
      .filter(({ tier }) => !Object.hasOwn(tiers.models, tier))
      .map(({ tier, setBy }) => `${setBy} has tier "${tier}"`),
  );
  if (unmapped.size === 0) return { ok: true, value: undefined };
  const names = Object.keys(tiers.models).join(", ") || "none";
  return { ok: false, error: `${[...unmapped].join(", ")}; the ${plan.agent} tiers are ${names}` };
};

const takenNameMessage = async (
  storage: IStorage,
  taken: WorkflowRun,
  name: string,
): Promise<string> => {
  const state = await storage.runs.readState(taken.id).catch(() => null);
  if (state === null) return `run ${name} already exists`;
  const node = findRunningNode(state.nodeRuns)?.path;
  const at = node === undefined ? "" : `, at ${node}`;
  const hint = isRunLive(state.status)
    ? `attach with \`yok attach ${name}\``
    : `resume it with \`yok resume ${name}\``;
  return `run ${name} already exists (${state.status}${at}); ${hint}`;
};

const checkInit = async (options: InitOptions): Promise<Result<CheckedInit>> => {
  const { storage, runId, name, git } = options;
  const parsed = SlugSchema.safeParse(name);
  if (!parsed.success) {
    return { ok: false, error: `invalid run name "${name}": ${z.prettifyError(parsed.error)}` };
  }
  const run = await storage.runs.findRun(runId);
  if (run === undefined) return { ok: false, error: `run ${runId} not found` };
  if (run.name !== null) {
    return { ok: false, error: `run ${runId} is already initialized as ${run.name}` };
  }
  // A name stays taken while a run of the same project holds it, whether or not its folder is left.
  const taken = (await storage.runs.findRunsByName(name)).find(
    (other) => other.project === run.project,
  );
  if (taken !== undefined)
    return { ok: false, error: await takenNameMessage(storage, taken, name) };
  if ((await git.repoRoot(run.cwd)) === null) {
    return { ok: false, error: `${run.cwd} is not inside a git repository` };
  }
  const loaded = await loadStartConfig(run.config, run.cwd);
  if (!loaded.ok) return loaded;
  const { config, path, root } = loaded.value;
  const subscribers = await freezeSubscribers(run, config, root);
  if (!subscribers.ok) return subscribers;
  const staged = await checkNodeTiers(run, loaded.value, options.modelSwitchAgents);
  if (!staged.ok) return staged;
  return {
    ok: true,
    value: {
      run,
      eventHandlers: frozenHandlers(config, root),
      subscribers: subscribers.value,
      config: { path, root },
    },
  };
};

export const initializeRun = async (
  options: InitOptions,
): Promise<Result<{ dir: string; state: State }>> => {
  const checked = await checkInit(options);
  if (!checked.ok) return checked;
  const { run } = checked.value;
  const dir = runDirOf(run.cwd, options.name);
  // done checks a step's output against artifacts/, which no state.json write makes any more
  await mkdir(join(dir, "artifacts"), { recursive: true });
  const first = await fillRunDir(checked.value, options).catch(async (error: unknown) => {
    // A half-built folder would hold a workflow.yaml no run owns.
    await rm(dir, { recursive: true, force: true });
    throw error;
  });
  // The project-and-name key decides a race the check lost. The folder may be the winner's, so
  // it stays.
  const claimed = await options.storage.runs.initRun(run.id, options.name, first);
  if (!claimed.ok) return claimed;
  const state = await recordRunStart(run, options).catch(async (error: unknown) => {
    // A named run with no start event could neither init again nor be removed.
    await options.storage.runs.releaseRun(run.id);
    await rm(dir, { recursive: true, force: true });
    throw error;
  });
  await renameTerminal(run, options);
  await nameSession(run, options);
  options.log.info({ runId: run.id, name: options.name, dir }, "run initialized");
  return { ok: true, value: { dir, state } };
};

// The server reads a linked session's file by its id, so an id that could name a path is refused.
const LinkedSessionSchema = SessionRefSchema.extend({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]+$/),
});

export const linkRunSession = async (
  options: Readonly<{ storage: IStorage; run: RunRef; agent: string; sessionId: string }>,
): Promise<Result<readonly SessionRef[]>> => {
  const { storage, run, agent, sessionId } = options;
  const session = LinkedSessionSchema.safeParse({ agent, sessionId });
  if (!session.success) return { ok: false, error: z.prettifyError(session.error) };
  await storage.runs.linkSession(run.id, session.data);
  const linked = await storage.runs.findRun(run.id);
  return { ok: true, value: linked?.sessions ?? [session.data] };
};

// Only an object's own keys are followed, so a path never reads into a string, an array or a
// prototype.
export const readStateKey = (state: State, key: string): Result<JsonValue> => {
  const found = key.split(".").reduce<JsonValue | undefined>((value, part) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    return Object.hasOwn(value, part) ? value[part] : undefined;
  }, z.json().parse(state));
  return found === undefined
    ? { ok: false, error: `run ${state.runName} has no ${key} in its state` }
    : { ok: true, value: found };
};

type LeafReply =
  | Readonly<{
      kind: "exec";
      nodeRunId: string;
      nodeId: string;
      mode: "inline" | "background";
      command: string;
    }>
  | Readonly<{
      kind: "stage";
      nodeRunId: string;
      nodeId: string;
      mode: AgentMode;
      // the tier a subagent runs on, when the run has tiers
      tier?: string;
      stage: string;
      skill: string;
      extension: string | null;
      // what the summary at done must cover, from the stage's SKILL.md
      summaryHint?: string;
      prompt?: string;
      input: JsonValue;
      variables: Readonly<Record<string, string>>;
      policies: Policies;
      done: string;
    }>
  | Readonly<{
      kind: "agent";
      nodeRunId: string;
      nodeId: string;
      mode: AgentMode;
      tier?: string;
      prompt: string;
      input: JsonValue;
      policies: Policies;
      done: string;
    }>;

export type StepReply =
  | Readonly<{ kind: "steps"; steps: readonly LeafReply[] }>
  | Readonly<{ kind: "context"; nodeRunId: string; nodeId: string; action: ContextNode["action"] }>
  | Exclude<Decision, { kind: "steps" | "context" }>;

type Call = Readonly<{
  command: "next" | "exec" | "done" | "resume" | "retry";
  input: JsonValue;
}>;

// Parsing gives the reply the type an event payload needs.
const replyOf = (outcome: Result<unknown, string | DoneError> | Error): JsonValue => {
  if (outcome instanceof Error) return eventError("error", outcome.message, stackOf(outcome));
  if (!outcome.ok) {
    const message =
      typeof outcome.error === "string" ? outcome.error : JSON.stringify(outcome.error, null, 2);
    return eventError("error", message, undefined);
  }
  return z.json().parse(outcome.value);
};

const doneStatusOf = (outcome: Result<StepReport, DoneError> | Error): DoneStatus => {
  if (outcome instanceof Error) return "error";
  if (outcome.ok) return outcome.value.status;
  if (outcome.error.kind === "validation") return "rejected";
  return outcome.error.kind === "verify-exhausted" ? "failed" : "error";
};

// Logged even when the call threw, so the log shows every step the skill took.
const logCall = async <T, E extends string | DoneError = string>(
  storage: IStorage,
  run: RunRef,
  call: Call,
  pending: Promise<Result<T, E>>,
  statusOf?: (outcome: Result<T, E> | Error) => DoneStatus,
): Promise<Result<T, E>> => {
  const outcome = await pending.catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)),
  );
  const status = statusOf === undefined ? {} : { status: statusOf(outcome) };
  const logged = await appendRunEvent(storage, run, {
    type: `orchestrate.${call.command}`,
    source: "orchestrate",
    payload: { input: call.input, output: replyOf(outcome), ...status },
  });
  if (outcome instanceof Error) throw outcome;
  if (!logged.ok) throw new Error(`orchestrate.${call.command} was not stored: ${logged.error}`);
  return outcome;
};
export const DoneErrorSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("input"),
    retryable: z.literal(true),
    flag: z.string(),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("validation"),
    retryable: z.literal(true),
    nodeRunId: z.string(),
    issues: z.array(CompletionIssueSchema).min(1),
  }),
  z.strictObject({
    kind: z.literal("verify-exhausted"),
    retryable: z.literal(false),
    nodeRunId: z.string(),
    issues: z.array(CompletionIssueSchema).min(1),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("not-running"),
    retryable: z.literal(false),
    nodeRunId: z.string(),
    message: z.string(),
  }),
  z.strictObject({
    kind: z.literal("configuration"),
    retryable: z.literal(false),
    code: z.string(),
    path: z.string(),
    message: z.string(),
  }),
  z.strictObject({ kind: z.literal("storage"), retryable: z.literal(false), message: z.string() }),
]);

export type DoneError = z.infer<typeof DoneErrorSchema>;

const readRunState = async (storage: IStorage, run: RunRef): Promise<State> => {
  const state = await syncState(storage, run.id);
  if (state === null) throw new Error(`run ${run.name} has no state; run orchestrate init first`);
  return state;
};

type RunDirRef = Pick<RunRef, "cwd" | "name">;

const loadRunPlan = async (run: RunDirRef, state: State): Promise<Result<WorkflowPlan>> => {
  const config = await loadRecordedConfig(state.config, run.cwd);
  return config.ok ? { ok: true, value: await compileRunWorkflow(run, config.value) } : config;
};

// yok run builds this once, so its doctor and the server see the same values.
export const loadStartEnv = async (
  config: string | null,
  cwd: string,
  workflow: EnvLayer & Readonly<{ agent: AgentType }>,
): Promise<Result<Record<string, string>>> => {
  const root = (await createGit().repoRoot(cwd)) ?? cwd;
  const checkout = await loadStartConfig(config, root);
  return checkout.ok ? loadEnv(checkout.value, workflow, root) : checkout;
};

// Read afresh, so a session started mid-run sees the same files the first one did, edits included.
export const loadSessionEnv = async (
  storage: IStorage,
  run: RunRef,
  agent: AgentType,
): Promise<Result<Record<string, string>>> => {
  const config = await loadRunConfig(run, storage);
  if (!config.ok) return config;
  const plan = await compileRunWorkflow(run, config.value);
  return loadEnv(config.value, { ...plan, agent }, run.cwd);
};

// alone: the only node open, so an exec or wait may run in the foreground
const buildLeafReply = (
  leaf: StartedLeaf,
  run: RunRef,
  options: CheckoutConfig,
  policies: Policies,
  alone: boolean,
): LeafReply => {
  const { node, nodeRunId, input, variables, runsOn } = leaf;
  if (node.type !== "agent") {
    const own = node.type === "exec" ? node.mode : "inline";
    return {
      kind: "exec",
      nodeRunId,
      nodeId: node.id,
      mode: alone ? own : "background",
      command: orchestrateLine({ verb: "exec", run, nodeRunId }),
    };
  }
  const done = orchestrateLine({ verb: "done", run, nodeRunId });
  const launch =
    runsOn?.mode !== "subagent"
      ? { mode: "inline" as const }
      : { mode: runsOn.mode, ...(runsOn.tier === null ? {} : { tier: runsOn.tier }) };
  if (node.stage === undefined) {
    const prompt = node.prompt ?? "";
    return { kind: "agent", nodeRunId, nodeId: node.id, ...launch, prompt, input, policies, done };
  }
  const extension = extensionPath(options.config, node.stage.name);
  return {
    kind: "stage",
    nodeRunId,
    nodeId: node.id,
    ...launch,
    stage: node.stage.ref,
    skill: node.stage.skill,
    extension: extension === undefined ? null : join(options.root, extension),
    ...(node.stage.summary === undefined ? {} : { summaryHint: node.stage.summary }),
    ...(node.prompt === undefined ? {} : { prompt: node.prompt }),
    input,
    variables,
    policies,
    done,
  };
};

// Background work first, so it is going before the session starts its own node.
const rankLaunch = (reply: LeafReply): number => {
  if (reply.kind === "exec") return 0;
  return reply.mode === "subagent" ? 1 : 2;
};

const buildReply = (
  decision: Decision,
  run: RunRef,
  options: CheckoutConfig,
  policies: Policies,
): StepReply => {
  if (decision.kind === "context") {
    const { node, nodeRunId } = decision;
    return { kind: "context", nodeRunId, nodeId: node.id, action: node.action };
  }
  if (decision.kind !== "steps") return decision;
  const alone = decision.steps.length === 1 && !decision.othersRunning;
  const steps = decision.steps
    .map((leaf) => buildLeafReply(leaf, run, options, policies, alone))
    .toSorted((a, b) => rankLaunch(a) - rankLaunch(b));
  return { kind: "steps", steps };
};

// What `next` needs to know about each agent: whether it can switch models, start subagents, and
// run several nodes at once.
export type AgentAbilities = Readonly<
  Record<WorkflowAgent, Pick<AgentAdapter, "contextSteps" | "subagents" | "parallelSteps">>
>;

const walkToNextStep = async (
  storage: IStorage,
  run: RunRef,
  abilities: AgentAbilities,
): Promise<Result<StepReply>> => {
  const [state, events] = await Promise.all([
    readRunState(storage, run),
    storage.runs.readEvents(run.id),
  ]);
  const config = await loadRecordedConfig(state.config, run.cwd);
  if (!config.ok) return config;
  const compiled = await compileRunWorkflow(run, config.value);
  // A chat runs on the agent the person picked, whatever its workflow names.
  const session = WorkflowAgentSchema.safeParse(state.activeSessions.at(-1)?.agent);
  const plan = { ...compiled, agent: session.data ?? compiled.agent };
  const emit: Emit = async (_state, event) => {
    const appended = await appendRunEvent(storage, run, event);
    if (!appended.ok) throw new Error(`${event.type} was not stored: ${appended.error}`);
    if (appended.value.state === null) throw new Error(`run ${run.name} has no state`);
    return appended.value.state;
  };
  const { contextSteps, subagents, parallelSteps } = abilities[plan.agent];
  const tiers = contextSteps ? state.tiers : null;
  const switching = foldModelSwitch(events, state.tiers);
  const models = { tiers, switching, subagents, parallel: parallelSteps };
  const { decision } = await decideNext(plan, state, emit, models);
  const policies = readPolicies(state.policies);
  return { ok: true, value: buildReply(decision, run, config.value, policies) };
};

export const nextStep = (
  storage: IStorage,
  run: RunRef,
  abilities: AgentAbilities,
): Promise<Result<StepReply>> =>
  logCall(storage, run, { command: "next", input: {} }, walkToNextStep(storage, run, abilities));

export type ResumeReport = Readonly<{
  interrupted: readonly Readonly<{ nodeRunId: string; nodeId: string }>[];
}>;

// Ends the step as interrupted unless it ended meanwhile; false when it had.
const interruptStep = async (
  storage: IStorage,
  run: RunRef,
  { node, nodeRun }: RunningLeaf,
): Promise<Result<boolean>> => {
  const { nodeRunId } = nodeRun;
  return appendWhileRunning(storage, run, nodeRunId, {
    type: "workflow.node.interrupted",
    source: "workflow",
    nodeId: node.id,
    nodeRunId,
    payload: { nodeType: node.type, attempts: 1, ...buildParentsField(node.parents) },
  });
};

// A step left open by a session that died stays running forever; interrupting it lets next hand it
// out again. An open context step is left alone: yok completes it once the new session starts.
const interruptOpenLeaves = async (
  storage: IStorage,
  run: RunRef,
): Promise<Result<ResumeReport>> => {
  const state = await readRunState(storage, run);
  const plan = await loadRunPlan(run, state);
  if (!plan.ok) return plan;
  const open = findRunningLeaves(plan.value.nodes, state.nodeRuns).filter(
    ({ node }) => node.type !== "context",
  );
  let interrupted: ResumeReport["interrupted"] = [];
  for (const leaf of open) {
    const stored = await interruptStep(storage, run, leaf);
    if (!stored.ok) return stored;
    if (stored.value) {
      interrupted = [...interrupted, { nodeRunId: leaf.nodeRun.nodeRunId, nodeId: leaf.node.id }];
    }
  }
  return { ok: true, value: { interrupted } };
};

export const interruptOpenSteps = (storage: IStorage, run: RunRef): Promise<Result<ResumeReport>> =>
  logCall(storage, run, { command: "resume", input: {} }, interruptOpenLeaves(storage, run));

// Why the run, as it reads now, cannot take a skip of PATH; undefined when it can.
const refuseSkipNow = (state: State, runName: string, path: string): string | undefined => {
  if (!isRunLive(state.status)) {
    return `run ${runName} is ${state.status}; only a run still going takes a skip`;
  }
  // In an unattended run only text the agent read could ask for a skip; yok run --skip still works.
  if (!readPolicies(state.policies).interaction) {
    return `run ${runName} runs with interaction: false; a mid-run skip needs a person watching the run`;
  }
  const ids = path.split(".");
  const found = own(findNodeRuns(state.nodeRuns, ids.slice(0, -1)), ids.at(-1) ?? "");
  // A loop records a stage its `when` skipped on this pass; a later pass can still take the skip.
  if (found !== undefined && found.status !== "interrupted" && found.status !== "skipped") {
    return `${path} has already started; a skip only stops a stage before it starts`;
  }
  return undefined;
};

// A person asked mid-run to skip a stage that has not started: the check `yok run --skip` runs,
// then one event adds it to the run's list, stored only if the stage is still unstarted then.
export const addSkip = async (
  storage: IStorage,
  run: RunRef,
  path: string,
): Promise<Result<Readonly<{ skips: readonly string[] }>>> => {
  const state = await readRunState(storage, run);
  const early = refuseSkipNow(state, run.name, path);
  if (early !== undefined) return { ok: false, error: early };
  const plan = await loadRunPlan(run, state);
  if (!plan.ok) return plan;
  const refused = checkSkips(plan.value, [...(state.skips ?? []), path]);
  if (refused !== undefined) return { ok: false, error: refused };
  const event = { type: "workflow.skip.added", source: "orchestrate", payload: { path } };
  const appended = await appendRunEventIf(
    storage,
    run,
    event,
    (current) => current !== null && refuseSkipNow(current, run.name, path) === undefined,
  );
  if (appended.ok) return { ok: true, value: { skips: appended.value.state?.skips ?? [] } };
  const late = refuseSkipNow(await readRunState(storage, run), run.name, path);
  return { ok: false, error: late ?? appended.error };
};

// A person stopped the run: the steps its killed session left open end as interrupted, so a
// resume hands them out again, then the run ends cancelled.
export const cancelRun = async (storage: IStorage, run: RunRef): Promise<Result<ResumeReport>> => {
  const state = await readRunState(storage, run);
  if (!isRunLive(state.status)) {
    return {
      ok: false,
      error: `run ${run.name} is ${state.status}; only a run still going can be stopped`,
    };
  }
  // The session is already gone, so a plan that no longer loads (its config or workflow file was
  // edited or removed) must not keep the run going: it ends cancelled with no step interrupted.
  const report = await interruptOpenLeaves(storage, run).catch(
    (): Result<ResumeReport> => ({ ok: false, error: "plan not loaded" }),
  );
  const interrupted: Result<ResumeReport> = report.ok
    ? report
    : { ok: true, value: { interrupted: [] } };
  const stored = await appendRunEventIf(
    storage,
    run,
    { type: "workflow.cancelled", source: "workflow", payload: {} },
    (current) => current !== null && isRunLive(current.status),
  );
  if (!stored.ok) return { ok: false, error: `run ${run.name} was not stopped: ${stored.error}` };
  return interrupted;
};

// Brings a stopped run back to running, so next hands out the steps its stop interrupted.
export const reopenCancelledRun = async (storage: IStorage, run: RunRef): Promise<Result<void>> => {
  const stored = await appendRunEventIf(
    storage,
    run,
    { type: "workflow.resumed", source: "workflow", payload: {} },
    (current) => current?.status === "cancelled",
  );
  return stored.ok
    ? { ok: true, value: undefined }
    : { ok: false, error: `run ${run.name} was not resumed: ${stored.error}` };
};

export type RetryReport = Readonly<{
  retried: readonly Readonly<{ nodeRunId: string; nodeId: string }>[];
}>;

// What a loop's failed pass read as iteration.previous: the output its last iterated event
// carried. A first pass read none.
const findPassPrevious = (events: readonly Event[], nodeRunId: string): JsonValue | undefined => {
  const iterated = events.findLast(
    (event) => event.type === "workflow.node.iterated" && event.nodeRunId === nodeRunId,
  );
  return iterated === undefined ? undefined : NodeIteratedEvent.parse(iterated).payload.output;
};

const buildRetriedEvent = ({ node, nodeRun }: RetryTarget, events: readonly Event[]): EmitInput => {
  const previous = node.type === "loop" ? findPassPrevious(events, nodeRun.nodeRunId) : undefined;
  return {
    type: "workflow.node.retried",
    source: "workflow",
    nodeId: node.id,
    nodeRunId: nodeRun.nodeRunId,
    payload: {
      nodeType: node.type,
      attempts: 1,
      ...buildParentsField(node.parents),
      ...(previous === undefined ? {} : { previous }),
    },
  };
};

// Why retry would not help, or undefined when it would. `stuck` is a failed container that stopped
// on its own, which retry cannot reopen.
const findRetryRefusal = ({
  name,
  targets,
  stuck,
  answered,
}: Readonly<{
  name: string;
  targets: readonly RetryTarget[];
  stuck: string | undefined;
  answered: boolean;
}>): string | undefined => {
  if (stuck !== undefined || targets.length === 0) {
    return `run ${name} has no failed step to retry: ${stuck ?? "a step"} failed on its own, so it would fail again`;
  }
  if (answered) return undefined;
  const asking = targets.find(
    ({ node, nodeRun }) => isLeaf(node) && NeedsInputSchema.safeParse(nodeRun.output).success,
  );
  if (asking === undefined) return undefined;
  const asked = NeedsInputSchema.extend({ message: z.string() }).safeParse(asking.nodeRun.output);
  const message = asked.success ? asked.data.message : "";
  return `${asking.node.id} failed needing a person's answer: ${message}\nOnce a person has dealt with it, retry with --answered`;
};

const reopenFailedSteps = async (
  storage: IStorage,
  run: RunRef,
  answered: boolean,
): Promise<Result<RetryReport>> => {
  const state = await readRunState(storage, run);
  if (state.status !== "failed") {
    return {
      ok: false,
      error: `run ${run.name} is ${state.status}; retry brings back only a failed run`,
    };
  }
  const plan = await loadRunPlan(run, state);
  if (!plan.ok) return plan;
  const targets = findRetryTargets(plan.value.nodes, state.nodeRuns);
  const stuck = findStuckContainer(plan.value.nodes, state.nodeRuns);
  const refusal = findRetryRefusal({ name: run.name, targets, stuck, answered });
  if (refusal !== undefined) return { ok: false, error: refusal };
  const events = await storage.runs.readEvents(run.id);
  // The run's status changes only on the last event, so every event checks it is still failed:
  // a retry racing another stops at the first event the other already stored.
  const isFailed = (current: State | null): boolean => current?.status === "failed";
  const reopenEvents: readonly EmitInput[] = [
    ...targets
      .filter(({ nodeRun }) => nodeRun.status === "failed")
      .map((target) => buildRetriedEvent(target, events)),
    { type: "workflow.resumed", source: "workflow", payload: {} },
  ];
  for (const event of reopenEvents) {
    const stored = await appendRunEventIf(storage, run, event, isFailed);
    if (!stored.ok) return { ok: false, error: `run ${run.name} was not retried: ${stored.error}` };
  }
  const retried = targets
    .filter(({ node }) => isLeaf(node))
    .map(({ node, nodeRun }) => ({ nodeRunId: nodeRun.nodeRunId, nodeId: node.id }));
  return { ok: true, value: { retried } };
};

export const retryFailedSteps = (
  storage: IStorage,
  run: RunRef,
  answered: boolean,
): Promise<Result<RetryReport>> =>
  logCall(
    storage,
    run,
    { command: "retry", input: { answered } },
    reopenFailedSteps(storage, run, answered),
  );

// The running step, with the run's policies read from the same state.
const loadRunningLeaf = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
): Promise<Result<RunningLeaf & Readonly<{ policies: Policies; state: State }>>> => {
  const state = await readRunState(storage, run);
  const plan = await loadRunPlan(run, state);
  if (!plan.ok) return plan;
  const step = findRunningLeaf(plan.value.nodes, state.nodeRuns, nodeRunId);
  if (step === undefined) {
    return { ok: false, error: `${nodeRunId} is not the step this run is running` };
  }
  return { ok: true, value: { ...step, policies: readPolicies(state.policies), state } };
};

// A completed node names the session it ran in. A loop's next pass or a retry replaces the node's
// record under the same id, so a subscriber that runs later cannot find it there.
const sessionField = (agentState: NodeRun["agentState"]): Readonly<{ session?: SessionRef }> => {
  const agent = AgentTypeSchema.safeParse(agentState?.agent);
  if (!agent.success || !agentState?.sessionId) return {};
  return { session: { agent: agent.data, sessionId: agentState.sessionId } };
};

const buildStepEndEvent = (
  step: RunningLeaf,
  record: NodeRecord,
  artifacts: readonly ArtifactRef[] = [],
): EmitInput => ({
  type: `workflow.node.${record.status}`,
  source: "workflow",
  nodeId: step.node.id,
  nodeRunId: record.path,
  payload: {
    nodeType: record.type,
    attempts: record.attempts,
    ...(record.output === undefined ? {} : { output: record.output }),
    ...(record.summary === undefined ? {} : { summary: record.summary }),
    ...(record.process === undefined ? {} : { process: record.process }),
    ...(record.error === undefined
      ? {}
      : { error: eventError(record.error.kind, record.error.message, record.error.stack) }),
    ...(artifacts.length === 0 ? {} : { artifacts: [...artifacts] }),
    // only a completed node's event carries the session; the others refuse the field
    ...(record.status === "completed" ? sessionField(step.nodeRun.agentState) : {}),
    ...buildParentsField(step.node.parents),
  },
});

const buildReport = (step: RunningLeaf, record: NodeRecord): StepReport => ({
  nodeRunId: step.nodeRun.nodeRunId,
  nodeId: step.node.id,
  status: record.status,
  attempts: record.attempts,
  // The stack stays in the run's events; the agent reading this report only needs what went wrong.
  ...(record.error === undefined
    ? {}
    : { error: { kind: record.error.kind, message: record.error.message } }),
});

// An exec node's summary template, filled from its own output as nodes.ID.output. A template that
// cannot be filled leaves the node without a summary: a summary never fails a node.
const fillSummary = (
  nodeId: string,
  template: string | undefined,
  record: NodeRecord,
): NodeRecord => {
  if (template === undefined || record.status !== "completed") return record;
  try {
    const output = record.output ?? null;
    const nodes = { [nodeId]: { nodeType: "exec" as const, status: "completed" as const, output } };
    const summary = resolveValue(template, { inputs: null, nodes });
    return typeof summary === "string" && summary !== "" ? { ...record, summary } : record;
  } catch {
    return record;
  }
};

const endStepWithRecord = async (
  storage: IStorage,
  run: RunRef,
  step: RunningLeaf,
  record: NodeRecord,
): Promise<Result<StepReport>> => {
  const { nodeRunId } = step.nodeRun;
  const stored = await appendWhileRunning(storage, run, nodeRunId, buildStepEndEvent(step, record));
  if (!stored.ok) return stored;
  if (!stored.value) return { ok: false, error: `${nodeRunId} is no longer running` };
  return { ok: true, value: buildReport(step, record) };
};

// Leaves the step open, waiting on its trigger with no session; the yok server ends it. A step with
// nothing to watch ends here instead.
const startTriggerWait = async (
  storage: IStorage,
  run: RunRef,
  step: RunningLeaf & Readonly<{ state: State }>,
  node: WaitNode,
): Promise<Result<ExecReport>> => {
  const { nodeRunId } = step.nodeRun;
  const config = await loadRunConfig(run, storage);
  if (!config.ok) return config;
  const payload = buildWaitingPayload(node, step.state, config.value.config);
  if (payload === null) {
    return endStepWithRecord(storage, run, step, {
      path: nodeRunId,
      type: "wait",
      status: "completed",
      attempts: 1,
      output: { state: "none", prs: [], items: [] },
    });
  }
  const stored = await appendRunEventIf(
    storage,
    run,
    {
      // the same id for a second exec of this step, so the wait is stored once
      id: buildWaitingId(nodeRunId),
      type: "workflow.trigger.waiting",
      source: "workflow",
      nodeId: node.id,
      nodeRunId,
      payload: { ...payload, ...buildParentsField(step.node.parents) },
    },
    (state) => state !== null && isRunningNodeRun(state.nodeRuns, nodeRunId),
  );
  if (!stored.ok)
    return { ok: false, error: `${nodeRunId} did not start waiting: ${stored.error}` };
  return { ok: true, value: { nodeRunId, nodeId: node.id, status: "waiting", attempts: 1 } };
};

const runExecStep = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
): Promise<Result<ExecReport>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const { node } = step.value;
  if (node.type !== "exec" && node.type !== "wait") {
    return {
      ok: false,
      error: `${nodeRunId} is a node of type ${node.type}; exec runs exec and wait nodes`,
    };
  }
  if (node.type === "wait" && node.trigger !== undefined) {
    return startTriggerWait(storage, run, step.value, node);
  }
  const input = step.value.nodeRun.input ?? null;
  const scriptDir = join(runDirOf(run.cwd, run.name), "scripts");
  const ran = await runStepLeaf(node, input, { cwd: run.cwd, path: nodeRunId, scriptDir });
  const record = node.type === "exec" ? fillSummary(node.id, node.summary, ran) : ran;
  return endStepWithRecord(storage, run, step.value, record);
};

export const execStep = (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
): Promise<Result<ExecReport>> =>
  logCall(
    storage,
    run,
    { command: "exec", input: { nodeRunId } },
    runExecStep(storage, run, nodeRunId),
  );

export const requestApproval = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  path: string,
): Promise<Result<Readonly<{ nodeRunId: string; path: string; autoApproved?: true }>>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  // The plan page is generated, never edited: build it from the markdown each time it is shown.
  if (path === PLAN_PAGE_PATH) {
    try {
      await writePlanPage(run);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `${PLAN_PAGE_PATH} was not rebuilt: ${reason}` };
    }
  }
  const issue = await findArtifactFileIssue(runDirOf(run.cwd, run.name), { name: path, path });
  if (issue !== undefined) return { ok: false, error: issue.message };
  // No one reviews in this run: the file counts as approved, and nothing waits.
  if (!step.value.policies.interaction) {
    const nodeId = step.value.node.id;
    const applied = await appendRunEvent(storage, run, {
      type: "policy.applied",
      source: "orchestrate",
      nodeId,
      nodeRunId,
      payload: { policy: "interaction", effect: "auto-approved", nodeId, path },
    });
    return applied.ok ? { ok: true, value: { nodeRunId, path, autoApproved: true } } : applied;
  }
  const stored = await appendRunEvent(storage, run, {
    type: "artifact.approval.requested",
    source: "orchestrate",
    nodeId: step.value.node.id,
    nodeRunId,
    payload: { path, ...buildParentsField(step.value.node.parents) },
  });
  return stored.ok ? { ok: true, value: { nodeRunId, path } } : stored;
};

// Records one line saying what a running agent step is doing, with the files and links it names.
export const reportProgress = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  line: string,
  attached: ProgressAttachments = {},
): Promise<Result<Readonly<{ nodeRunId: string; text: string }> & ProgressAttachments>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const { node } = step.value;
  if (node.type !== "agent") {
    return {
      ok: false,
      error: `${nodeRunId} is a node of type ${node.type}; progress reports on agent nodes`,
    };
  }
  const text = line.trim();
  const stored = await appendWhileRunning(storage, run, nodeRunId, {
    type: "workflow.node.progressed",
    source: "orchestrate",
    nodeId: node.id,
    nodeRunId,
    stage: node.stage?.name,
    payload: { text, ...attached, ...buildParentsField(node.parents) },
  });
  if (!stored.ok) return stored;
  if (!stored.value) return { ok: false, error: `${nodeRunId} is no longer running` };
  return { ok: true, value: { nodeRunId, text, ...attached } };
};

// Lists a file, or a group of files, a running agent step is writing as a draft on the run page. One
// the step already registered is left as it is.
export const registerArtifact = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  artifact: FileArtifact,
): Promise<Result<Readonly<{ nodeRunId: string; artifact: FileArtifact }>>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const { node } = step.value;
  if (node.type !== "agent") {
    return {
      ok: false,
      error: `${nodeRunId} is a node of type ${node.type}; only an agent node registers artifacts`,
    };
  }
  const isRegistered = (await storage.artifacts.list(run.id)).some(
    (row) => row.nodeRunId === nodeRunId && row.path === artifact.path,
  );
  if (isRegistered) return { ok: true, value: { nodeRunId, artifact } };
  const stored = await appendWhileRunning(storage, run, nodeRunId, {
    type: "artifact.registered",
    source: "orchestrate",
    nodeId: node.id,
    nodeRunId,
    stage: node.stage?.name,
    payload: { artifacts: [artifact], ...buildParentsField(node.parents) },
  });
  if (!stored.ok) return stored;
  if (!stored.value) return { ok: false, error: `${nodeRunId} is no longer running` };
  return { ok: true, value: { nodeRunId, artifact } };
};

// The person typed approve in the session, so the skill records what the viewer's Approve button
// would. The reducer refuses a file the step is not waiting on.
export const grantApproval = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  path: string,
): Promise<Result<Readonly<{ nodeRunId: string; path: string }>>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  if (findApproval(step.value.state, nodeRunId)?.details.file !== path) {
    return { ok: false, error: `${nodeRunId} is not waiting for approval of ${path}` };
  }
  const stored = await appendRunEvent(storage, run, {
    type: "artifact.approval.granted",
    source: "orchestrate",
    nodeId: step.value.node.id,
    nodeRunId,
    payload: { path, ...buildParentsField(step.value.node.parents) },
  });
  return stored.ok ? { ok: true, value: { nodeRunId, path } } : stored;
};

// With interaction off, opens the gate for the running agent step to ask the person one question
// call; the hooks let that call through and the answer or the step's end closes it. A trigger's
// run has no one attached, and while it waited its trigger would skip every later firing.
export const allowQuestion = async (
  storage: IStorage,
  run: RunRef,
  reason: string,
): Promise<Result<Readonly<{ nodeRunId: string; reason: string }>>> => {
  if ((await storage.runs.findRun(run.id))?.source === "trigger") {
    return {
      ok: false,
      error: `run ${run.name} was started by a trigger and no one will answer; decide, or fail the step`,
    };
  }
  const leaf = findRunningNode((await readRunState(storage, run)).nodeRuns);
  if (leaf?.run.nodeType !== "agent") {
    return { ok: false, error: `no agent step is running in run ${run.name}, so none can ask` };
  }
  const gate = { nodeRunId: leaf.run.nodeRunId, reason };
  const stored = await appendRunEvent(storage, run, {
    type: "orchestrate.question.allowed",
    source: "orchestrate",
    nodeId: leaf.path.slice(leaf.path.lastIndexOf(".") + 1),
    nodeRunId: gate.nodeRunId,
    payload: gate,
  });
  return stored.ok ? { ok: true, value: gate } : stored;
};

// Records that a chat's agent wants a run started. The person confirms it on the Chats page, and the
// server, which alone launches agents, starts it.
export const requestRun = async (
  storage: IStorage,
  run: RunRef,
  asked: Omit<StartRunRequest, "project"> & Readonly<{ project?: string | undefined }>,
): Promise<Result<StartRunRequest>> => {
  const chat = await storage.runs.findRun(run.id);
  if (chat?.source !== "chat") {
    return { ok: false, error: `run ${run.name} is not a chat; start the run with yok run` };
  }
  const leaf = findRunningNode((await readRunState(storage, run)).nodeRuns);
  if (leaf === undefined) {
    return { ok: false, error: `chat ${run.name} has no open step; run next first` };
  }
  const { workflow, prompt, name } = asked;
  const request = {
    workflow,
    project: asked.project ?? chat.project,
    prompt,
    ...(name === undefined ? {} : { name }),
  };
  const project = await storage.projects.find(request.project);
  if (project === undefined) {
    const names = Object.keys(await storage.projects.list()).join(", ");
    return { ok: false, error: `no project ${request.project}; the projects are ${names}` };
  }
  const { workflows } = await listWorkflows(project.path);
  if (!workflows.some(({ workflow }) => workflow === request.workflow)) {
    const names = workflows.map(({ workflow }) => workflow).join(", ");
    return { ok: false, error: `no workflow ${request.workflow}; the workflows are ${names}` };
  }
  const stored = await appendRunEvent(storage, run, {
    type: "agent.run.requested",
    source: "orchestrate",
    nodeId: leaf.path.slice(leaf.path.lastIndexOf(".") + 1),
    nodeRunId: leaf.run.nodeRunId,
    payload: request,
  });
  return stored.ok ? { ok: true, value: request } : stored;
};

type ContextLeaf = RunningLeaf & Readonly<{ node: PlanContextNode }>;

const loadContextLeaf = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
): Promise<Result<ContextLeaf>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const { node, nodeRun } = step.value;
  if (node.type !== "context") {
    return { ok: false, error: `${nodeRunId} is a node of type ${node.type}, not a context node` };
  }
  return { ok: true, value: { node, nodeRun } };
};

export const findContextPlanNode = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
): Promise<Result<PlanContextNode>> => {
  const leaf = await loadContextLeaf(storage, run, nodeRunId);
  return leaf.ok ? { ok: true, value: leaf.value.node } : leaf;
};

// A context node always completes: if the new session or compact didn't happen, the agent just
// keeps its context, which is no reason to skip later steps. The output says whether it applied.
export const completeContextStep = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  output: ContextOutput,
): Promise<Result<StepReport>> => {
  const leaf = await loadContextLeaf(storage, run, nodeRunId);
  if (!leaf.ok) return leaf;
  const record: NodeRecord = {
    path: nodeRunId,
    type: "context",
    status: "completed",
    attempts: 1,
    output,
  };
  return endStepWithRecord(storage, run, leaf.value, record);
};

// Stores the fired event once per wait, then ends the step with the same payload. Called again for
// the same wait it reuses the stored event, so a crash between the two writes loses nothing.
export const finishTriggerWait = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  update: PullRequestUpdate,
): Promise<Result<StepReport>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const fired = await storeFiredUpdate(storage, run, nodeRunId, update);
  if (!fired.ok) return fired;
  return endStepWithRecord(storage, run, step.value, {
    path: nodeRunId,
    type: "wait",
    status: "completed",
    attempts: 1,
    output: fired.value,
  });
};

const isRunningNodeRun = (runs: Readonly<Record<string, NodeRun>>, nodeRunId: string): boolean =>
  Object.values(runs).some(
    (nodeRun) =>
      nodeRun.status === "running" &&
      (nodeRun.nodeRunId === nodeRunId || isRunningNodeRun(nodeRun.nodes ?? {}, nodeRunId)),
  );

// Stores a step's event only while its node run is still open, so a late one (a script that
// outlived a resume, a second done) never lands on the run started after it. false: it had ended.
const appendWhileRunning = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  event: EmitInput,
): Promise<Result<boolean>> => {
  const stored = await appendRunEventIf(
    storage,
    run,
    event,
    (state) => state !== null && isRunningNodeRun(state.nodeRuns, nodeRunId),
  );
  if (stored.ok) return { ok: true, value: true };
  return stored.error === "condition-failed" ? { ok: true, value: false } : stored;
};

const recordStepEnd = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  outcome: StepOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<Result<StepReport, DoneError>> => {
  try {
    return await finishStepChecked(storage, run, nodeRunId, outcome, artifacts);
  } catch (error) {
    if (error instanceof WorkflowError) {
      return {
        ok: false,
        error: {
          kind: "configuration",
          retryable: false,
          code: error.code,
          path: error.path,
          message: error.message,
        },
      };
    }
    return {
      ok: false,
      error: {
        kind: "storage",
        retryable: false,
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
};

const finishStepChecked = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  outcome: StepOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<Result<StepReport, DoneError>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) {
    return {
      ok: false,
      error: { kind: "not-running", retryable: false, nodeRunId, message: step.error },
    };
  }
  const { node } = step.value;
  if (node.type !== "agent") {
    return {
      ok: false,
      error: {
        kind: "configuration",
        retryable: false,
        code: "wrong-node-type",
        path: nodeRunId,
        message: `${nodeRunId} is a node of type ${node.type}; done finishes agent and stage nodes`,
      },
    };
  }
  if ("error" in outcome) {
    const kind = step.value.policies.interaction
      ? ("exception" as const)
      : ("needs-input" as const);
    const error = { kind, message: outcome.error };
    const record: NodeRecord = {
      path: nodeRunId,
      type: node.type,
      status: "failed",
      attempts: 1,
      error,
    };
    return storeStepEnd(storage, run, step.value, record, []);
  }
  const { output, issues, rejected } = await checkCompletion(
    storage,
    run,
    node,
    step.value.nodeRun,
    outcome,
    artifacts,
  );
  if (issues.length > 0) return rejectDone(storage, run, step.value, issues, rejected);
  const record: NodeRecord = {
    path: nodeRunId,
    type: node.type,
    status: "completed",
    attempts: 1,
    output,
    ...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
  };
  const saved = await markArtifacts(runDirOf(run.cwd, run.name), node.stage, artifacts);
  return storeStepEnd(storage, run, step.value, record, saved);
};

const storeStepEnd = async (
  storage: IStorage,
  run: RunRef,
  step: RunningLeaf,
  record: NodeRecord,
  artifacts: readonly ArtifactRef[],
): Promise<Result<StepReport, DoneError>> => {
  const nodeRunId = step.nodeRun.nodeRunId;
  const stored = await appendWhileRunning(
    storage,
    run,
    nodeRunId,
    buildStepEndEvent(step, record, artifacts),
  );
  if (!stored.ok) {
    return { ok: false, error: { kind: "storage", retryable: false, message: stored.error } };
  }
  if (!stored.value) {
    return {
      ok: false,
      error: {
        kind: "not-running",
        retryable: false,
        nodeRunId,
        message: `${nodeRunId} is no longer running`,
      },
    };
  }
  return { ok: true, value: buildReport(step, record) };
};

type OutputOutcome = Extract<StepOutcome, Readonly<{ output: string }>>;

// The output a done hands in, and what is wrong with it before any verifier runs. `parsed` is false
// when the node wants JSON and the output is not.
const readCompletion = async (
  run: RunRef,
  node: PlanAgentNode,
  outcome: OutputOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<
  Readonly<{ output: JsonValue; parsed: boolean; issues: readonly CompletionIssue[] }>
> => {
  const read = readOutput(node, outcome.output);
  const output = read.ok ? read.value : outcome.output;
  const issues = [
    ...(read.ok
      ? await findDefaultIssues(node, output, artifacts, runDirOf(run.cwd, run.name))
      : [read.error]),
    ...summaryIssues(outcome.summary),
  ];
  return { output, parsed: read.ok, issues };
};

const runStepVerifiers = (
  run: RunRef,
  node: PlanAgentNode,
  nodeRun: NodeRun,
  output: JsonValue,
  artifacts: readonly ArtifactRef[],
  attempt: number,
): Promise<readonly VerifierRun[]> =>
  runVerifiers(
    node.stage?.verifiers ?? [],
    {
      run: run.name,
      nodeRunId: nodeRun.nodeRunId,
      output,
      artifacts: resolveArtifacts(runDirOf(run.cwd, run.name), artifacts),
      nodeInput: nodeRun.input ?? null,
    },
    run.cwd,
    attempt,
  );

// The log is read only when this done could be rejected.
const checkCompletion = async (
  storage: IStorage,
  run: RunRef,
  node: PlanAgentNode,
  nodeRun: NodeRun,
  outcome: OutputOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<
  Readonly<{ output: JsonValue; issues: readonly CompletionIssue[]; rejected: number }>
> => {
  const { nodeRunId } = nodeRun;
  const { output, issues } = await readCompletion(run, node, outcome, artifacts);
  const verifiers = node.stage?.verifiers ?? [];
  if (issues.length === 0 && verifiers.length === 0) return { output, issues: [], rejected: 0 };
  const rejected = await countRejectedDones(storage, run.id, nodeRunId);
  if (issues.length > 0) return { output, issues, rejected };
  const runs = await runStepVerifiers(run, node, nodeRun, output, artifacts, rejected + 1);
  await logVerifierRuns(storage, run, node, nodeRunId, runs);
  return { output, issues: issuesOf(runs), rejected };
};

export type CheckReport = Readonly<{ ok: boolean; issues: readonly CompletionIssue[] }>;

// Everything a done with this output would be refused for, at once: unlike done, the verifiers run
// even when the schema fails. It writes nothing to the run, so it never counts as a try.
export const checkStep = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  outcome: OutputOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<Result<CheckReport>> => {
  const step = await loadRunningLeaf(storage, run, nodeRunId);
  if (!step.ok) return step;
  const { node, nodeRun } = step.value;
  if (node.type !== "agent") {
    return {
      ok: false,
      error: `${nodeRunId} is a node of type ${node.type}; check reads agent and stage nodes`,
    };
  }
  const { output, parsed, issues } = await readCompletion(run, node, outcome, artifacts);
  const attempt = (await countRejectedDones(storage, run.id, nodeRunId)) + 1;
  const runs = parsed ? await runStepVerifiers(run, node, nodeRun, output, artifacts, attempt) : [];
  const all = [...issues, ...issuesOf(runs)];
  return { ok: true, value: { ok: all.length === 0, issues: all } };
};

const logVerifierRuns = async (
  storage: IStorage,
  run: RunRef,
  node: PlanAgentNode,
  nodeRunId: string,
  runs: readonly VerifierRun[],
): Promise<void> => {
  for (const verifierRun of runs) {
    const logged = await appendRunEvent(storage, run, {
      type: "orchestrate.verifier",
      source: "orchestrate",
      nodeId: node.id,
      nodeRunId,
      stage: node.stage?.name,
      payload: z.json().parse(verifierRun),
    });
    if (!logged.ok) throw new Error(`orchestrate.verifier was not stored: ${logged.error}`);
  }
};

const MAX_REJECTED_DONES = 3;

const RejectedDoneEventSchema = z.object({
  type: z.literal("orchestrate.done"),
  payload: z.object({
    input: z.object({ nodeRunId: z.string() }),
    status: z.literal("rejected"),
  }),
});

// The node run and the runs of its node that resume interrupted just before it. They are one
// attempt at the step, so their rejected dones count together and a resume cannot reset the cap.
const findAttemptRuns = (events: readonly Event[], nodeRunId: string): ReadonlySet<string> => {
  const starts = events.flatMap((event) => {
    const parsed = NodeStartedEvent.safeParse(event);
    if (event.type !== "workflow.node.started" || !parsed.success) return [];
    const { nodeId, nodeRunId: id, payload } = parsed.data;
    return [{ id, path: nodePath(payload.parents ?? [], nodeId) }];
  });
  const interrupted = new Set(
    events.flatMap((event) =>
      event.type === "workflow.node.interrupted" && event.nodeRunId !== undefined
        ? [event.nodeRunId]
        : [],
    ),
  );
  const index = starts.findIndex((start) => start.id === nodeRunId);
  const path = starts[index]?.path;
  const earlier = starts
    .slice(0, Math.max(index, 0))
    .filter((start) => start.path === path)
    .reverse();
  const end = earlier.findIndex((start) => !interrupted.has(start.id));
  const chain = end === -1 ? earlier : earlier.slice(0, end);
  return new Set([nodeRunId, ...chain.map((start) => start.id)]);
};

const countRejectedDones = async (
  storage: IStorage,
  runId: string,
  nodeRunId: string,
): Promise<number> => {
  const events = await storage.runs.readEvents(runId);
  const attempt = findAttemptRuns(events, nodeRunId);
  return events.filter((event) => {
    const parsed = RejectedDoneEventSchema.safeParse(event);
    return parsed.success && attempt.has(parsed.data.payload.input.nodeRunId);
  }).length;
};

const rejectDone = async (
  storage: IStorage,
  run: RunRef,
  step: RunningLeaf,
  issues: readonly CompletionIssue[],
  rejected: number,
): Promise<Result<StepReport, DoneError>> => {
  const nodeRunId = step.nodeRun.nodeRunId;
  if (rejected + 1 < MAX_REJECTED_DONES) {
    return {
      ok: false,
      error: { kind: "validation", retryable: true, nodeRunId, issues: [...issues] },
    };
  }
  const message = `done was rejected ${MAX_REJECTED_DONES} times; the node is failed`;
  const record: NodeRecord = {
    path: nodeRunId,
    type: step.node.type,
    status: "failed",
    attempts: MAX_REJECTED_DONES,
    error: { kind: "exhausted", message },
  };
  const stored = await storeStepEnd(storage, run, step, record, []);
  if (!stored.ok) return stored;
  return {
    ok: false,
    error: { kind: "verify-exhausted", retryable: false, nodeRunId, issues: [...issues], message },
  };
};

// The outcome as JSON for the call log: a summary the agent left out is left out here too.
const loggedOutcome = (outcome: StepOutcome): JsonObject => {
  if ("error" in outcome) return { error: outcome.error };
  const { output, summary } = outcome;
  return summary === undefined ? { output } : { output, summary };
};

export const finishStep = (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  outcome: StepOutcome,
  artifacts: readonly ArtifactRef[],
): Promise<Result<StepReport, DoneError>> =>
  logCall(
    storage,
    run,
    {
      command: "done",
      input: { nodeRunId, ...loggedOutcome(outcome), artifacts: [...artifacts] },
    },
    recordStepEnd(storage, run, nodeRunId, outcome, artifacts),
    doneStatusOf,
  );

// What `orchestrate node show` prints for a verifier script, about the run it names.
export const getNodeFacts = async (storage: IStorage, run: RunRef, nodeRunId: string) => {
  const runDir = runDirOf(run.cwd, run.name);
  const [state, rejected] = await Promise.all([
    readRunState(storage, run),
    countRejectedDones(storage, run.id, nodeRunId),
  ]);
  const plan = await loadRunPlan(run, state);
  if (!plan.ok) throw new Error(plan.error);
  const step = findRunningLeaf(plan.value.nodes, state.nodeRuns, nodeRunId);
  if (step === undefined) throw new Error(`${nodeRunId} is not the step this run is running`);
  const { node, nodeRun } = step;
  const stage = node.type === "agent" ? node.stage : undefined;
  const consumed = stage === undefined ? [] : findConsumedArtifacts(stage, state.nodeRuns);
  return {
    nodeRunId,
    nodeId: node.id,
    stage: stage?.name ?? null,
    input: nodeRun.input ?? null,
    attempt: rejected + 1,
    consumed: artifactPaths(runDir, consumed),
    runDir,
    artifactsDir: join(runDir, "artifacts"),
  };
};

// Step replies and hook messages both build the command this way, so they always match.
export const orchestrateLine = ({
  verb,
  run,
  nodeRunId,
}: Readonly<{
  verb: "next" | "exec" | "done" | "allow-question" | "progress";
  run: RunRef;
  nodeRunId?: string;
}>): string =>
  [
    "yok orchestrate",
    verb,
    ...(nodeRunId === undefined ? [] : [nodeRunId]),
    "--run",
    run.name,
  ].join(" ");
