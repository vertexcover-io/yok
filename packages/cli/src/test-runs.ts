import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Event, type IStorage, runDirOf, type State, type WorkflowRun } from "@yok/sdk";
import {
  builtInHandlers,
  createState,
  type ImportedComment,
  processEnv,
  projectEvents,
  withStorage,
} from "@yok/sdk/internal";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";

const addProject = async (storage: IStorage, run: WorkflowRun): Promise<void> => {
  if ((await storage.projects.find(run.project)) !== undefined) return;
  const project = { path: run.cwd, addedBy: { channel: "cli" }, addedAt: run.createdAt };
  const added = await storage.projects.add(run.project, project);
  if (!added.ok) throw new Error(added.error);
};

const addRun = async (
  storage: IStorage,
  run: WorkflowRun,
  state: State | undefined,
): Promise<void> => {
  const { cwd: _cwd, ...draft } = run;
  await storage.runs.addRun(state === undefined ? draft : { ...draft, name: null });
  if (state === undefined || run.name === null) return;
  const named = await storage.runs.initRun(run.id, run.name, state);
  if (!named.ok) throw new Error(named.error);
};

// Runs as `yok run` leaves them in HOME/yok.db; states holds, by run id, the state init gave one.
export const seedRuns = (
  home: string,
  runs: readonly WorkflowRun[],
  states: Readonly<Record<string, State>> = {},
): Promise<void> =>
  withStorage(home, async (storage) => {
    for (const run of runs) {
      await addProject(storage, run);
      await addRun(storage, run, states[run.id]);
    }
  });

// Events stored as given under seq 1, 2, …, for a run with none yet; no handler folds them, and
// the run's state, if it has one, only has its lastEventSeq moved.
export const seedEvents = (home: string, runId: string, events: readonly Event[]): Promise<void> =>
  withStorage(home, async (storage) => {
    const state = await storage.runs.readState(runId);
    for (const [index, event] of events.entries()) {
      const seq = index + 1;
      const appended = await storage.runs.appendEvent(runId, {
        event: { ...event, seq, runId },
        state: state === null ? null : { ...state, lastEventSeq: seq },
        expectedSeq: index,
      });
      if (appended.kind === "conflict") throw new Error(`seeding event ${event.id} conflicted`);
    }
  });

export const savedRun = (home: string, runId: string): Promise<WorkflowRun | undefined> =>
  withStorage(home, (storage) => storage.runs.findRun(runId));

export const savedRuns = (home: string): Promise<readonly WorkflowRun[]> =>
  withStorage(home, (storage) => storage.runs.listRuns());

export const savedState = (home: string, runId: string): Promise<State | null> =>
  withStorage(home, (storage) => storage.runs.readState(runId));

export const savedEvents = (home: string, runId: string): Promise<readonly Event[]> =>
  withStorage(home, (storage) => storage.runs.readEvents(runId));

// The yok CLI as a subprocess against a repo and a home of their own, for the run e2e tests.
// Bun would load the repo's .env into the CLI, and from there the server and tmux, by itself.
export const NO_DOTENV = "--env-file=/dev/null";

export const CLI = join(import.meta.dir, "index.ts");
export const FAKE_AGENT = join(
  import.meta.dir,
  "..",
  "..",
  "core",
  "src",
  "agents",
  "fixtures",
  "fake-agent.ts",
);
export const ORCHESTRATE = [CLI, "orchestrate"] as const;

export const OK_WORKFLOW = [
  "name: ok",
  "inputs:",
  "  prompt: { type: string }",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "",
].join("\n");

// One exec node that exits 1, so the run fails on it.
export const FAIL_WORKFLOW = [
  "name: fail",
  "inputs:",
  "  prompt: { type: string }",
  "nodes:",
  "  - id: two",
  "    type: exec",
  "    runtime: sh",
  '    script: "exit 1"',
  "    input: null",
  "",
].join("\n");

