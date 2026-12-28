import { basename, resolve } from "node:path";
import { Command, type CommandUnknownOpts } from "@commander-js/extra-typings";
import { isWorkflowFile } from "@yok/core";
import {
  createGit,
  findRoot,
  type ILogger,
  type JsonObject,
  POLICY_NAMES,
  PoliciesSchema,
  type Result,
  requireRun,
  spawnInteractive,
  yokHome,
} from "@yok/sdk";
import {
  belongsTo,
  isCompiled,
  parsePolicyFlags,
  processEnv,
  VERSION,
  withStorage,
} from "@yok/sdk/internal";
import { existingRunLine, folderSlug, type RunPick, renderTable, startError } from "@yok/server";
import type { YokClient } from "@yok/server/client";
import {
  apiErrorText,
  commandLog,
  fail,
  isRemote,
  openForPerson,
  resolveClient,
} from "./client.ts";
import { PROJECT_REQUIRED } from "./project.ts";
import { writeProjectTypes } from "./types.ts";

export const collectInput = (pair: string, acc: Record<string, string>): Record<string, string> => {
  const index = pair.indexOf("=");
  if (index === -1) throw new Error(`--input must be KEY=VALUE, got "${pair}"`);
  return { ...acc, [pair.slice(0, index)]: pair.slice(index + 1) };
};

export const collectSkip = (path: string, acc: readonly string[]): string[] => [...acc, path];

// The run's saved policies have no say here: an unattended run can still be watched.
export const followUps = ({
  open,
  attach,
  hasTerminal,
}: {
  open: boolean;
  attach: boolean;
  hasTerminal: boolean;
}): { noOpen: boolean; attach: boolean } => ({ noOpen: !open, attach: attach && hasTerminal });

// Only what is read here: the server client's JSON type for a run is looser than WorkflowRun.
type StartedRun = Readonly<{
  run: Readonly<{ id: string; terminal: string | null }>;
  attach: readonly string[];
  view: string;
  warnings?: readonly Readonly<{ name: string; detail: string; fix: readonly string[] }>[];
}>;

// On stderr, so stdout keeps only the lines a script reads.
export const printWarnings = (warnings: StartedRun["warnings"] = []): void => {
  for (const row of warnings) {
    console.error(`warning: ${row.name}: ${row.detail}`);
    for (const fix of row.fix) console.error(`  fix: ${fix}`);
  }
};

export const showStartedRun = async (
  { run, attach, view }: StartedRun,
  flags: Readonly<{ open: boolean; attach: boolean }>,
  cwd: string,
  log: ILogger,
): Promise<void> => {
  console.log(run.id);
  console.log(`${isCompiled ? "yok" : "yok-dev"} attach --run-id ${run.id}`);
  console.log(`view: ${view}`);
  // A script, CI job or test has no terminal for tmux to attach to.
  const hasTerminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const next = followUps({ open: flags.open, attach: flags.attach, hasTerminal });
  openForPerson(view, next.noOpen);
  if (!next.attach) return;
  const [command, ...args] = attach;
  // Without TMUX, the attach also works from inside the user's own tmux.
  const exitCode = await spawnInteractive(command as string, args, {
    cwd,
    env: { TMUX: undefined },
  });
  log.info({ runId: run.id, terminal: run.terminal, exitCode }, "detached from the session");
  process.exitCode = exitCode;
};

// What a remote command that starts a session prints: nobody here attaches to it.
const printRemoteRun = ({ run, view }: StartedRun): void => console.log(`${run.id}\nview: ${view}`);

type RunFlags = Readonly<{ runId?: string; project?: string }>;

