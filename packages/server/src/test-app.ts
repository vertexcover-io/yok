import { afterEach } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type DoctorRow, summarize } from "@yok/core";
import type {
  Blocker,
  IAgentProvider,
  IPullRequests,
  IStorage,
  JsonValue,
  LaunchOptions,
  NodeRun,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { createGit, execWithTimeout, noopLogger, runDirOf } from "@yok/sdk";
import {
  appendRunEvent,
  type ISessionStore,
  memorySessionStore,
  memoryStorage,
  type SessionRowsInput,
} from "@yok/sdk/internal";
import type { Hono } from "hono";
import { websocket } from "hono/bun";
import { stopDeliveries } from "./delivery.ts";
import {
  addWorktree,
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  fakePullRequests,
  git,
  type HeadlessCall,
  seedRun,
  seedState,
  since,
  wakingSleeps,
} from "./fake-host.ts";
import { type GitHubCalls, sessionSecret, signValue } from "./identity.ts";
import { createRoot } from "./server.ts";
import { DESIGN, page, tempDir } from "./test-browser.ts";

// The whole server as startServer builds it, over fakes of everything outside it: the agent, its
// tmux sessions, GitHub and the doctor. The browser journeys and the sections open their pages here.

export type TestApp = Readonly<{
  origin: string;
  storage: IStorage;
  sessions: ISessionStore;
  // the tmux sessions that are up; a launch adds its own
  alive: Set<string>;
  // each text typed and key pressed in the agent's terminal, such as keys:Escape
  calls: readonly string[];
  // what each agent session was started with, the first one first
  launches: readonly LaunchOptions[];
  stop: () => Promise<void>;
  // cuts every connection and answers nothing until comeBack, as a server that restarts does
  goDown: () => Promise<void>;
  comeBack: () => void;
  // what a browser signed in as a yok user sends
  sessionCookie: (userId: string) => Promise<string>;
  // signs the browser in as a yok user of a gated server
  signIn: (userId: string) => Promise<void>;
}>;

type Given = Readonly<{
  gated?: boolean;
  gitHost?: IPullRequests;
  // the agent's headless call: what it answers a finished run's question or a decision on a menu with
  answer?: HeadlessCall;
  // what an attached terminal shows
  screen?: string;
  // what yok reads on the agent's own screen, by the name of its terminal
  agentScreen?: (terminal: string) => string;
  // holds a launch back until it resolves
  launching?: () => Promise<void>;
  // the server's own settings, as HOME/.env gives them
  env?: string;
  // the doctor's checks before a start; one that fails refuses it
  checks?: readonly DoctorRow[];
  // what GitHub answers a check of a person's token
  githubFetch?: GitHubCalls["githubFetch"];
}>;

// Answers every comment the question names, as the agent's headless call does.
const answerAll =
  (text: string): HeadlessCall =>
  async ({ prompt }) => {
    const ids = [...new Set(prompt.match(/\bc\d+\b/g) ?? [])];
    const answers = ids.map((id) => ({ id, status: "answered", text }));
    return { ok: true, sessionId: "s-question", output: JSON.stringify({ answers }) };
  };

const READS = /^(close|find(?!OrAdd)|list|live|read|search|sync)/;

// STORE, with WAKE called after each of its writes.
const wakeOnWrite = <T extends object>(store: T, wake: () => void): T =>
  new Proxy(store, {
    get: (target, name) => {
      const member: unknown = Reflect.get(target, name);
      if (typeof member !== "function" || READS.test(String(name))) return member;
      return async (...args: readonly unknown[]): Promise<unknown> => {
        const answer: unknown = await Reflect.apply(member, target, args);
        wake();
        return answer;
      };
    },
  });

const wakingStorage = (storage: IStorage, wake: () => void): IStorage => ({
  users: wakeOnWrite(storage.users, wake),
  runs: wakeOnWrite(storage.runs, wake),
  projects: wakeOnWrite(storage.projects, wake),
  comments: wakeOnWrite(storage.comments, wake),
  artifacts: wakeOnWrite(storage.artifacts, wake),
  triggers: wakeOnWrite(storage.triggers, wake),
  close: storage.close,
});

export const startTestApp = async ({
  gated = false,
  gitHost = fakePullRequests([]),
  answer = answerAll("Yes."),
  screen = "",
  agentScreen = () => EMPTY_BOX,
  launching = async () => {},
  env = "",
  checks = [],
  githubFetch,
}: Given = {}): Promise<TestApp> => {
  const home = tempDir();
  writeFileSync(join(home, ".env"), env);
  // the pages' streams look again on each write, so no journey waits out the second between two looks
  const { makeLoopSleep, wake } = wakingSleeps();
  const storage = wakingStorage(memoryStorage(), wake);
  const sessions = wakeOnWrite(memorySessionStore(), wake);
  const alive = new Set<string>();
  const launches: LaunchOptions[] = [];
  const { host: fake, calls } = fakeHost(agentScreen, (name) => alive.has(name));
  const host = {
    ...fake,
    list: async () => [...alive],
    find: (name: string) => ({
      ...fake.find(name),
      kill: () => {
        alive.delete(name);
        return fake.find(name).kill();
      },
      attachCommand: () => ["sh", "-c", 'printf "%s" "$1"; exec sleep 600', "sh", screen],
    }),
  };
  const provider: IAgentProvider = {
    ...claudeOver(host, answer),
    launch: async (options) => {
      launches.push(options);
      await launching();
      const { continueSession, env } = options;
      const terminalName = continueSession?.terminalName ?? `t-${env?.YOK_RUN_ID}`;
      alive.add(terminalName);
      return { ok: true, value: { terminalName, terminal: host.find(terminalName) } };
    },
  };
  const serve = (port: number, fetch: Hono["fetch"]) =>
    Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch, websocket });
  let server = serve(0, () => new Response("starting", { status: 503 }));
  const port = Number(server.port);
  const domain = `localhost:${port}`;
  const origin = `http://${domain}`;
  const stopping = new AbortController();
  const root = createRoot({
    storage,
    sessions,
    providerFor: () => provider,
    host,
    log: noopLogger,
    home,
    publicOrigin: origin,
    pid: process.pid,
    version: "test",
    startedAt: Date.now(),
    stopping: stopping.signal,
    git: createGit(),
    gitHost: async () => ({ ok: true, value: gitHost }),
    githubFetch,
    gitExec: execWithTimeout(60_000, { GIT_TERMINAL_PROMPT: "0" }),
    checkCheckout: async () => ({ env: { ok: true, value: {} }, report: summarize(checks) }),
    port,
    domain,
    gated,
    now: () => new Date(),
    openInEditor: () => ({ ok: true, value: null }),
    // no journey waits out the half minute between two readings of a run's code
    changesEveryMs: 300,
    makeLoopSleep,
  });
  server.reload({ fetch: root.fetch, websocket });
  const signSession = async (userId: string): Promise<string> => {
    const session = { sub: userId, purpose: "session" as const, exp: Date.now() + 3_600_000 };
    return signValue(await sessionSecret(home), session);
  };
  return {
    origin,
    storage,
    sessions,
    alive,
    calls,
    launches,
    goDown: () => server.stop(true),
    comeBack: () => {
      server = serve(port, root.fetch);
    },
    sessionCookie: async (userId) => `yok_session=${await signSession(userId)}`,
    signIn: async (userId) => {
      const value = await signSession(userId);
      await page.context().addCookies([{ name: "yok_session", value, url: origin }]);
    },
    stop: async () => {
      stopping.abort();
      await server.stop(true);
      await storage.close();
    },
  };
};