export const CYCLE_WORKFLOW = [
  "name: bad",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "    dependsOn: [b]",
  "  - id: b",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "    dependsOn: [a]",
  "",
].join("\n");

export const makeRepo = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-e2e-repo-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".yok/\n");
  writeFileSync(join(dir, "orchestrate.config.json"), '{ "version": 2 }\n');
  writeFileSync(join(dir, "ok.yaml"), OK_WORKFLOW);
  writeFileSync(join(dir, "bad.yaml"), CYCLE_WORKFLOW);
  writeFileSync(join(dir, "fail.yaml"), FAIL_WORKFLOW);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

// A server started by ensureServer runs with its cwd set to YOK_HOME.
export const serverPids = (home: string): readonly number[] =>
  spawnSync("lsof", ["-t", "-a", "-d", "cwd", "+d", home], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map(Number)
    .filter((pid) =>
      spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(
        "server start",
      ),
    );

export type TestEnv = Readonly<{
  home: string;
  socket: string;
  fakeOut: string;
  env: NodeJS.ProcessEnv;
}>;

export const cleanups: Array<() => void> = [];
// Each file calls this from afterEach; the helpers here only queue what a test made.
export const runCleanups = (): void => {
  for (const cleanup of cleanups.splice(0)) cleanup();
};

export const makeEnv = (owner: Array<() => void> = cleanups): TestEnv => {
  const home = mkdtempSync(join(tmpdir(), "yok-run-e2e-home-"));
  const socket = `yok-e2e-${randomUUID()}`;
  const fakeOut = join(mkdtempSync(join(tmpdir(), "yok-run-e2e-out-")), "out.jsonl");
  owner.push(() => {
    for (const pid of serverPids(home)) process.kill(pid, "SIGKILL");
    killTmuxServer(socket);
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    socket,
    fakeOut,
    env: {
      ...processEnv(),
      YOK_HOME: home,
      YOK_TMUX_SOCKET: socket,
      YOK_CLAUDE_BIN: FAKE_AGENT,
      FAKE_AGENT_OUT: fakeOut,
    },
  };
};

export const yok = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): { code: number; stdout: string; stderr: string } => {
  const run = spawnSync("bun", [NO_DOTENV, CLI, ...args], { cwd, env, encoding: "utf8" });
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
};

export const spawnHarness = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolvePromise) => {
    const child = spawn("bun", [NO_DOTENV, CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });

export const stopServer = (cwd: string, env: NodeJS.ProcessEnv): void => {
  yok(cwd, env, "server", "stop");
};

// A record still being written has no newline yet, so the text after the last one is left out.
export const readLines = (path: string): Array<Record<string, unknown>> =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .slice(0, -1)
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

// The doctor runs the fake agent with --version; the launch is the call that carries the hooks.
export const isLaunch = (record: Record<string, unknown>): boolean =>
  Array.isArray(record.argv) && record.argv.includes("--settings");

export const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await Bun.sleep(50);
  }
};

// The files a yok from before yok.db kept, for the yok import-files tests.

export const gitCheckout = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  // init's first state records HEAD's sha, so the checkout needs a commit
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"],
    { cwd: dir },
  );
  return dir;
};

export const writeJson = (path: string, value: unknown): void =>
  writeFileSync(path, JSON.stringify(value, null, 2));

export type OldRun = Omit<WorkflowRun, "project">;

export const oldRun = (
  id: string,
  name: string | null,
  cwd: string,
  extra: Partial<OldRun> = {},
): OldRun => ({
  id,
  workflow: "ok",
  workflowPath: join(cwd, "ok.yaml"),
  inputs: { task: "fix the login" },
  cwd,
  sessions: [{ agent: "claude", sessionId: "s-1" }],
  name,
  terminal: `claude-${name ?? "unnamed"}`,
  config: null,
  tiers: null,
  createdAt: "2026-02-01T00:00:00.000Z",
  ...extra,
});

