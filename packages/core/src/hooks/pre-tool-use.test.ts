import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type EmitInput,
  type Event,
  type IStorage,
  type JsonValue,
  type NodeRun,
  noopLogger,
  type PreToolUseHandler,
  readState,
  runDirOf,
  type State,
  type ToolCall,
  type ToolUse,
  type ToolVerdict,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { appendRunEvent, memoryStorage } from "@yok/sdk/internal";
import {
  bashAntipatterns,
  databaseFileOf,
  questionGuard,
  questionNotice,
  recordGuard,
  recordResumed,
  runPreToolUse,
} from "./pre-tool-use.ts";

describe("databaseFileOf", () => {
  const where = { cwd: "/repo", home: "/home/u", yokHome: "/home/u/.yok" };
  const recordAt = (path: string) => databaseFileOf(path, where);

  test("SC7 — only yok.db, sessions.db and their -wal and -shm files are protected, however the home is spelled", () => {
    expect(recordAt("/home/u/.yok/yok.db")).toBe("/home/u/.yok/yok.db");
    expect(recordAt("~/.yok/yok.db")).toBe("/home/u/.yok/yok.db");
    expect(recordAt("$YOK_HOME/yok.db-wal")).toBe("/home/u/.yok/yok.db-wal");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell form under test
    expect(recordAt("${YOK_HOME}/yok.db-shm")).toBe("/home/u/.yok/yok.db-shm");
    for (const path of [
      ".yok/feat-x/state.json",
      "/home/u/.yok/registry.json",
      "/home/u/.yok/yok.db.bak",
      "docs/yok.db",
    ]) {
      expect(recordAt(path)).toBeUndefined();
    }
  });
});

const NOW = "2026-09-26T10:00:00Z";

afterEach(() => mock.restore());

// Run r-1 in a temp repo, owned by claude session s1: named feat-x with no state, or, given a
// state, named and started with it as init leaves it.
const setUp = async (
  state?: (runDir: string, cwd: string) => State,
  { agent = "claude", source }: Readonly<{ agent?: "claude" | "codex"; source?: "trigger" }> = {},
) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "pre-tool-home-")));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pre-tool-repo-")));
  const storage = memoryStorage();
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt: NOW });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "feature",
    workflowPath: join(cwd, "workflow.yaml"),
    inputs: {},
    sessions: [{ agent, sessionId: "s1" }],
    ...(source === undefined ? {} : { source }),
    name: state === undefined ? "feat-x" : null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: NOW,
  });
  const runDir = runDirOf(cwd, "feat-x");
  await mkdir(runDir, { recursive: true });
  if (state !== undefined) {
    const claimed = await storage.runs.initRun("r-1", "feat-x", state(runDir, cwd));
    if (!claimed.ok) throw new Error(claimed.error);
  }
  spyOn(sdkInternal, "processEnv").mockReturnValue({
    ...process.env,
    YOK_RUN_ID: "r-1",
    YOK_HOME: home,
  });
  const deps = { storage, log: noopLogger };
  const events = () => storage.runs.readEvents("r-1");
  return { cwd, home, runDir, deps, events };
};

const use = (cwd: string, call: ToolCall, overrides: Partial<ToolUse> = {}): ToolUse => ({
  agent: "claude",
  sessionId: "s1",
  toolName: "Write",
  subagent: false,
  cwd,
  call,
  ...overrides,
});
const running = (runDir: string, cwd: string): State => ({
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "feat-x",
  runDir,
  version: "2.0.0",
  workflow: { name: "feature", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: "2026-09-26T10:00:00Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: {
    type: "mono",
    path: cwd,
    repositories: { app: { path: cwd, git: { branch: "b", baseBranch: "main", startSha: "a" } } },
  },
  nodeRuns: {},
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
});
const write = (path: string): ToolCall => ({ kind: "file-write", path });
const shell = (command: string): ToolCall => ({ kind: "shell", command });