// The run as the server is asked for it, or a bare name, which only this checkout's runs can
// resolve, together with any --run-id. Otherwise --run-id wins over a name. null: no run given.
export const runPick = (
  name: string | undefined,
  flags: RunFlags,
  remote: boolean,
): Result<RunPick | string | null> => {
  if (name !== undefined && flags.project === undefined && !remote) {
    return { ok: true, value: name };
  }
  // the session's own run lives on this machine's server, never on a remote one
  const sessionRun =
    name === undefined && !remote ? processEnv().YOK_RUN_ID || undefined : undefined;
  const id = flags.runId ?? sessionRun;
  if (id !== undefined) return { ok: true, value: { id } };
  if (name === undefined) return { ok: true, value: null };
  if (flags.project !== undefined) return { ok: true, value: { project: flags.project, name } };
  return { ok: false, error: PROJECT_REQUIRED };
};

// A bare name is looked up among this checkout's runs, as yok view does; with an id as well, a
// pair naming different runs is refused.
const localPick = async (name: string, id: string | undefined): Promise<Result<RunPick>> => {
  const run = await withStorage(yokHome(), (storage) =>
    requireRun({ storage, name, id, cwd: process.cwd() }),
  );
  return run.ok ? { ok: true, value: { id: run.value.id } } : run;
};

export const projectAt = async (
  client: YokClient,
  root: string,
): Promise<Result<string | null>> => {
  const listed = await client.projects();
  if (!listed.ok) return { ok: false, error: apiErrorText(listed.error) };
  const known = listed.value.projects.find((project) => project.path === root);
  return { ok: true, value: known?.name ?? null };
};

// The checkout's project, added under its folder's name the first time a run starts in it.
const checkoutProject = async (client: YokClient, root: string): Promise<Result<string>> => {
  const known = await projectAt(client, root);
  if (!known.ok) return known;
  if (known.value !== null) return { ok: true, value: known.value };
  const name = folderSlug(basename(root));
  if (!/^[a-z]/.test(name)) {
    return {
      ok: false,
      error: `cannot name a project from "${basename(root)}"; pass --project NAME`,
    };
  }
  const added = await client.addProject({
    name,
    path: root,
    addedBy: { channel: "cli" },
  });
  if (added.ok) return { ok: true, value: name };
  // Two runs started together in a new checkout both add it; the one that loses uses the other's.
  const raced = await projectAt(client, root);
  if (raced.ok && raced.value !== null) return { ok: true, value: raced.value };
  const hint =
    added.error.code === "conflict"
      ? "; add this checkout under another name with yok project add NAME, then pass --project NAME"
      : "";
  return { ok: false, error: `${apiErrorText(added.error)}${hint}` };
};

// --project names the project; without it, the checkout this command runs in.
export const pickProjectName = async (
  client: YokClient,
  project: string | undefined,
  root: string | null,
): Promise<Result<string>> => {
  if (project !== undefined) return { ok: true, value: project };
  if (root === null) {
    return { ok: false, error: "not inside a git repository; pass --project NAME" };
  }
  return checkoutProject(client, root);
};

type RunOptions = Readonly<{
  prompt?: string;
  name?: string;
  project?: string;
  input: Record<string, string>;
  config?: string;
}>;

type RunTarget = Readonly<{ project: string; workflow: string; config?: string }>;

// The checkout's project, added if new, with its .yok/types written. Paths go absolute, which
// the server's resolve against the project root leaves as they are.
export const localTarget = async (
  client: YokClient,
  { workflow, opts, cwd }: Readonly<{ workflow: string; opts: RunOptions; cwd: string }>,
): Promise<Result<RunTarget>> => {
  const root = opts.project === undefined ? await createGit().repoRoot(cwd) : null;
  const project = await pickProjectName(client, opts.project, root);
  if (!project.ok) return project;
  // The CLI and the checkout share this machine only when the run is on this checkout.
  if (root !== null) {
    await writeProjectTypes(root, VERSION).catch((error: unknown) =>
      commandLog("run").warn({ err: error }, "could not write the SDK types to .yok/types"),
    );
  }
  const config = opts.config === undefined ? {} : { config: resolve(cwd, opts.config) };
  const path = isWorkflowFile(workflow) ? resolve(cwd, workflow) : workflow;
  return { ok: true, value: { project: project.value, workflow: path, ...config } };
};