// A git checkout holding FILES, registered as project NAME.
export const addTestProject = async (
  app: TestApp,
  name: string,
  files: Readonly<Record<string, string>> = {},
): Promise<string> => {
  const path = join(tempDir(), name);
  mkdirSync(path);
  git(path, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  const project = { path, addedBy: { channel: "api" }, addedAt: "2026-01-01T00:00:00.000Z" };
  const added = await app.storage.projects.add(name, project);
  if (!added.ok) throw new Error(added.error);
  return path;
};

type RunSeed = Readonly<{
  name: string;
  project: string;
  cwd: string;
  // whether its agent's session is up
  live: boolean;
  run?: Partial<WorkflowRun>;
  state?: Partial<State>;
  // under the run's folder, such as artifacts/plan.md
  files?: Readonly<Record<string, string>>;
}>;

// A run the server started and its agent named, with its folder as orchestrate init leaves it.
export const addTestRun = async (
  app: TestApp,
  { name, project, cwd, live, run = {}, state = {}, files = {} }: RunSeed,
): Promise<WorkflowRun> => {
  const id = run.id ?? `r-${name}`;
  const stored: WorkflowRun = {
    project,
    workflow: "task",
    workflowPath: join(cwd, "task.yaml"),
    inputs: {},
    cwd,
    sessions: [{ agent: "claude", sessionId: `s-${name}` }],
    name,
    terminal: `t-${name}`,
    config: null,
    tiers: null,
    createdAt: new Date().toISOString(),
    ...run,
    id,
  };
  const runDir = runDirOf(cwd, name);
  mkdirSync(join(runDir, "artifacts"), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(runDir, file)), { recursive: true });
    writeFileSync(join(runDir, file), text);
  }
  const named = { runId: id, runName: name, startedAt: stored.createdAt };
  const handed = Object.keys(files).filter((file) => file.startsWith("artifacts/"));
  await seedRun(app.storage, stored, { ...seedState(runDir, {}), ...named, ...state }, handed);
  if (live && stored.terminal !== null) app.alive.add(stored.terminal);
  return stored;
};

