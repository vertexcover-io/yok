import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { agentProvider, type WorkflowAgent } from "@yok/core";
import type {
  AgentResult,
  ArtifactRow,
  Blocker,
  Event,
  IAgentProvider,
  IPullRequests,
  IStorage,
  ITerminal,
  ITerminalHost,
  LaunchOptions,
  NodeRun,
  PRCheck,
  PRComment,
  PRDiscussion,
  PRSnapshot,
  PRStatus,
  PullRequest,
  Result,
  RunRequest,
  State,
  TerminalSpec,
  WorkflowRun,
} from "@yok/sdk";
import { noopLogger, runDirOf } from "@yok/sdk";
import { appendRunEvent, type PullRequestCommits } from "@yok/sdk/internal";
import type { Hono } from "hono";
import { websocket } from "hono/bun";
import type { LoopSleep } from "./live-stream.ts";

// A git host that knows only these pull requests, found by their link, and writes nothing. Its
// discussion, for any pull request, is what readDiscussion returns when it is given, and watching
// one gives its snapshot.
export const fakePullRequests = (
  prs: readonly PullRequest[],
  name: IPullRequests["name"] = "github",
  readDiscussion?: () => PRDiscussion,
  snapshots: readonly PRSnapshot[] = [],
): IPullRequests => {
  const refuse = async () => ({ ok: false as const, error: "the fake host writes nothing" });
  const view = async (pr: string): Promise<Result<PullRequest>> => {
    const found = prs.find((item) => item.url === pr);
    return found === undefined
      ? { ok: false, error: `no pull request ${pr}` }
      : { ok: true, value: found };
  };
  return {
    name,
    find: async () => ({ ok: true, value: null }),
    open: refuse,
    edit: refuse,
    view,
    comment: refuse,
    startThread: refuse,
    reply: refuse,
    post: refuse,
    setResolved: refuse,
    checks: async () => ({ ok: true, value: [] }),
    readCheck: refuse,
    watch: async (pr) => {
      const found = snapshots.find((item) => item.url === pr);
      return found === undefined
        ? { ok: false, error: `no pull request ${pr}` }
        : { ok: true, value: found };
    },
    hasPermission: refuse,
    status: async (pr) => {
      const found = await view(pr);
      if (!found.ok) return found;
      const { state, draft } = found.value;
      return { ok: true, value: { state, draft, merge: "ready", checks: [] } };
    },
    merge: refuse,
    discussion: async () =>
      readDiscussion === undefined ? refuse() : { ok: true, value: readDiscussion() },
  };
};

export const RULE = "─".repeat(40);
export const EMPTY_BOX = `${RULE}\n❯\n${RULE}\n  Model: Opus`;

// alive: one answer for every tmux session, or an answer per session name
export const fakeHost = (
  screen: string | (() => string),
  alive: boolean | ((name: string) => boolean) = true,
) => {
  const calls: string[] = [];
  // every session create was asked for, and the session each text and kill went to
  const created: TerminalSpec[] = [];
  const typed: { name: string; text: string }[] = [];
  const killed: string[] = [];
  const paneFor = (name: string): ITerminal => ({
    sendText: async (text) => {
      calls.push(`text:${text}`);
      typed.push({ name, text });
      return { ok: true, value: undefined };
    },
    sendKeys: async (keys) => {
      calls.push(`keys:${keys.join("+")}`);
      return { ok: true, value: undefined };
    },
    capture: async () => ({ ok: true, value: typeof screen === "string" ? screen : screen() }),
    isAlive: async () => (typeof alive === "boolean" ? alive : alive(name)),
    kill: async () => {
      calls.push("kill");
      killed.push(name);
      return { ok: true, value: undefined };
    },
    rename: async () => ({ ok: true, value: undefined }),
    respawn: async () => ({ ok: true, value: undefined }),
    attachCommand: () => ["true"],
  });
  const host: ITerminalHost = {
    checks: [],
    create: async (spec) => {
      created.push(spec);
      return { ok: true, value: paneFor(spec.name) };
    },
    find: (name) => paneFor(name),
    list: async () => [],
  };
  return { host, calls, created, typed, killed };
};

