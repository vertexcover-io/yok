import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sdk from "@yok/sdk";
import {
  emitRunEvent,
  type IStorage,
  type NodeRun,
  noopLogger,
  type Policies,
  type RunRef,
  readState,
  runDirOf,
  type State,
  type StopInput,
  type TranscriptEntry,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { appendRunEvent, memoryStorage } from "@yok/sdk/internal";
import { killTmuxServer } from "../../../../scripts/tmux-socket.ts";
import { allowQuestion } from "../runs.ts";
import { orchestrateArgv } from "../stage.ts";
import { questionGuard, recordGuard, runPreToolUse } from "./pre-tool-use.ts";
import { decideStop, finishedBySession, offerLearn, runStopHook, type StopCheck } from "./stop.ts";

// Every test runs in run r-1's session unless it lays other values over that.
let processEnv: Mock<typeof sdkInternal.processEnv>;
const useRunEnv = (env: Readonly<Record<string, string | undefined>> = {}): void => {
  processEnv.mockReturnValue({ ...process.env, YOK_RUN_ID: "r-1", ...env });
};
beforeEach(() => {
  processEnv = spyOn(sdkInternal, "processEnv");
  useRunEnv();
});
afterEach(() => processEnv.mockRestore());

const seed: State = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "feat-x",
  runDir: "/repo/.yok/feat-x",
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
    path: "/repo",
    repositories: {
      app: { path: "/repo", git: { branch: "b", baseBranch: "main", startSha: "a" } },
    },
  },
  nodeRuns: {},
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
};

const RUN: RunRef = { id: "r-1", cwd: "/repo", name: "feat-x" };

// The approval entry of a step run waiting on artifacts/design.md.
const approvalFor = (nodeRunId: string) =>
  ({
    reason: "approval",
    node: "design",
    since: "2026-09-26T10:05:00Z",
    details: { nodeRunId, file: "artifacts/design.md" },
  }) as const;

const nodeRun = (
  nodeRunId: string,
  status: NodeRun["status"],
  nodeType: NodeRun["nodeType"] = "agent",
  nodes?: Record<string, NodeRun>,
): NodeRun => ({
  nodeRunId,
  nodeType,
  status,
  startedAt: "2026-09-26T10:00:00Z",
  completedAt: status === "running" ? null : "2026-09-26T10:01:00Z",
  artifacts: [],
  ...(nodes === undefined ? {} : { nodes }),
});

const planOpen = { plan: nodeRun("plan", "running") };
const UNATTENDED = {
  values: { interaction: false, learning: true, questionTimeout: 0 },
  sources: { interaction: "cli" },
} as const;

const decide = (overrides: Partial<State>, check: Partial<Omit<StopCheck, "run" | "state">> = {}) =>
  decideStop({
    run: RUN,
    state: { ...seed, ...overrides },
    touchedRun: true,
    progressSinceCheck: false,
    maxBlocks: 1,
    waitingOnBackground: false,
    pendingSwitch: null,
    agent: "claude",
    fromTrigger: false,
    isChat: false,
    ...check,
  });