describe("recordGuard through runPreToolUse", () => {
  test.each([
    {
      name: "SC214: yok.db — a Write, rm of -wal and cp onto -shm are refused; a Write to notes.txt and a read are allowed",
      files: ["yok.db", "yok.db-wal", "yok.db-shm"],
      refusedCalls: (home: string): ToolCall[] => [
        write(join(home, "yok.db")),
        shell(`rm ${home}/yok.db-wal`),
        shell("cp x $YOK_HOME/yok.db-shm"),
      ],
      allowedCalls: (home: string): ToolCall[] => [
        write(join(home, "notes.txt")),
        shell(`sqlite3 ${home}/yok.db 'select 1'`),
      ],
    },
    {
      name: "SC11: sessions.db — a Write and rm of -wal and -shm are refused; docs/sessions.db and a read are allowed",
      files: ["sessions.db", "sessions.db-wal", "sessions.db-shm"],
      refusedCalls: (home: string): ToolCall[] => [
        write(join(home, "sessions.db")),
        shell(`rm ${home}/sessions.db-wal`),
        shell(`rm ${home}/sessions.db-shm`),
      ],
      allowedCalls: (home: string, cwd: string): ToolCall[] => [
        write(join(cwd, "docs/sessions.db")),
        shell(`sqlite3 ${home}/sessions.db 'select 1'`),
      ],
    },
  ])("$name", async ({ files, refusedCalls, allowedCalls }) => {
    const { cwd, home, deps } = await setUp();
    const paths = files.map((file) => join(home, file));

    const verdicts = await Promise.all(
      refusedCalls(home).map((call) =>
        runPreToolUse(
          use(cwd, call, call.kind === "shell" ? { toolName: "Bash" } : {}),
          recordGuard,
          deps,
        ),
      ),
    );

    verdicts.forEach((verdict, index) => {
      expect(verdict).toMatchObject({ kind: "deny", path: paths[index] });
      const message = verdict.kind === "deny" ? verdict.message : "";
      expect(message).toContain(`${paths[index]} is yok's database`);
      expect(message).toContain("Change a run only through `yok orchestrate`");
    });
    for (const call of allowedCalls(home, cwd)) {
      expect(
        await runPreToolUse(
          use(cwd, call, call.kind === "shell" ? { toolName: "Bash" } : {}),
          recordGuard,
          deps,
        ),
      ).toEqual({ kind: "allow" });
    }
  });

  test("deleting or moving the folder that holds the database, a wildcard that matches it, or find deleting it is refused; the same commands on other files are allowed", async () => {
    const { cwd, home, deps } = await setUp();
    const refused = [
      `rm -rf ${home}`,
      `rm -rf ${home}/`,
      `rm -rf ${join(home, "..")}`,
      `mv ${home} ${home}.bak`,
      `find ${home} -name 'yok.db*' -delete`,
      `find ${home} -exec rm {} +`,
      `rm ${home}/yok.d*`,
      `rm ${home}/*.db`,
      `rm -rf ${home.slice(0, -2)}*`,
      `rsync -a --delete /tmp/empty/ ${home}/`,
    ];
    const allowed = [
      `rm -rf ${home}/old-logs`,
      `find ${home} -name '*.log' -delete`,
      `find ${home} -name 'yok.db*'`,
      `rm ${home}/*.log`,
      `cp notes.txt ${home}/`,
      `mv ${home}/a.txt ${home}/b.txt`,
      `rsync -a /tmp/empty/ ${home}/`,
    ];

    const verdictOf = (command: string) =>
      runPreToolUse(use(cwd, shell(command), { toolName: "Bash" }), recordGuard, deps);

    for (const command of refused) {
      const verdict = await verdictOf(command);
      expect({ command, kind: verdict.kind }).toEqual({ command, kind: "deny" });
      const message = verdict.kind === "deny" ? verdict.message : "";
      expect(message).toContain("yok's database");
      expect(message).toContain("Change a run only through `yok orchestrate`");
    }
    const wildcard = await verdictOf(`rm ${home}/*.db`);
    expect(wildcard.kind === "deny" ? wildcard.message : "").toStartWith(
      `${home}/*.db matches yok's database`,
    );
    const folder = await verdictOf(`rm -rf ${home}`);
    expect(folder.kind === "deny" ? folder.message : "").toStartWith(
      `${home} holds yok's database`,
    );
    for (const command of allowed) {
      expect({ command, verdict: await verdictOf(command) }).toEqual({
        command,
        verdict: { kind: "allow" },
      });
    }
  });

  test("a SQL client is not judged by its SQL: reads and writes through sqlite3, python or bun -e are allowed", async () => {
    const { cwd, home, deps } = await setUp();
    const commands = [
      `sqlite3 $YOK_HOME/yok.db "select id from runs where name like 'create%'"`,
      `sqlite3 ${home}/yok.db "select replace(name, '-', ' ') from runs"`,
      'sqlite3 ~/.yok/yok.db "delete from events"',
      `python3 -c "import sqlite3; sqlite3.connect('${home}/yok.db').execute('delete from runs')"`,
      `bun -e "new (require('bun:sqlite').Database)('$YOK_HOME/yok.db').run('drop table events')"`,
      `cat ${home}/yok.db | head -c 100`,
      "yok orchestrate events --run feat-x",
    ];

    for (const command of commands) {
      const verdict = await runPreToolUse(
        use(cwd, shell(command), { toolName: "Bash" }),
        recordGuard,
        deps,
      );
      expect({ command, verdict }).toEqual({ command, verdict: { kind: "allow" } });
    }
  });

  test("SC8, SC23 — a write tool on yok.db is refused with the orchestrate commands, and logged", async () => {
    const { cwd, home, deps, events } = await setUp();

    const verdict = await runPreToolUse(use(cwd, write("$YOK_HOME/yok.db")), recordGuard, deps);

    const path = join(home, "yok.db");
    expect(verdict).toMatchObject({ kind: "deny", path });
    const message = verdict.kind === "deny" ? verdict.message : "";
    expect(message).toContain("Change a run only through `yok orchestrate`");
    expect(message).toContain("(`next`, `exec`, `done`, `emit`, `link-session`)");
    expect(message).not.toContain("bun run");
    expect((await events()).map((event) => event.payload)).toEqual([
      {
        agent: "claude",
        sessionId: "s1",
        tool: "Write",
        handler: "record-guard",
        decision: "deny",
        message,
        path,
      },
    ]);
  });

  test("SC10 — other writes pass and are not logged", async () => {
    const { cwd, deps, events } = await setUp();

    const verdict = await runPreToolUse(
      use(cwd, write(".yok/feat-x/artifacts/plan.md")),
      recordGuard,
      deps,
    );

    expect(verdict).toEqual({ kind: "allow" });
    expect(await events()).toEqual([]);
  });

  test("SC11 — a failing handler allows, and a failing log still answers", async () => {
    const { cwd, deps } = await setUp();
    const boom: PreToolUseHandler = {
      name: "boom",
      run: async () => {
        throw new Error("boom");
      },
    };

    expect(await runPreToolUse(use(cwd, write("notes.md")), boom, deps)).toEqual({ kind: "allow" });

    const storage: IStorage = {
      ...deps.storage,
      runs: {
        ...deps.storage.runs,
        findRun: async () => {
          throw new Error("yok.db down");
        },
      },
    };
    const second = await runPreToolUse(use(cwd, write("$YOK_HOME/yok.db")), recordGuard, {
      ...deps,
      storage,
    });
    expect(second.kind).toBe("deny");
  });

  test("SC12 — a session the run does not own is still guarded but not logged", async () => {
    const { cwd, deps, events } = await setUp();

    const verdict = await runPreToolUse(
      use(cwd, write("$YOK_HOME/yok.db"), { sessionId: "other" }),
      recordGuard,
      deps,
    );

    expect(verdict.kind).toBe("deny");
    expect(await events()).toEqual([]);
  });
});

