import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ITerminal, ITerminalHost } from "./agent.ts";
import {
  type Config,
  defaultConfig,
  loadConfigAt,
  loadConfigFile,
  loadConfigOrDefault,
} from "./config.ts";
import { isRunLive, type Result, type State } from "./contracts.ts";
import { findTriggerWait, type RunRef, runDirOf } from "./events.ts";
import { createGit } from "./git.ts";
import { type McpServers, resolveMcpServers } from "./mcp-servers.ts";
import { processEnv } from "./process.ts";
import type { WorkflowRun } from "./registry.ts";
import type { IStorage } from "./repositories.ts";
import { useStorage } from "./storage.ts";
import {
  resolveSystemPrompt,
  type SystemPrompt,
  type SystemPromptSetting,
} from "./system-prompt.ts";

const git = createGit();

const metaRepoOf = async (repo: string, dir: string): Promise<string | undefined> => {
  const parent = dirname(dir);
  if (parent === dir) return undefined;
  const config = await loadConfigOrDefault(parent);
  const claims =
    config.ok &&
    config.value.workspace.layout === "multi" &&
    Object.values(config.value.packages).some((pkg) => resolve(parent, pkg.path) === repo);
  return claims ? parent : metaRepoOf(repo, parent);
};

// The common git dir is shared by every worktree, so its parent is the main checkout wherever cwd is.
export const findRoot = async (cwd: string): Promise<Result<string>> => {
  const commonDir = await git.commonDir(cwd);
  if (commonDir === null) return { ok: false, error: "not inside a git repo; run from one" };
  const main = dirname(commonDir);
  return { ok: true, value: (await metaRepoOf(main, main)) ?? main };
};

// Unlike findRoot, this stays in a linked worktree: a branch's config applies to runs started there.
export const findConfigRoot = async (cwd: string): Promise<Result<string>> => {
  const top = await git.repoRoot(cwd);
  if (top === null) return { ok: false, error: `${cwd} is not inside a git repo` };
  return { ok: true, value: (await metaRepoOf(top, top)) ?? top };
};

export type CheckoutConfig = Readonly<{ config: Config; path: string | null; root: string }>;

const loadConfigWithRoot = async (path: string, root: string): Promise<Result<CheckoutConfig>> => {
  const loaded = await loadConfigAt(path);
  return loaded.ok ? { ok: true, value: { config: loaded.value.config, path, root } } : loaded;
};

// The file `yok run --config` named; its relative paths resolve against its own folder.
export const loadNamedConfig = (path: string): Promise<Result<CheckoutConfig>> =>
  loadConfigWithRoot(path, dirname(path));

// The config of cwd's checkout; a checkout with none gets the default.
export const loadCheckoutConfig = async (cwd: string): Promise<Result<CheckoutConfig>> => {
  const root = await findConfigRoot(cwd);
  if (!root.ok) return root;
  const loaded = await loadConfigFile(root.value);
  if (loaded.ok) return { ok: true, value: { ...loaded.value, root: root.value } };
  if (loaded.error.code !== "CONFIG_MISSING") return { ok: false, error: loaded.error.message };
  return { ok: true, value: { config: defaultConfig(), path: null, root: root.value } };
};

// The config a run starting in cwd reads: the file `yok run --config` named, else the checkout's.
export const loadStartConfig = (
  config: string | null,
  cwd: string,
): Promise<Result<CheckoutConfig>> =>
  config === null ? loadCheckoutConfig(cwd) : loadNamedConfig(config);

type AgentSettings = Readonly<{
  systemPrompt: Result<SystemPrompt | undefined>;
  mcpServers: Result<McpServers | undefined>;
}>;

// The systemPrompt and mcpServers a run starting in cwd gives its agent. yok run and the doctor
// both read them here, so they agree. A prompt that cannot be read counts as no bytes beside the
// servers and carries its own error.
export const resolveAgentSettings = async (
  { config, root }: CheckoutConfig,
  workflow: Readonly<{
    systemPrompt?: SystemPromptSetting | "none" | undefined;
    mcpServers?: McpServers | undefined;
  }>,
  cwd: string,
): Promise<AgentSettings> => {
  const systemPrompt = await resolveSystemPrompt({
    workflow: workflow.systemPrompt,
    config: config.systemPrompt,
    cwd,
    configRoot: root,
  });
  const mcpServers = resolveMcpServers({
    config: config.mcpServers,
    workflow: workflow.mcpServers,
    systemPrompt: systemPrompt.ok ? systemPrompt.value : undefined,
  });
  return { systemPrompt, mcpServers };
};

// The config init recorded in the run's state. A recorded file that is gone is an error, never
// a fallback, since reading another config would hide the mistake.
export const loadRunConfig = (run: RunRef, storage?: IStorage): Promise<Result<CheckoutConfig>> =>
  useStorage(storage, async (opened) =>
    loadRecordedConfig((await opened.runs.readState(run.id))?.config, run.cwd),
  );

// A state written before init recorded its config has none, so its checkout is searched.
export const loadRecordedConfig = async (
  recorded: State["config"],
  cwd: string,
): Promise<Result<CheckoutConfig>> => {
  if (recorded === undefined) return loadCheckoutConfig(cwd);
  if (recorded.path === null) {
    return { ok: true, value: { config: defaultConfig(), path: null, root: recorded.root } };
  }
  return loadConfigWithRoot(recorded.path, recorded.root);
};

export type RunLookup = Readonly<{ storage?: IStorage; root: string; name: string }>;