export const emitOn = async (
  app: TestApp,
  { id, cwd, name }: Pick<WorkflowRun, "id" | "cwd" | "name">,
  type: string,
  payload: Record<string, JsonValue>,
  nodeId?: string,
): Promise<void> => {
  const node = nodeId === undefined ? {} : { nodeId, nodeRunId: `n-${nodeId}` };
  const event = { type, source: "test", payload, ...node };
  const added = await appendRunEvent(app.storage, { id, cwd, name: name ?? "" }, event);
  if (!added.ok) throw new Error(added.error);
};

// What the hooks of the run's agent store as it asks QUESTIONS: the question, then the hook that waits
// beside the agent's menu. HOOK is that hook's process, this one unless the test ends it.
export const askQuestion = async (
  app: TestApp,
  run: WorkflowRun,
  {
    toolUseId,
    questions,
    hook = process.pid,
  }: Readonly<{
    toolUseId: string;
    questions: JsonValue;
    hook?: number;
  }>,
): Promise<void> => {
  const call = { agent: "claude", sessionId: `s-${run.name}`, toolUseId };
  await emitOn(app, run, "agent.question.asked", { ...call, questions });
  await emitOn(app, run, "agent.question.waiting", { ...call, pid: hook });
};

// What the waiting hook stores as it hands the agent the answers sent on the page.
export const deliverAnswers = (app: TestApp, run: WorkflowRun, toolUseId: string): Promise<void> =>
  emitOn(app, run, "agent.question.delivered", { toolUseId });

// The agent has ANSWERS: from its own menu, or, with USER_ID, from what that person sent on the page.
export const answerQuestion = async (
  app: TestApp,
  run: WorkflowRun,
  {
    toolUseId,
    answers,
    userId,
  }: Readonly<{
    toolUseId: string;
    answers: JsonValue;
    userId?: string;
  }>,
): Promise<void> => {
  const call = { agent: "claude", sessionId: `s-${run.name}`, toolUseId };
  const by = userId === undefined ? {} : { userId };
  await emitOn(app, run, "agent.question.answered", { ...call, answers, ...by });
};

const minutesAgo = (minutes: number, now: number): string =>
  new Date(now - minutes * 60_000).toISOString();

type Entry = SessionRowsInput["entries"][number];
type SessionExtras = Readonly<{
  sessionId?: string;
  // Bash calls after the message at the index AFTER, each with what it printed
  calls?: readonly Readonly<{ after: number; command: string; output: string; ok: boolean }>[];
  subagents?: readonly SubagentSeed[];
  // minutes ago of its first message, and between one and the next
  began?: number;
  every?: number;
  // the clock those minutes count back from, and how long after its start the log ends
  now?: number;
  lasted?: number;
}>;
type SubagentSeed = Readonly<{
  name: string;
  model: string;
  // how long it worked, how often it called a tool and the tokens it used
  seconds: number;
  calls: number;
  tokens: number;
}>;