describe("decideStop", () => {
  test("a chat's turn ends with its step open, however often it ends, and is sent back before that step", () => {
    const chatting = { isChat: true, maxBlocks: 0 };
    expect(decide({ nodeRuns: planOpen }, chatting)).toEqual({ reason: "chat", blockStreak: 0 });
    expect(decide({ nodeRuns: {} }, { isChat: true })).toMatchObject({ reason: "next-not-run" });
  });

  test("SC1 — a finished run lets the turn end", () => {
    const decision = decide({ status: "completed", nodeRuns: planOpen });
    expect(decision).toMatchObject({ reason: "run-finished" });
  });

  test("SC134: a run blocked with design open sends the agent back to finish design, as a running run does", () => {
    const design = { design: nodeRun("design-1", "running") };
    const blocker = {
      reason: "stuck",
      node: "design",
      since: "2026-09-26T10:05:00Z",
      details: { message: null },
    } as const;
    const decision = decide({ status: "blocked", blockers: [blocker], nodeRuns: design });
    expect(decision).toMatchObject({ reason: "node-not-done", nodeRunId: "design-1" });
    expect(decision).toEqual(decide({ nodeRuns: design }));
  });

  test("SC2, SC23 — an open leaf inside a loop blocks with that leaf's done command", () => {
    const loop = nodeRun("fix", "running", "loop", { review: nodeRun("fix/1/review", "running") });
    const decision = decide({ nodeRuns: { fix: loop } });
    expect(decision).toMatchObject({
      reason: "node-not-done",
      blockStreak: 1,
      nodeRunId: "fix/1/review",
    });
    const message = "message" in decision ? decision.message : "";
    expect(message).toContain("node review");
    expect(message).toContain("yok orchestrate done fix/1/review --run feat-x");
    expect(message).not.toContain("bun run");
  });

  test("SC3 — a running loop with no running child blocks with the next command", () => {
    const loop = nodeRun("fix", "running", "loop", {
      review: nodeRun("fix/1/review", "completed"),
    });
    const decision = decide({ nodeRuns: { fix: loop } });
    expect(decision).toMatchObject({
      message: expect.stringContaining("yok orchestrate next --run feat-x"),
      reason: "next-not-run",
    });
  });

  test.each(["parallel", "group"] as const)(
    "a running %s with no running child blocks with the next command, not as an open node",
    (nodeType) => {
      const block = nodeRun("prep", "running", nodeType, {
        baseline: nodeRun("prep/baseline", "completed"),
      });
      const decision = decide({ nodeRuns: { prep: block } });
      expect(decision).toMatchObject({ reason: "next-not-run" });
    },
  );

  test("an open exec node is sent back with its exec command, never done", () => {
    const decision = decide({ nodeRuns: { lint: nodeRun("lint", "running", "exec") } });
    const message = "message" in decision ? decision.message : "";
    expect(decision).toMatchObject({ reason: "node-not-done", nodeRunId: "lint" });
    expect(message).toContain("yok orchestrate exec lint --run feat-x");
    expect(message).toContain("background task");
    expect(message).not.toContain("orchestrate done");
  });

  test.each([
    ["SC4 — a chat turn between nodes lets the turn end", false, { reason: "user-chat" }],
    [
      "SC5 — an unknown turn between nodes still blocks",
      undefined,
      {
        reason: "next-not-run",
        message: expect.stringContaining("yok orchestrate next --run feat-x"),
      },
    ],
    [
      "SC10 — a run-work turn between nodes with no switch pending, as after a failed one, is sent to next",
      true,
      {
        reason: "next-not-run",
        message: expect.stringContaining("yok orchestrate next --run feat-x"),
      },
    ],
  ])("%s", (_label, touchedRun, expected) => {
    expect(decide({}, { touchedRun })).toMatchObject(expected);
  });

  test("SC522: with interaction off and an agent node open, a first stop is sent back with the policy's message, and one at maxBlocks is unanswered-stop, not max-blocks-reached", () => {
    const first = decide({ nodeRuns: planOpen, policies: UNATTENDED });
    const atMax = decide({
      nodeRuns: planOpen,
      policies: UNATTENDED,
      stopHook: { blockStreak: 1, seq: 12 },
      lastEventSeq: 12,
    });

    expect(first).toMatchObject({
      reason: "node-not-done",
      blockStreak: 1,
      nodeRunId: "plan",
      message: expect.stringContaining("No one will answer in this run."),
    });
    expect(atMax).toMatchObject({ reason: "unanswered-stop", blockStreak: 2, nodeRunId: "plan" });
  });

  test.each([
    ["claude", true],
    ["pi", true],
    ["codex", false],
  ] as const)(
    "with interaction off, the stop message on %s names allow-question: %p",
    (agent, named) => {
      const decision = decide({ nodeRuns: planOpen, policies: UNATTENDED }, { agent });
      const message = "message" in decision ? decision.message : "";
      expect(message).toContain("`yok orchestrate done plan --run feat-x --error -`");
      expect(
        message.includes(
          "In a code-review, qa or fix step, if you truly cannot decide, run `yok orchestrate allow-question --run feat-x --reason TEXT`",
        ),
      ).toBe(named);
    },
  );

  test("SC6 — a chat turn with a node open still blocks", () => {
    const decision = decide({ nodeRuns: planOpen }, { touchedRun: false });
    expect(decision).toMatchObject({
      message: expect.stringContaining("orchestrate done plan"),
      reason: "node-not-done",
    });
  });

  test("SC7 — a second stop with no new event lets the turn end", () => {
    const decision = decide({
      nodeRuns: planOpen,
      stopHook: { blockStreak: 1, seq: 12 },
      lastEventSeq: 12,
    });
    expect(decision).toMatchObject({ reason: "max-blocks-reached", blockStreak: 1 });
  });

  test("SC8 — progress since the last stop check restarts the count", () => {
    const decision = decide(
      { nodeRuns: planOpen, stopHook: { blockStreak: 1, seq: 12 }, lastEventSeq: 14 },
      { progressSinceCheck: true },
    );
    expect(decision).toMatchObject({ reason: "node-not-done", blockStreak: 1 });
  });

  test("SC9 — an allowed call keeps the streak it found", () => {
    const decision = decide(
      { stopHook: { blockStreak: 1, seq: 12 }, lastEventSeq: 12 },
      { touchedRun: false },
    );
    expect(decision).toMatchObject({ reason: "user-chat", blockStreak: 1 });
  });

  test("SC3: a stop while the open agent node waits for approval of artifacts/design.md lets the turn end as awaiting-approval, even at block streak 1", () => {
    const decision = decide({
      status: "blocked",
      blockers: [approvalFor("design")],
      nodeRuns: { design: nodeRun("design", "running") },
      stopHook: { blockStreak: 1, seq: 12 },
      lastEventSeq: 12,
    });
    expect(decision).toEqual({ reason: "awaiting-approval", blockStreak: 1, nodeRunId: "design" });
  });

  test("SC313: a stop while design-1 waits for approval, with a newer question listed after it, still lets the turn end as awaiting-approval", () => {
    const question: sdk.Blocker = {
      reason: "question",
      node: "design",
      since: "2026-09-26T10:06:00Z",
      details: { questions: [{ question: "Ship it?", options: ["Yes", "No"] }] },
    };
    const decision = decide({
      status: "blocked",
      blockers: [approvalFor("design-1"), question],
      nodeRuns: { design: nodeRun("design-1", "running") },
    });
    expect(decision).toEqual({
      reason: "awaiting-approval",
      blockStreak: 0,
      nodeRunId: "design-1",
    });
  });

  test("SC313: an approval for another step run, nr-7, does not let design-1's turn end: design is sent back", () => {
    const decision = decide({
      status: "blocked",
      blockers: [approvalFor("nr-7")],
      nodeRuns: { design: nodeRun("design-1", "running") },
    });
    expect(decision).toMatchObject({ reason: "node-not-done", nodeRunId: "design-1" });
  });

  test("SC9: a stop between nodes with switch seq 42 pending lets the turn end as model-switch, even on a chat turn", () => {
    const pending = { seq: 42, node: "think", model: "opus-x" };
    expect(decide({}, { touchedRun: false, pendingSwitch: pending })).toEqual({
      reason: "model-switch",
      blockStreak: 0,
      seq: 42,
    });
  });

  test("a stop with a context node open while a background task runs still lets the turn end as context-node", () => {
    const decision = decide(
      { nodeRuns: { compact: nodeRun("compact", "running", "context") } },
      { waitingOnBackground: true },
    );
    expect(decision).toEqual({ reason: "context-node", blockStreak: 0, nodeRunId: "compact" });
  });

  test("a stop at streak 1 with no progress while a background task runs ends as background-task and keeps streak 1", () => {
    const decision = decide(
      { nodeRuns: planOpen, stopHook: { blockStreak: 1, seq: 12 }, lastEventSeq: 12 },
      { waitingOnBackground: true },
    );
    expect(decision).toEqual({ reason: "background-task", blockStreak: 1 });
  });

  test("SC20 (regression): with only a subagent agent node and an exec node open, a stop while a background task runs ends as background-task", () => {
    const review = { ...nodeRun("review", "running"), mode: "subagent" as const };
    const decision = decide(
      { nodeRuns: { review, check: nodeRun("check", "running", "exec") } },
      { waitingOnBackground: true },
    );
    expect(decision).toEqual({ reason: "background-task", blockStreak: 0 });
  });

  test("SC21: with interaction off, a second stop in a row with subagent review listed before inline write is unanswered-stop for write", () => {
    const review = { ...nodeRun("review", "running"), mode: "subagent" as const };
    const write = { ...nodeRun("write", "running"), mode: "inline" as const };
    const decision = decide({
      nodeRuns: { review, write },
      policies: UNATTENDED,
      stopHook: { blockStreak: 1, seq: 12 },
      lastEventSeq: 12,
    });
    expect(decision).toMatchObject({ reason: "unanswered-stop", nodeRunId: "write" });
  });

  test("SC23 (regression): an inline node awaiting approval lets the turn end as awaiting-approval while a background task runs", () => {
    const design = { ...nodeRun("design", "running"), mode: "inline" as const };
    const decision = decide(
      { status: "blocked", blockers: [approvalFor("design")], nodeRuns: { design } },
      { waitingOnBackground: true },
    );
    expect(decision).toEqual({ reason: "awaiting-approval", blockStreak: 0, nodeRunId: "design" });
  });
});