// Paths are sent as typed: the server resolves them against its own copy of the project.
const remoteTarget = (workflow: string, opts: RunOptions): Result<RunTarget> => {
  if (opts.project === undefined) return { ok: false, error: PROJECT_REQUIRED };
  const config = opts.config === undefined ? {} : { config: opts.config };
  return { ok: true, value: { project: opts.project, workflow, ...config } };
};

// One `--NAME <value>` option per policy, with its help text, for parsePolicyFlags to read.
export const addPolicyOptions = (command: CommandUnknownOpts): void => {
  for (const name of POLICY_NAMES) {
    command.option(`--${name} <value>`, PoliciesSchema.shape[name].description ?? name);
  }
};

export const runCommand = () => {
  const command = new Command("run")
    .argument("<workflow>", "shipped workflow name (e.g. task), or workflow file to run")
    .option("--prompt <text>", "first message sent to the agent, when the workflow takes one")
    .option("--name <name>", "run name (default: derived from the prompt)")
    .option(
      "--project <name>",
      "project to run on (default: this checkout, added if new; required with --remote)",
    )
    .option("--input <key=value>", "extra input, repeatable", collectInput, {})
    .option(
      "--skip <path>",
      "skip a stage, by its id or its path through containers (prep.baseline); repeatable",
      collectSkip,
      [],
    )
    .option("--no-attach", "do not attach to the session's terminal once it starts")
    .option("--config <file>", "orchestrate config file the run reads (default: the checkout's)")
    .option("--no-open", "do not open the run's page in the browser")
    .action(async (workflowArg, opts, command) => {
      const log = commandLog("run");
      const cwd = process.cwd();
      // the flags are read as YAML and checked, so a bad value fails before anything starts
      const cliPolicies = parsePolicyFlags(opts);
      if (!cliPolicies.ok) return fail(cliPolicies.error);
      const remote = isRemote(command);
      const typed = remote ? remoteTarget(workflowArg, opts) : null;
      if (typed !== null && !typed.ok) return fail(typed.error);
      // Before the project lookup, which calls the server.
      const client = await resolveClient(remote, "stop");
      const target = typed ?? (await localTarget(client, { workflow: workflowArg, opts, cwd }));
      if (!target.ok) return fail(target.error);

      const result = await client.run({
        ...target.value,
        inputs: {
          ...(opts.prompt === undefined ? {} : { prompt: opts.prompt }),
          ...opts.input,
        } satisfies JsonObject,
        // Nobody sits at a remote run's terminal, so by default no stage waits for an answer.
        policies: remote ? { interaction: false, ...cliPolicies.value } : cliPolicies.value,
        ...(opts.name === undefined ? {} : { name: opts.name }),
        ...(opts.skip.length === 0 ? {} : { skip: opts.skip }),
      });
      if (!result.ok) return fail(startError(result.error));
      const { run, view, existing } = result.value;
      if (existing === true) {
        log.info({ runId: run.id }, "work given to the run that has the pull request");
        console.log(`${run.id}\n${existingRunLine(view)}`);
        return;
      }
      const { terminal } = run;
      log.info({ runId: run.id, workflow: run.workflow, cwd: run.cwd, terminal }, "run started");
      printWarnings(result.value.warnings);
      if (remote) return printRemoteRun(result.value);
      await showStartedRun(result.value, opts, cwd, log);
    });
  addPolicyOptions(command);
  return command;
};

type RelaunchFlags = Readonly<{
  runId?: string;
  project?: string;
  answered?: boolean;
  attach: boolean;
  open: boolean;
}>;

type Relaunch = "resume" | "retry";

// What each command can bring back: retry only a failed run, resume any whose session is over.
const CHOICE_STATUSES: Readonly<Record<Relaunch, string>> = {
  resume: "completed,failed,cancelled,gone",
  retry: "failed",
};
const CHOICES_SHOWN = 10;