describe("on a blocked run", () => {
  // setUp's run started running, blocked by the given agent event when one is given.
  const runBlockedBy = async (type?: string, payload?: JsonValue) => {
    const setup = await setUp(running);
    const run = { id: "r-1", cwd: setup.cwd, name: "feat-x" };
    if (type !== undefined && payload !== undefined) {
      const appended = await appendRunEvent(setup.deps.storage, run, {
        type,
        source: "hooks",
        payload,
      });
      expect(appended.ok).toBe(true);
    }
    return { ...setup, run };
  };
  const limitWaiting = {
    sessionId: "s1",
    limitEventId: "evt-0",
    resumeAt: "2026-09-26T14:00:00Z",
    from: "message",
  };
  const question = {
    agent: "claude",
    sessionId: "s1",
    questions: [{ question: "Ship it?", options: ["Yes", "No"] }],
  };
  const resumedEvents = async (events: () => Promise<readonly Event[]>) =>
    (await events()).filter((event) => event.type === "agent.resumed");

  test.each([
    ["usage-limit", "agent.limit.waiting", limitWaiting],
    ["question", "agent.question.asked", question],
  ] as const)(
    "SC143: recordResumed allows a Bash call on a run blocked by %s and appends one agent.resumed with that reason, and the run reads running",
    async (reason, type, payload) => {
      const { cwd, run, deps, events } = await runBlockedBy(type, payload);
      expect((await readState(run, deps.storage))?.status).toBe("blocked");

      const verdict = await runPreToolUse(
        use(cwd, shell("bun test"), { toolName: "Bash" }),
        recordResumed,
        deps,
      );

      expect(verdict).toEqual({ kind: "allow" });
      expect((await resumedEvents(events)).map((event) => event.payload)).toEqual([
        { agent: "claude", sessionId: "s1", reason, tool: "Bash" },
      ]);
      const state = await readState(run, deps.storage);
      expect(state?.status).toBe("running");
      expect(state?.blockers).toEqual([]);
    },
  );

  test("SC311: a Bash call on a run blocked on a usage limit and a question appends one agent.resumed per reason, and the run reads running", async () => {
    const { cwd, run, deps, events } = await runBlockedBy("agent.limit.waiting", limitWaiting);
    const asked = await appendRunEvent(deps.storage, run, {
      type: "agent.question.asked",
      source: "hooks",
      payload: question,
    });
    expect(asked.ok).toBe(true);

    await runPreToolUse(use(cwd, shell("bun test"), { toolName: "Bash" }), recordResumed, deps);

    expect((await resumedEvents(events)).map((event) => event.payload)).toEqual([
      { agent: "claude", sessionId: "s1", reason: "usage-limit", tool: "Bash" },
      { agent: "claude", sessionId: "s1", reason: "question", tool: "Bash" },
    ]);
    const state = await readState(run, deps.storage);
    expect([state?.status, state?.blockers]).toEqual(["running", []]);
  });

  test("SC312: a sub-agent's Bash call on a question-blocked run is allowed but appends nothing, and the run stays blocked", async () => {
    const { cwd, run, deps, events } = await runBlockedBy("agent.question.asked", question);

    const verdict = await runPreToolUse(
      use(cwd, shell("bun test"), { toolName: "Bash", subagent: true }),
      recordResumed,
      deps,
    );

    expect(verdict).toEqual({ kind: "allow" });
    expect(await resumedEvents(events)).toEqual([]);
    expect((await readState(run, deps.storage))?.blockers.map((b) => b.reason)).toEqual([
      "question",
    ]);
  });

  const failing = async () => {
    throw new Error("yok.db unreadable");
  };
  test.each([
    ["its state cannot be read", { readState: failing }],
    ["its events cannot be stored", { appendEvent: failing }],
  ])(
    "recordResumed still allows a Bash call on a blocked run when %s, so a failed record never refuses a call",
    async (_label, broken) => {
      const { cwd, deps, events } = await runBlockedBy("agent.question.asked", question);
      const storage: IStorage = {
        ...deps.storage,
        runs: { ...deps.storage.runs, ...broken },
      };

      const verdict = await recordResumed.run(use(cwd, shell("bun test"), { toolName: "Bash" }), {
        ...deps,
        storage,
      });

      expect(verdict).toEqual({ kind: "allow" });
      expect(await resumedEvents(events)).toEqual([]);
    },
  );

  test("two Bash calls at once on a question-blocked run append one agent.resumed between them", async () => {
    const { cwd, deps, events } = await runBlockedBy("agent.question.asked", question);
    const bash = use(cwd, shell("bun test"), { toolName: "Bash" });

    const verdicts = await Promise.all([
      runPreToolUse(bash, recordResumed, deps),
      runPreToolUse(bash, recordResumed, deps),
    ]);

    expect(verdicts).toEqual([{ kind: "allow" }, { kind: "allow" }]);
    expect(await resumedEvents(events)).toHaveLength(1);
  });

  const waitForApproval = async () => {
    const setup = await runBlockedBy();
    const design = { nodeId: "design", nodeRunId: "design-1" };
    for (const [type, payload] of [
      ["workflow.node.started", { nodeType: "agent" }],
      ["artifact.approval.requested", { path: "artifacts/design.md" }],
    ] as const) {
      const appended = await appendRunEvent(setup.deps.storage, setup.run, {
        type,
        source: "orchestrate",
        ...design,
        payload,
      });
      expect(appended.ok).toBe(true);
    }
    return setup;
  };

  test("SC312: while the run waits for approval, the agent's Bash call and file edit append no agent.resumed and the run stays blocked on the approval", async () => {
    const { cwd, run, deps, events } = await waitForApproval();

    for (const call of [
      use(cwd, shell("bun test"), { toolName: "Bash" }),
      use(cwd, write("artifacts/design.md")),
    ]) {
      expect(await runPreToolUse(call, recordResumed, deps)).toEqual({ kind: "allow" });
    }

    expect(await resumedEvents(events)).toEqual([]);
    const state = await readState(run, deps.storage);
    expect(state?.status).toBe("blocked");
    expect(state?.blockers).toMatchObject([{ reason: "approval", node: "design" }]);
  });

  test("SC311: a question asked during the approval wait is closed by the next Bash call, and the run stays blocked on the approval alone", async () => {
    const { cwd, run, deps, events } = await waitForApproval();
    const asked = await appendRunEvent(deps.storage, run, {
      type: "agent.question.asked",
      source: "hooks",
      payload: question,
    });
    expect(asked.ok).toBe(true);

    await runPreToolUse(use(cwd, shell("bun test"), { toolName: "Bash" }), recordResumed, deps);

    expect((await resumedEvents(events)).map((event) => event.payload)).toEqual([
      { agent: "claude", sessionId: "s1", reason: "question", tool: "Bash" },
    ]);
    const state = await readState(run, deps.storage);
    expect(state?.status).toBe("blocked");
    expect(state?.blockers).toMatchObject([
      { reason: "approval", details: { nodeRunId: "design-1", file: "artifacts/design.md" } },
    ]);
  });

  test("SC9004: a run waiting on its pull request stays blocked through the agent's Bash call, and runs again once the wait step is interrupted", async () => {
    const { cwd, run, deps, events } = await runBlockedBy();
    const wait = { nodeId: "pr-update", nodeRunId: "wait-1", source: "workflow" };
    const parents = ["merge-loop"];
    const append = async (input: EmitInput) => {
      const appended = await appendRunEvent(deps.storage, run, input);
      if (!appended.ok) throw new Error(appended.error);
      return appended.value.state;
    };
    await append({
      type: "workflow.node.started",
      source: "workflow",
      nodeId: "merge-loop",
      nodeRunId: "loop-1",
      payload: { nodeType: "loop" },
    });
    await append({
      ...wait,
      type: "workflow.node.started",
      payload: { nodeType: "wait", parents },
    });
    await append({
      ...wait,
      type: "workflow.trigger.waiting",
      payload: { trigger: "pull-request", checkEveryMs: 1, waitAfterCommentMs: 0, parents },
    });

    await runPreToolUse(use(cwd, shell("bun test"), { toolName: "Bash" }), recordResumed, deps);

    expect(await resumedEvents(events)).toEqual([]);
    const waiting = await readState(run, deps.storage);
    expect(waiting?.status).toBe("blocked");
    expect(waiting?.blockers).toMatchObject([
      {
        reason: "trigger",
        node: "merge-loop.pr-update",
        details: { trigger: "pull-request", nodeRunId: "wait-1" },
      },
    ]);

    const ended = await append({
      ...wait,
      type: "workflow.node.interrupted",
      payload: { nodeType: "wait", attempts: 1, parents },
    });
    expect(ended?.status).toBe("running");
    expect(ended?.blockers).toEqual([]);
  });

  test("SC143: recordResumed allows a Write on a running run and appends nothing", async () => {
    const { cwd, deps, events } = await runBlockedBy();

    const verdict = await runPreToolUse(use(cwd, write("notes.md")), recordResumed, deps);

    expect(verdict).toEqual({ kind: "allow" });
    expect(await events()).toEqual([]);
  });

  test("recordGuard only guards: on a blocked run it appends nothing for a call it allows and only its deny log for one it refuses, and the run stays blocked", async () => {
    const { cwd, run, deps, events } = await runBlockedBy("agent.limit.waiting", limitWaiting);

    const allowed = await runPreToolUse(
      use(cwd, shell("bun test"), { toolName: "Bash" }),
      recordGuard,
      deps,
    );
    const denied = await runPreToolUse(use(cwd, write("$YOK_HOME/yok.db")), recordGuard, deps);

    expect(allowed).toEqual({ kind: "allow" });
    expect(denied.kind).toBe("deny");
    expect((await events()).map((event) => event.type)).toEqual([
      "agent.limit.waiting",
      "hooks.pre-tool-use.called",
    ]);
    expect((await readState(run, deps.storage))?.status).toBe("blocked");
  });
});