const logged = (seq: number, type: sdk.Event["type"], payload: sdk.JsonValue = {}): sdk.Event => ({
  schemaVersion: 1,
  seq,
  id: `e-${seq}`,
  ts: "2026-09-26T10:00:00.000Z",
  type,
  source: "t",
  runId: "r-1",
  payload,
});
const started = (seq: number, sessionId: string, source: string) =>
  logged(seq, "hooks.session-start.called", { agent: "claude", sessionId, source });

describe("finishedBySession", () => {
  test.each([
    ["workflow.completed", "no start event", []],
    ["workflow.completed", "a start before the finish", [started(1, "s1", "startup")]],
    ["workflow.failed", "no start event", []],
    ["workflow.failed", "a start before the finish", [started(1, "s1", "startup")]],
  ] as const)(
    "SC801: a log ending in %s, for a session with %s, has that session as the finishing one",
    (finish, _, before) => {
      const events = [...before, logged(2, "workflow.node.started"), logged(3, finish)];
      expect(finishedBySession(events, "s1")).toBe(true);
    },
  );

  test("SC802: a session whose resume start comes after workflow.completed is not the finishing session", () => {
    const events = [
      started(1, "s1", "startup"),
      logged(2, "workflow.completed"),
      started(3, "s1", "resume"),
    ];
    expect(finishedBySession(events, "s1")).toBe(false);
  });

  test("a session that compacts after workflow.completed is still the finishing session", () => {
    const events = [
      started(1, "s1", "startup"),
      logged(2, "workflow.completed"),
      started(3, "s1", "compact"),
    ];
    expect(finishedBySession(events, "s1")).toBe(true);
  });

  test("a session resumed after workflow.completed that then compacts is not the finishing session", () => {
    const events = [
      started(1, "s1", "startup"),
      logged(2, "workflow.completed"),
      started(3, "s1", "resume"),
      started(4, "s1", "compact"),
    ];
    expect(finishedBySession(events, "s1")).toBe(false);
  });

  test("SC803: a log with no workflow.completed or workflow.failed has no finishing session", () => {
    const events = [started(1, "s1", "startup"), logged(2, "workflow.node.started")];
    expect(finishedBySession(events, "s1")).toBe(false);
    expect(finishedBySession(events, "s2")).toBe(false);
  });
});

const setUp = async (
  nodeRuns: State["nodeRuns"],
  agent: "claude" | "codex" | "pi" = "claude",
  overrides: Partial<State> = {},
  source?: "trigger" | "chat",
) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "hooks-repo-")));
  const storage = memoryStorage();
  const addedAt = "2026-09-26T10:00:00Z";
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "feature",
    workflowPath: join(cwd, "workflow.yaml"),
    inputs: {},
    sessions: [{ agent, sessionId: "s1" }],
    ...(source === undefined ? {} : { source }),
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-09-26T10:00:00Z",
  });
  const runDir = runDirOf(cwd, "feat-x");
  await mkdir(runDir, { recursive: true });
  const config = { path: null, root: cwd };
  const claimed = await storage.runs.initRun("r-1", "feat-x", {
    ...seed,
    ...overrides,
    nodeRuns,
    config,
  });
  if (!claimed.ok) throw new Error(claimed.error);
  return { runDir, cwd, deps: { storage, log: noopLogger } };
};

const input = (
  entries: readonly TranscriptEntry[] | undefined,
  agent: "claude" | "codex" | "pi" = "claude",
  waitingOnBackground = false,
): StopInput => ({
  agent,
  sessionId: "s1",
  contextSteps: agent === "claude",
  waitingOnBackground,
  readTranscript: async () => entries,
});

const orchestrateAfterPrompt: TranscriptEntry[] = [
  { kind: "prompt", text: "why?" },
  { kind: "command", command: "ls" },
  { kind: "prompt", text: "go" },
  { kind: "command", command: "yok orchestrate next --run feat-x" },
];

