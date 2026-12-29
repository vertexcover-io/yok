import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { zValidator } from "@hono/zod-validator";
import {
  cancelRun,
  checkSkips,
  clearDeadSwitchLocks,
  compilePlan,
  compileRunWorkflow,
  type DoctorRow,
  hasTriggerWaitAhead,
  listRunPullRequests,
  locateWorkflow,
  orchestrateArgv,
  pickNotifier,
  type ResumeReport,
  reopenCancelledRun,
  resolveWorkflowInputs,
  retryFailedSteps,
  unwrap,
  verdict,
  type WorkflowAgent,
  WorkflowAgentSchema,
  WorkflowError,
  type WorkflowPlan,
} from "@yok/core";
import {
  type Event,
  type IAgentProvider,
  type IGit,
  type ILogger,
  type IPullRequests,
  type IStorage,
  type ITerminalHost,
  type JsonObject,
  type JsonValue,
  loadEnv,
  loadRunConfig,
  loadStartConfig,
  type McpServers,
  type Notifier,
  type PermissionMode,
  type PolicyLayer,
  type ResolvedTiers,
  type Result,
  type RunRef,
  resolveAgentSettings,
  resolveRun,
  runDirOf,
  type SavedPolicies,
  type SessionRef,
  SessionStartCalledEvent,
  type State,
  type SystemPrompt,
  sessionEnv,
  tierLaunch,
  type WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEventIf,
  devPluginDir,
  findTriggerWait,
  foldModelSwitch,
  type ISessionStore,
  isRunLive,
  loadRunGitHubEnv,
  type RunDraft,
  resolvePolicies,
  resolveTiers,
  selfArgv,
  usesStarterLogin,
  workflowSessions,
  writeShim,
} from "@yok/sdk/internal";
import type { Context } from "hono";
import { Hono } from "hono";
import { errorResponse, jsonBody, queryParams, type Vars } from "./api.ts";
import { isAgentAlive, readStateOrNull, scheduleDelivery } from "./delivery.ts";
import { checkGitHubConnected, type GitHubCalls } from "./identity.ts";
import {
  forgetFinishedRun,
  listRunSummaries,
  ownerMatches,
  PULL_REQUEST_LINE,
  readLastLine,
} from "./overview.ts";
import { deleteRun, holdsCheckout, pickProject, refuseBody } from "./projects.ts";
import {
  type DoctorBody,
  DoctorBodySchema,
  ListRunsQuerySchema,
  type ResumeRunBody,
  ResumeRunBodySchema,
  type RetryRunBody,
  RetryRunBodySchema,
  type RunPick,
  type RunsFilter,
  SOURCE_HEADER,
  type StartRunBody,
  StartRunBodySchema,
  StartSourceSchema,
} from "./protocol.ts";
// A type import only: server.ts imports app.ts, which imports this file.
import type { CheckCheckout } from "./server.ts";

export type RunDeps = Readonly<{
  storage: IStorage;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  host: ITerminalHost;
  home: string;
  // where every dashboard link starts: https://SERVER_DOMAIN, else http://localhost:PORT
  publicOrigin: string;
  checkCheckout: CheckCheckout;
}>;

export type GitDeps = Readonly<{
  git: IGit;
  // env is laid over the server's own env for the gh commands this host runs
  gitHost: (cwd: string, env?: Record<string, string>) => Promise<Result<IPullRequests>>;
}>;

// The run routes read session logs; the trigger and chat code that share RunDeps never do.
export type SessionDeps = Readonly<{ sessions: ISessionStore }>;

const checkInputs = (plan: WorkflowPlan, inputs: JsonObject): Result<null> => {
  try {
    resolveWorkflowInputs(plan.inputs, inputs);
    return { ok: true, value: null };
  } catch (error) {
    if (error instanceof WorkflowError)
      return { ok: false, error: `${error.code}: ${error.message}` };
    throw error;
  }
};

const viewUrl = (deps: RunDeps, runId: string): string => `${deps.publicOrigin}/runs/${runId}`;

// The run's tier set and policies, merged once here; init copies both into the run's state.
// The caller's layer wins over the workflow's, which comes from the compiled plan.
// The systemPrompt file is read and the mcpServers joined only here: later launches use the copies
// saved on the run.
const resolveRunSettings = async (
  config: string | null,
  cwd: string,
  plan: WorkflowPlan,
  cli: PolicyLayer,
): Promise<
  Result<
    Readonly<{
      tiers: ResolvedTiers | null;
      policies: SavedPolicies;
      notifier: Notifier | undefined;
      systemPrompt: SystemPrompt | undefined;
      mcpServers: McpServers | undefined;
    }>
  >