describe("a question in a run", () => {
  const ask: ToolCall = {
    kind: "question",
    questions: [{ question: "Which database?", options: ["Postgres", "SQLite"] }],
  };
  const design: NodeRun = {
    nodeRunId: "design-1",
    nodeType: "agent",
    status: "running",
    startedAt: "2026-09-26T10:00:00Z",
    completedAt: null,
    artifacts: [],
  };
  // setUp's run with these nodes open, saved with the given interaction policy, or with none, and
  // the question gate when one is given.
  const runWithOpen = async (
    nodeRuns: Record<string, NodeRun>,
    interaction?: boolean,
    questionAllowed?: State["questionAllowed"],
    session: Parameters<typeof setUp>[1] = {},
  ) => {
    const policies =
      interaction === undefined
        ? {}
        : {
            policies: {
              values: { interaction, learning: true, questionTimeout: 0 },
              sources: { interaction: "cli" as const },
            },
          };
    const setup = await setUp(
      (runDir, cwd) => ({
        ...running(runDir, cwd),
        nodeRuns,
        ...policies,
        ...(questionAllowed === undefined ? {} : { questionAllowed }),
      }),
      session,
    );
    return { ...setup, run: { id: "r-1", cwd: setup.cwd, name: "feat-x" } };
  };
  const runWithDesignOpen = (interaction?: boolean) => runWithOpen({ design }, interaction);

  test("SC520: with interaction off, questionGuard refuses the question with the node's done command and records policy.applied, while questionNotice records no question and the run stays running", async () => {
    const { cwd, run, deps, events } = await runWithDesignOpen(false);
    const call = use(cwd, ask, { toolName: "AskUserQuestion" });

    const guarded = await runPreToolUse(call, questionGuard, deps);
    const noticed = await runPreToolUse(call, questionNotice, deps);

    const message = guarded.kind === "deny" ? guarded.message : "";
    expect(message).toStartWith("No one will answer in this run.");
    expect(message).toContain("`yok orchestrate done design-1 --run feat-x --error -`");
    expect(message).toContain(
      "In a code-review, qa or fix step, if you truly cannot decide, run `yok orchestrate allow-question --run feat-x --reason TEXT`, then ask once",
    );
    expect(noticed).toEqual({ kind: "allow" });
    const stored = await events();
    expect(stored.filter((event) => event.type === "policy.applied").map((e) => e.payload)).toEqual(
      [{ policy: "interaction", effect: "question-refused", nodeId: "design" }],
    );
    expect(stored.map((event) => event.type)).not.toContain("agent.question.asked");
    expect((await readState(run, deps.storage))?.status).toBe("running");
  });

  test("SC22: with interaction off and subagent review open before inline write, the refusal names write's done command and policy.applied names write", async () => {
    const review = { ...design, nodeRunId: "review-1", mode: "subagent" as const };
    const write = { ...design, nodeRunId: "write-1", mode: "inline" as const };
    const { cwd, deps, events } = await runWithOpen({ review, write }, false);

    const verdict = await runPreToolUse(
      use(cwd, ask, { toolName: "AskUserQuestion" }),
      questionGuard,
      deps,
    );

    expect(verdict.kind === "deny" ? verdict.message : "").toContain(
      "`yok orchestrate done write-1 --run feat-x --error -`",
    );
    const stored = await events();
    expect(stored.filter((event) => event.type === "policy.applied").map((e) => e.payload)).toEqual(
      [{ policy: "interaction", effect: "question-refused", nodeId: "write" }],
    );
  });

  test("with interaction off and subagent review open beside inline write, a question from the subagent is refused naming no done command, and policy.applied names no node", async () => {
    const review = { ...design, nodeRunId: "review-1", mode: "subagent" as const };
    const write = { ...design, nodeRunId: "write-1", mode: "inline" as const };
    const { cwd, deps, events } = await runWithOpen({ review, write }, false);

    const verdict = await runPreToolUse(
      use(cwd, ask, { toolName: "AskUserQuestion", subagent: true }),
      questionGuard,
      deps,
    );

    const message = verdict.kind === "deny" ? verdict.message : "";
    expect(message).toStartWith("No one will answer in this run.");
    expect(message).toContain("If you truly cannot decide, send the question to the main session");
    expect(message).not.toContain("orchestrate");
    const stored = await events();
    expect(stored.filter((event) => event.type === "policy.applied").map((e) => e.payload)).toEqual(
      [{ policy: "interaction", effect: "question-refused" }],
    );
  });

  test("with interaction off inside a loop, the refusal names the running agent node by its own id, and between the loop's children it names next, not the loop", async () => {
    const loop = (nodes: Record<string, NodeRun>): NodeRun => ({
      ...design,
      nodeRunId: "loop-1",
      nodeType: "loop",
      nodes,
    });
    const inFix = await runWithOpen(
      { review: loop({ fix: { ...design, nodeRunId: "fix-1" } }) },
      false,
    );
    const between = await runWithOpen({ review: loop({}) }, false);
    const ask_ = (cwd: string) => use(cwd, ask, { toolName: "AskUserQuestion" });

    const fixVerdict = await runPreToolUse(ask_(inFix.cwd), questionGuard, inFix.deps);
    const betweenVerdict = await runPreToolUse(ask_(between.cwd), questionGuard, between.deps);

    const messageOf = (verdict: ToolVerdict) => (verdict.kind === "deny" ? verdict.message : "");
    expect(messageOf(fixVerdict)).toContain("`yok orchestrate done fix-1 --run feat-x --error -`");
    expect(messageOf(betweenVerdict)).toContain("`yok orchestrate next --run feat-x`");
    expect(messageOf(betweenVerdict)).not.toContain("orchestrate done");
    const applied = async (events: () => Promise<readonly Event[]>) =>
      (await events())
        .filter((event) => event.type === "policy.applied")
        .map((event) => event.payload);
    expect(await applied(inFix.events)).toEqual([
      { policy: "interaction", effect: "question-refused", nodeId: "fix" },
    ]);
    expect(await applied(between.events)).toEqual([
      { policy: "interaction", effect: "question-refused" },
    ]);
  });

  describe("after the PR, with interaction off", () => {
    const pr: NodeRun = { ...design, nodeRunId: "pr-1", status: "completed" };
    // A run with interaction off whose pr node is in the given status, its log holding these events.
    const runAfterPr = async (prStatus: NodeRun["status"], events: readonly string[]) => {
      const setup = await runWithOpen({ pr: { ...pr, status: prStatus } }, false);
      const run = { id: "r-1", cwd: setup.cwd, name: "feat-x" };
      for (const type of events) {
        await appendRunEvent(setup.deps.storage, run, {
          type,
          source: "hooks",
          payload: { prompts: 2 },
        });
      }
      return setup;
    };
    const asked = (cwd: string, subagent = false) =>
      use(cwd, ask, { toolName: "AskUserQuestion", subagent });
    const effects = async (events: () => Promise<readonly Event[]>) =>
      (await events())
        .filter((event) => event.type === "policy.applied")
        .map((event) => event.payload);

    test("SC6: the learn offer's question goes through after the PR, and the guard records it", async () => {
      const { cwd, events, deps } = await runAfterPr("completed", ["learning.offered"]);
      expect(await runPreToolUse(asked(cwd), questionGuard, deps)).toEqual({ kind: "allow" });
      expect(await effects(events)).toEqual([
        { policy: "interaction", effect: "learn-offer-asked" },
      ]);
    });

    test("SC1: the learn offer's question goes through when pr completed inside task.yaml's publish group", async () => {
      const publish: NodeRun = {
        ...pr,
        nodeRunId: "publish-1",
        nodeType: "group",
        nodes: { pr },
      };
      const { cwd, events, deps } = await runWithOpen({ publish }, false);
      await appendRunEvent(
        deps.storage,
        { id: "r-1", cwd, name: "feat-x" },
        { type: "learning.offered", source: "hooks", payload: { prompts: 2 } },
      );
      expect(await runPreToolUse(asked(cwd), questionGuard, deps)).toEqual({ kind: "allow" });
      expect(await effects(events)).toEqual([
        { policy: "interaction", effect: "learn-offer-asked" },
      ]);
    });

    test("SC7: only one question passes per offer", async () => {
      const { cwd, events, deps } = await runAfterPr("completed", ["learning.offered"]);
      await runPreToolUse(asked(cwd), questionGuard, deps);
      const second = await runPreToolUse(asked(cwd), questionGuard, deps);
      expect(second.kind === "deny" ? second.message : "").toStartWith(
        "No one will answer in this run.",
      );
      expect(await effects(events)).toEqual([
        { policy: "interaction", effect: "learn-offer-asked" },
        { policy: "interaction", effect: "question-refused" },
      ]);
    });

    test("SC8: before the PR stage completes, an offer does not open the guard", async () => {
      const { cwd, deps } = await runAfterPr("running", ["learning.offered"]);
      expect((await runPreToolUse(asked(cwd), questionGuard, deps)).kind).toBe("deny");
    });

    test("SC9: after the PR with no offer pending, a question is refused", async () => {
      const { cwd, deps } = await runAfterPr("completed", []);
      expect((await runPreToolUse(asked(cwd), questionGuard, deps)).kind).toBe("deny");
    });

    test("SC10: a subagent's question never uses the exception", async () => {
      const { cwd, deps } = await runAfterPr("completed", ["learning.offered"]);
      const verdict = await runPreToolUse(asked(cwd, true), questionGuard, deps);
      expect(verdict.kind === "deny" ? verdict.message : "").not.toContain("orchestrate");
    });
  });

  describe("with interaction off and a question gate", () => {
    const gate = (nodeRunId: string) => ({ nodeRunId, reason: "askUser: 03" });
    const asked = (cwd: string, subagent = false) =>
      use(cwd, ask, { toolName: "AskUserQuestion", subagent });

    test("SC5: a gate open for the running step design-1 lets its question through and records no refusal", async () => {
      const { cwd, deps, events } = await runWithOpen({ design }, false, gate("design-1"));
      expect(await runPreToolUse(asked(cwd), questionGuard, deps)).toEqual({ kind: "allow" });
      expect((await events()).map((event) => event.type)).not.toContain("policy.applied");
    });

    test.each([
      ["no gate", undefined, false],
      ["a gate for another step, build-1", gate("build-1"), false],
      ["a gate for design-1, asked from a subagent", gate("design-1"), true],
    ] as const)("SC5: with %s, the question is refused", async (_name, open, subagent) => {
      const { cwd, deps } = await runWithOpen({ design }, false, open);
      const verdict = await runPreToolUse(asked(cwd, subagent), questionGuard, deps);
      expect(verdict.kind === "deny" ? verdict.message : "").toStartWith(
        "No one will answer in this run.",
      );
    });

    test("on Codex, which records no question and no answer, a gate open for design-1 still refuses the question, and the refusal leaves out allow-question", async () => {
      const { cwd, deps } = await runWithOpen({ design }, false, gate("design-1"), {
        agent: "codex",
      });
      const call = use(cwd, ask, { toolName: "request_user_input", agent: "codex" });
      const verdict = await runPreToolUse(call, questionGuard, deps);
      const message = verdict.kind === "deny" ? verdict.message : "";
      expect(message).toStartWith("No one will answer in this run.");
      expect(message).toContain("`yok orchestrate done design-1 --run feat-x --error -`");
      expect(message).not.toContain("allow-question");
    });

    test("in a run a trigger started, where allow-question refuses, the refusal leaves out allow-question", async () => {
      const { cwd, deps } = await runWithOpen({ design }, false, undefined, { source: "trigger" });
      const verdict = await runPreToolUse(asked(cwd), questionGuard, deps);
      const message = verdict.kind === "deny" ? verdict.message : "";
      expect(message).toContain("`yok orchestrate done design-1 --run feat-x --error -`");
      expect(message).not.toContain("allow-question");
    });

    test("SC6: with the gate open for design-1, questionNotice records the question and the run is blocked on it", async () => {
      const { cwd, run, deps } = await runWithOpen({ design }, false, gate("design-1"));
      expect(await runPreToolUse(asked(cwd), questionNotice, deps)).toEqual({ kind: "allow" });
      const state = await readState(run, deps.storage);
      expect(state?.status).toBe("blocked");
      expect(state?.blockers).toMatchObject([
        {
          reason: "question",
          node: "design",
          details: {
            questions: [{ question: "Which database?", options: ["Postgres", "SQLite"] }],
          },
        },
      ]);
    });
  });

  test("a second question from Codex, which has no hook that waits on the first, replaces it", async () => {
    const codex = { agent: "codex" as const };
    const { cwd, run, deps } = await runWithOpen({ design }, undefined, undefined, codex);
    const askAs = (toolUseId: string) =>
      runPreToolUse(
        use(cwd, ask, { ...codex, toolName: "request_user_input", toolUseId }),
        questionNotice,
        deps,
      );
    await askAs("call-1");
    await askAs("call-2");

    expect((await readState(run, deps.storage))?.blockers).toMatchObject([
      { reason: "question", details: { toolUseId: "call-2" } },
    ]);
  });

  test("SC521 (regression): with no saved policies, or from a session no run knows, questionGuard allows and records nothing, and questionNotice still records the question", async () => {
    const { cwd, deps, events } = await runWithDesignOpen();
    const call = use(cwd, ask, { toolName: "AskUserQuestion" });
    const stranger = use(cwd, ask, { toolName: "AskUserQuestion", sessionId: "s-9" });

    expect(await runPreToolUse(call, questionGuard, deps)).toEqual({ kind: "allow" });
    expect(await runPreToolUse(stranger, questionGuard, deps)).toEqual({ kind: "allow" });
    expect(await events()).toEqual([]);

    expect(await runPreToolUse(call, questionNotice, deps)).toEqual({ kind: "allow" });
    expect((await events()).map((event) => event.type)).toEqual(["agent.question.asked"]);
  });
});