describe("runStopHook", () => {
  test("SC10 — YOK_STOP_MAX_BLOCKS sets how many blocks in a row, and a bad value keeps the default of 1", async () => {
    const replies = async (maxBlocks: string | undefined) => {
      const { deps } = await setUp(planOpen);
      useRunEnv({ YOK_STOP_MAX_BLOCKS: maxBlocks });
      const kinds: string[] = [];
      for (const _ of [1, 2, 3, 4]) {
        kinds.push((await runStopHook(input(undefined), deps)).kind);
      }
      return kinds;
    };
    expect(await replies("3")).toEqual(["continue", "continue", "continue", "allow"]);
    expect(await replies("0")).toEqual(["continue", "allow", "allow", "allow"]);
    expect(await replies("abc")).toEqual(["continue", "allow", "allow", "allow"]);
    expect(await replies(undefined)).toEqual(["continue", "allow", "allow", "allow"]);
  });

  test.each<[string, readonly TranscriptEntry[] | undefined, "continue" | "allow"]>([
    ["SC11, SC24 — yok orchestrate next after the last prompt", orchestrateAfterPrompt, "continue"],
    [
      "SC24 — yok orchestrate run-subscriber call after the prompt",
      [
        { kind: "prompt", text: "go" },
        { kind: "command", command: "yok orchestrate run-subscriber call" },
      ],
      "allow",
    ],
    [
      "SC316 — yok orchestrate resume after the prompt",
      [
        { kind: "prompt", text: "/yok:orchestrate --resume feat-x" },
        { kind: "command", command: "yok orchestrate resume --run feat-x" },
      ],
      "continue",
    ],
    [
      "yok orchestrate retry after the prompt",
      [
        { kind: "prompt", text: "retry feat-x" },
        { kind: "command", command: "yok orchestrate retry --run feat-x" },
      ],
      "continue",
    ],
    [
      "SC12 — orchestrate commands only before the last prompt",
      [
        { kind: "prompt", text: "go" },
        { kind: "command", command: "yok orchestrate next --run feat-x" },
        { kind: "prompt", text: "why did lint fail?" },
        { kind: "command", command: "cat lint.log" },
      ],
      "allow",
    ],
    [
      "reading or grepping orchestrate files",
      [
        { kind: "prompt", text: "how does next work?" },
        { kind: "command", command: "grep -n decideNext packages/core/src/orchestrate.ts" },
        { kind: "command", command: "cat skills/orchestrate/SKILL.md" },
        { kind: "command", command: "grep -rn orchestrate packages/core" },
      ],
      "allow",
    ],
    [
      "a direct call to the orchestrate script",
      [
        { kind: "prompt", text: "go" },
        {
          kind: "command",
          command: "bun /h/packages/core/src/orchestrate.ts done n1 --run feat-x",
        },
      ],
      "continue",
    ],
    ["SC13 — commands with no prompt", [{ kind: "command", command: "ls" }], "continue"],
    ["SC13 — no transcript", undefined, "continue"],
  ])("between nodes, %s gives %s", async (_label, entries, kind) => {
    const { deps } = await setUp({});
    expect(await runStopHook(input(entries), deps)).toMatchObject({ kind });
  });

  test("the transcript is read only when no node is open, and every call is logged", async () => {
    const { deps } = await setUp(planOpen);
    let reads = 0;
    const counted: StopInput = {
      ...input(orchestrateAfterPrompt),
      readTranscript: async () => {
        reads += 1;
        return orchestrateAfterPrompt;
      },
    };
    await runStopHook(counted, deps);
    await runStopHook(counted, deps);
    expect(reads).toBe(0);
    const events = await deps.storage.runs.readEvents("r-1");
    expect(events.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        decision: "continue",
        reason: "node-not-done",
        blockStreak: 1,
        touchedRun: null,
      }),
      expect.objectContaining({ decision: "allow", reason: "max-blocks-reached", blockStreak: 1 }),
      { agent: "claude", sessionId: "s1" },
    ]);
    expect((await readState(RUN, deps.storage))?.stopHook).toEqual({ blockStreak: 1, seq: 2 });
  });

  test.each(["claude", "codex", "pi"] as const)(
    "every turn of a %s chat ends, and none marks the agent stuck",
    async (agent) => {
      const { deps } = await setUp(planOpen, agent, {}, "chat");

      const kinds = [];
      for (const _ of [1, 2, 3])
        kinds.push((await runStopHook(input(undefined, agent), deps)).kind);

      expect(kinds).toEqual(["allow", "allow", "allow"]);
      const types = (await deps.storage.runs.readEvents("r-1")).map(({ type }) => type);
      expect(types).toEqual(Array(3).fill("hooks.stop.called"));
    },
  );

  test("a stop that gives up records agent.stuck for the session, which is not progress, so the next stop also lets the turn end", async () => {
    const { deps } = await setUp(planOpen);

    const kinds = [];
    for (const _ of [1, 2, 3]) kinds.push((await runStopHook(input(undefined), deps)).kind);

    expect(kinds).toEqual(["continue", "allow", "allow"]);
    const stuck = (await deps.storage.runs.readEvents("r-1")).filter(
      (e) => e.type === "agent.stuck",
    );
    expect(stuck.map((event) => [event.source, event.payload])).toEqual([
      ["hooks", { agent: "claude", sessionId: "s1" }],
      ["hooks", { agent: "claude", sessionId: "s1" }],
    ]);
  });

  test.each([
    {
      name: "SC137, SC138: plan open",
      nodes: planOpen,
      overrides: {},
      open: "plan",
    },
    {
      name: "SC19: inline write open",
      nodes: { write: { ...nodeRun("write", "running"), mode: "inline" as const } },
      overrides: {},
      open: "write",
    },
    {
      name: "inline create open with interaction off, never node-not-done or unanswered-stop",
      nodes: { create: { ...nodeRun("create", "running"), mode: "inline" as const } },
      overrides: { policies: UNATTENDED },
      open: "create",
    },
  ])(
    "$name: two stops while a background task runs both allow, as background-task at streak 0, with no message and no agent.stuck",
    async ({ nodes, overrides, open }) => {
      const { deps } = await setUp(nodes, "claude", overrides);
      const waiting = input(undefined, "claude", true);

      const replies = [await runStopHook(waiting, deps), await runStopHook(waiting, deps)];

      expect(replies).toEqual([{ kind: "allow" }, { kind: "allow" }]);
      const events = await deps.storage.runs.readEvents("r-1");
      expect(events.map((event) => [event.type, event.payload])).toEqual([
        [
          "hooks.stop.called",
          expect.objectContaining({ reason: "background-task", blockStreak: 0 }),
        ],
        [
          "hooks.stop.called",
          expect.objectContaining({ reason: "background-task", blockStreak: 0 }),
        ],
      ]);
      const state = await readState(RUN, deps.storage);
      expect(state?.status).toBe("running");
      expect(state?.nodeRuns[open]?.status).toBe("running");
    },
  );

  test("a tool call between two stops is not progress, and any other event is", async () => {
    const { deps, runDir } = await setUp(planOpen);
    const cwd = join(runDir, "..", "..");
    const ls = {
      agent: "claude" as const,
      sessionId: "s1",
      toolName: "Bash",
      subagent: false,
      cwd,
    };

    expect(await runStopHook(input(undefined), deps)).toMatchObject({ kind: "continue" });
    await runPreToolUse({ ...ls, call: { kind: "shell", command: "ls" } }, recordGuard, deps);
    expect(await runStopHook(input(undefined), deps)).toEqual({ kind: "allow" });

    const run = { id: "r-1", cwd, name: "feat-x" };
    await emitRunEvent(
      run,
      { type: "custom.test.progress", source: "test", payload: {} },
      deps.storage,
    );
    expect(await runStopHook(input(undefined), deps)).toMatchObject({ kind: "continue" });
  });

  test.each<Readonly<{ name: string; type: string; payload: sdk.JsonValue }>>([
    {
      name: "a progress line",
      type: "workflow.node.progressed",
      payload: { text: "Still planning" },
    },
    {
      name: "a registered file",
      type: "artifact.registered",
      payload: { artifacts: [{ type: "plan", path: "artifacts/plan.md" }] },
    },
  ])(
    "$name between two stops is no work, so an agent that only reports cannot be sent back forever",
    async ({ type, payload }) => {
      const { deps, cwd } = await setUp(planOpen);

      expect(await runStopHook(input(undefined), deps)).toMatchObject({ kind: "continue" });
      const reported = await appendRunEvent(
        deps.storage,
        { id: "r-1", cwd, name: "feat-x" },
        { type, source: "orchestrate", nodeId: "plan", nodeRunId: "plan", payload },
      );

      expect(reported.ok).toBe(true);
      expect(await runStopHook(input(undefined), deps)).toEqual({ kind: "allow" });
    },
  );

  test.each([
    {
      name: "the record of a subscriber's call is no work",
      type: "subscriber.called",
      payload: {
        subscriber: "watch",
        eventId: "e-1",
        eventSeq: 1,
        eventType: "workflow.node.progressed",
        blocking: false,
        durationMs: 5,
        status: "ok",
      },
      kind: "allow",
    },
    {
      name: "an event a subscriber stores itself is work",
      type: "custom.state.updated",
      payload: { ci: "green" },
      kind: "continue",
    },
  ])("between two stops, $name", async ({ type, payload, kind }) => {
    const { deps, cwd } = await setUp(planOpen);

    expect(await runStopHook(input(undefined), deps)).toMatchObject({ kind: "continue" });
    const stored = await appendRunEvent(
      deps.storage,
      { id: "r-1", cwd, name: "feat-x" },
      { type, source: "subscriber", payload },
    );

    expect(stored.ok).toBe(true);
    expect(await runStopHook(input(undefined), deps)).toMatchObject({ kind });
  });

  test("with interaction off, any tool call since the last stop is progress, file edits included, so only a stop with no work since fails the node", async () => {
    const { deps } = await setUp(planOpen, "claude", { policies: UNATTENDED });
    const ran: TranscriptEntry[] = [
      { kind: "prompt", text: "go" },
      { kind: "command", command: "ls" },
    ];
    const edited: TranscriptEntry[] = [
      ...ran,
      { kind: "tool", name: "Write" },
      { kind: "tool", name: "Edit" },
    ];

    await runStopHook(input(ran), deps);
    await runStopHook(input(edited), deps);
    await runStopHook(input(edited), deps);

    const events = await deps.storage.runs.readEvents("r-1");
    const reasons = events.flatMap((event) => {
      const stop = sdk.StopCalledEvent.safeParse(event);
      return stop.success ? [stop.data.payload.reason] : [];
    });
    expect(reasons).toEqual(["node-not-done", "node-not-done", "unanswered-stop"]);
  });

  test("with interaction off, in a run a trigger started, where allow-question refuses, the stop message leaves out allow-question", async () => {
    const { deps } = await setUp(planOpen, "claude", { policies: UNATTENDED }, "trigger");
    const ran: TranscriptEntry[] = [
      { kind: "prompt", text: "go" },
      { kind: "command", command: "ls" },
    ];

    const reply = await runStopHook(input(ran), deps);

    const message = reply.kind === "continue" ? reply.message : "";
    expect(message).toContain("`yok orchestrate done plan --run feat-x --error -`");
    expect(message).not.toContain("allow-question");
  });

  const denied = (handler: string, tool: string) => ({
    type: "hooks.pre-tool-use.called",
    source: "hooks",
    payload: { agent: "claude", sessionId: "s1", tool, handler, decision: "deny", message: "no" },
  });

  const ran: TranscriptEntry[] = [
    { kind: "prompt", text: "go" },
    { kind: "command", command: "ls" },
  ];
  const opened: TranscriptEntry[] = [
    { kind: "prompt", text: "go" },
    { kind: "command", command: "yok orchestrate allow-question --run feat-x --reason db" },
  ];

  test.each([
    {
      name: "opening the question gate",
      first: opened,
      between: async (deps: Awaited<ReturnType<typeof setUp>>["deps"], cwd: string) => {
        const gate = await allowQuestion(deps.storage, { id: "r-1", cwd, name: "feat-x" }, "db");
        expect(gate.ok).toBe(true);
      },
      second: [...opened, ...opened.slice(1)],
    },
    {
      name: "a question tried",
      first: ran,
      between: async () => {},
      second: [...ran, { kind: "question" as const }],
    },
    {
      name: "a tool call yok's guard denied",
      first: ran,
      between: async (deps: Awaited<ReturnType<typeof setUp>>["deps"], cwd: string) =>
        appendRunEvent(
          deps.storage,
          { id: "r-1", cwd, name: "feat-x" },
          denied("record-guard", "Write"),
        ),
      second: [...ran, { kind: "tool" as const, name: "Write" }],
    },
    {
      name: "a progress line, reported alone,",
      first: ran,
      between: async () => {},
      second: [
        ...ran,
        {
          kind: "command" as const,
          command: 'yok orchestrate progress plan "Phase 1 done; tests & lint next" --run feat-x',
        },
        {
          kind: "command" as const,
          command: "yok orchestrate progress plan 'Still going' --run feat-x 2>&1 || true",
        },
        {
          kind: "command" as const,
          command:
            'yok orchestrate progress plan "Plan written" --file artifacts/plan.md --link "PR #7=https://github.com/a/b/pull/7" --run feat-x',
        },
      ],
    },
  ])(
    "with interaction off, $name between stops is not work, so the stop after it still fails the node",
    async ({ first, between, second }) => {
      const { deps, cwd } = await setUp(planOpen, "claude", { policies: UNATTENDED });

      await runStopHook(input(first), deps);
      await between(deps, cwd);
      await runStopHook(input(second), deps);

      const events = await deps.storage.runs.readEvents("r-1");
      const reasons = events.flatMap((event) => {
        const stop = sdk.StopCalledEvent.safeParse(event);
        return stop.success ? [stop.data.payload.reason] : [];
      });
      expect(reasons).toEqual(["node-not-done", "unanswered-stop"]);
    },
  );

  test.each([
    'git commit -m "feat: x" && yok orchestrate progress plan "Phase 1 done" --run feat-x',
    'yok orchestrate progress plan "Phase 1 done" --run feat-x; bun test',
    'yok orchestrate progress plan "$(bun test | tail -1)" --run feat-x',
  ])(
    "with interaction off, work in the same command as a progress line is still work: %s",
    async (command) => {
      const { deps } = await setUp(planOpen, "claude", { policies: UNATTENDED });

      await runStopHook(input(ran), deps);
      await runStopHook(input([...ran, { kind: "command", command }]), deps);

      const events = await deps.storage.runs.readEvents("r-1");
      const reasons = events.flatMap((event) => {
        const stop = sdk.StopCalledEvent.safeParse(event);
        return stop.success ? [stop.data.payload.reason] : [];
      });
      expect(reasons).toEqual(["node-not-done", "node-not-done"]);
    },
  );

  test("with interaction off, a refused question is not taken off the tool calls, so a command run beside it is still work", async () => {
    const { deps, cwd } = await setUp(planOpen, "claude", { policies: UNATTENDED });
    const ran: TranscriptEntry[] = [
      { kind: "prompt", text: "go" },
      { kind: "command", command: "ls" },
    ];

    await runStopHook(input(ran), deps);
    await appendRunEvent(
      deps.storage,
      { id: "r-1", cwd, name: "feat-x" },
      denied("question-guard", "AskUserQuestion"),
    );
    const asked: TranscriptEntry[] = [
      ...ran,
      { kind: "question" },
      { kind: "command", command: "pwd" },
    ];
    await runStopHook(input(asked), deps);

    const events = await deps.storage.runs.readEvents("r-1");
    const reasons = events.flatMap((event) => {
      const stop = sdk.StopCalledEvent.safeParse(event);
      return stop.success ? [stop.data.payload.reason] : [];
    });
    expect(reasons).toEqual(["node-not-done", "node-not-done"]);
  });

  test("a block that cannot be logged lets the turn end, so an unsaved count can't trap the session", async () => {
    const { deps } = await setUp(planOpen);
    const storage: IStorage = {
      ...deps.storage,
      runs: {
        ...deps.storage.runs,
        appendEvent: async () => {
          throw new Error("yok.db is read-only");
        },
      },
    };

    expect(await runStopHook(input(undefined), { ...deps, storage })).toEqual({ kind: "allow" });
    expect(await deps.storage.runs.readEvents("r-1")).toEqual([]);
  });

  test("a session the run does not own is never blocked and nothing is logged", async () => {
    const { deps } = await setUp(planOpen);
    const other = { ...input(undefined), sessionId: "other" };
    expect(await runStopHook(other, deps)).toEqual({ kind: "allow" });
    useRunEnv({ YOK_RUN_ID: undefined });
    expect(await runStopHook(input(undefined), deps)).toEqual({ kind: "allow" });
    expect(await deps.storage.runs.readEvents("r-1")).toEqual([]);
  });
});