// The folder must still exist, since writing to it would recreate a run folder with no
// workflow.started.
const toRunRef = (run: WorkflowRun, name: string): Result<RunRef> => {
  const dir = runDirOf(run.cwd, name);
  if (!existsSync(dir)) return { ok: false, error: `${dir} no longer exists` };
  return { ok: true, value: { id: run.id, cwd: run.cwd, name } };
};

// yok run saves the folder it started in, which can be a linked worktree or a multi-layout
// sub-repo, so a run belongs to the root its own folder resolves to.
export const belongsTo = async (run: Pick<WorkflowRun, "cwd">, root: string): Promise<boolean> => {
  if (run.cwd === root) return true;
  const runRoot = await findRoot(run.cwd);
  return runRoot.ok && runRoot.value === root;
};

const resolveRunIn = async (
  storage: IStorage,
  root: string,
  name: string,
): Promise<Result<RunRef>> => {
  const named = await storage.runs.findRunsByName(name);
  const owned = await Promise.all(named.map((candidate) => belongsTo(candidate, root)));
  const run = named.find((_, index) => owned[index]);
  if (run === undefined) {
    return {
      ok: false,
      error: `no run named "${name}" in ${root}; start one with orchestrate init`,
    };
  }
  return toRunRef(run, name);
};

export const resolveRun = ({ storage, root, name }: RunLookup): Promise<Result<RunRef>> =>
  useStorage(storage, (opened) => resolveRunIn(opened, root, name));

const findRunById = async (storage: IStorage, runId: string): Promise<Result<WorkflowRun>> => {
  const run = await storage.runs.findRun(runId);
  return run === undefined
    ? { ok: false, error: `run ${runId} not found` }
    : { ok: true, value: run };
};

const findInitializedRun = async (storage: IStorage, runId: string): Promise<Result<RunRef>> => {
  const run = await findRunById(storage, runId);
  if (!run.ok) return run;
  const { name } = run.value;
  if (name === null) {
    return { ok: false, error: `run ${runId} is not initialized; run orchestrate init` };
  }
  return toRunRef(run.value, name);
};

const findRunByName = async (
  storage: IStorage,
  name: string,
  cwd: string,
): Promise<Result<RunRef>> => {
  const root = await findRoot(cwd);
  return root.ok ? resolveRunIn(storage, root.value, name) : root;
};

export type PickRunInput = Readonly<{
  storage?: IStorage;
  name?: string | undefined;
  id?: string | undefined;
  // runs are named per main checkout, the one this folder belongs to
  cwd: string;
}>;

const pickRunById = async (
  storage: IStorage,
  id: string,
  name: string | undefined,
): Promise<Result<RunRef | undefined>> => {
  const run = await findInitializedRun(storage, id);
  if (!run.ok || name === undefined || run.value.name === name) return run;
  return {
    ok: false,
    error: `--run ${name} and --run-id ${id} name different runs; ${id} is ${run.value.name}`,
  };
};

// --run-id, else --run, else $YOK_RUN_ID: a flag always wins over the session's environment.
// Nothing naming a run picks none without opening yok.db, for the commands that can go on
// without one.
export const pickRun = async (input: PickRunInput): Promise<Result<RunRef | undefined>> => {
  const { name, cwd } = input;
  const id = input.id ?? (name === undefined ? processEnv().YOK_RUN_ID || undefined : undefined);
  if (id === undefined && name === undefined) return { ok: true, value: undefined };
  return useStorage(input.storage, (opened) =>
    id === undefined ? findRunByName(opened, name ?? "", cwd) : pickRunById(opened, id, name),
  );
};

export const requireRun = async (input: PickRunInput): Promise<Result<RunRef>> => {
  const picked = await pickRun(input);
  if (!picked.ok) return picked;
  return picked.value === undefined
    ? { ok: false, error: "no run: pass --run or --run-id, or run inside a yok session" }
    : { ok: true, value: picked.value };
};

// The one line that tells a person how a finished run ended and how to bring it back: a failed
// run from the step that failed, any other from where it stopped.
export const closingLine = (
  name: string,
  status: Exclude<State["status"], "running" | "blocked">,
): string =>
  status === "failed"
    ? `Run ${name} failed. Retry it from the failed step with: yok retry ${name}`
    : `Run ${name} ${status}. Resume it with: yok resume ${name}`;

// The session is gone: a finished run says how it ended, one waiting on a trigger that it waits,
// any other run how to bring it back.
// A state that does not parse throws; that run is treated as one still going.
const goneMessage = async (storage: IStorage, run: WorkflowRun): Promise<string> => {
  const name = run.name ?? run.id;
  const state = await storage.runs.readState(run.id).catch(() => null);
  if (state !== null && !isRunLive(state.status)) return closingLine(name, state.status);
  if (state !== null && findTriggerWait(state) !== undefined) {
    return `Run ${name} is waiting for its pull request to be merged. Its session opens again when there is work.`;
  }
  return `Run ${name} has no running session. Resume it with: yok resume ${name}`;
};

// The run's pane while its session is up; otherwise the line a person is shown instead of a
// terminal, by `yok attach` and by the browser terminal alike.
export const findRunPane = async (
  host: ITerminalHost,
  run: WorkflowRun,
  storage?: IStorage,
): Promise<Result<ITerminal>> => {
  if (run.terminal === null) return { ok: false, error: `run ${run.id} has no terminal yet` };
  const pane = host.find(run.terminal);
  if (await pane.isAlive()) return { ok: true, value: pane };
  const gone = await useStorage(storage, (opened) => goneMessage(opened, run));
  return { ok: false, error: gone };
};

export const loadPickedConfig = (
  run: RunRef | undefined,
  cwd: string,
  storage?: IStorage,
): Promise<Result<CheckoutConfig>> =>
  run === undefined ? loadCheckoutConfig(cwd) : loadRunConfig(run, storage);