> => {
  const loaded = await loadStartConfig(config, cwd);
  if (!loaded.ok) return loaded;
  const tiers = resolveTiers(loaded.value.config, plan.agent, plan.tiers);
  if (!tiers.ok) return tiers;
  const { systemPrompt, mcpServers } = await resolveAgentSettings(loaded.value, plan, cwd);
  if (!systemPrompt.ok) return systemPrompt;
  if (!mcpServers.ok) return mcpServers;
  const policies = resolvePolicies({
    config: loaded.value.config.policies ?? {},
    workflow: plan.policies,
    cli,
  });
  const notifier = pickNotifier(plan.notifier, loaded.value.config.notifier);
  return {
    ok: true,
    value: {
      tiers: tiers.value,
      policies,
      notifier,
      systemPrompt: systemPrompt.value,
      mcpServers: mcpServers.value,
    },
  };
};

// The channel a Slack command was typed in, the ts of its thread's first message, and the
// Slack user id of whoever typed it.
export type ChatThread = Readonly<{ channel: string; ts: string; user?: string }>;

// A run started from a chat thread replies in it: its Slack notifier posts to the thread's
// channel and addresses whoever typed the command, whatever the project's env names. Empty when
// the run has no thread or its notifier is off, in which case no updates follow in the thread.
const threadEnv = (
  thread: ChatThread | undefined,
  notifier: Notifier | undefined,
): Readonly<Record<string, string>> =>
  thread === undefined || notifier?.enabled !== true
    ? {}
    : {
        SLACK_CHANNEL_ID: thread.channel,
        YOK_SLACK_THREAD: thread.ts,
        ...(thread.user === undefined ? {} : { SLACK_MEMBER_ID: thread.user }),
      };

type RelaunchReply = Readonly<{ run: WorkflowRun; attach: readonly string[]; view: string }>;

type LaunchReply = RelaunchReply &
  Readonly<{
    // the doctor rows that warned; the run started anyway
    warnings: readonly DoctorRow[];
    // set when no run was started: this one already has the pull request and takes the work next
    existing?: true;
    // set only for a start from a chat thread: whether the run's updates reply in it
    threaded?: boolean;
  }>;
export type LaunchError = Readonly<{
  status: 400 | 403 | 404 | 409 | 422 | 502;
  code: "bad-request" | "forbidden" | "not-found" | "conflict" | "agent-failed" | "git-failed";
  message: string;
  details?: JsonValue;
}>;

export type LaunchRequest = Readonly<{
  plan: WorkflowPlan;
  workflowPath: string;
  // the project the run belongs to; cwd is that project's folder
  project: string;
  cwd: string;
  config: string | null;
  inputs: JsonObject;
  name?: string;
  policies: PolicyLayer;
  // node paths to skip, already checked by checkSkips
  skips?: readonly string[];
  permissionMode?: PermissionMode;
  thread?: ChatThread;
  source: RunSource;
  // the yok user who started it, when one did
  user?: string;
  // Saves the run unless what it starts from went away during the checks.
  register: (add: () => Promise<void>) => Promise<Result<null, string>>;
}>;

const refused = (
  status: LaunchError["status"],
  code: LaunchError["code"],
  message: string,
  details?: JsonValue,
): Result<never, LaunchError> => ({
  ok: false,
  error: { status, code, message, ...(details === undefined ? {} : { details }) },
});