// A subagent's own part of the log: its first word, its tool calls, and the model call behind them.
const subagentRows = (
  sessionId: string,
  { began, now }: Readonly<{ began: number; now: number }>,
  seed: SubagentSeed,
  index: number,
) => {
  const agentId = `${sessionId}-sub-${index}`;
  const { model, seconds, calls, tokens } = seed;
  const entries = Array.from(
    { length: calls + 1 },
    (_, at): Entry => ({
      id: `${agentId}-${at}`,
      lineUuid: `${agentId}-${at}`,
      subIndex: 0,
      agentId,
      lineNumber: at + 1,
      timestamp: minutesAgo(began - (seconds / 60) * (at / calls), now),
      role: "agent",
      model,
      sourceSchemaVersion: 1,
      ...(at === 0
        ? { msgType: "message", content: { type: "text", value: `${seed.name}: starting.` } }
        : {
            msgType: "toolCall",
            details: { callId: `${agentId}-${at}`, name: "Read", input: {} },
          }),
    }),
  );
  const used = { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 };
  return { entries, response: { id: `${agentId}-call`, agentId, model, tokens: used } };
};

// One session log of run r-RUN, an hour old, with its cost.
export const addTestSession = async (
  app: TestApp,
  run: string,
  costUsd: number,
  messages: readonly (readonly ["user" | "agent" | "harness", string])[],
  extras: SessionExtras = {},
): Promise<void> => {
  const { sessionId = `s-${run}`, calls = [], subagents = [], began = 60, every = 3 } = extras;
  const { now = Date.now(), lasted = (messages.length - 1) * every } = extras;
  const entries = messages.map(
    ([role, value], index): Entry => ({
      id: `${sessionId}-${index}`,
      lineUuid: `${sessionId}-${index}`,
      subIndex: 0,
      agentId: "main",
      lineNumber: index + 1,
      timestamp: minutesAgo(began - index * every, now),
      msgType: "message",
      role,
      model: role === "agent" ? "claude-opus-5-5" : null,
      sourceSchemaVersion: 1,
      content: { type: "text", value },
    }),
  );
  const called = calls.map(
    ({ after, command }, index): Entry => ({
      id: `${sessionId}-call-${index}`,
      lineUuid: `${sessionId}-call-${index}`,
      subIndex: 0,
      agentId: "main",
      lineNumber: 0,
      timestamp: minutesAgo(began - (after + 0.3 + index * 0.1) * every, now),
      msgType: "toolCall",
      role: "agent",
      model: "claude-opus-5-5",
      sourceSchemaVersion: 1,
      details: { callId: `${sessionId}-tool-${index}`, name: "Bash", input: { command } },
    }),
  );
  // counted for the log's end, and no row of its own
  const last: Entry = {
    id: `${sessionId}-last`,
    lineUuid: `${sessionId}-last`,
    subIndex: 0,
    agentId: "main",
    lineNumber: 0,
    timestamp: minutesAgo(began - lasted, now),
    msgType: "toolResult",
    role: "harness",
    sourceSchemaVersion: 1,
    details: {},
  };
  const subs = subagents.map((seed, index) => subagentRows(sessionId, { began, now }, seed, index));
  await app.sessions.linkLog({ id: sessionId, runId: `r-${run}`, agent: "claude" });
  await app.sessions.save(
    sessionId,
    {
      log: {
        startedAt: minutesAgo(began, now),
        lastMessageAt: minutesAgo(began - lasted, now),
        cost: { totalUsd: costUsd, byModel: { "claude-opus-5-5": costUsd } },
      },
      entries: [
        ...[...entries, ...called, last]
          .toSorted((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""))
          .map((entry, index) => ({ ...entry, lineNumber: index + 1 })),
        ...subs.flatMap((sub) => sub.entries),
      ],
      raw: [],
      toolCalls: calls.map(({ command }, index) => ({
        toolId: `${sessionId}-tool-${index}`,
        entryId: `${sessionId}-call-${index}`,
        toolName: "Bash",
        toolInput: { command },
      })),
      toolResults: calls.map(({ output, ok }, index) => ({
        toolId: `${sessionId}-tool-${index}`,
        entryId: `${sessionId}-call-${index}`,
        result: output,
        status: ok ? ("success" as const) : ("failure" as const),
      })),
      responses: [
        { id: `${sessionId}-call`, agentId: "main", model: "claude-opus-5-5" },
        ...subs.map((sub) => sub.response),
      ],
      subagents: subagents.map(({ name: description }, index) => ({
        agentId: `${sessionId}-sub-${index}`,
        description,
        parentAgentId: "main",
      })),
    },
    `cursor-${sessionId}`,
  );
};

const CHAT_YAML = readFileSync(join(import.meta.dir, "../../../workflows/chat.yaml"), "utf8");
const CHAT_STEP: NodeRun = {
  nodeRunId: "n-chat",
  nodeType: "agent",
  status: "running",
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: null,
  artifacts: [],
};