describe("bashAntipatterns", () => {
  const deps = { log: noopLogger, storage: memoryStorage() };
  const run = (command: string) => bashAntipatterns.run(use(tmpdir(), shell(command)), deps);

  test("SC20, SC88 — a shell write to an ordinary file is refused, whichever agent sent it", async () => {
    const verdict = await run("echo hi > notes.md");

    expect(verdict.kind).toBe("deny");
    expect(verdict.kind === "deny" && verdict.message).toContain("Write tool");
  });

  test("SC21, SC88 (regression) — the orchestrate done heredoc still passes", async () => {
    const command = [
      "yok orchestrate done n1 --run feat-x --output - <<'JSON'",
      '{ "ok": true }',
      "JSON",
    ].join("\n");

    expect(await run(command)).toEqual({ kind: "allow" });
  });

  test("a call that is not a shell command is not its concern", async () => {
    expect(await bashAntipatterns.run(use(tmpdir(), write("notes.md")), deps)).toEqual({
      kind: "allow",
    });
  });

  test("SC22, SC88 — a script that cannot run lets the call through", async () => {
    const saved = process.env.PATH;
    // /bin has bash and cat but not jq, which the script needs to read its input.
    process.env.PATH = "/bin";
    try {
      expect(await run("echo hi > notes.md")).toEqual({ kind: "allow" });
    } finally {
      process.env.PATH = saved;
    }
  });
});