// Checks a compiled workflow and starts its agent session; the /runs route and the trigger
// scheduler both call it. Every refusal comes before register, so a refused start records no run.
export const launchRun = async (
  request: LaunchRequest,
  deps: RunDeps,
  log: ILogger,
): Promise<Result<LaunchReply, LaunchError>> => {
  const { plan, workflowPath, project, cwd, config, inputs, name, permissionMode, source, user } =
    request;
  const workflow = plan.name;
  const agent = plan.agent;
  const checkedInputs = checkInputs(plan, inputs);
  if (!checkedInputs.ok) return refused(400, "bad-request", checkedInputs.error);

  const checked = await deps.checkCheckout({ cwd, plan, ...(config === null ? {} : { config }) });
  const line = verdict(checked.report);
  if (checked.report.failed.length > 0) {
    log.info({ workflow, verdict: line }, "run not started: the doctor blocked it");
    return refused(400, "bad-request", line, checked.report);
  }
  if (!checked.env.ok) return refused(400, "bad-request", checked.env.error);

  const resolved = await resolveRunSettings(config, cwd, plan, request.policies);
  if (!resolved.ok) {
    log.error(
      { err: resolved.error, workflow, agent },
      "run not started: its settings do not resolve",
    );
    return refused(400, "bad-request", resolved.error);
  }
  const { tiers, policies, notifier, systemPrompt, mcpServers } = resolved.value;
  const threaded = threadEnv(request.thread, notifier);

  const provider = deps.providerFor(agent);
  const id = `r-${randomBytes(4).toString("hex")}`;
  const runLog = log.child({ runId: id });
  // Saved before the agent starts: its first step is `orchestrate init`, which must find the run.
  const pending: RunDraft = {
    id,
    project,
    workflow,
    workflowPath,
    inputs,
    sessions: [],
    name: null,
    terminal: null,
    config,
    tiers,
    policies,
    ...(request.skips === undefined ? {} : { skips: [...request.skips] }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    source,
    ...(user === undefined ? {} : { user }),
    createdAt: new Date().toISOString(),
  };
  const registered = await request.register(() => deps.storage.runs.addRun(pending));
  if (!registered.ok) {
    runLog.info({ reason: registered.error }, "run not started");
    return refused(409, "conflict", registered.error);
  }

  // A run whose agent never started is removed, so a failed start records nothing.
  const nameArg = name === undefined ? "" : ` --name ${name}`;
  const launched = await provider
    .launch({
      cwd,
      prompt: `${provider.skillPrefix}orchestrate --workflow ${workflowPath} --inputs ${JSON.stringify(inputs)}${nameArg}`,
      env: {
        ...(await sessionEnv(
          deps.storage,
          checked.env.value,
          id,
          deps.home,
          writeShim(selfArgv(), deps.home),
        )),
        ...threaded,
      },
      pluginDir: devPluginDir(),
      orchestrateArgv: orchestrateArgv(),
      ...tierLaunch(tiers === null ? null : (tiers.models[tiers.default] ?? null)),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
    })
    .catch(async (error: unknown) => {
      await deps.storage.runs.removeRun(id);
      throw error;
    });
  if (!launched.ok) {
    await deps.storage.runs.removeRun(id);
    runLog.error(
      { err: String(launched.error) },
      "run not started: the agent session failed to launch",
    );
    return refused(502, "agent-failed", String(launched.error));
  }

  const { terminalName, terminal } = launched.value;
  // Found and written in one step, so a delete can't land between the check and the write.
  if (!(await deps.storage.runs.setTerminal(id, terminalName))) {
    const killed = await terminal.kill();
    if (!killed.ok) {
      runLog.error(
        { terminalName, err: String(killed.error) },
        "agent window left open: its run was deleted while it was starting",
      );
    }
    runLog.info({ terminalName }, "run not started: it was deleted while its agent was starting");
    return refused(409, "not-found", `run ${id} was deleted while its agent was starting`);
  }
  const run = (await deps.storage.runs.findRun(id)) ?? { ...pending, cwd, terminal: terminalName };
  runLog.info({ workflow, cwd, agent, terminalName }, "run started");
  return {
    ok: true,
    value: {
      run,
      attach: [...terminal.attachCommand()],
      view: viewUrl(deps, id),
      warnings: checked.report.results.filter((row) => row.status === "warn"),
      ...(request.thread === undefined
        ? {}
        : { threaded: threaded.YOK_SLACK_THREAD !== undefined }),
    },
  };
};

export type RunSource = NonNullable<WorkflowRun["source"]>;

export type StartExtra = Readonly<{
  source: RunSource;
  permissionMode?: PermissionMode;
  thread?: ChatThread;
  user?: string;
  // Asked just before the run is registered; false refuses the start with a conflict.
  stillWanted?: () => Promise<boolean>;
}>;

// Checked before compiling, so a mistyped shipped workflow is not a compile error about a
// file under the plugin folder.
export const compileWorkflow = async (
  workflow: string,
  cwd: string,
  config: string | null,
): Promise<Result<Readonly<{ plan: WorkflowPlan; workflowPath: string }>>> => {
  const located = await locateWorkflow(workflow, cwd, config);
  if (!located.ok) return located;
  const workflowPath = located.value;
  if (!existsSync(workflowPath)) return { ok: false, error: `no workflow at ${workflowPath}` };
  const compiled = await compilePlan(workflowPath, cwd, config);
  return compiled.ok ? { ok: true, value: { plan: compiled.value, workflowPath } } : compiled;
};

const isWaitAhead = async (run: RunRef, state: State, storage: IStorage): Promise<boolean> => {
  const config = await loadRunConfig(run, storage);
  // on another git host the wait ends at once
  if (!config.ok || config.value.config.gitHost !== "github") return false;
  const plan = await compileRunWorkflow(run, config.value).catch(() => null);
  return plan !== null && hasTriggerWaitAhead(plan, state);
};

// A resume marks a stopped run running before its pane exists, so for that moment the pane
// cannot tell a delete, a stop or another resume to keep out; holding the run's lock does.
const lockedRuns = new Set<string>();

// A run held by the lock may be on its way to a new session, with its wait over and no pane yet.
const isTakenCareOf = async (
  run: WorkflowRun,
  state: State,
  deps: Pick<RunDeps, "host">,
): Promise<boolean> =>
  findTriggerWait(state) !== undefined || lockedRuns.has(run.id) || isAgentAlive(run, deps.host);

const takesWorkOn = async (
  run: WorkflowRun,
  url: string,
  deps: Pick<RunDeps, "storage" | "host">,
): Promise<boolean> => {
  const state = await readStateOrNull(deps.storage, run.id);
  if (run.name === null || state === null || !isRunLive(state.status)) return false;
  const own = listRunPullRequests(state).map((pr) => pr.toLowerCase());
  if (!own.includes(url.toLowerCase())) return false;
  if (!(await isTakenCareOf(run, state, deps))) return false;
  return isWaitAhead({ ...run, name: run.name }, state, deps.storage);
};

// The live run that will still take work on this pull request, or undefined.
export const findRunOnPullRequest = async (
  deps: Pick<RunDeps, "storage" | "host">,
  url: string,
): Promise<WorkflowRun | undefined> => {
  const runs = await deps.storage.runs.listRuns();
  const takes = await Promise.all(runs.map((run) => takesWorkOn(run, url, deps)));
  return runs.findLast((_run, index) => takes[index]);
};

const PLAIN_PULL_REQUEST_LINK = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+$/i;

// The link of the pull request a pr-fix start names, in its `pr` input or on the prompt's
// "Pull request: URL" line, as pr-triage reads them. A number, or a link under the pull request,
// is looked up; undefined when there is none or the git host does not know it.
const findNamedPullRequest = async (
  { pr, prompt }: Readonly<{ pr: JsonValue | undefined; prompt: string }>,
  cwd: string,
  deps: GitDeps,
): Promise<string | undefined> => {
  const typed = typeof pr === "string" ? pr.trim() : "";
  const named = typed || readLastLine(prompt, PULL_REQUEST_LINE);
  if (named === undefined || PLAIN_PULL_REQUEST_LINK.test(named)) return named;
  const host = await deps.gitHost(cwd);
  const found = host.ok ? await host.value.view(named) : host;
  return found.ok ? found.value.url : undefined;
};

// The live run works with its owner's GitHub login, so anyone else who gives it work must be able
// to write to the repo themselves. With no yok user, a Slack member is one yok does not know, and
// any other start comes from this machine or a schedule.
const refuseWithoutWriteAccess = async (
  run: WorkflowRun,
  link: string,
  { source, user: userId }: Pick<StartExtra, "source" | "user">,
  deps: RunDeps & GitDeps,
): Promise<Result<never, LaunchError> | undefined> => {
  if (userId === undefined && source === "slack") {
    const unknown = "this Slack account is not linked to a yok user";
    return refused(403, "forbidden", `run ${run.name} already has ${link}, and ${unknown}`);
  }
  if (userId === undefined || userId === run.user) return undefined;
  const asker = await deps.storage.users.find(userId);
  const login = asker?.accounts.github?.login;
  const refusal = `run ${run.name} already has ${link}, and ${asker?.name ?? "you"} cannot write to its repository`;
  if (login === undefined) return refused(403, "forbidden", refusal);
  const host = await deps.gitHost(
    run.cwd,
    await loadRunGitHubEnv(deps.storage, {}, run.id, deps.home),
  );
  const allowed = host.ok ? await host.value.hasPermission(link, login, "write") : host;
  if (!allowed.ok) {
    return refused(
      502,
      "git-failed",
      `could not read ${login}'s access to ${link}: ${allowed.error}`,
    );
  }
  return allowed.value ? undefined : refused(403, "forbidden", refusal);
};

// Gives a pr-fix start's work to the live run that has its pull request, so two runs never push to
// one. undefined when there is none, or it ended meanwhile: pr-fix then starts.
const handToLiveRun = async (
  { pr, prompt }: JsonObject,
  asker: Pick<StartExtra, "source" | "user">,
  cwd: string,
  deps: RunDeps & GitDeps,
): Promise<Result<LaunchReply, LaunchError> | undefined> => {
  if (typeof prompt !== "string" || prompt === "") return undefined;
  const link = await findNamedPullRequest({ pr, prompt }, cwd, deps);
  if (link === undefined) return undefined;
  const run = await findRunOnPullRequest(deps, link);
  if (run === undefined || run.name === null) return undefined;
  const refusal = await refuseWithoutWriteAccess(run, link, asker, deps);
  if (refusal !== undefined) return refusal;
  const url = readLastLine(prompt, /^Asked in (https?:\S+)\s*$/gim) ?? null;
  const stored = await appendRunEventIf(
    deps.storage,
    { ...run, name: run.name },
    {
      type: "workflow.trigger.requested",
      source: "workflow",
      payload: { pr: link, prompt, url, ...(asker.user === undefined ? {} : { user: asker.user }) },
    },
    (state) => state !== null && isRunLive(state.status),
  );
  if (!stored.ok) return undefined;
  const view = viewUrl(deps, run.id);
  return { ok: true, value: { run, attach: [], view, warnings: [], existing: true } };
};

// The one start-up path: POST /runs, trigger firings and the Slack run command all start here.
// A project yok cloned is pulled first, and every refusal comes before the run is registered.
export const startProjectRun = async (
  body: StartRunBody,
  deps: RunDeps & GitDeps,
  log: ILogger,
  extra: StartExtra,
): Promise<Result<LaunchReply, LaunchError>> => {
  const project = await pickProject(deps.storage, deps.home, body.project);
  if (!project.ok) return refused(400, "bad-request", project.error);
  const cwd = project.value.path;
  if (project.value.cloned) {
    const pulled = await deps.git.pullFastForward(cwd);
    if (!pulled.ok) {
      log.info(
        { project: project.value.name, err: pulled.error },
        "run not started: git pull failed",
      );
      return refused(422, "git-failed", "git pull --ff-only failed; see the server log");
    }
  }
  const config = body.config === undefined ? null : resolve(cwd, body.config);
  const compiled = await compileWorkflow(body.workflow, cwd, config);
  if (!compiled.ok) return refused(400, "bad-request", compiled.error);
  const badSkip = checkSkips(compiled.value.plan, body.skip ?? []);
  if (badSkip !== undefined) return refused(400, "bad-request", badSkip);
  if (compiled.value.plan.name === "pr-fix") {
    const handed = await handToLiveRun(body.inputs, extra, cwd, deps);
    if (handed?.ok) {
      log.info({ runId: handed.value.run.id }, "work given to the run that has the pull request");
    }
    if (handed !== undefined) return handed;
  }
  const { permissionMode, stillWanted, thread, source, user } = extra;
  return launchRun(
    {
      ...compiled.value,
      project: project.value.name,
      cwd,
      config,
      inputs: body.inputs,
      ...(body.name === undefined ? {} : { name: body.name }),
      policies: body.policies ?? {},
      ...(body.skip === undefined || body.skip.length === 0 ? {} : { skips: body.skip }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(thread === undefined ? {} : { thread }),
      source,
      ...(user === undefined ? {} : { user }),
      register: async (add) => {
        if (stillWanted !== undefined && !(await stillWanted())) {
          return { ok: false, error: "withdrawn while the run was being checked" };
        }
        // The run row names its project, so the insert fails once the project is gone.
        const failed = await add().then(
          () => null,
          (error: unknown) => error,
        );
        if (failed === null) return { ok: true, value: null };
        if ((await deps.storage.projects.find(project.value.name)) !== undefined) throw failed;
        return { ok: false, error: `project ${project.value.name} was removed` };
      },
    },
    deps,
    log,
  );
};

const refusalResponse = (
  c: Context<{ Variables: Vars }>,
  { status, code, message, details }: LaunchError,
) => errorResponse(c, status, code, message, details);

// Only a project on GitHub pushes with its starter's GitHub login.
const isOnGitHub = async (deps: RunDeps, body: StartRunBody): Promise<boolean> => {
  const project = await pickProject(deps.storage, deps.home, body.project);
  if (!project.ok) return false;
  const { path } = project.value;
  const file = body.config === undefined ? null : resolve(path, body.config);
  const loaded = await loadStartConfig(file, path);
  return loaded.ok && loaded.value.config.gitHost === "github";
};

const startRun = async (
  c: Context<{ Variables: Vars }>,
  deps: RunDeps & GitDeps & GitHubCalls,
  body: StartRunBody,
) => {
  const caller = c.get("caller");
  const user = caller?.userId;
  // A browser that signed in is on the web whatever its header says, or it would get the server's login.
  const claimed = StartSourceSchema.safeParse(c.req.header(SOURCE_HEADER)).data ?? "api";
  const source = caller?.via === "cookie" ? "web" : claimed;
  // A web run pushes with its starter's GitHub, as a Slack run does.
  const note =
    source === "web" && caller !== undefined && (await isOnGitHub(deps, body))
      ? await checkGitHubConnected(deps, [caller.userId, caller.user])
      : null;
  const launched = await startProjectRun(body, deps, c.get("log").child({ component: "runs" }), {
    source,
    ...(user === undefined ? {} : { user }),
  });
  if (!launched.ok) return refusalResponse(c, launched.error);
  const { run, existing } = launched.value;
  const reply = { ...launched.value, ...(note === null ? {} : { note }) };
  if (!existing) return c.json(reply, 201);
  // The note is about the caller's login, which a run that took the work may not use.
  const usesCallerLogin = run.user === user && usesStarterLogin(run);
  return c.json(usesCallerLogin ? reply : launched.value, 200);
};

// The doctor on request: the checkout's checks, plus the workflow's when one is named. The
// report is returned and nothing is stored, and a cloned project is not pulled.
const runProjectDoctor = async (
  c: Context<{ Variables: Vars }>,
  deps: RunDeps,
  body: DoctorBody,
) => {
  const project = await pickProject(deps.storage, deps.home, body.project);
  if (!project.ok) return errorResponse(c, 400, "bad-request", project.error);
  const cwd = project.value.path;
  if (body.workflow === undefined) {
    const { report } = await deps.checkCheckout({ cwd });
    return c.json({ report }, 200);
  }
  const compiled = await compileWorkflow(body.workflow, cwd, null);
  if (!compiled.ok) return errorResponse(c, 400, "bad-request", compiled.error);
  const { report } = await deps.checkCheckout({ cwd, plan: compiled.value.plan });
  return c.json({ report }, 200);
};

const conflict = (message: string): Result<never, LaunchError> => refused(409, "conflict", message);

const noSuchRun = (id: string): Result<never, LaunchError> =>
  refused(404, "not-found", `no run with id ${id}`);

export const withRunLock = async <T>(
  id: string,
  work: () => Promise<Result<T, LaunchError>>,
): Promise<Result<T, LaunchError>> => {
  if (lockedRuns.has(id)) {
    return conflict(
      `run ${id} is busy with another resume, retry, stop or delete; try again in a moment`,
    );
  }
  lockedRuns.add(id);
  try {
    return await work();
  } finally {
    lockedRuns.delete(id);
  }
};

// A context new step links its session before Claude starts on it and keeps the link when the
// relaunch fails, so the run's last linked session may never have started; the event log knows.
const lastStartedSession = (events: readonly Event[]): SessionRef | undefined =>
  events
    .flatMap((event) => {
      if (event.type !== "hooks.session-start.called") return [];
      const parsed = SessionStartCalledEvent.safeParse(event);
      if (!parsed.success) return [];
      const { agent, sessionId } = parsed.data.payload;
      return [{ agent, sessionId }];
    })
    .at(-1);

// The id of the run a resume or retry names. A name is looked up among the project's runs, as
// yok resume NAME does in that checkout.
const findRunId = async (deps: RunDeps, pick: RunPick): Promise<Result<string>> => {
  if ("id" in pick) return { ok: true, value: pick.id };
  const project = await pickProject(deps.storage, deps.home, pick.project);
  if (!project.ok) return project;
  const named = await resolveRun({
    storage: deps.storage,
    root: project.value.path,
    name: pick.name,
  });
  return named.ok ? { ok: true, value: named.value.id } : named;
};

// What launchRun checks before a new session, for a run that already has a workflow and config:
// the doctor over the env the session gets, built as every later session of the run builds it.
const checkRelaunch = async (
  deps: RunDeps,
  run: RunRef & Pick<WorkflowRun, "mcpServers">,
  agent: WorkflowAgent,
): Promise<Result<Record<string, string>, LaunchError>> => {
  const loaded = await (async () => {
    const config = unwrap(await loadRunConfig(run, deps.storage));
    // the doctor and env follow the agent this session resumes on, which may not be the workflow's
    const plan = { ...(await compileRunWorkflow(run, config)), agent };
    return { config, plan, env: await loadEnv(config, plan, run.cwd) };
  })().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
  if (loaded instanceof Error) {
    return refused(409, "conflict", `run ${run.name} cannot start a session: ${loaded.message}`);
  }
  const { config, plan, env } = loaded;
  const checked = await deps.checkCheckout({
    cwd: run.cwd,
    plan,
    env,
    run: run.mcpServers === undefined ? {} : { mcpServers: run.mcpServers },
    ...(config.path === null ? {} : { config: config.path }),
  });
  if (checked.report.failed.length > 0) {
    return refused(400, "bad-request", verdict(checked.report), checked.report);
  }
  return env.ok ? env : refused(400, "bad-request", env.error);
};

// A relaunch launches with the owner's GitHub token, so only the owner may ask for one.
const refuseOtherOwner = async (
  deps: RunDeps,
  id: string,
  callerId: string | undefined,
): Promise<Result<never, LaunchError> | undefined> => {
  const run = await deps.storage.runs.findRun(id);
  if (callerId === undefined || run?.user === undefined || run.user === callerId) return undefined;
  const owner = (await deps.storage.users.find(run.user))?.name ?? "another person";
  const message = `run ${run.name ?? id} belongs to ${owner}; only ${owner} can resume or retry it`;
  return refused(403, "forbidden", message);
};

const relaunchRun = async (
  c: Context<{ Variables: Vars }>,
  deps: RunDeps,
  body: ResumeRunBody,
  retry?: Readonly<{ answered: boolean }>,
) => {
  const found = await findRunId(deps, body.run);
  if (!found.ok) return errorResponse(c, 404, "not-found", found.error);
  const id = found.value;
  const relaunched = await withRunLock(
    id,
    async () =>
      (await refuseOtherOwner(deps, id, c.get("caller")?.userId)) ??
      relaunchFoundRun(deps, c.get("log"), id, retry),
  );
  return relaunched.ok ? c.json(relaunched.value, 200) : refusalResponse(c, relaunched.error);
};

// Brings back a run whose agent session is gone, finished or not: the last linked session
// continues on the model the run was on, in a tmux session under the run's old name. A finished
// run's resumed session stays open as a chat. The doctor runs after the guards; a retry then
// reopens a failed run's failed steps, before the launch. The caller holds the run's lock and has
// checked who asks.
export const relaunchFoundRun = async (
  deps: RunDeps,
  serverLog: ILogger,
  id: string,
  retry?: Readonly<{ answered: boolean }>,
): Promise<Result<RelaunchReply, LaunchError>> => {
  const log = serverLog.child({ component: "runs", runId: id });
  const run = await deps.storage.runs.findRun(id);
  if (run === undefined) return noSuchRun(id);
  const linked = workflowSessions(run.sessions).at(-1);
  if (run.name === null || run.terminal === null || linked === undefined) {
    return conflict(`run ${id} never started its agent session; start it again with yok run`);
  }
  const runDir = runDirOf(run.cwd, run.name);
  const state = await readStateOrNull(deps.storage, id);
  if (state === null) return conflict(`run ${run.name} has no readable state`);
  const stillAlive = `run ${run.name} still has its agent session; use yok attach ${run.name}`;
  if (await isAgentAlive(run, deps.host)) return conflict(stillAlive);
  const events = await deps.storage.runs.readEvents(id);
  const session = lastStartedSession(events) ?? linked;
  const agent = WorkflowAgentSchema.safeParse(session.agent);
  if (!agent.success) {
    return conflict(`run ${run.name} ran on ${session.agent}, which yok cannot resume`);
  }

  const { removed, held } = await clearDeadSwitchLocks(runDir, state, events);
  if (removed.length > 0) log.info({ locks: removed }, "dead switch locks removed");
  // A live helper would take the resumed session's SessionStart as its own switch's.
  if (held.length > 0) {
    return conflict(
      `run ${run.name} is still switching its model or context; try again in a minute`,
    );
  }

  const checked = await checkRelaunch(
    deps,
    {
      id,
      cwd: run.cwd,
      name: run.name,
      ...(run.mcpServers === undefined ? {} : { mcpServers: run.mcpServers }),
    },
    agent.data,
  );
  if (!checked.ok) {
    log.info({ err: checked.error.message }, "run not relaunched: its checks failed");
    return checked;
  }
  // The doctor takes seconds, in which another resume or retry of this run may have launched.
  if (await isAgentAlive(run, deps.host)) return conflict(stillAlive);

  if (retry !== undefined) {
    const reopened = await retryFailedSteps(
      deps.storage,
      { id, cwd: run.cwd, name: run.name },
      retry.answered,
    );
    if (!reopened.ok) return conflict(reopened.error);
    forgetFinishedRun(runDir);
  }
  if (retry === undefined && state.status === "cancelled") {
    const reopened = await reopenCancelledRun(deps.storage, { id, cwd: run.cwd, name: run.name });
    if (!reopened.ok) return conflict(reopened.error);
    forgetFinishedRun(runDir);
  }

  const provider = deps.providerFor(agent.data);
  const { current } = foldModelSwitch(events, state.tiers);
  const launched = await provider.launch({
    cwd: run.cwd,
    prompt: `${provider.skillPrefix}orchestrate --resume ${run.name}`,
    env: await sessionEnv(
      deps.storage,
      checked.value,
      id,
      deps.home,
      writeShim(selfArgv(), deps.home),
    ),
    pluginDir: devPluginDir(),
    orchestrateArgv: orchestrateArgv(),
    continueSession: { id: session.sessionId, terminalName: run.terminal },
    ...tierLaunch(current),
    ...(run.permissionMode === undefined ? {} : { permissionMode: run.permissionMode }),
    ...(run.systemPrompt === undefined ? {} : { systemPrompt: run.systemPrompt }),
    ...(run.mcpServers === undefined ? {} : { mcpServers: run.mcpServers }),
  });
  // The run is left as it was: removing it, as a failed start does, would lose it.
  if (!launched.ok) {
    // A stopped run stays stopped: reopened for a launch that failed, it would look running with no agent.
    if (retry === undefined && state.status === "cancelled") {
      await cancelRun(deps.storage, { id, cwd: run.cwd, name: run.name });
    }
    log.error(
      { err: String(launched.error) },
      "run not resumed: the agent session failed to launch",
    );
    const reopened =
      retry === undefined
        ? ""
        : `; its failed steps are reopened, so yok resume ${run.name} starts it`;
    return refused(502, "agent-failed", `${String(launched.error)}${reopened}`);
  }
  log.info(
    {
      agent: agent.data,
      sessionId: session.sessionId,
      terminal: run.terminal,
      model: current?.model,
    },
    retry === undefined ? "run resumed" : "run retried",
  );
  // Comments posted while the session was down; delivery waits until the agent is ready for them.
  void scheduleDelivery(id, { ...deps, log });
  return {
    ok: true,
    value: { run, attach: [...launched.value.terminal.attachCommand()], view: viewUrl(deps, id) },
  };
};

const RUNS_A_PAGE = 20;

// Filters run before the cut, so total counts only the runs that match.
const listRuns = async (c: Context<{ Variables: Vars }>, deps: RunDeps, query: RunsFilter) => {
  const projects = Object.entries(await deps.storage.projects.list());
  if (query.project !== undefined && !projects.some(([name]) => name === query.project)) {
    return errorResponse(c, 404, "not-found", `no project named ${query.project}`);
  }
  const listed = await listRunSummaries(deps.storage, deps.host);
  const matched = listed.filter(
    (run) =>
      (query.project === undefined || run.project === query.project) &&
      (query.status === undefined || query.status.includes(run.status)) &&
      (query.by === undefined || ownerMatches(run.startedBy, query.by)),
  );
  const { page = 1, limit = RUNS_A_PAGE } = query;
  const runs = query.all === "true" ? matched : matched.slice((page - 1) * limit, page * limit);
  return c.json({ runs, total: matched.length }, 200);
};

// yok rm: a run still going keeps everything, so its agent never loses its folder mid-step.
const removeRun = async (
  deps: RunDeps & SessionDeps,
  log: ILogger,
  id: string,
): Promise<Result<Readonly<{ removed: string }>, LaunchError>> => {
  const run = await deps.storage.runs.findRun(id);
  if (run === undefined) return noSuchRun(id);
  if (await holdsCheckout(deps.storage, run, deps.host)) {
    const named = run.name ?? id;
    return conflict(`run ${named} is still going; stop it first with yok stop ${named}`);
  }
  await deleteRun(deps.storage, run, deps.host, deps.sessions);
  log.child({ component: "runs", runId: id }).info({ name: run.name }, "run removed");
  return { ok: true, value: { removed: id } };
};

// yok stop: the pane goes first, so the agent writes nothing once the run is cancelled.
const stopRun = async (
  deps: RunDeps,
  log: ILogger,
  id: string,
): Promise<Result<Readonly<{ stopped: string }> & ResumeReport, LaunchError>> => {
  const run = await deps.storage.runs.findRun(id);
  if (run === undefined) return noSuchRun(id);
  if (run.terminal === null) {
    const named = run.name ?? id;
    return conflict(
      `run ${named} has not started its agent session yet; nothing to stop, delete it with yok rm ${named}`,
    );
  }
  // A run with no name never reached yok orchestrate init, so it has no state.
  const state = run.name === null ? null : await readStateOrNull(deps.storage, id);
  if (state !== null && !isRunLive(state.status)) {
    return conflict(`run ${run.name} is ${state.status}; only a run still going can be stopped`);
  }
  const pane = deps.host.find(run.terminal);
  if (await pane.isAlive()) await pane.kill();
  // Nothing to cancel without a state: the pane is ended, so the run can now be deleted.
  if (state === null || run.name === null) {
    log.child({ component: "runs", runId: id }).info({ name: run.name }, "run stopped");
    return { ok: true, value: { stopped: id, interrupted: [] } };
  }
  const stopped = await cancelRun(deps.storage, { id, cwd: run.cwd, name: run.name });
  if (!stopped.ok) return conflict(stopped.error);
  log.child({ component: "runs", runId: id }).info({ name: run.name }, "run stopped");
  return { ok: true, value: { stopped: id, interrupted: stopped.value.interrupted } };
};

// Mounted at /runs by app.ts. Chained, so each route's input and output types reach ApiType.
export const runRoutes = (deps: RunDeps & GitDeps & SessionDeps & GitHubCalls) =>
  new Hono<{ Variables: Vars }>()
    .post(
      "/",
      zValidator("json", StartRunBodySchema, (result, c) =>
        result.success ? undefined : refuseBody(c, result.error),
      ),
      (c) => startRun(c, deps, c.req.valid("json")),
    )
    .post("/resume", jsonBody(ResumeRunBodySchema), (c) =>
      relaunchRun(c, deps, c.req.valid("json")),
    )
    .post("/retry", jsonBody(RetryRunBodySchema), (c) => {
      const { answered, ...body }: RetryRunBody = c.req.valid("json");
      return relaunchRun(c, deps, body, { answered: answered ?? false });
    })
    .get("/", queryParams(ListRunsQuerySchema), (c) => listRuns(c, deps, c.req.valid("query")))
    .get("/view", (c) => c.json({ view: `${deps.publicOrigin}/runs` }, 200))
    .get("/:id/view", async (c) => {
      const id = c.req.param("id");
      if ((await deps.storage.runs.findRun(id)) === undefined) {
        return errorResponse(c, 404, "not-found", `no run with id ${id}`);
      }
      return c.json({ view: viewUrl(deps, id) }, 200);
    })
    .get("/:id/sessions", async (c) => {
      const id = c.req.param("id");
      if ((await deps.storage.runs.findRun(id)) === undefined) {
        return errorResponse(c, 404, "not-found", `no run with id ${id}`);
      }
      return c.json({ sessions: await deps.sessions.listForRun(id) }, 200);
    })
    .get("/:id/sessions/:sessionId", async (c) => {
      const { id, sessionId } = c.req.param();
      // a session left behind by a removed run is not served
      if ((await deps.storage.runs.findRun(id)) === undefined) {
        return errorResponse(c, 404, "not-found", `no run with id ${id}`);
      }
      const detail = await deps.sessions.readLog(id, sessionId);
      if (detail === undefined) {
        return errorResponse(c, 404, "not-found", `no session ${sessionId} in run ${id}`);
      }
      return c.json(detail, 200);
    })
    .post("/:id/stop", async (c) => {
      const id = c.req.param("id");
      const stopped = await withRunLock(id, () => stopRun(deps, c.get("log"), id));
      return stopped.ok ? c.json(stopped.value, 200) : refusalResponse(c, stopped.error);
    })
    .delete("/:id", async (c) => {
      const id = c.req.param("id");
      const removed = await withRunLock(id, () => removeRun(deps, c.get("log"), id));
      return removed.ok ? c.json(removed.value, 200) : refusalResponse(c, removed.error);
    });

// Mounted at /doctor by app.ts.
export const doctorRoutes = (deps: RunDeps) =>
  new Hono<{ Variables: Vars }>().post(
    "/",
    zValidator("json", DoctorBodySchema, (result, c) =>
      result.success ? undefined : refuseBody(c, result.error),
    ),
    (c) => runProjectDoctor(c, deps, c.req.valid("json")),
  );