const done = () => Promise.resolve({ ok: true as const, value: undefined });

export const fakePane = (name: string): ITerminal => ({
  sendText: done,
  sendKeys: done,
  capture: () => Promise.resolve({ ok: true, value: "" }),
  isAlive: () => Promise.resolve(true),
  rename: done,
  respawn: done,
  kill: done,
  attachCommand: () => ["tmux", "attach-session", "-t", name],
});

export const fakeProvider = (
  type: IAgentProvider["type"],
  launch: (
    options: LaunchOptions,
  ) => Promise<Result<{ terminalName: string; terminal: ITerminal }>>,
): IAgentProvider => ({
  type,
  skillPrefix: type === "codex" ? "$yok:" : "/",
  checks: [],
  launch,
  relaunch: () => Promise.resolve({ ok: true, value: undefined }),
  prompt: () => Promise.resolve({ ok: true, value: undefined }),
  stop: () => Promise.resolve({ ok: true, value: undefined }),
  run: () => Promise.resolve({ ok: false, error: new Error("not implemented") }),
  limitResetWait: () => Promise.resolve(null),
  sendMessage: () => Promise.resolve({ ok: true, value: "not-ready" }),
  readScreen: () => Promise.resolve({ ok: true, value: null }),
});

export type HeadlessCall = (request: RunRequest) => Promise<AgentResult>;

const noHeadlessCall: HeadlessCall = async () => ({
  ok: false,
  error: new Error("this test gives the agent no headless call"),
});

// The agent's real provider over a fake pane, so delivery runs the same screen checks as in a run.
// Its headless call is always the stand-in `run`, so no test starts a real agent.
export const agentOver = (
  agent: WorkflowAgent,
  host: ITerminalHost,
  run: HeadlessCall = noHeadlessCall,
): IAgentProvider => ({
  ...agentProvider({ agent, host, log: noopLogger }),
  run: <T>(request: RunRequest<T>) => run(request as RunRequest) as Promise<AgentResult<T>>,
});

export const claudeOver = (host: ITerminalHost, run?: HeadlessCall): IAgentProvider =>
  agentOver("claude", host, run);

// The menu on a fake screen as the small model copies it: all its text but the rules.
export const menuLinesOf = (screen: string): string[] =>
  screen.split("\n").filter((line) => line.trim() !== "" && !/^─+$/.test(line));

// Like the socket a Claude session listens on: it closes a connection once it has read a line. A
// stuck one reads the line too, but never closes.
export const openInbox = async ({ stuck = false } = {}) => {
  const path = join(mkdtempSync(join(tmpdir(), "in-")), "s");
  const lines: string[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let read = "";
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      read += chunk.toString();
      if (!read.endsWith("\n")) return;
      lines.push(...read.trimEnd().split("\n"));
      if (!stuck) socket.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, lines, [Symbol.dispose]: () => void server.close() };
};

// A minimal state that parses, holding the given node runs.
export const seedState = (runDir: string, nodeRuns: Readonly<Record<string, NodeRun>>): State => ({
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "demo",
  runDir,
  version: "1",
  workflow: { name: "w", path: "artifacts/w.yaml" },
  input: {},
  scope: null,
  startedAt: "2026-01-01T00:00:00.000Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: {
    type: "mono",
    path: runDir,
    repositories: { r: { path: runDir, git: { branch: "b", baseBranch: "main", startSha: "s" } } },
  },
  nodeRuns: { ...nodeRuns },
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
});

// What blocks a run whose step pr-update waits on its pull request.
export const MERGE_WAIT = {
  reason: "trigger",
  node: "pr-update",
  since: "2026-01-01T00:05:00.000Z",
  details: { trigger: "pull-request", nodeRunId: "nr-wait" },
} as const satisfies Blocker;