// Only what the list shows and filters on: GET /runs's JSON type is looser than ListedRun.
export type RunChoice = Readonly<{
  id: string;
  name: string | null;
  workflow: string;
  status: string;
  startedAt: string;
  cwd: string;
  project: string | null;
}>;

// Where the list came from: this checkout when neither is set, one project, or with --remote
// and no project, every project.
export type ChoiceScope = Readonly<{ remote: boolean; project: string | undefined }>;

const AGE_UNITS = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
] as const;

// "2 hours ago", "1 day ago"; under a minute, "just now".
export const timeAgo = (iso: string, now: Date): string => {
  const seconds = Math.floor((now.getTime() - Date.parse(iso)) / 1000);
  const unit = AGE_UNITS.find(([, size]) => seconds >= size);
  if (unit === undefined) return "just now";
  const [label, size] = unit;
  const count = Math.floor(seconds / size);
  return `${count} ${label}${count === 1 ? "" : "s"} ago`;
};

// The flags that find a listed run again by its name: a bare name resolves only in this checkout.
const listNameFlags = ({ remote, project }: ChoiceScope): readonly string[] => {
  const where = remote ? ["--remote"] : [];
  if (project !== undefined) return [...where, "--project", project];
  return remote ? [...where, "--project", "PROJECT"] : [];
};

const describePlace = ({ remote, project }: ChoiceScope): string => {
  if (project !== undefined) return ` in project ${project}`;
  return remote ? "" : " in this repo";
};

// A list across every remote project names each run's project; any other list is one place.
const showsProject = ({ remote, project }: ChoiceScope): boolean => remote && project === undefined;

// yok ls's column names, led by the id as there.
const choiceHeaders = (scope: ChoiceScope): readonly string[] => [
  "ID",
  "NAME",
  "STATUS",
  ...(showsProject(scope) ? ["PROJECT"] : []),
  "WORKFLOW",
  "STARTED",
];

const formatChoice = (run: RunChoice, scope: ChoiceScope, now: Date): readonly string[] => [
  run.id,
  run.name ?? "-",
  run.status,
  ...(showsProject(scope) ? [run.project ?? "-"] : []),
  run.workflow,
  timeAgo(run.startedAt, now),
];

// What yok resume or yok retry prints when it is given no run: the runs it can act on, then the
// command that acts on one, by its id first, since two listed runs can share a name.
export const renderRunChoices = (
  action: Relaunch,
  runs: readonly RunChoice[],
  scope: ChoiceScope,
  now: Date,
): string => {
  const noun = action === "retry" ? "failed runs" : "runs";
  if (runs.length === 0) return `no ${noun} to ${action}${describePlace(scope)}`;
  const cli = isCompiled ? "yok" : "yok-dev";
  const byName = [cli, action, ...listNameFlags(scope), "NAME"].join(" ");
  const byId = [cli, action, ...(scope.remote ? ["--remote"] : []), "--run-id", "ID"].join(" ");
  const table = renderTable({
    headers: choiceHeaders(scope),
    rows: runs.map((run) => formatChoice(run, scope, now)),
  });
  return [
    `No run given. Recent runs you can ${action}:`,
    "",
    ...table.split("\n").map((line) => `  ${line}`),
    "",
    `${action === "resume" ? "Resume" : "Retry"} one with: ${byId}  (or: ${byName})`,
  ].join("\n");
};

// The runs a bare name finds from this checkout, decided as yok resume NAME decides it.
const keepCheckoutRuns = async (
  runs: readonly RunChoice[],
  root: string,
): Promise<readonly RunChoice[]> => {
  const owned = await Promise.all(runs.map((run) => belongsTo(run, root)));
  return runs.filter((_run, index) => owned[index]);
};