// A chat its agent has named, last used USED minutes ago.
export const addChat = (
  app: TestApp,
  name: string,
  {
    cwd,
    live = true,
    used = 0,
    run = {},
  }: Readonly<{ cwd: string; live?: boolean; used?: number; run?: Partial<WorkflowRun> }>,
): Promise<WorkflowRun> =>
  addTestRun(app, {
    name,
    project: "shop",
    cwd,
    live,
    run: {
      // the server remembers the chats it started by their ids, in every test of a file
      id: `r-${randomUUID()}`,
      source: "chat",
      workflow: "chat",
      inputs: { prompt: "an idea", agent: "claude" },
      createdAt: new Date(Date.now() - used * 60_000).toISOString(),
      ...run,
    },
    state: { nodeRuns: { chat: CHAT_STEP } },
    files: { "workflow.yaml": CHAT_YAML },
  });

export const RUN_REQUEST = {
  workflow: "task",
  project: "shop",
  prompt: "Build the spec",
  name: "cards-api",
};
export const askForRun = (app: TestApp, chat: WorkflowRun) =>
  emitOn(app, chat, "agent.run.requested", RUN_REQUEST, "chat");

// How long a journey may take.
export const JOURNEY_MS = 60_000;

const apps: TestApp[] = [];

// A test app that stops with its test. Its file calls stopAppsAfterEach once at the top.
export const start = async (given: Parameters<typeof startTestApp>[0] = {}): Promise<TestApp> => {
  const app = await startTestApp(given);
  apps.push(app);
  return app;
};

export const stopAppsAfterEach = (): void => {
  afterEach(async () => {
    stopDeliveries();
    for (const app of apps.splice(0)) await app.stop();
  });
};

export const blockedOn = (blocker: Blocker): Partial<State> => ({
  status: "blocked",
  blockers: [blocker],
});

export const waitsFor = (file: string): Blocker => ({
  reason: "approval",
  node: "planning",
  since,
  details: { nodeRunId: "n-planning", file },
});

export const planning: NodeRun = {
  nodeRunId: "n-planning",
  nodeType: "agent",
  status: "running",
  startedAt: since,
  completedAt: null,
  artifacts: [],
};

export const addWaitingRun = async (app: TestApp): Promise<WorkflowRun> =>
  addTestRun(app, {
    name: "retry-bug",
    project: "shop",
    cwd: await addTestProject(app, "shop"),
    live: true,
    state: { ...blockedOn(waitsFor("artifacts/plan.md")), nodeRuns: { planning } },
    files: { "artifacts/plan.md": DESIGN },
  });

// A step of RUN ends having opened REPO's pull request.
export const openPullRequest = async (
  app: TestApp,
  { id, cwd, name }: WorkflowRun,
  [repo, url]: readonly [string, string],
): Promise<void> => {
  const node = { source: "workflow", nodeId: `pr-${repo}`, nodeRunId: `n-pr-${repo}` };
  const artifacts = [{ type: "pull-request", name: repo, url }];
  const done = { nodeType: "exec", attempts: 1, artifacts };
  for (const event of [
    { ...node, type: "workflow.node.started", payload: { nodeType: "exec" } },
    { ...node, type: "workflow.node.completed", payload: done },
  ]) {
    const added = await appendRunEvent(app.storage, { id, cwd, name: name ?? id }, event);
    if (!added.ok) throw new Error(added.error);
  }
};

// A live run on REPOSITORIES, each in its own worktree.
export const addRunOn = async (
  app: TestApp,
  repositories: State["workspace"]["repositories"],
  about: Pick<Parameters<typeof addTestRun>[1], "files" | "run"> = {},
): Promise<WorkflowRun> => {
  const cwd = await addTestProject(app, "shop");
  const path = runDirOf(cwd, "gift-cards");
  return addTestRun(app, {
    name: "gift-cards",
    project: "shop",
    cwd,
    live: true,
    ...about,
    state: { workspace: { type: "multi", path, repositories } },
  });
};

// A run on two repositories with nothing changed yet.
export const addTwoRepoRun = async (
  app: TestApp,
  files: Readonly<Record<string, string>> = {},
  workflow = "task",
) => {
  const [api, web] = [addWorktree("checkout-api"), addWorktree("checkout-web")];
  const repositories = { "checkout-api": api, "checkout-web": web };
  const run = await addRunOn(app, repositories, { files, run: { workflow } });
  return { run, api, web };
};