type SeededUser = Readonly<{
  name: string;
  email?: string;
  github: Readonly<{ id: number; login: string; token?: string }>;
  slack?: string;
}>;

// A yok user as a GitHub sign-in leaves one; with no token given, the sign-in's token is dropped.
export const seedUser = async (storage: IStorage, user: SeededUser): Promise<string> => {
  const { id, login, token } = user.github;
  const signIn = { id, login, name: user.name, email: user.email ?? "", token: token ?? "gho_x" };
  const [userId] = await storage.users.saveGitHubUser(signIn);
  if (token === undefined) {
    const github = { provider: "github", providerId: String(id), username: login };
    await storage.users.addUserAccount(userId, github);
  }
  if (user.slack !== undefined) {
    await storage.users.addUserAccount(userId, { provider: "slack", providerId: user.slack });
  }
  return userId;
};

// Stores RUN, first adding its project at the run's folder when there is no such project. A
// named run given STATE is stored unnamed and named by init with it, as orchestrate init does.
// FILES, under the run's folder, are listed as handed over by a step the state does not hold, with
// the artifacts of its own node runs. The event that makes their rows has seq 0, which no reader sees.
export const seedRun = async (
  storage: IStorage,
  run: WorkflowRun,
  state?: State,
  files: readonly string[] = [],
): Promise<void> => {
  if ((await storage.projects.find(run.project)) === undefined) {
    const project = { path: run.cwd, addedBy: { channel: "api" }, addedAt: run.createdAt };
    const added = await storage.projects.add(run.project, project);
    if (!added.ok) throw new Error(added.error);
  }
  const { cwd: _cwd, ...draft } = run;
  if (state === undefined || run.name === null) return storage.runs.addRun(draft);
  await storage.runs.addRun({ ...draft, name: null });
  const handed: NodeRun = {
    nodeRunId: "seeded",
    nodeType: "exec",
    status: "completed",
    startedAt: null,
    completedAt: null,
    artifacts: files.map((path) => ({ type: basename(path, extname(path)), name: path, path })),
  };
  await storage.runs.appendEvent(run.id, {
    event: {
      schemaVersion: 1,
      seq: 0,
      id: "seeded",
      runId: run.id,
      ts: run.createdAt,
      type: "test.seeded",
      source: "test",
      payload: {},
    },
    state: { ...state, nodeRuns: { ...state.nodeRuns, seeded: handed } },
    expectedSeq: 0,
  });
  const named = await storage.runs.initRun(run.id, run.name, state);
  if (!named.ok) throw new Error(named.error);
};

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

export type TreeFile = string | Uint8Array;

// Writes each file under root; a null deletes it.
export const writeTree = (root: string, files: Readonly<Record<string, TreeFile | null>>): void => {
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) {
      rmSync(join(root, rel));
      continue;
    }
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
};

// A bare origin whose main holds MAIN and whose feat changes it by FEAT. Commits are made in
// source; clone is a checkout of origin on main, named NAME, as a run's workspace keeps one.
export const gitOrigin = (
  name: string,
  main: Readonly<Record<string, TreeFile>>,
  feat: Readonly<Record<string, TreeFile | null>>,
) => {
  const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), `yok-${prefix}-`)));
  const source = temp("source");
  git(source, "init", "-q", "-b", "main");
  writeTree(source, main);
  git(source, "add", ".");
  git(source, "commit", "-qm", "first");
  const mainSha = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-q", "-b", "feat");
  writeTree(source, feat);
  git(source, "add", "-A");
  git(source, "commit", "-qm", "feat");
  const featSha = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-q", "main");
  const bare = join(temp("origin"), `${name}.git`);
  execFileSync("git", ["clone", "-q", "--bare", source, bare]);
  const clone = join(temp("clone"), name);
  execFileSync("git", ["clone", "-q", bare, clone]);
  return { source, bare, clone, mainSha, featSha };
};