describe("an open context node", () => {
  const contextOpen = { fresh: nodeRun("nr-1", "running", "context") };

  // The helper is a detached orchestrate process, so the spawn is the boundary these tests stop at.
  let spawn: ReturnType<typeof spyOn<typeof sdk, "spawnDetached">>;
  beforeAll(() => {
    spawn = spyOn(sdk, "spawnDetached");
  });
  beforeEach(() => spawn.mockImplementation(() => 0));
  afterEach(() => spawn.mockReset());
  afterAll(() => spawn.mockRestore());

  test("SC22: lets the turn end, records context-node and starts the helper for that node as the program's orchestrate context", async () => {
    const { deps, cwd } = await setUp(contextOpen);

    expect(await runStopHook(input(orchestrateAfterPrompt), deps)).toEqual({ kind: "allow" });

    const [program, ...self] = orchestrateArgv();
    expect(spawn.mock.calls).toEqual([
      [
        program,
        [...self, "context", "nr-1", "--run-id", "r-1", "--session-id", "s1"],
        { cwd, output: "ignore" },
      ],
    ]);
    expect((await deps.storage.runs.readEvents("r-1")).map((e) => e.payload)).toEqual([
      expect.objectContaining({ decision: "allow", reason: "context-node", nodeRunId: "nr-1" }),
    ]);
  });

  test("SC15: a codex session's context node completes as not applied, the helper never starts, and the turn is sent to next", async () => {
    const { deps, runDir } = await setUp(contextOpen, "codex");
    await writeFile(
      join(runDir, "workflow.yaml"),
      "name: w\nnodes:\n  - id: fresh\n    type: context\n    action: new\n",
    );

    const reply = await runStopHook(input(orchestrateAfterPrompt, "codex"), deps);

    expect(reply).toMatchObject({ kind: "continue", message: expect.stringContaining("next") });
    expect(spawn).not.toHaveBeenCalled();
    const state = await readState(RUN, deps.storage);
    expect(state?.nodeRuns.fresh).toMatchObject({
      status: "completed",
      output: {
        applied: false,
        reason: "context steps are not supported on codex",
      },
    });
  });

  test("an open agent node still blocks and starts no helper", async () => {
    const { deps } = await setUp(planOpen);
    expect(await runStopHook(input(orchestrateAfterPrompt), deps)).toMatchObject({
      kind: "continue",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  test("a stop whose event log holds an answered switch request and an unanswered one at seq 3 lets the turn end and starts the model helper for seq 3", async () => {
    const { deps, cwd } = await setUp({});
    const run = { id: "r-1", cwd, name: "feat-x" };
    const request = { node: "think", model: "opus-x" };
    const answer = { ...request, requestSeq: 1, applied: false, reason: "respawn failed" };
    await appendRunEvent(deps.storage, run, {
      type: "workflow.model.requested",
      source: "t",
      payload: request,
    });
    await appendRunEvent(deps.storage, run, {
      type: "workflow.model.applied",
      source: "t",
      payload: answer,
    });
    await appendRunEvent(deps.storage, run, {
      type: "workflow.model.requested",
      source: "t",
      payload: request,
    });

    expect(await runStopHook(input(orchestrateAfterPrompt), deps)).toEqual({ kind: "allow" });

    const [program, ...self] = orchestrateArgv();
    expect(spawn.mock.calls).toEqual([
      [
        program,
        [...self, "model", "3", "--run-id", "r-1", "--session-id", "s1"],
        { cwd, output: "ignore" },
      ],
    ]);
  });

  test("a helper that cannot start still lets the stop through", async () => {
    const { deps } = await setUp(contextOpen);
    spawn.mockImplementation(() => {
      throw new Error("spawn failed");
    });

    expect(await runStopHook(input(orchestrateAfterPrompt), deps)).toEqual({ kind: "allow" });
  });
});

describe("the stop that ends a session's last turn", () => {
  const sockets: string[] = [];
  afterAll(() => {
    for (const socket of sockets) killTmuxServer(socket);
  });

  // A run with STATE whose registered terminal is a real tmux session on a server of its own.
  const runWithTerminal = async (
    { nodeRuns = {}, ...overrides }: Partial<State>,
    agent: "claude" | "codex" | "pi" = "claude",
  ) => {
    const socket = `yok-stop-${crypto.randomUUID()}`;
    sockets.push(socket);
    const tmux = (...args: string[]) =>
      spawnSync("tmux", ["-L", socket, "-f", "/dev/null", ...args]);
    tmux("new-session", "-d", "-s", "agent", "sleep", "60");
    const set = await setUp(nodeRuns, agent, overrides);
    await set.deps.storage.runs.setTerminal("r-1", "agent");
    useRunEnv({ YOK_TMUX_SOCKET: socket });
    const { deps } = set;
    const alive = () => tmux("has-session", "-t", "=agent").status === 0;
    return { ...set, deps, run: { id: "r-1", cwd: set.cwd, name: "feat-x" }, alive };
  };

  test.each([
    ["claude", "completed", "workflow.completed"],
    ["codex", "completed", "workflow.completed"],
    ["claude", "failed", "workflow.failed"],
  ] as const)(
    "SC830: a %s session's stop after the run %s kills the run's terminal, after recording the stop",
    async (agent, status, finish) => {
      const { deps, run, alive } = await runWithTerminal({ status }, agent);
      await appendRunEvent(deps.storage, run, { type: finish, source: "t", payload: {} });
      expect(alive()).toBe(true);

      await runStopHook(input(undefined, agent), deps);

      expect(alive()).toBe(false);
      const events = await deps.storage.runs.readEvents("r-1");
      expect(events.map((event) => event.type)).toEqual([finish, "hooks.stop.called"]);
    },
  );

  test("SC831: a session resumed after the finish keeps its terminal through its stops", async () => {
    const { deps, run, alive } = await runWithTerminal({ status: "completed" });
    await appendRunEvent(deps.storage, run, {
      type: "workflow.completed",
      source: "t",
      payload: {},
    });
    await appendRunEvent(deps.storage, run, {
      type: "hooks.session-start.called",
      source: "hooks",
      payload: { agent: "claude", sessionId: "s1", source: "resume" },
    });

    await runStopHook(input(undefined), deps);
    await runStopHook(input(undefined), deps);

    expect(alive()).toBe(true);
  });

  test("SC832: a stop on a live run keeps the terminal", async () => {
    const { deps, alive } = await runWithTerminal({ status: "running" });

    await runStopHook(input(orchestrateAfterPrompt), deps);

    expect(alive()).toBe(true);
  });

  test.each(["claude", "codex", "pi"] as const)(
    "SC9005: a %s session's stop while the run waits on its pull request kills the terminal, though a background task still runs, and offers no learning session after a push",
    async (agent) => {
      const { deps, alive } = await runWithTerminal(
        {
          status: "blocked",
          blockers: [
            {
              reason: "trigger",
              node: "pr-update",
              since: "2026-09-26T10:05:00Z",
              details: { trigger: "pull-request", nodeRunId: "wait-1" },
            },
          ],
          nodeRuns: {
            pr: nodeRun("pr", "completed"),
            "pr-update": nodeRun("wait-1", "running", "wait"),
          },
        },
        agent,
      );
      const pushed: TranscriptEntry[] = [
        { kind: "prompt", text: "run the ticket" },
        { kind: "command", command: "git push -u origin feat-x" },
      ];

      expect(await offerLearn.run(input(pushed, agent, true), deps)).toEqual({ kind: "allow" });
      expect(alive()).toBe(true);
      expect(await runStopHook(input(pushed, agent, true), deps)).toEqual({ kind: "allow" });

      expect(alive()).toBe(false);
      expect(await deps.storage.runs.readEvents("r-1")).toMatchObject([
        { type: "hooks.stop.called", payload: { reason: "trigger-wait", decision: "allow" } },
      ]);
    },
  );
});

describe("offerLearn", () => {
  // A run whose PR stage has finished while retro still runs: the user now reviews the code and
  // asks for changes.
  const setUpPrDone = () =>
    setUp({ pr: nodeRun("pr", "completed"), retro: nodeRun("retro", "running") });

  const firstPr: TranscriptEntry[] = [
    { kind: "prompt", text: "run the ticket" },
    { kind: "command", command: "git push -u origin feat-x" },
    { kind: "command", command: "yok orchestrate done n9 --run feat-x" },
  ];
  const reviewPush: TranscriptEntry[] = [
    ...firstPr,
    { kind: "prompt", text: "why is there no error handling here? fix it and push" },
    { kind: "command", command: "git -C /repo push origin feat-x" },
  ];
  const offer = (entries: readonly TranscriptEntry[], deps: Parameters<typeof offerLearn.run>[1]) =>
    offerLearn.run(input(entries), deps);
  const eventTypes = async (storage: IStorage) =>
    (await storage.runs.readEvents("r-1")).map((event) => event.type);

  // setUpPrDone's run, saved with these policies.
  const setUpPrDoneWith = (values: Policies) =>
    setUp({ pr: nodeRun("pr", "completed"), retro: nodeRun("retro", "running") }, "claude", {
      policies: { values, sources: { interaction: "cli", learning: "cli" } },
    });

  test("SC4: with learning off, a push after the PR gets no offer", async () => {
    const { deps } = await setUpPrDoneWith({
      interaction: true,
      learning: false,
      questionTimeout: 0,
    });
    expect(await offer(reviewPush, deps)).toEqual({ kind: "allow" });
    expect(await eventTypes(deps.storage)).toEqual([]);
  });

  test("SC5, SC12 (regression): with learning and interaction on, the same push still gets the offer, and its message names /yok:learn without plain-text instruction", async () => {
    const { deps } = await setUpPrDoneWith({
      interaction: true,
      learning: true,
      questionTimeout: 0,
    });
    const reply = await offer(reviewPush, deps);
    expect(reply).toMatchObject({ kind: "continue" });
    expect(await eventTypes(deps.storage)).toEqual(["learning.offered"]);
    const message = reply.kind === "continue" ? reply.message : "";
    expect(message).toContain("/yok:learn");
    expect(message).not.toContain("plain text");
  });

  test("SC2: a review push gets the offer when pr completed inside task.yaml's publish group", async () => {
    const publish = {
      ...nodeRun("publish", "completed"),
      nodes: { pr: nodeRun("pr", "completed") },
    };
    const { deps } = await setUp({ publish, retro: nodeRun("retro", "running") }, "claude", {
      policies: {
        values: { interaction: true, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli", learning: "cli" },
      },
    });
    expect(await offer(reviewPush, deps)).toMatchObject({ kind: "continue" });
    expect(await eventTypes(deps.storage)).toEqual(["learning.offered"]);
  });

  const messageOf = (reply: Awaited<ReturnType<typeof offer>>) =>
    reply.kind === "continue" ? reply.message : "";

  test("SC11: with interaction off, the offer tells the agent to ask learn's questions in plain text", async () => {
    const { deps } = await setUpPrDoneWith({
      interaction: false,
      learning: true,
      questionTimeout: 0,
    });
    expect(messageOf(await offer(reviewPush, deps))).toContain(
      "Ask the learn skill's questions in plain text",
    );
  });

  test("a pi session is told to run learn the way pi invokes a skill, /skill:learn", async () => {
    const { deps } = await setUp({ pr: nodeRun("pr", "completed") }, "pi");
    const message = messageOf(await offerLearn.run(input(firstPr, "pi"), deps));
    expect(message).toContain("/skill:learn");
    expect(message).not.toContain("/yok:learn");
  });

  test("before the PR stage completes it never offers, even after a push", async () => {
    const { deps } = await setUp({ pr: nodeRun("pr", "running") });
    expect(await offer(reviewPush, deps)).toEqual({ kind: "allow" });
    expect(await eventTypes(deps.storage)).toEqual([]);
  });

  test("once the PR stage completed, its own push has the agent ask before running learn", async () => {
    const { deps } = await setUpPrDone();
    const reply = await offer(firstPr, deps);
    expect(reply).toMatchObject({ kind: "continue" });
    expect(reply.kind === "continue" ? reply.message : "").toContain("/yok:learn");
    expect(await eventTypes(deps.storage)).toEqual(["learning.offered"]);
  });

  test("it asks once per push: the stop after the user answers lets the turn end", async () => {
    const { deps } = await setUpPrDone();
    await offer(firstPr, deps);
    expect(await offer(reviewPush, deps)).toMatchObject({ kind: "continue" });
    expect(await eventTypes(deps.storage)).toEqual(["learning.offered", "learning.offered"]);
    expect(await offer(reviewPush, deps)).toEqual({ kind: "allow" });
  });

  test("a turn without a push since the user's last message lets the turn end", async () => {
    const { deps } = await setUpPrDone();
    await offer(firstPr, deps);
    const chatAfterPush: TranscriptEntry[] = [
      ...reviewPush,
      { kind: "prompt", text: "what does this function do?" },
      { kind: "command", command: "cat src/jobs.ts" },
    ];
    const notAPush: TranscriptEntry[] = [
      ...firstPr,
      { kind: "prompt", text: "check the branch" },
      { kind: "command", command: "git status && echo push later" },
      { kind: "command", command: 'git commit -m "fix it and push"' },
    ];
    expect(await offer(chatAfterPush, deps)).toEqual({ kind: "allow" });
    expect(await offer(notAPush, deps)).toEqual({ kind: "allow" });
  });

  test("the push of a learning session's own file, with nothing typed since its mark, lets the turn end", async () => {
    const { deps } = await setUpPrDone();
    await offer(firstPr, deps);
    await offer(reviewPush, deps);
    const learnPush: TranscriptEntry[] = [
      ...reviewPush,
      { kind: "prompt", text: "yes" },
      {
        kind: "command",
        command: "yok orchestrate emit learning.reviewed --source learn --payload '{}'",
      },
      { kind: "command", command: "git push" },
    ];
    expect(await offer(learnPush, deps)).toEqual({ kind: "allow" });
  });

  test("SC809: the turn that finished the run gets no learn offer; a session resumed after the finish still gets one", async () => {
    const { deps, cwd } = await setUp({ pr: nodeRun("pr", "completed") });
    const run = { id: "r-1", cwd, name: "feat-x" };
    const completed = await appendRunEvent(deps.storage, run, {
      type: "workflow.completed",
      source: "t",
      payload: {},
    });
    if (!completed.ok) throw new Error(completed.error);

    expect(await offer(firstPr, deps)).toEqual({ kind: "allow" });
    expect(await eventTypes(deps.storage)).toEqual(["workflow.completed"]);

    await appendRunEvent(deps.storage, run, {
      type: "hooks.session-start.called",
      source: "hooks",
      payload: { agent: "claude", sessionId: "s1", source: "resume" },
    });
    const reply = await offer(reviewPush, deps);
    expect(reply).toMatchObject({ kind: "continue" });
    expect(reply.kind === "continue" ? reply.message : "").toContain("/yok:learn");
  });

  test("a session that is not a yok run's lets the turn end", async () => {
    const { deps } = await setUpPrDone();
    const stranger = { ...input(reviewPush), sessionId: "someone-else" };
    useRunEnv({ YOK_RUN_ID: undefined });
    expect(await offerLearn.run(stranger, deps)).toEqual({ kind: "allow" });
  });

  describe("with interaction off, the offer's question window", () => {
    const question = (cwd: string, deps: Parameters<typeof offerLearn.run>[1]) =>
      runPreToolUse(
        {
          agent: "claude",
          sessionId: "s1",
          toolName: "AskUserQuestion",
          subagent: false,
          cwd,
          call: { kind: "question", questions: [{ question: "Which database?", options: [] }] },
        },
        questionGuard,
        deps,
      );
    const setUpUnattended = () =>
      setUpPrDoneWith({ interaction: false, learning: true, questionTimeout: 0 });
    const applied = async (storage: IStorage) =>
      (await storage.runs.readEvents("r-1"))
        .filter((event) => event.type === "policy.applied")
        .map((event) => event.payload);

    test("an offer, then a stop with no question, closes it: the main session's next question is refused", async () => {
      const { deps, cwd } = await setUpUnattended();
      await offer(reviewPush, deps);
      expect(await offer(reviewPush, deps)).toEqual({ kind: "allow" });

      expect((await question(cwd, deps)).kind).toBe("deny");
      expect(await applied(deps.storage)).toMatchObject([
        { policy: "interaction", effect: "learn-offer-closed" },
        { policy: "interaction", effect: "question-refused" },
      ]);
    });

    test("the stop that writes the offer leaves it open: the offer's question in that turn passes", async () => {
      const { deps, cwd } = await setUpUnattended();
      expect(await offer(reviewPush, deps)).toMatchObject({ kind: "continue" });

      expect(await question(cwd, deps)).toEqual({ kind: "allow" });
      expect(await applied(deps.storage)).toEqual([
        { policy: "interaction", effect: "learn-offer-asked" },
      ]);
    });

    test("closing an offer makes no new offer for the same prompt count", async () => {
      const { deps } = await setUpUnattended();
      await offer(reviewPush, deps);
      await offer(reviewPush, deps);
      await offer(reviewPush, deps);

      expect(await eventTypes(deps.storage)).toEqual(["learning.offered", "policy.applied"]);
    });

    test("an offer that was asked is not also closed at the next stop", async () => {
      const { deps, cwd } = await setUpUnattended();
      await offer(reviewPush, deps);
      await question(cwd, deps);
      await offer(reviewPush, deps);

      expect(await applied(deps.storage)).toEqual([
        { policy: "interaction", effect: "learn-offer-asked" },
      ]);
    });

    test("a later push with new prompts closes the open offer and makes a new one", async () => {
      const { deps } = await setUpUnattended();
      await offer(firstPr, deps);
      expect(await offer(reviewPush, deps)).toMatchObject({ kind: "continue" });

      expect(await eventTypes(deps.storage)).toEqual([
        "learning.offered",
        "policy.applied",
        "learning.offered",
      ]);
    });
  });
});