// No run given: list the runs this command can act on, on stderr, and exit 1 as a usage error
// does, since nothing was relaunched. A checkout's runs are filtered here, not by the server's
// project, so runs started in a linked worktree are listed too. A gated remote server relaunches
// a run only for its owner, so GET /me names the caller and only its runs and unowned ones stay;
// both filters run after the server's cut, so they ask for every match.
const listRunChoices = async (action: Relaunch, scope: ChoiceScope): Promise<void> => {
  const { remote, project } = scope;
  const root = remote || project !== undefined ? null : await findRoot(process.cwd());
  if (root !== null && !root.ok) return fail(root.error);
  const client = await resolveClient(remote, "stop");
  const me = remote ? await client.me() : null;
  if (me !== null && !me.ok) return fail(apiErrorText(me.error));
  const caller = me?.value.user?.id ?? null;
  const listed = await client.runs({
    status: CHOICE_STATUSES[action],
    ...(root === null && caller === null ? { limit: String(CHOICES_SHOWN) } : { all: "true" }),
    ...(project === undefined ? {} : { project }),
  });
  if (!listed.ok) return fail(apiErrorText(listed.error));
  const actionable =
    caller === null
      ? listed.value.runs
      : listed.value.runs.filter((run) => [null, caller].includes(run.startedBy?.user ?? null));
  const runs = root === null ? actionable : await keepCheckoutRuns(actionable, root.value);
  fail(renderRunChoices(action, runs.slice(0, CHOICES_SHOWN), scope, new Date()));
};

// Starts a new agent session on a run that has none: resume as it stopped, or retry its failed
// steps first. The server loads the run's env and runs the doctor, as it does for yok run.
const relaunch = async (
  action: Relaunch,
  name: string | undefined,
  opts: RelaunchFlags,
  command: CommandUnknownOpts,
): Promise<void> => {
  const log = commandLog(action);
  const remote = isRemote(command);
  const typed = runPick(name, opts, remote);
  if (!typed.ok) return fail(typed.error);
  if (typed.value === null) return listRunChoices(action, { remote, project: opts.project });
  // An id goes to the server as it is: one that never ran orchestrate init has no folder here,
  // and the server says how to start it again.
  const pick =
    typeof typed.value === "string"
      ? await localPick(typed.value, opts.runId)
      : { ok: true as const, value: typed.value };
  if (!pick.ok) return fail(pick.error);
  const client = await resolveClient(remote, "stop");
  const result =
    action === "retry"
      ? await client.retry({ run: pick.value, answered: opts.answered === true })
      : await client.resume({ run: pick.value });
  if (!result.ok) return fail(startError(result.error));
  const done = action === "retry" ? "run retried" : "run resumed";
  log.info({ runId: result.value.run.id, terminal: result.value.run.terminal }, done);
  if (remote) return printRemoteRun(result.value);
  await showStartedRun(result.value, opts, process.cwd(), log);
};

export const resumeCommand = () =>
  new Command("resume")
    .description("Bring back a run whose agent session is gone, after a reboot or a crash")
    .argument("[name]", "run name in this repo (default: $YOK_RUN_ID, else list runs to resume)")
    .option("--run-id <id>", "resume by run id instead of name")
    .option(
      "--project <name>",
      "project the named run is in (required with --remote when naming a run)",
    )
    .option("--no-attach", "do not attach to the session's terminal once it starts")
    .option("--no-open", "do not open the run's page in the browser")
    .action((name, opts, command) => relaunch("resume", name, opts, command));

export const retryCommand = () =>
  new Command("retry")
    .description("Bring back a failed run from the step that failed, in a new agent session")
    .argument("[name]", "run name in this repo (default: $YOK_RUN_ID, else list failed runs)")
    .option("--run-id <id>", "retry by run id instead of name")
    .option(
      "--project <name>",
      "project the named run is in (required with --remote when naming a run)",
    )
    .option("--answered", "retry a step that failed waiting on a person, once it is dealt with")
    .option("--no-attach", "do not attach to the session's terminal once it starts")
    .option("--no-open", "do not open the run's page in the browser")
    .action((name, opts, command) => relaunch("retry", name, opts, command));