export const commitAll = (folder: string, message: string): string => {
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", message);
  return git(folder, "rev-parse", "HEAD");
};

// NAME's checkout with a linked worktree on branch feat, whose one commit makes CHANGE to MAIN and is
// pushed as a pull request. PUSH: more flags of that push.
export const pushedWorktree = (
  name: string,
  main: Readonly<Record<string, TreeFile>>,
  change: Readonly<Record<string, TreeFile | null>>,
  push: readonly string[] = [],
) => {
  const { source, bare, clone, mainSha } = gitOrigin(name, main, { "unrelated.md": "x\n" });
  git(clone, "push", "-q", "origin", "--delete", "feat");
  const worktree = join(clone, ".worktrees", "r-1");
  git(clone, "worktree", "add", "-q", "--no-track", "-b", "feat", worktree, "origin/main");
  writeTree(worktree, change);
  const head = commitAll(worktree, "the pull request");
  git(worktree, "push", "-q", ...push, "origin", "feat");
  return { source, bare, clone, worktree, pull: { mergeBase: mainSha, head } };
};

export const pullRequestRow = async (
  storage: IStorage,
  runId: string,
  repo: string,
): Promise<ArtifactRow> => {
  const row = (await storage.artifacts.list(runId)).findLast(
    (r) => r.type === "pull-request" && r.name === repo,
  );
  if (row === undefined) throw new Error(`no pull-request row for ${repo}`);
  return row;
};

// Stores COMMITS on REPO's newest pull-request row, as the PR tab's first show does.
export const pinCommits = async (
  storage: IStorage,
  run: Readonly<{ id: string; cwd: string; name: string }>,
  repo: string,
  commits: PullRequestCommits,
): Promise<void> => {
  const { id } = await pullRequestRow(storage, run.id, repo);
  const event = {
    type: "artifact.updated",
    source: "viewer",
    payload: { artifactId: id, metadata: { ...commits } },
  };
  const pinned = await appendRunEvent(storage, run, event);
  if (!pinned.ok) throw new Error(pinned.error);
};

// Stores named run RUN over REPOSITORIES (key → folder, in workspace order) and one pull-request
// row per PRS entry ([repo, url]), each written by its own step a second after the one before.
export const seedPullRequestRun = async (
  storage: IStorage,
  run: WorkflowRun,
  repositories: Readonly<Record<string, string>>,
  prs: readonly (readonly [string, string])[],
  {
    workspacePath = run.cwd,
    repos = {},
    startSha = "s",
    files = [],
  }: Readonly<{
    // under the run's folder, handed over by a step
    files?: readonly string[];
    workspacePath?: string;
    // key → OWNER/NAME, for a run that stored its repositories' repos
    repos?: Readonly<Record<string, string>> | undefined;
    startSha?: string | undefined;
  }> = {},
): Promise<void> => {
  const name = run.name ?? run.id;
  const state: State = {
    ...seedState(runDirOf(run.cwd, name), {}),
    runId: run.id,
    runName: name,
    workspace: {
      type: "multi",
      path: workspacePath,
      repositories: Object.fromEntries(
        Object.entries(repositories).map(([repo, path]) => [
          repo,
          {
            path,
            ...(repos[repo] === undefined ? {} : { repo: repos[repo] }),
            git: { branch: "feat", baseBranch: "main", startSha },
          },
        ]),
      ),
    },
  };
  await seedRun(storage, run, state, files);
  const at = "2026-01-01T00:00:00.000Z";
  const nodeRuns: Record<string, NodeRun> = {};
  for (const [index, [repo, url]] of prs.entries()) {
    const seq = index + 1;
    nodeRuns[`pr-${seq}`] = {
      nodeRunId: `pr-${seq}`,
      nodeType: "agent",
      status: "completed",
      startedAt: at,
      completedAt: at,
      artifacts: [{ type: "pull-request", name: repo, url }],
    };
    const ts = `2026-01-01T00:00:0${seq}.000Z`;
    const event: Event = {
      schemaVersion: 1,
      seq,
      id: `e${seq}`,
      ts,
      type: "custom.test.pr",
      source: "test",
      runId: run.id,
      payload: null,
    };
    await storage.runs.appendEvent(run.id, {
      event,
      state: { ...state, lastEventSeq: seq, nodeRuns: { ...nodeRuns } },
      expectedSeq: seq - 1,
    });
  }
};