export const writeRegistry = (home: string, runs: readonly OldRun[]): void =>
  writeJson(join(home, "registry.json"), {
    version: 1,
    runs: Object.fromEntries(runs.map((run) => [run.id, run])),
  });

export const oldEvent = (runId: string, seq: number, type = "custom.demo.ping"): Event => ({
  schemaVersion: 1,
  seq,
  id: `evt-${runId}-${seq}`,
  ts: `2026-02-01T00:0${seq}:00.000Z`,
  type,
  source: "test",
  runId,
  payload: { seq },
});

export const oldComment = (id: string, extra: Partial<ImportedComment> = {}): ImportedComment => ({
  id,
  file: "artifacts/plan.md",
  kind: "comment",
  text: `about ${id}`,
  status: "sent",
  createdAt: "2026-02-01T00:10:00.000Z",
  thread: [{ by: "user", text: `about ${id}`, at: "2026-02-01T00:10:00.000Z" }],
  ...extra,
});

type RunFolderInput = Readonly<{
  run: OldRun;
  events: readonly Event[];
  // the seq state.json was last written at; the events after it were stored but never folded
  stateSeq?: number;
  comments?: readonly ImportedComment[];
  eventHandlers?: State["eventHandlers"];
}>;

// A run folder as init and the event store left it: state.json is the first state folded up to
// stateSeq, beside the whole event.jsonl. Returns state.json as written.
export const writeRunFolder = async ({
  run,
  events,
  stateSeq = events.length,
  comments,
  eventHandlers = {},
}: RunFolderInput): Promise<State> => {
  const dir = runDirOf(run.cwd, run.name ?? "");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workflow.yaml"), "name: ok\n");
  const first = await createState({
    runId: run.id,
    runDir: dir,
    version: "1.0.0",
    eventHandlers,
  });
  const state = projectEvents({
    state: first,
    events: events.slice(0, stateSeq),
    handlers: builtInHandlers,
  });
  writeJson(join(dir, "state.json"), state);
  writeFileSync(join(dir, "event.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  if (comments !== undefined) writeJson(join(dir, "comments.json"), { version: 1, comments });
  return state;
};

// A home an older yok left: user u_1a2b3c4d, project app at CHECKOUT, run r-1 (fix-login, 2
// events, 1 comment), run r-2 (old-task) whose folder is gone, trigger t-aaaa1111 and one fire.
export const writeOldHome = async (home: string, checkout: string): Promise<void> => {
  const at = "2026-01-01T00:00:00.000Z";
  writeJson(join(home, "users.json"), {
    u_1a2b3c4d: {
      name: "Ana",
      email: "ana@example.com",
      accounts: { github: { id: 101, login: "ana" } },
    },
  });
  writeJson(join(home, "projects.yaml"), {
    app: { path: checkout, addedBy: { channel: "cli" }, addedAt: at },
  });
  const run = oldRun("r-1", "fix-login", checkout, { user: "u_1a2b3c4d" });
  writeRegistry(home, [run, oldRun("r-2", "old-task", checkout)]);
  await writeRunFolder({
    run,
    events: [oldEvent("r-1", 1), oldEvent("r-1", 2)],
    comments: [oldComment("c1")],
  });
  const trigger = {
    id: "t-aaaa1111",
    name: "digest",
    config: null,
    cron: "0 9 * * *",
    timezone: "UTC",
    nextFireAt: "2026-02-02T09:00:00.000Z",
    createdAt: at,
    project: "app",
    workflow: "task",
  };
  writeJson(join(home, "triggers.json"), { version: 1, triggers: { [trigger.id]: trigger } });
  const fire = {
    triggerId: trigger.id,
    slot: "2026-02-01T09:00:00.000Z",
    status: "started",
    runId: "r-1",
    runName: "fix-login",
    at: "2026-02-01T09:00:01.000Z",
  };
  writeFileSync(join(home, "trigger-fires.jsonl"), `${JSON.stringify(fire)}\n`);
};