export const ALPHA_A_TS = Array.from(
  { length: 40 },
  (_, i) => `export const line${i + 1} = ${i + 1};`,
);

// The alpha repository the PR tests share: feat changes line 20 of src/a.ts and adds a line,
// renames docs/x.md to docs/y.md, and adds a Ruby file; README.md it leaves alone.
export const alphaOrigin = () =>
  gitOrigin(
    "alpha",
    {
      "src/a.ts": `${ALPHA_A_TS.join("\n")}\n`,
      "docs/x.md": "# Notes\n\nSame text, moved.\n",
      "README.md": "# Alpha\n",
    },
    {
      "src/a.ts": `${[...ALPHA_A_TS.map((line, i) => (i === 19 ? "export const line20 = 2000;" : line)), "export const added = 1;"].join("\n")}\n`,
      "docs/x.md": null,
      "docs/y.md": "# Notes\n\nSame text, moved.\n",
      "lib/tool.rb": "puts 'hi'\nputs 'there'\n",
    },
  );

export type LiveEvent = { event: string; data: unknown };

// The live events APP sends a page at PATH, as they arrive over a WebSocket. APP is served on a port
// of its own, since app.request cannot upgrade.
export const liveReader = async (
  app: Pick<Hono, "fetch">,
  path: string,
  headers: Readonly<Record<string, string>> = {},
) => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch, websocket });
  // Bun's WebSocket takes headers, which the browser's type here does not know of
  const options = { headers } as unknown as string[];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, options);
  const seen: LiveEvent[] = [];
  socket.addEventListener("message", ({ data }) => seen.push(JSON.parse(String(data))));
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve));
  const close = async (): Promise<void> => {
    socket.close();
    await closed;
    await server.stop(true);
  };
  return {
    seen,
    waitFor: async (match: (e: LiveEvent) => boolean, ms = 3000): Promise<LiveEvent> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = seen.find(match);
        if (hit !== undefined) return hit;
        await Bun.sleep(25);
      }
      throw new Error(`no matching event in ${ms}ms; saw ${JSON.stringify(seen)}`);
    },
    closed,
    close,
  };
};

// Sleeps for the live streams' loops that WAKE ends before their time. Each loop's sleep keeps the
// wakes it has answered, so one that comes while the loop looks ends its next sleep at once.
export const wakingSleeps = (): Readonly<{ makeLoopSleep: () => LoopSleep; wake: () => void }> => {
  let wakes = 0;
  const sleeping = new Set<() => void>();
  return {
    makeLoopSleep: () => {
      let answered = wakes;
      return async (ms) => {
        if (wakes === answered) {
          const { promise, resolve } = Promise.withResolvers<void>();
          const timer = setTimeout(resolve, ms);
          sleeping.add(resolve);
          await promise;
          clearTimeout(timer);
          sleeping.delete(resolve);
        }
        answered = wakes;
      };
    },
    wake: () => {
      wakes += 1;
      for (const end of sleeping) end();
    },
  };
};

// When what a test seeds began, unless it says otherwise.
export const since = new Date(Date.now() - 12 * 60_000).toISOString();

export const API_URL = "https://github.com/o/checkout-api/pull/418";

export const WEB_URL = "https://github.com/o/checkout-web/pull/207";

export const LONG_CODE = Array.from(
  { length: 120 },
  (_, i) => `export const line${i + 1} = ${i + 1};`,
);

// A GitHub that holds pull requests, and keeps what is posted to one and which are merged.
export const fakeGitHub = () => {
  const posted: (readonly [string, string])[] = [];
  // the review threads on the code of checkout-api's pull request, and the words of each one yok starts
  const threads: PRDiscussion["threads"] = [];
  const started: string[] = [];
  const merged: (readonly [string, string])[] = [];
  const heads = new Map<string, string>();
  // what GitHub says of merging each one, ready when not given, how often it was asked, and its
  // answer to a merge it refuses
  const standing = new Map<string, PRStatus["merge"]>();
  const asked: string[] = [];
  const refusals = new Map<string, () => string>();
  // the ones with a merge queue, which a merge only joins
  const queues = new Set<string>();
  // the ones whose lint check failed
  const failing = new Set<string>();
  const checksOf = (url: string): readonly PRCheck[] => [
    { name: "lint", state: failing.has(url) ? "failed" : "passed", url: null, tookMs: 22_000 },
    { name: "tests", state: url === API_URL ? "passed" : "pending", url: null, tookMs: null },
  ];
  const discuss = (url: string): PRDiscussion => ({
    threads: url === API_URL ? threads : [],
    reviews: [],
    comments: posted
      .filter(([to]) => to === url)
      .map(
        ([, body], i): PRComment => ({
          id: `IC_${i + 1}`,
          author: "asha",
          trusted: true,
          byYok: false,
          body,
          url: `${url}#issuecomment-${i + 1}`,
          createdAt: since,
        }),
      ),
  });
  const view = (url: string) => ({
    repo: url === API_URL ? "o/checkout-api" : "o/checkout-web",
    number: Number(url.split("/").at(-1)),
    url,
    state: merged.some(([done]) => done === url) ? ("merged" as const) : ("open" as const),
    title: url === API_URL ? "Add the balance" : "Show the balance",
    body: "",
    branch: "cards",
    base: "main",
    head: heads.get(url) ?? "",
    draft: false,
    fromFork: false,
    author: "asha",
  });
  const host: IPullRequests = {
    ...fakePullRequests([]),
    view: async (url) => ({ ok: true, value: view(url) }),
    status: async (url) => {
      asked.push(url);
      const { state, draft } = view(url);
      const merge = standing.get(url) ?? "ready";
      return { ok: true, value: { state, draft, merge, checks: checksOf(url) } };
    },
    discussion: async (url) => ({ ok: true, value: discuss(url) }),
    checks: async (url) => ({ ok: true, value: checksOf(url) }),
    startThread: async (_url, { body }) => {
      started.push(body);
      return { ok: false, error: "no thread was to be started" };
    },
    post: async (url, body) => {
      posted.push([url, body]);
      const comment = discuss(url).comments.at(-1);
      return comment === undefined ? { ok: false, error: "lost" } : { ok: true, value: comment };
    },
    merge: async (url, method, head) => {
      const refuse = refusals.get(url);
      if (refuse !== undefined) return { ok: false, error: refuse() };
      if (head !== heads.get(url)) {
        return { ok: false, error: "gh pr failed: GraphQL: Head branch was modified." };
      }
      if (!queues.has(url)) merged.push([url, method]);
      return { ok: true, value: undefined };
    },
  };
  return {
    host,
    posted,
    threads,
    started,
    merged,
    heads,
    standing,
    asked,
    refusals,
    queues,
    failing,
  };
};

const TWO_FILES = { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" };

// NAME's worktree on branch cards, checked out from its own origin, whose main holds FILES.
export const addWorktree = (name: string, files: Readonly<Record<string, string>> = TWO_FILES) => {
  const { clone } = gitOrigin(name, files, { "unrelated.md": "x\n" });
  const path = join(clone, ".worktrees", "cards");
  git(clone, "worktree", "add", "-q", "-b", "cards", path, "origin/main");
  return { path, git: { branch: "cards", baseBranch: "main", startSha: "main" } };
};
