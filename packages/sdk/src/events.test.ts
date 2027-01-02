import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Blocker,
  type Event,
  type JsonValue,
  type NodeRun,
  type State,
  StateSchema,
} from "./contracts.ts";
import {
  AgentResumedEvent,
  buildEvent,
  builtInHandlers,
  findNewestArtifacts,
  findRunningLeaf,
  foldModelSwitch,
  runDirOf,
  WorkspaceCreatedEvent,
  wasAutoAnswered,
} from "./events.ts";
import type { IStorage } from "./repositories.ts";
import { appendRunEvent, emitRunEvent, projectEvents } from "./state.ts";
import { memoryStorage } from "./storage.ts";

// A stored run r-1 in a fresh repo folder; with a state when one is given, as init stores it.
const storedRun = async (state?: State) => {
  const cwd = await mkdtemp(join(tmpdir(), "repo-"));
  const run = { id: "r-1", cwd, name: "fix-login" };
  const storage: IStorage = memoryStorage();
  const addedAt = new Date().toISOString();
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  await storage.runs.addRun({
    id: run.id,
    project: "repo",
    workflow: "feature",
    workflowPath: join(cwd, "workflow.yaml"),
    inputs: {},
    sessions: [],
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: addedAt,
  });
  if (state !== undefined) {
    const claimed = await storage.runs.initRun(run.id, run.name, state);
    if (!claimed.ok) throw new Error(claimed.error);
  }
  return { run, cwd, storage };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("appendRunEvent", () => {
  test("SC1: an event emitted with no id is stored as seq 1 with a UUID, the current time and the given runId", async () => {
    const { run, storage } = await storedRun();
    const before = Date.now();
    const result = await appendRunEvent(storage, run, {
      type: "custom.skill.note",
      source: "test",
      payload: { a: 1 },
    });
    if (!result.ok) throw new Error(result.error);
    const { event } = result.value;
    expect(event).toMatchObject({ seq: 1, runId: "r-1", payload: { a: 1 } });
    expect(event.id).toMatch(UUID);
    expect(Date.parse(event.ts)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(event.ts)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(await storage.runs.readEvents(run.id)).toEqual([event]);
  });

  test.each([
    ["completed", { output: "hi\n" }],
    ["failed", { error: { kind: "exit", message: "exit 1" } }],
  ])("workflow.node.%s carries a script's process record", async (outcome, fields) => {
    const { run, storage } = await storedRun();
    const result = await appendRunEvent(storage, run, {
      type: `workflow.node.${outcome}`,
      source: "test",
      nodeId: "a",
      nodeRunId: "a",
      payload: {
        nodeType: "exec",
        attempts: 1,
        process: { stdout: "hi\n", stderr: "", exitCode: 0 },
        ...fields,
      },
    });
    expect(result.ok).toBe(true);
  });
});

describe("emitRunEvent", () => {
  test("SC31: stores the event on the run with the run's id", async () => {
    const { run, cwd, storage } = await storedRun();

    const result = await emitRunEvent(
      run,
      { type: "custom.skill.note", source: "test", payload: { a: 1 } },
      storage,
    );

    if (!result.ok) throw new Error(result.error);
    expect(result.value).toMatchObject({ seq: 1, runId: "r-1" });
    expect(runDirOf(cwd, "fix-login")).toBe(join(cwd, ".yok", "fix-login"));
    expect(await storage.runs.readEvents(run.id)).toEqual([result.value]);
  });

  test("brings the run's stored state up to date, so a workspace event moves state.workspace", async () => {
    const { run, storage } = await storedRun(seed);
    const created = {
      type: "workspace.created",
      source: "test",
      payload: createdPayload("multi", {
        api: repository(`${WS_DIR}/api`, { repo: "o/api" }),
      }),
    };
    const result = await emitRunEvent(run, created, storage);

    if (!result.ok) throw new Error(result.error);
    const state = await storage.runs.readState(run.id);
    if (state === null) throw new Error("no state");
    expect(state.lastEventSeq).toBe(1);
    expect(state.workspace.type).toBe("multi");
    expect(state.workspace.path).toBe(WS_DIR);
    expect(Object.keys(state.workspace.repositories)).toEqual(["api"]);
    expect(state.workspace.repositories.api?.repo).toBe("o/api");
  });
});

const seed: State = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "add-login",
  runDir: "/work/.yok/add-login",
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
    path: "/work",
    repositories: {
      app: { path: "/work", git: { branch: "b", baseBranch: "main", startSha: "a" } },
    },
  },
  tiers: null,
  nodeRuns: {},
  activeSessions: [],
  eventHandlers: {},
  subscribers: {},
};

const nodeEvent = (
  seq: number,
  outcome: string,
  ids: { nodeId: string; nodeRunId: string },
  payload: JsonValue,
): Event => ({
  schemaVersion: 1,
  seq,
  id: `evt-${seq}`,
  ts: `2026-09-26T10:00:0${seq}Z`,
  type: `workflow.node.${outcome}`,
  source: "test",
  runId: "r-1",
  ...ids,
  payload,
});

const project = (events: readonly Event[]): State =>
  projectEvents({ state: seed, events, handlers: builtInHandlers });

const build = { nodeId: "build", nodeRunId: "build" };
const skip = { reason: "when-false", proof: { expression: "inputs.quick", value: false } };

describe("builtInHandlers", () => {
  test("workflow.session.replaced swaps the old session for the new one in activeSessions", () => {
    const replaced = (seq: number, previousSessionId: string, sessionId: string): Event => ({
      schemaVersion: 1,
      seq,
      id: `evt-${seq}`,
      ts: "2026-09-27T09:00:00Z",
      type: "workflow.session.replaced",
      source: "orchestrate",
      runId: "r-1",
      payload: { agent: "claude", previousSessionId, sessionId },
    });
    const state = projectEvents({
      state: { ...seed, activeSessions: [{ agent: "claude", sessionId: "A" }] },
      events: [replaced(1, "A", "B"), replaced(2, "gone", "C")],
      handlers: builtInHandlers,
    });

    expect(state.activeSessions).toEqual([
      { agent: "claude", sessionId: "B" },
      { agent: "claude", sessionId: "C" },
    ]);
  });

  test("workflow.started sets the run's startedAt to the event's time", () => {
    const state = project([
      {
        schemaVersion: 1,
        seq: 1,
        id: "workflow-started",
        ts: "2026-09-27T09:00:00Z",
        type: "workflow.started",
        source: "test",
        runId: "r-1",
        payload: { workflow: "feature", inputs: {} },
      },
    ]);
    expect(state.startedAt).toBe("2026-09-27T09:00:00Z");
  });

  test("a started node keeps whether it posts to the thread, and a completed one keeps its summary", () => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "agent", notify: false }),
      nodeEvent(2, "completed", build, {
        nodeType: "agent",
        attempts: 1,
        output: "ok",
        summary: "Built the app.",
      }),
    ]);
    expect(state.nodeRuns.build).toMatchObject({ notify: false, summary: "Built the app." });
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("SC7: a failed node records status, end time and its error as output, without the stack or process", () => {
    const message = "x".repeat(500);
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "exec" }),
      nodeEvent(2, "failed", build, {
        nodeType: "exec",
        attempts: 2,
        error: { kind: "exit", message, stack: "Error: exit\n    at run" },
        process: { stdout: "", stderr: "boom", exitCode: 1 },
      }),
    ]);
    expect(state.nodeRuns.build).toEqual({
      nodeRunId: "build",
      nodeType: "exec",
      status: "failed",
      startedAt: "2026-09-26T10:00:01Z",
      completedAt: "2026-09-26T10:00:02Z",
      artifacts: [],
      output: { kind: "exit", message },
    });
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("SC8: a node that is skipped without starting still appears, started and ended at the skip, with its skip as output", () => {
    const lint = { nodeId: "lint", nodeRunId: "lint" };
    const state = project([nodeEvent(1, "skipped", lint, { nodeType: "exec", attempts: 0, skip })]);
    expect(state.nodeRuns.lint).toEqual({
      nodeRunId: "lint",
      nodeType: "exec",
      status: "skipped",
      startedAt: "2026-09-26T10:00:01Z",
      completedAt: "2026-09-26T10:00:01Z",
      artifacts: [],
      output: skip,
    });
  });

  test("SC308: an interrupted node keeps its run id and start, gains an end time, and has status interrupted", () => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "agent", input: { n: 1 } }),
      nodeEvent(2, "interrupted", build, { nodeType: "agent", attempts: 1 }),
    ]);
    expect(state.nodeRuns.build).toEqual({
      nodeRunId: "build",
      nodeType: "agent",
      status: "interrupted",
      startedAt: "2026-09-26T10:00:01Z",
      completedAt: "2026-09-26T10:00:02Z",
      artifacts: [],
      input: { n: 1 },
    });
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("a completed script node keeps only its output value in state; the process record stays in the event", () => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "exec" }),
      nodeEvent(2, "completed", build, {
        nodeType: "exec",
        attempts: 1,
        output: { pass: true },
        process: { stdout: '{"pass":true}', stderr: "", exitCode: 0 },
      }),
    ]);
    expect(state.nodeRuns.build?.output).toEqual({ pass: true });
    expect(JSON.stringify(state)).not.toContain("stdout");
  });

  test.each([
    [
      "with an error records it as output",
      { error: { kind: "cancelled", message: "stopped" } },
      { kind: "cancelled", message: "stopped" },
    ],
    ["without an error has no output", {}, undefined],
  ])("a cancelled node %s", (_label, extra, output) => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "agent" }),
      nodeEvent(2, "cancelled", build, { nodeType: "agent", attempts: 1, ...extra }),
    ]);
    expect(state.nodeRuns.build?.status).toBe("cancelled");
    expect(state.nodeRuns.build?.output).toEqual(output);
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("a loop cancelled without an error drops the output its last pass left", () => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "loop" }),
      nodeEvent(2, "iterated", build, { nodeType: "loop", iteration: 2, output: { pass: false } }),
      nodeEvent(3, "cancelled", build, { nodeType: "loop", attempts: 1 }),
    ]);
    expect(state.nodeRuns.build?.status).toBe("cancelled");
    expect(state.nodeRuns.build?.output).toBeUndefined();
  });

  test("IW8 — a node run holds the input from its started event and the output from its completed event; a pair without them projects as before", () => {
    const fresh = { nodeId: "fresh", nodeRunId: "nr-00000001" };
    const legacy = { nodeId: "legacy", nodeRunId: "legacy" };
    const state = project([
      nodeEvent(1, "started", fresh, { nodeType: "exec", input: { n: 1 } }),
      nodeEvent(2, "completed", fresh, { nodeType: "exec", attempts: 1, output: { n: 2 } }),
      nodeEvent(3, "started", legacy, { nodeType: "exec" }),
      nodeEvent(4, "completed", legacy, { nodeType: "exec", attempts: 1 }),
    ]);
    expect(state.nodeRuns.fresh).toMatchObject({
      nodeRunId: "nr-00000001",
      input: { n: 1 },
      output: { n: 2 },
    });
    expect(state.nodeRuns.legacy).not.toHaveProperty("input");
    expect(state.nodeRuns.legacy).not.toHaveProperty("output");
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("a node inside a container lands in that container's nodes, under its own id, at any depth", () => {
    const state = project([
      nodeEvent(
        1,
        "started",
        { nodeId: "fix", nodeRunId: "nr-1" },
        { nodeType: "loop", input: {} },
      ),
      nodeEvent(
        2,
        "skipped",
        { nodeId: "lint", nodeRunId: "nr-2" },
        {
          nodeType: "exec",
          attempts: 0,
          skip,
          parents: ["fix"],
        },
      ),
      nodeEvent(
        3,
        "started",
        { nodeId: "pick", nodeRunId: "nr-3" },
        {
          nodeType: "switch",
          branch: "a",
          parents: ["fix"],
        },
      ),
      nodeEvent(
        4,
        "started",
        { nodeId: "act", nodeRunId: "nr-4" },
        {
          nodeType: "exec",
          parents: ["fix", "pick"],
        },
      ),
    ]);
    expect(state.nodeRuns.fix).toMatchObject({ status: "running", iteration: 1 });
    expect(state.nodeRuns.fix?.nodes?.lint).toMatchObject({ nodeRunId: "nr-2", status: "skipped" });
    expect(state.nodeRuns.fix?.nodes?.pick).toMatchObject({ branch: "a", status: "running" });
    expect(state.nodeRuns.fix?.nodes?.pick?.nodes?.act).toMatchObject({ status: "running" });
    expect(Object.keys(state.nodeRuns)).toEqual(["fix"]);
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("a node whose container is not in state is refused, naming the container", () => {
    expect(() =>
      project([
        nodeEvent(
          1,
          "started",
          { nodeId: "act", nodeRunId: "nr-1" },
          {
            nodeType: "exec",
            parents: ["ghost"],
          },
        ),
      ]),
    ).toThrow(/ghost/);
  });

  test("workflow.node.iterated moves a loop to its next pass: new pass number, last pass's output, children cleared", () => {
    const fix = { nodeId: "fix", nodeRunId: "nr-1" };
    const state = project([
      nodeEvent(1, "started", fix, { nodeType: "loop", input: {} }),
      nodeEvent(
        2,
        "completed",
        { nodeId: "test", nodeRunId: "nr-2" },
        {
          nodeType: "exec",
          attempts: 1,
          output: "p1",
          parents: ["fix"],
        },
      ),
      nodeEvent(3, "iterated", fix, { nodeType: "loop", iteration: 2, output: { test: "p1" } }),
    ]);
    expect(state.nodeRuns.fix).toMatchObject({
      nodeRunId: "nr-1",
      status: "running",
      iteration: 2,
      output: { test: "p1" },
      nodes: {},
    });
  });

  test("workflow.completed and workflow.failed set the run's status and completedAt", () => {
    const ended = (type: string): Event => ({
      schemaVersion: 1,
      seq: 1,
      id: "end",
      ts: "2026-09-28T09:00:00Z",
      type,
      source: "workflow",
      runId: "r-1",
      payload: {},
    });
    expect(project([ended("workflow.completed")])).toMatchObject({
      status: "completed",
      completedAt: "2026-09-28T09:00:00Z",
    });
    expect(project([ended("workflow.failed")]).status).toBe("failed");
  });

  const runEvent = (seq: number, type: string): Event => ({
    schemaVersion: 1,
    seq,
    id: `evt-${seq}`,
    ts: `2026-09-26T10:00:0${seq}Z`,
    type,
    source: "workflow",
    runId: "r-1",
    payload: {},
  });

  test("SC1: a retried leaf folds to interrupted with no output, and workflow.resumed sets the failed run running again", () => {
    const state = project([
      nodeEvent(1, "started", build, { nodeType: "agent" }),
      nodeEvent(2, "failed", build, {
        nodeType: "agent",
        attempts: 1,
        error: { kind: "needs-input", message: "Which database?" },
      }),
      runEvent(3, "workflow.failed"),
      nodeEvent(4, "retried", build, { nodeType: "agent", attempts: 1 }),
      runEvent(5, "workflow.resumed"),
    ]);
    expect(state.nodeRuns.build).toMatchObject({
      status: "interrupted",
      completedAt: "2026-09-26T10:00:04Z",
    });
    expect(state.nodeRuns.build).not.toHaveProperty("output");
    expect(state).toMatchObject({ status: "running", completedAt: null });
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("SC2: a retried loop runs again in place, keeping its pass, its finished children and the output its pass read as previous", () => {
    const fix = { nodeId: "fix", nodeRunId: "nr-1" };
    const lint = { nodeId: "lint", nodeRunId: "nr-3" };
    const failedTest = { nodeId: "test", nodeRunId: "nr-4" };
    const state = project([
      nodeEvent(1, "started", fix, { nodeType: "loop", input: {} }),
      nodeEvent(2, "iterated", fix, { nodeType: "loop", iteration: 2, output: { test: "p1" } }),
      nodeEvent(3, "completed", lint, { nodeType: "exec", attempts: 1, parents: ["fix"] }),
      nodeEvent(4, "failed", failedTest, {
        nodeType: "exec",
        attempts: 1,
        parents: ["fix"],
        error: { kind: "exit", message: "exit 1" },
      }),
      nodeEvent(5, "failed", fix, {
        nodeType: "loop",
        attempts: 1,
        error: { kind: "exit", message: "test failed" },
      }),
      nodeEvent(6, "retried", failedTest, { nodeType: "exec", attempts: 1, parents: ["fix"] }),
      nodeEvent(7, "retried", fix, { nodeType: "loop", attempts: 1, previous: { test: "p1" } }),
    ]);
    expect(state.nodeRuns.fix).toMatchObject({
      status: "running",
      completedAt: null,
      iteration: 2,
      output: { test: "p1" },
    });
    expect(state.nodeRuns.fix?.nodes?.test?.status).toBe("interrupted");
    expect(state.nodeRuns.fix?.nodes?.lint?.status).toBe("completed");
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("SC3: a retried event naming an older run of the node leaves the node's latest run alone", () => {
    const events = [
      nodeEvent(1, "started", { nodeId: "build", nodeRunId: "nr-2" }, { nodeType: "exec" }),
      nodeEvent(
        2,
        "failed",
        { nodeId: "build", nodeRunId: "nr-2" },
        {
          nodeType: "exec",
          attempts: 1,
          error: { kind: "exit", message: "exit 1" },
        },
      ),
    ];
    const before = project(events);
    const after = project([
      ...events,
      nodeEvent(
        3,
        "retried",
        { nodeId: "build", nodeRunId: "nr-1" },
        { nodeType: "exec", attempts: 1 },
      ),
    ]);
    expect(after.nodeRuns.build).toEqual(before.nodeRuns.build);
  });

  test("SC9: a node started again replaces its entry, so state keeps only its latest run", () => {
    const state = project([
      nodeEvent(1, "started", { nodeId: "x", nodeRunId: "nr-1" }, { nodeType: "exec" }),
      nodeEvent(
        2,
        "completed",
        { nodeId: "x", nodeRunId: "nr-1" },
        {
          nodeType: "exec",
          attempts: 1,
          output: "first",
        },
      ),
      nodeEvent(3, "started", { nodeId: "x", nodeRunId: "nr-2" }, { nodeType: "exec" }),
    ]);
    expect(state.nodeRuns.x).toEqual({
      nodeRunId: "nr-2",
      nodeType: "exec",
      status: "running",
      startedAt: "2026-09-26T10:00:03Z",
      completedAt: null,
      artifacts: [],
    });
  });
});

const approvalRequested = (
  seq: number,
  ids: { nodeId: string; nodeRunId: string },
  payload: JsonValue,
): Event => ({
  ...nodeEvent(seq, "started", ids, payload),
  type: "artifact.approval.requested",
  source: "orchestrate",
});

describe("artifact.approval.requested", () => {
  const design = { nodeId: "design", nodeRunId: "nr-1" };
  const plan = { nodeId: "planning", nodeRunId: "nr-2" };

  test("SC1: an approval request naming a node run that is not the node's current run is refused", () => {
    expect(() =>
      project([
        nodeEvent(1, "started", design, { nodeType: "agent" }),
        approvalRequested(
          2,
          { nodeId: "design", nodeRunId: "nr-old" },
          { path: "artifacts/design.md" },
        ),
      ]),
    ).toThrow(/nr-old/);
  });

  const granted = (
    seq: number,
    ids: { nodeId: string; nodeRunId: string },
    path: string,
  ): Event => ({
    ...approvalRequested(seq, ids, { path }),
    type: "artifact.approval.granted",
  });

  test("SC303: artifact.approval.granted for a file the node is not waiting on, or for an old node run, is refused", () => {
    const waiting = [
      nodeEvent(1, "started", design, { nodeType: "agent" }),
      approvalRequested(2, design, { path: "artifacts/design.md" }),
    ];
    expect(() => project([...waiting, granted(3, design, "artifacts/plan.md")])).toThrow(
      /artifacts\/plan\.md/,
    );
    expect(() =>
      project([
        ...waiting,
        granted(3, { nodeId: "design", nodeRunId: "nr-old" }, "artifacts/design.md"),
      ]),
    ).toThrow(/nr-old/);
  });

  const commentAdded = (seq: number, kind: string, file: string): Event => ({
    schemaVersion: 1,
    seq,
    id: `evt-${seq}`,
    ts: `2026-09-26T10:00:0${seq}Z`,
    type: "artifact.comment.added",
    source: "viewer",
    runId: "r-1",
    payload: { comments: [{ id: `c-${seq}`, file, kind, text: "ok" }] },
  });

  const waitingOnTwoFiles = [
    nodeEvent(1, "started", design, { nodeType: "agent" }),
    approvalRequested(2, design, { path: "artifacts/design.md" }),
    nodeEvent(3, "started", { nodeId: "fix", nodeRunId: "nr-3" }, { nodeType: "loop" }),
    nodeEvent(4, "started", plan, { nodeType: "agent", parents: ["fix"] }),
    approvalRequested(5, plan, { path: "artifacts/plan.md", parents: ["fix"] }),
  ];
  const designWait: Blocker = {
    reason: "approval",
    node: "design",
    since: "2026-09-26T10:00:02Z",
    details: { nodeRunId: "nr-1", file: "artifacts/design.md" },
  };
  const planWait: Blocker = {
    reason: "approval",
    node: "fix.planning",
    since: "2026-09-26T10:00:05Z",
    details: { nodeRunId: "nr-2", file: "artifacts/plan.md" },
  };

  test("SC301: two steps waiting at once give two approval entries, each naming its step, run and file", () => {
    const state = project(waitingOnTwoFiles);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toEqual([designWait, planWait]);
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test.each([
    [
      "an approve comment on artifacts/plan.md",
      commentAdded(6, "approve", "artifacts/plan.md"),
      [designWait],
    ],
    [
      "artifact.approval.granted for nr-1 and artifacts/design.md",
      granted(6, design, "artifacts/design.md"),
      [planWait],
    ],
  ])(
    "SC301: with two steps waiting, %s leaves the run blocked on the other step's file",
    (_name, approval, left) => {
      const state = project([...waitingOnTwoFiles, approval]);
      expect(state.status).toBe("blocked");
      expect(state.blockers).toEqual(left);
    },
  );
});

const SHA = "3f2c9ab41d0e8c7b6a5f4e3d2c1b0a9f8e7d6c5b";

const repository = (worktreeDir: string, overrides: Record<string, string> = {}) => ({
  name: "api",
  worktreeDir,
  checkoutDir: "/meta/api",
  baseBranch: "main",
  startSha: SHA,
  ...overrides,
});

const createdPayload = (
  layout: "mono" | "multi",
  repositories: Record<string, ReturnType<typeof repository>>,
) => ({ layout, branch: "feat-x", workspaceDir: "/meta/.workspaces/feat-x", repositories });

describe("workspace event schemas", () => {
  const issuePaths = (payload: unknown): string[] => {
    const parsed = WorkspaceCreatedEvent.safeParse({ payload });
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
  };

  test("WS40 — a mono workspace.created with two repositories fails", () => {
    const dir = "/meta/.workspaces/feat-x";
    const payload = createdPayload("mono", { api: repository(dir), web: repository(dir) });
    expect(issuePaths(payload)).toContain("payload.repositories");
  });
});

describe("forge.pull-request.merge-accepted", () => {
  const merge = (payload: JsonValue) =>
    buildEvent(
      "r-1",
      { id: "m-1", type: "forge.pull-request.merge-accepted", source: "viewer", payload },
      1,
    );
  const valid = {
    repo: "app",
    url: "https://github.com/o/r/pull/7",
    method: "squash",
    head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
    userId: "u1",
  };

  test("SC3: a merge payload with repo, URL, method, head and poster builds; a fast-forward method, a short head or an extra field is refused naming the type", () => {
    expect(merge(valid).ok).toBe(true);
    const bad = [
      { ...valid, method: "fast-forward" },
      { ...valid, head: "abc" },
      { ...valid, sha: valid.head },
    ].map(merge);
    expect(bad.map((built) => (built.ok ? "built" : built.error.split(":")[0]))).toEqual([
      "forge.pull-request.merge-accepted",
      "forge.pull-request.merge-accepted",
      "forge.pull-request.merge-accepted",
    ]);
  });
});

const SHA_B = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";
const WS_DIR = "/meta/.workspaces/feat-x";

const workspaceEvent = (seq: number, type: string, payload: JsonValue): Event => ({
  schemaVersion: 1,
  seq,
  id: `ws-${seq}`,
  ts: `2026-09-26T11:00:0${seq}Z`,
  type,
  source: "orchestrate",
  runId: "r-1",
  payload,
});

const workspaceHistory: readonly Event[] = [
  workspaceEvent(
    1,
    "workspace.created",
    createdPayload("multi", {
      api: repository(`${WS_DIR}/api`),
      web: repository(`${WS_DIR}/web`, { name: "web", checkoutDir: "/meta/web" }),
    }),
  ),
  workspaceEvent(2, "workspace.repository.removed", {
    workspaceDir: WS_DIR,
    branch: "feat-x",
    repoId: "web",
    name: "web",
    worktreeDir: `${WS_DIR}/web`,
  }),
  workspaceEvent(3, "workspace.repository.added", {
    workspaceDir: WS_DIR,
    branch: "feat-x",
    repoId: "docs",
    repository: repository(`${WS_DIR}/docs`, {
      name: "docs",
      checkoutDir: "/meta/docs",
      startSha: SHA_B,
    }),
  }),
];

describe("workspace reducers", () => {
  test("WS41 — created, then web removed, then docs added: the workspace points at workspaceDir and holds exactly api and docs", () => {
    const state = project(workspaceHistory);
    expect(state.workspace).toEqual({
      type: "multi",
      path: WS_DIR,
      repositories: {
        api: {
          path: `${WS_DIR}/api`,
          git: { branch: "feat-x", baseBranch: "main", startSha: SHA },
        },
        docs: {
          path: `${WS_DIR}/docs`,
          git: { branch: "feat-x", baseBranch: "main", startSha: SHA_B },
        },
      },
    });
  });

  test("WS42 — workspace.removed and workspace.create-failed leave state.workspace unchanged", () => {
    const before = project(workspaceHistory).workspace;
    const after = project([
      ...workspaceHistory,
      workspaceEvent(4, "workspace.removed", {
        workspaceDir: WS_DIR,
        branch: "feat-x",
        repositories: ["api", "docs"],
      }),
      workspaceEvent(5, "workspace.create-failed", {
        workspaceDir: WS_DIR,
        branch: "feat-x",
        errors: [{ repoId: "api", kind: "setup", message: "setup failed with exit code 1" }],
      }),
    ]);
    expect(after.workspace).toEqual(before);
    expect(after.lastEventSeq).toBe(5);
  });
});

describe("hooks.stop.called", () => {
  const called = {
    agent: "claude",
    sessionId: "s1",
    touchedRun: null,
    decision: "continue",
    reason: "node-not-done",
    blockStreak: 1,
    message: "m",
  };

  test("SC14 — a stop-called event records its block streak and seq in state", () => {
    const state = project([
      {
        schemaVersion: 1,
        seq: 7,
        id: "evt-7",
        ts: "2026-09-26T10:00:07Z",
        type: "hooks.stop.called",
        source: "hooks",
        runId: "r-1",
        payload: called,
      },
    ]);
    expect(state.stopHook).toEqual({ blockStreak: 1, seq: 7 });
  });
});

describe("hooks.pre-tool-use.called", () => {
  const event = (seq: number, type: string, payload: JsonValue) => ({
    schemaVersion: 1 as const,
    seq,
    id: `evt-${seq}`,
    ts: "2026-09-26T10:00:07Z",
    type,
    source: "hooks",
    runId: "r-1",
    payload,
  });
  const stop = event(5, "hooks.stop.called", {
    agent: "claude",
    sessionId: "s1",
    touchedRun: null,
    decision: "continue",
    reason: "node-not-done",
    blockStreak: 1,
  });
  const tool = (seq: number) =>
    event(seq, "hooks.pre-tool-use.called", {
      agent: "claude",
      sessionId: "s1",
      tool: "Bash",
      decision: "allow",
    });

  test("SC13 — a tool-call event leaves the Stop hook's last check as it was", () => {
    expect(project([stop, tool(6)]).stopHook).toEqual({ blockStreak: 1, seq: 5 });
  });
});

describe("blocker", () => {
  const design = { nodeId: "design", nodeRunId: "design-1" };
  const at = (seq: number) => `2026-09-26T10:01:${String(seq).padStart(2, "0")}Z`;
  const runEvent = (seq: number, type: string, payload: JsonValue, ids = {}): Event => ({
    schemaVersion: 1,
    seq,
    id: `evt-${seq}`,
    ts: at(seq),
    type,
    source: "hooks",
    runId: "r-1",
    ...ids,
    payload,
  });
  const session = { agent: "claude", sessionId: "s1" };
  const designRunning = runEvent(1, "workflow.node.started", { nodeType: "agent" }, design);
  const question = { question: "Ship the plan as is?", options: ["Approve", "Revise"] };
  const resumeAt = "2026-09-26T14:00:00Z";
  const asked = (seq: number) =>
    runEvent(seq, "agent.question.asked", { ...session, questions: [question] });
  const answered = (seq: number) =>
    runEvent(seq, "agent.question.answered", {
      ...session,
      answers: [{ question: question.question, answer: "Approve" }],
    });
  const limitWaiting = (seq: number) =>
    runEvent(seq, "agent.limit.waiting", {
      sessionId: "s1",
      limitEventId: "evt-0",
      resumeAt,
      from: "message",
    });
  const limitResumed = (seq: number) =>
    runEvent(seq, "agent.limit.resumed", { sessionId: "s1", limitEventId: "evt-0" });
  const errorWaiting = (seq: number) =>
    runEvent(seq, "agent.error.waiting", {
      sessionId: "s1",
      errorEventId: "evt-0",
      error: "server_error",
      resumeAt,
    });
  const errorResumed = (seq: number) =>
    runEvent(seq, "agent.error.resumed", { sessionId: "s1", errorEventId: "evt-0" });
  const stopCalled = (seq: number) =>
    runEvent(seq, "hooks.stop.called", {
      ...session,
      touchedRun: null,
      decision: "continue",
      reason: "node-not-done",
      blockStreak: 1,
    });
  const unblockedState = (state: State) => {
    expect(state.status).toBe("running");
    expect(state.blockers).toEqual([]);
  };

  test("SC126: a question blocks the running design step with the questions asked, and its answer unblocks it", () => {
    const opened = [
      designRunning,
      asked(2),
      runEvent(3, "hooks.pre-tool-use.called", {
        ...session,
        tool: "AskUserQuestion",
        decision: "allow",
      }),
      runEvent(4, "subscriber.called", {
        subscriber: "notify",
        eventId: "evt-2",
        eventSeq: 2,
        eventType: "agent.question.asked",
        blocking: false,
        status: "ok",
        durationMs: 3,
      }),
    ];

    const blocked = project(opened);
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockers).toEqual([
      {
        reason: "question",
        node: "design",
        since: at(2),
        details: { questions: [question] },
      },
    ]);
    unblockedState(project([...opened, answered(5)]));
  });

  const stuck = (seq: number, message?: string) =>
    runEvent(seq, "agent.stuck", { ...session, ...(message === undefined ? {} : { message }) });
  const toolCalled = (seq: number, tool: string) =>
    runEvent(seq, "hooks.pre-tool-use.called", {
      ...session,
      tool,
      handler: "record-guard",
      decision: "allow",
    });
  const inputUnreachable = (seq: number) =>
    runEvent(seq, "agent.input.unreachable", {
      ...session,
      step: "design",
      line: "/yok:orchestrate --resume r",
    });
  const onDesign = { node: "design", since: at(2) };
  const openings: readonly (readonly [string, Event, Blocker])[] = [
    [
      "agent.question.asked",
      asked(2),
      { ...onDesign, reason: "question", details: { questions: [question] } },
    ],
    [
      "agent.limit.waiting",
      limitWaiting(2),
      { ...onDesign, reason: "usage-limit", details: { resumeAt } },
    ],
    [
      "agent.error.waiting",
      errorWaiting(2),
      { ...onDesign, reason: "api-error", details: { error: "server_error", resumeAt } },
    ],
    [
      "agent.stuck with a message",
      stuck(2, "sent back 5 times"),
      { ...onDesign, reason: "stuck", details: { message: "sent back 5 times" } },
    ],
    [
      "agent.stuck without a message",
      stuck(2),
      { ...onDesign, reason: "stuck", details: { message: null } },
    ],
    [
      "agent.stopped",
      runEvent(2, "agent.stopped", {
        ...session,
        error: "authentication_failed",
        message: "Invalid API key",
      }),
      {
        ...onDesign,
        reason: "agent-error",
        details: { error: "authentication_failed", message: "Invalid API key" },
      },
    ],
  ];
  // Tool calls and step moves only log what happened; only the blocker's own closing event,
  // agent.resumed, or the workflow ending clears it.
  const nonClosing: readonly (readonly [string, Event])[] = [
    [
      "workflow.node.completed",
      runEvent(3, "workflow.node.completed", { nodeType: "agent", attempts: 1 }, design),
    ],
    [
      "orchestrate.done",
      runEvent(3, "orchestrate.done", {
        input: { nodeRunId: "design-1", artifacts: [], output: "done" },
        output: { kind: "error", message: "boom" },
        status: "error",
      }),
    ],
    [
      "orchestrate.exec",
      runEvent(3, "orchestrate.exec", {
        input: { nodeRunId: "design-1" },
        output: { kind: "error", message: "boom" },
      }),
    ],
    ["a Bash hooks.pre-tool-use.called", toolCalled(3, "Bash")],
    ["orchestrate.next", runEvent(3, "orchestrate.next", { input: {}, output: { kind: "wait" } })],
    ["hooks.stop.called", stopCalled(3)],
    ["an AskUserQuestion hooks.pre-tool-use.called", toolCalled(3, "AskUserQuestion")],
  ];
  test.each(openings)(
    "SC127: %s blocks the running run with its own reason and details",
    (_name, opening, expected) => {
      const state = project([designRunning, opening]);
      expect(state.status).toBe("blocked");
      expect(state.blockers).toEqual([expected]);
    },
  );

  const rotated = nonClosing.flatMap(([next, event], index) => {
    const opening = openings[index % openings.length];
    return opening === undefined ? [] : [[opening[0], next, opening[1], event] as const];
  });

  test.each(rotated)(
    "SC127: %s then %s leaves the run blocked with the same blocker",
    (_name, _next, opening, event) => {
      const before = project([designRunning, opening]);
      const after = project([designRunning, opening, event]);
      expect(after.status).toBe("blocked");
      expect(after.blockers).toEqual(before.blockers);
    },
  );

  const resumed = (seq: number, reason: string) =>
    runEvent(seq, "agent.resumed", { ...session, reason, tool: "Bash" });

  test.each(openings)(
    "SC142: %s then agent.resumed with its own reason puts the run back to running with no blocker",
    (_name, opening, expected) => {
      unblockedState(project([designRunning, opening, resumed(3, expected.reason)]));
    },
  );

  test.each(openings)(
    "SC142: %s then agent.resumed with another reason leaves the run blocked with the same blocker",
    (_name, opening, expected) => {
      const other = expected.reason === "question" ? "usage-limit" : "question";
      const state = project([designRunning, opening, resumed(3, other)]);
      expect(state.status).toBe("blocked");
      expect(state.blockers).toEqual([expected]);
    },
  );

  test("SC16: an unreachable input box leaves the run running with no blocker; only the notifier tells a person", () => {
    unblockedState(project([designRunning, inputUnreachable(2)]));
  });

  test("an input box yok could not reach leaves the run running with no blocker; only the notifier tells a person", () => {
    const unreachable = runEvent(2, "agent.input.unreachable", {
      ...session,
      step: "design",
      line: "/yok:orchestrate --resume r",
    });
    unblockedState(project([designRunning, unreachable]));
  });

  test("SC142: agent.resumed on a running run leaves it running with no blocker", () => {
    unblockedState(project([designRunning, resumed(2, "usage-limit")]));
  });

  test("SC127: a question asked inside qa-loop names the running leaf qa-loop.qa as its node", () => {
    const loopStarted = runEvent(
      1,
      "workflow.node.started",
      { nodeType: "loop" },
      { nodeId: "qa-loop", nodeRunId: "qa-loop-1" },
    );
    const qaStarted = runEvent(
      2,
      "workflow.node.started",
      { nodeType: "agent", parents: ["qa-loop"] },
      { nodeId: "qa", nodeRunId: "qa-1" },
    );
    expect(project([loopStarted, qaStarted, asked(3)]).blockers[0]?.node).toBe("qa-loop.qa");
  });

  test("SC128: agent.limit.resumed clears a usage-limit blocker", () => {
    unblockedState(project([designRunning, limitWaiting(2), limitResumed(3)]));
  });

  test("SC12: agent.error.resumed clears an api-error blocker, and agent.limit.resumed leaves it", () => {
    unblockedState(project([designRunning, errorWaiting(2), errorResumed(3)]));
    expect(project([designRunning, errorWaiting(2), limitResumed(3)]).blockers).toMatchObject([
      { reason: "api-error" },
    ]);
  });

  test("SC128: a question blocker survives agent.limit.resumed, and a question after a usage limit goes beside it, last", () => {
    expect(project([designRunning, asked(2), limitResumed(3)]).blockers).toMatchObject([
      { reason: "question", since: at(2) },
    ]);
    expect(project([designRunning, limitWaiting(2), asked(3)]).blockers).toMatchObject([
      { reason: "usage-limit", since: at(2) },
      { reason: "question", since: at(3) },
    ]);
  });

  test("SC308: a second question replaces the first and goes last, after a usage limit that came between", () => {
    const state = project([designRunning, asked(2), limitWaiting(3), asked(4)]);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toMatchObject([
      { reason: "usage-limit", since: at(3) },
      { reason: "question", since: at(4) },
    ]);
  });

  test.each([
    ["agent.question.asked", asked(3)],
    ["agent.question.answered", answered(3)],
  ])("SC308: %s on a completed run leaves it completed with no blockers", (_name, event) => {
    const state = project([designRunning, runEvent(2, "workflow.completed", {}), event]);
    expect(state.status).toBe("completed");
    expect(state.blockers).toEqual([]);
  });

  test("SC129: agent.stuck after the run completed changes nothing, and workflow.failed on a blocked run drops its blocker", () => {
    const completed = project([designRunning, runEvent(2, "workflow.completed", {}), stuck(3)]);
    expect(completed.status).toBe("completed");
    expect(completed.blockers).toEqual([]);

    const failed = project([designRunning, asked(2), runEvent(3, "workflow.failed", {})]);
    expect(failed.status).toBe("failed");
    expect(failed.blockers).toEqual([]);
  });

  test("SC9701: workflow.cancelled ends a running or blocked run as cancelled, a later completed or failed keeps it cancelled, and workflow.resumed sets it running", () => {
    const cancelled = [designRunning, runEvent(2, "workflow.cancelled", {})];
    expect(project(cancelled)).toMatchObject({ status: "cancelled", completedAt: at(2) });

    const blocked = project([designRunning, stuck(2), runEvent(3, "workflow.cancelled", {})]);
    expect(blocked.status).toBe("cancelled");
    expect(blocked.blockers).toEqual([]);

    const lateEnds = project([
      ...cancelled,
      runEvent(3, "workflow.completed", {}),
      runEvent(4, "workflow.failed", {}),
    ]);
    expect(lateEnds).toMatchObject({ status: "cancelled", completedAt: at(2) });

    const resumed = project([...cancelled, runEvent(3, "workflow.resumed", {})]);
    expect(resumed).toMatchObject({ status: "running", completedAt: null });
  });

  const gate = { nodeRunId: "design-1", reason: "askUser: 03" };
  const allowed = (seq: number) => runEvent(seq, "orchestrate.question.allowed", gate);

  test("SC1: orchestrate.question.allowed for design-1 sets questionAllowed to its nodeRunId and reason", () => {
    const state = project([designRunning, allowed(2)]);
    expect(state.questionAllowed).toEqual(gate);
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test("SC2: agent.question.answered on a run blocked with the gate open unblocks it and removes questionAllowed", () => {
    const state = project([designRunning, allowed(2), asked(3), answered(4)]);
    unblockedState(state);
    expect(state).not.toHaveProperty("questionAllowed");
  });

  const attempts = { nodeType: "agent", attempts: 1 };
  const error = { kind: "Error", message: "boom" };
  const ends: readonly (readonly [string, JsonValue])[] = [
    ["completed", attempts],
    ["failed", { ...attempts, error }],
    [
      "skipped",
      { ...attempts, skip: { reason: "when-false", proof: { expression: "x", value: false } } },
    ],
    ["cancelled", attempts],
    ["interrupted", attempts],
  ];
  const gateEnds: readonly (readonly [string, Event])[] = [
    ...ends.map(
      ([status, payload]) =>
        [
          `SC3: workflow.node.${status} for design-1`,
          runEvent(3, `workflow.node.${status}`, payload, design),
        ] as const,
    ),
    ...["completed", "failed", "cancelled"].map(
      (status) => [`SC4: workflow.${status}`, runEvent(3, `workflow.${status}`, {})] as const,
    ),
  ];
  test.each(gateEnds)("%s removes the gate design-1 opened", (_event, ended) => {
    expect(project([designRunning, allowed(2), ended])).not.toHaveProperty("questionAllowed");
  });

  test("SC3: workflow.node.completed for another node, build-1, leaves design-1's gate open", () => {
    const ended = runEvent(3, "workflow.node.completed", attempts, {
      nodeId: "build",
      nodeRunId: "build-1",
    });
    expect(project([designRunning, allowed(2), ended]).questionAllowed).toEqual(gate);
  });

  describe("answering a question on Overview", () => {
    const database = {
      question: "Which databases should the cards go in?",
      header: "Database",
      options: ["Postgres", "SQLite"],
      descriptions: ["One server", ""],
      multiSelect: true,
    };
    const answers = [{ question: database.question, answer: "Postgres, SQLite" }];
    const askedBy = (toolUseId: string, seq = 2) =>
      runEvent(seq, "agent.question.asked", { ...session, toolUseId, questions: [database] });
    const waitingFor = (toolUseId: string) =>
      runEvent(3, "agent.question.waiting", { ...session, toolUseId, pid: 4242 });
    const submittedFor = (toolUseId: string) =>
      runEvent(4, "agent.question.submitted", { toolUseId, answers, userId: "u1" });
    const deliveredFor = (toolUseId: string) =>
      runEvent(5, "agent.question.delivered", { toolUseId });
    const answeredFor = (ids: Readonly<{ toolUseId?: string }>) =>
      runEvent(5, "agent.question.answered", { ...session, ...ids, answers, userId: "u1" });
    const blocker = (extra: object) => ({
      reason: "question",
      node: "design",
      since: at(2),
      details: { questions: [database], toolUseId: "tu1", ...extra },
    });
    const opened = [designRunning, askedBy("tu1")];
    const waiting = { pid: 4242, since: at(3) };
    const submitted = { answers, userId: "u1", at: at(4) };

    test("SC1: call tu1's question holds its descriptions and choice of several, then its waiting hook, then the answers u1 sent, then when the hook handed them over", () => {
      const steps = [
        opened,
        [...opened, waitingFor("tu1")],
        [...opened, waitingFor("tu1"), submittedFor("tu1")],
        [...opened, waitingFor("tu1"), submittedFor("tu1"), deliveredFor("tu1")],
      ].map(project);

      expect(steps.map((state): unknown => state.blockers)).toEqual([
        [blocker({})],
        [blocker({ waiting })],
        [blocker({ waiting, submitted })],
        [blocker({ waiting, submitted, delivered: { at: at(5) } })],
      ]);
      expect(steps.map((state) => StateSchema.safeParse(state).success)).toEqual([
        true,
        true,
        true,
        true,
      ]);
    });

    test("two calls asked beside each other both stay open, and an answer to the first leaves the second", () => {
      const both = [designRunning, askedBy("tu1"), askedBy("tu2", 3)];
      const open = (events: readonly Event[]) =>
        project(events).blockers.map((b) => b.reason === "question" && b.details.toolUseId);

      expect(open(both)).toEqual(["tu1", "tu2"]);
      expect(open([...both, answeredFor({ toolUseId: "tu1" })])).toEqual(["tu2"]);
    });

    test.each([
      ["call tu1 closes it and leaves tu2 open", { toolUseId: "tu1" }, ["tu2"]],
      ["a call the run does not wait on closes neither", { toolUseId: "tu9" }, ["tu1", "tu2"]],
      ["no call closes both", {}, []],
    ])("with tu1 and tu2 open, agent.resumed naming %s", (_name, ids, left) => {
      const event = runEvent(4, "agent.resumed", {
        ...session,
        reason: "question",
        tool: "AskUserQuestion",
        ...ids,
      });
      const state = project([designRunning, askedBy("tu1"), askedBy("tu2", 3), event]);

      expect(
        state.blockers.flatMap((b) => (b.reason === "question" ? [b.details.toolUseId] : [])),
      ).toEqual(left);
    });

    test("an answer yok sent itself after 30 minutes is marked so on the blocker, and names nobody", () => {
      const sent = { answers, autoAfterMinutes: 30 };
      const auto = runEvent(4, "agent.question.submitted", { toolUseId: "tu1", ...sent });
      const state = project([...opened, waitingFor("tu1"), auto]);

      expect<unknown>(state.blockers).toEqual([
        blocker({ waiting, submitted: { ...sent, at: at(4) } }),
      ]);
      expect(StateSchema.safeParse(state).success).toBe(true);
    });

    const auto = (seq: number) =>
      runEvent(seq, "agent.question.answered", { ...session, answers, autoAfterMinutes: 30 });
    const step = (seq: number, nodeRunId: string, status: string, nodeId = "design") =>
      runEvent(
        seq,
        `workflow.node.${status}`,
        { nodeType: "agent", ...(status === "started" ? {} : { attempts: 1 }) },
        { nodeId, nodeRunId },
      );
    test.each<[string, boolean, readonly Event[]]>([
      ["in this node run", true, [step(1, "d1", "started"), auto(2)]],
      ["by a person", false, [step(1, "d1", "started"), answeredFor({})]],
      [
        "in an attempt that was interrupted before this one",
        true,
        [step(1, "d0", "started"), auto(2), step(3, "d0", "interrupted"), step(4, "d1", "started")],
      ],
      [
        "in an earlier step",
        false,
        [
          step(1, "t1", "started", "triage"),
          auto(2),
          step(3, "t1", "completed", "triage"),
          step(4, "d1", "started"),
        ],
      ],
      [
        "in an earlier round of the same step",
        false,
        [step(1, "d0", "started"), auto(2), step(3, "d0", "completed"), step(4, "d1", "started")],
      ],
      ["in a run that never started this node run", false, [auto(1)]],
    ])("a question answered %s: automatic is %p", (_label, isAuto, events) => {
      expect(wasAutoAnswered(events, "d1")).toBe(isAuto);
    });

    test.each([
      ["call tu1", { toolUseId: "tu1" }],
      ["no call id", {}],
    ])("SC1: an answer for %s puts the run that waits on tu1 back to running", (_label, ids) => {
      const sent = [...opened, waitingFor("tu1"), submittedFor("tu1")];
      expect(project(sent).status).toBe("blocked");
      unblockedState(project([...sent, answeredFor(ids)]));
    });

    test.each([
      ["waiting", waitingFor("tu2")],
      ["submitted", submittedFor("tu2")],
      ["delivered", deliveredFor("tu2")],
      ["answered", answeredFor({ toolUseId: "tu2" })],
    ])("SC1: a %s event for call tu2 leaves tu1's question as it was", (_label, event) => {
      const { status, blockers } = project([...opened, event]);
      expect<unknown>([status, blockers]).toEqual(["blocked", [blocker({})]]);
    });

    test("SC2: a question and its answer stored before calls were kept on the blocker still block the run and unblock it", () => {
      const stored = runEvent(2, "agent.question.asked", {
        ...session,
        toolUseId: "tu1",
        questions: [question],
      });
      const answer = runEvent(3, "agent.question.answered", {
        ...session,
        toolUseId: "tu1",
        answers: [{ question: question.question, answer: "Approve" }],
      });
      expect(project([designRunning, stored]).status).toBe("blocked");
      unblockedState(project([designRunning, stored, answer]));

      const savedBlocked = StateSchema.parse({
        ...project([designRunning]),
        status: "blocked",
        blockers: [{ ...onDesign, reason: "question", details: { questions: [question] } }],
      });
      unblockedState(
        projectEvents({ state: savedBlocked, events: [answer], handlers: builtInHandlers }),
      );
    });
  });

  const file = "artifacts/design.md";
  const approvalRequested = (seq: number) =>
    runEvent(seq, "artifact.approval.requested", { path: file }, design);
  const commented = (seq: number, kind: string) =>
    runEvent(seq, "artifact.comment.added", {
      comments: [{ id: `c-${seq}`, file, kind, text: "ok" }],
    });
  const waiting = [designRunning, approvalRequested(2)];
  const approvalSince = (seq: number): Blocker => ({
    reason: "approval",
    node: "design",
    since: at(seq),
    details: { nodeRunId: "design-1", file },
  });
  const fixLoop = { nodeId: "fix", nodeRunId: "fix-1" };
  const nestedDesign = { nodeId: "design", nodeRunId: "design-2" };
  const nestedWaiting = [
    runEvent(1, "workflow.node.started", { nodeType: "loop" }, fixLoop),
    runEvent(2, "workflow.node.started", { nodeType: "agent", parents: ["fix"] }, nestedDesign),
    runEvent(3, "artifact.approval.requested", { path: file, parents: ["fix"] }, nestedDesign),
  ];
  const nestedSince3: Blocker = {
    reason: "approval",
    node: "fix.design",
    since: at(3),
    details: { nodeRunId: "design-2", file },
  };

  test.each([
    ["an approve comment on the file", waiting, approvalSince(2), commented(3, "approve")],
    [
      "artifact.approval.granted, recorded when the person types approve",
      waiting,
      approvalSince(2),
      runEvent(3, "artifact.approval.granted", { path: file }, design),
    ],
    [
      "an approve comment, for a step inside the fix loop",
      nestedWaiting,
      nestedSince3,
      commented(4, "approve"),
    ],
  ])(
    "SC302: an approval request blocks the run with one entry naming the step, its run and the file, and %s puts it back to running",
    (_name, requested, expected, approval) => {
      const blocked = project(requested);
      expect(blocked.status).toBe("blocked");
      expect(blocked.blockers).toEqual([expected]);
      unblockedState(project([...requested, approval]));
    },
  );

  test("SC9728: a closed menu ends the run's open question, and leaves an approval it also waits on", () => {
    const menuCancelled = (seq: number) =>
      runEvent(seq, "agent.menu.cancelled", {
        ids: ["c1"],
        menu: "Ship the plan as is?",
        reason: "The comment drops the plan.",
      });
    unblockedState(project([designRunning, asked(2), menuCancelled(3)]));

    const both = [designRunning, approvalRequested(2), asked(3)];
    expect(project(both).blockers).toHaveLength(2);
    const left = project([...both, menuCancelled(4)]);
    expect(left.status).toBe("blocked");
    expect(left.blockers).toEqual([approvalSince(2)]);
  });

  const runRequested = (seq: number, prompt: string) =>
    runEvent(seq, "agent.run.requested", { workflow: "task", project: "billing", prompt });
  const runRequestSince = (seq: number, prompt: string): Blocker => ({
    reason: "run-request",
    node: "design",
    since: at(seq),
    details: { workflow: "task", project: "billing", prompt },
  });

  test.each([
    ["a started run", { outcome: "started", runId: "r-2", message: "yok: started run x" }],
    ["a cancel", { outcome: "cancelled", message: "yok: you cancelled the run" }],
  ])("a request to start a run blocks the chat until %s answers it", (_name, answer) => {
    const requested = [designRunning, runRequested(2, "Build it")];
    expect(project(requested).blockers).toEqual([runRequestSince(2, "Build it")]);
    unblockedState(project([...requested, runEvent(3, "agent.run.answered", answer)]));
  });

  test("a second request to start a run takes the place of the first", () => {
    const state = project([
      designRunning,
      runRequested(2, "Build it"),
      runRequested(3, "Build both"),
    ]);
    expect(state.blockers).toEqual([runRequestSince(3, "Build both")]);
  });

  test("the run knows who closed its chat's agent until a session starts again", () => {
    const closed = [designRunning, runEvent(2, "agent.closed", { by: "yok" })];
    expect(project(closed).closedBy).toBe("yok");
    const session = { agent: "claude", sessionId: "s1", source: "resume" };
    const started = runEvent(3, "hooks.session-start.called", session);
    expect(project([...closed, started])).not.toHaveProperty("closedBy");
  });

  test("an agent that works on does not clear its request to start a run", () => {
    const resumed = { agent: "claude", sessionId: "s1", reason: "run-request", tool: "Bash" };
    expect(AgentResumedEvent.safeParse({ payload: resumed }).success).toBe(false);
  });

  test("SC304: an automatic approval, with interaction off, leaves the run running with no blocker", () => {
    const autoApproved = runEvent(
      2,
      "policy.applied",
      { policy: "interaction", effect: "auto-approved", nodeId: "design", path: file },
      design,
    );
    unblockedState(project([designRunning, autoApproved]));
  });

  test.each([
    ["a Bash call", toolCalled(3, "Bash")],
    ["a plain comment on the file", commented(3, "comment")],
    ["a rejected done", nonClosing[1]?.[1] ?? designRunning],
  ])("SC305: work during the wait, %s, leaves the run blocked on the approval", (_name, event) => {
    const state = project([...waiting, event]);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toEqual([approvalSince(2)]);
  });

  test("SC302: the same step run asking again after a comment keeps one approval entry, carrying the second request's time", () => {
    const state = project([...waiting, commented(3, "comment"), approvalRequested(4)]);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toEqual([approvalSince(4)]);
  });

  const stepEnds: readonly (readonly [string, readonly Event[], Event])[] = [
    ...ends.map(
      ([status, payload]) =>
        [
          `workflow.node.${status} for the waiting step`,
          waiting,
          runEvent(3, `workflow.node.${status}`, payload, design),
        ] as const,
    ),
    [
      "the fix loop completing around the waiting fix.design",
      nestedWaiting,
      runEvent(4, "workflow.node.completed", { nodeType: "loop", attempts: 1 }, fixLoop),
    ],
    [
      "design started again as design-9",
      waiting,
      runEvent(
        3,
        "workflow.node.started",
        { nodeType: "agent" },
        { nodeId: "design", nodeRunId: "design-9" },
      ),
    ],
    [
      "workflow.node.retried for the waiting step",
      waiting,
      runEvent(3, "workflow.node.retried", { nodeType: "agent", attempts: 1 }, design),
    ],
    [
      "the fix loop moving to pass 2 around the waiting fix.design",
      nestedWaiting,
      runEvent(
        4,
        "workflow.node.iterated",
        { nodeType: "loop", iteration: 2, output: null },
        fixLoop,
      ),
    ],
  ];
  test.each(stepEnds)(
    "SC306: %s ends the wait and puts the run back to running",
    (_name, requested, end) => {
      unblockedState(project([...requested, end]));
    },
  );

  test("SC306: with fix and fix-review both waiting, fix completing leaves fix-review's wait and the run blocked", () => {
    const fix = { nodeId: "fix", nodeRunId: "fix-1" };
    const fixReview = { nodeId: "fix-review", nodeRunId: "fix-review-1" };
    const state = project([
      runEvent(1, "workflow.node.started", { nodeType: "agent" }, fix),
      runEvent(2, "workflow.node.started", { nodeType: "agent" }, fixReview),
      runEvent(3, "artifact.approval.requested", { path: file }, fix),
      runEvent(4, "artifact.approval.requested", { path: "artifacts/plan.md" }, fixReview),
      runEvent(5, "workflow.node.completed", attempts, fix),
    ]);
    expect(state.status).toBe("blocked");
    expect(state.blockers).toEqual([
      {
        reason: "approval",
        node: "fix-review",
        since: at(4),
        details: { nodeRunId: "fix-review-1", file: "artifacts/plan.md" },
      },
    ]);
  });

  test.each(["completed", "failed"])(
    "SC306: workflow.%s empties the blockers and ends the run with that status",
    (status) => {
      const state = project([...waiting, runEvent(3, `workflow.${status}`, {})]);
      expect(state.status).toBe(status);
      expect(state.blockers).toEqual([]);
    },
  );

  test.each([
    ["a question", asked(3), answered(4)],
    ["a usage limit", limitWaiting(3), limitResumed(4)],
    ["an API error", errorWaiting(3), errorResumed(4)],
    ["a stuck agent", stuck(3), resumed(4, "stuck")],
  ])(
    "SC307: %s during the wait goes beside the approval, last, and once it clears the run is still blocked on the approval since seq 2",
    (_name, opening, closing) => {
      const both = project([...waiting, opening]);
      expect(both.blockers).toHaveLength(2);
      expect(both.blockers[0]).toEqual(approvalSince(2));
      expect(both.blockers[1]?.since).toBe(at(3));
      const back = project([...waiting, opening, closing]);
      expect(back.status).toBe("blocked");
      expect(back.blockers).toEqual([approvalSince(2)]);
    },
  );
});

describe("event refusals", () => {
  const node = { nodeId: "a", nodeRunId: "a" };
  const session = { agent: "claude", sessionId: "s1" };
  const doneInput = { nodeRunId: "nr-1", output: {}, artifacts: [] };
  const doneOutput = { nodeRunId: "nr-1", nodeId: "a", status: "completed", attempts: 1 };
  const exit = { kind: "exit", message: "exit 1" };
  const whenFalse = { reason: "when-false", proof: { expression: "{{ false }}", value: false } };
  const workspace = { workspaceDir: "/meta/.workspaces/feat-x", branch: "feat-x" };

  test.each([
    [
      "workflow.started without a workflow name",
      "workflow.started",
      {},
      { inputs: {} },
      "workflow.started",
    ],
    [
      "SC3: workflow.node.failed without an error",
      "workflow.node.failed",
      node,
      { nodeType: "exec", attempts: 1 },
      "workflow.node.failed",
    ],
    [
      "SC4: workflow.node.started without node ids",
      "workflow.node.started",
      {},
      { nodeType: "exec" },
      "nodeId",
    ],
    [
      "workflow.node.skipped without a skip reason",
      "workflow.node.skipped",
      node,
      { nodeType: "exec", attempts: 0 },
      "skip",
    ],
    [
      "workflow.node.failed with an output",
      "workflow.node.failed",
      node,
      { nodeType: "exec", attempts: 1, output: "hi", error: exit },
      "workflow.node.failed",
    ],
    [
      "workflow.node.cancelled with an output",
      "workflow.node.cancelled",
      node,
      { nodeType: "exec", attempts: 1, output: "hi" },
      "workflow.node.cancelled",
    ],
    [
      "workflow.node.skipped with an output",
      "workflow.node.skipped",
      node,
      { nodeType: "exec", attempts: 1, output: "hi", skip: whenFalse },
      "workflow.node.skipped",
    ],
    [
      "workflow.node.failed with a skip",
      "workflow.node.failed",
      node,
      { nodeType: "exec", attempts: 1, skip: whenFalse, error: exit },
      "workflow.node.failed",
    ],
    [
      "workflow.node.cancelled with a skip",
      "workflow.node.cancelled",
      node,
      { nodeType: "exec", attempts: 1, skip: whenFalse },
      "workflow.node.cancelled",
    ],
    [
      "workflow.node.completed with an error beside its output",
      "workflow.node.completed",
      node,
      { nodeType: "exec", attempts: 1, output: "hi", error: exit },
      "workflow.node.completed",
    ],
    [
      "workflow.node.completed with a skip beside its output",
      "workflow.node.completed",
      node,
      { nodeType: "exec", attempts: 1, output: "hi", skip: whenFalse },
      "workflow.node.completed",
    ],
    [
      "orchestrate.exec without its input",
      "orchestrate.exec",
      {},
      { output: { kind: "error", message: "x" } },
      "orchestrate.exec",
    ],
    [
      "orchestrate.verifier without its verifier",
      "orchestrate.verifier",
      {},
      { attempt: 1, durationMs: 3, status: "passed", findings: [] },
      "orchestrate.verifier",
    ],
    [
      "orchestrate.done with a report missing its status",
      "orchestrate.done",
      {},
      { input: doneInput, output: { nodeRunId: "nr-1", nodeId: "a", attempts: 1 } },
      "orchestrate.done",
    ],
    [
      "orchestrate.done without a status",
      "orchestrate.done",
      {},
      { input: doneInput, output: doneOutput },
      "orchestrate.done",
    ],
    [
      "orchestrate.done with an unknown status",
      "orchestrate.done",
      {},
      { input: doneInput, output: doneOutput, status: "refused" },
      "orchestrate.done",
    ],
    [
      "orchestrate.done with neither an output nor an error",
      "orchestrate.done",
      {},
      { input: { nodeRunId: "nr-1", artifacts: [] }, output: doneOutput },
      "orchestrate.done",
    ],
    [
      "orchestrate.done with both an output and an error",
      "orchestrate.done",
      {},
      { input: { ...doneInput, error: "no" }, output: doneOutput },
      "orchestrate.done",
    ],
    [
      "WS24: workspace.created with a short startSha",
      "workspace.created",
      {},
      createdPayload("multi", {
        api: repository("/meta/.workspaces/feat-x/api", { startSha: "abc" }),
      }),
      "startSha",
    ],
    [
      "WS24: workspace.repository.added with no repoId",
      "workspace.repository.added",
      {},
      { ...workspace, repository: repository("/meta/.workspaces/feat-x/api") },
      "repoId",
    ],
    [
      "workspace.create-failed with an error naming no repoId",
      "workspace.create-failed",
      {},
      { ...workspace, errors: [{ kind: "setup", message: "broke" }] },
      "repoId",
    ],
    [
      "workspace.remove-failed with an error naming no repoId",
      "workspace.remove-failed",
      {},
      { ...workspace, errors: [{ kind: "setup", message: "broke" }] },
      "repoId",
    ],
    [
      "SC14: hooks.stop.called with an unknown decision",
      "hooks.stop.called",
      {},
      {
        ...session,
        touchedRun: null,
        decision: "maybe",
        reason: "node-not-done",
        blockStreak: 1,
        message: "m",
      },
      "hooks.stop.called",
    ],
    [
      "SC142: agent.resumed with a reason that is not a blocker reason",
      "agent.resumed",
      {},
      { ...session, reason: "progress", tool: "Bash" },
      "agent.resumed",
    ],
    [
      "agent.resumed for an approval, which only approving the file or the step ending clears",
      "agent.resumed",
      {},
      { ...session, reason: "approval", tool: "Bash" },
      "agent.resumed",
    ],
    [
      "agent.limit.reached with a bad payload",
      "agent.limit.reached",
      {},
      session,
      "agent.limit.reached",
    ],
    [
      "agent.limit.waiting with a bad payload",
      "agent.limit.waiting",
      {},
      { sessionId: "s1", limitEventId: "e-1", resumeAt: "soon" },
      "agent.limit.waiting",
    ],
    [
      "agent.limit.resumed with a bad payload",
      "agent.limit.resumed",
      {},
      { sessionId: "s1" },
      "agent.limit.resumed",
    ],
    [
      "agent.error.reached with a bad payload",
      "agent.error.reached",
      {},
      session,
      "agent.error.reached",
    ],
    [
      "agent.error.waiting with a bad payload",
      "agent.error.waiting",
      {},
      { sessionId: "s1", errorEventId: "e-1", error: "server_error", resumeAt: "soon" },
      "agent.error.waiting",
    ],
    [
      "agent.error.resumed with a bad payload",
      "agent.error.resumed",
      {},
      { sessionId: "s1" },
      "agent.error.resumed",
    ],
    [
      "agent.input.unreachable with no step",
      "agent.input.unreachable",
      {},
      { ...session, line: "/yok:orchestrate --resume r" },
      "agent.input.unreachable",
    ],
    [
      "agent.input.unreachable with no line",
      "agent.input.unreachable",
      {},
      { ...session, step: "design" },
      "agent.input.unreachable",
    ],
  ])(
    "%s is refused, naming why, and nothing is stored",
    async (_label, type, ids, payload, reason) => {
      const { run, storage } = await storedRun();
      const result = await appendRunEvent(storage, run, { type, source: "test", ...ids, payload });
      expect(result.ok ? "" : result.error).toContain(reason);
      expect(await storage.runs.readEvents(run.id)).toEqual([]);
    },
  );
});

describe("findRunningLeaf", () => {
  const nodeRun = (status: NodeRun["status"], extra: Partial<NodeRun> = {}): NodeRun => ({
    nodeRunId: "n",
    nodeType: "exec",
    status,
    startedAt: null,
    completedAt: null,
    artifacts: [],
    ...extra,
  });
  const qa = nodeRun("running", { nodeRunId: "qa" });
  const review = nodeRun("running", { nodeRunId: "review", nodeType: "agent", mode: "subagent" });
  const write = nodeRun("running", { nodeRunId: "write", nodeType: "agent", mode: "inline" });
  const loop = nodeRun("running", { nodeRunId: "loop", nodeType: "loop", nodes: {} });
  const lint = nodeRun("running", { nodeRunId: "lint" });

  test.each([
    {
      sc: "SC113",
      given: "qa-loop running qa",
      nodes: { plan: nodeRun("completed"), "qa-loop": nodeRun("running", { nodes: { qa } }) },
      found: { path: "qa-loop.qa", run: qa },
    },
    {
      sc: "SC113",
      given: "no running node",
      nodes: { plan: nodeRun("completed") },
      found: undefined,
    },
    {
      sc: "SC18",
      given: "review (subagent) listed before write (inline)",
      nodes: { review, write },
      found: { path: "write", run: write },
    },
    {
      sc: "SC18",
      given: "only review running",
      nodes: { review },
      found: { path: "review", run: review },
    },
    {
      sc: "SC18",
      given: "a loop with nothing inside running",
      nodes: { loop },
      found: { path: "loop", run: loop },
    },
    {
      sc: "SC18",
      given: "exec lint listed before review (subagent)",
      nodes: { lint, review },
      found: { path: "review", run: review },
    },
    {
      sc: "SC18",
      given: "a loop with nothing inside running listed before review (subagent)",
      nodes: { loop, review },
      found: { path: "review", run: review },
    },
    {
      sc: "SC18",
      given: "a loop with nothing inside running listed before exec lint",
      nodes: { loop, lint },
      found: { path: "lint", run: lint },
    },
  ])(
    "$sc: the running step of $given is the deepest running node, and among siblings the session's inline node, else an agent node, else the first running one",
    ({ nodes, found }) => {
      expect(findRunningLeaf(nodes)).toEqual(found);
    },
  );
});

describe("foldModelSwitch", () => {
  const LAUNCH = { model: "opus-x", effort: "high" } as const;
  const event = (seq: number, type: string, payload: JsonValue, ids = {}): Event => ({
    schemaVersion: 1,
    seq,
    id: `evt-${seq}`,
    ts: "2026-09-26T10:00:00Z",
    type,
    source: "test",
    runId: "r-1",
    ...ids,
    payload,
  });
  const requested = (seq: number, node = "loop.think") =>
    event(seq, "workflow.model.requested", { node, model: "sonnet-x" });
  const applied = (seq: number, requestSeq: number, result: object) =>
    event(seq, "workflow.model.applied", {
      requestSeq,
      node: "loop.think",
      model: "sonnet-x",
      ...result,
    });
  const thinkFailed = (seq: number, parents: readonly string[]) =>
    event(
      seq,
      "workflow.node.failed",
      {
        nodeType: "agent",
        parents: [...parents],
        attempts: 0,
        error: { kind: "exception", message: "x" },
      },
      { nodeId: "think", nodeRunId: `nr-${seq}` },
    );
  const NONE = { current: LAUNCH, pending: null, failed: null };

  test.each([
    ["no model events leave the session on the default tier's model", [], NONE],
    [
      "a request opens a pending switch with its seq",
      [requested(3)],
      { ...NONE, pending: { seq: 3, node: "loop.think", model: "sonnet-x" } },
    ],
    [
      "an applied: true answering seq 3 moves the session to sonnet-x and closes the request",
      [requested(3), applied(4, 3, { applied: true })],
      { ...NONE, current: { model: "sonnet-x" } },
    ],
    [
      "an applied: false answering seq 3 records the failure for loop.think and closes the request",
      [requested(3), applied(4, 3, { applied: false, reason: "respawn failed" })],
      { ...NONE, failed: { node: "loop.think", reason: "respawn failed" } },
    ],
    [
      "an applied answering an older request seq 2 is ignored and seq 3 stays pending",
      [requested(3), applied(4, 2, { applied: true })],
      { ...NONE, pending: { seq: 3, node: "loop.think", model: "sonnet-x" } },
    ],
    [
      "a failure of loop.think clears the failed switch",
      [
        requested(3),
        applied(4, 3, { applied: false, reason: "respawn failed" }),
        thinkFailed(5, ["loop"]),
      ],
      NONE,
    ],
    [
      "a failure of a think node at another path keeps the failed switch",
      [
        requested(3),
        applied(4, 3, { applied: false, reason: "respawn failed" }),
        thinkFailed(5, []),
      ],
      { ...NONE, failed: { node: "loop.think", reason: "respawn failed" } },
    ],
  ])("%s", (_label, events, expected) => {
    expect(foldModelSwitch(events, { default: "deep", models: { deep: LAUNCH } })).toEqual(
      expected,
    );
  });

  test("a run with no tiers starts on no model", () => {
    expect(foldModelSwitch([], null)).toEqual({ current: null, pending: null, failed: null });
  });
});

describe("artifact.updated", () => {
  test("the server's artifact.updated lands on the row with its event and changes no state, a payload of another shape is refused, and a run's agent cannot emit one", async () => {
    const { run, storage } = await storedRun(seed);
    const { id } = await storage.artifacts.ensureForPath(run.id, "artifacts/design.md");
    const updated = (payload: JsonValue) => ({
      type: "artifact.updated",
      source: "viewer",
      payload,
    });
    const metadata = { mergeBase: SHA, head: SHA_B };

    const stored = await appendRunEvent(storage, run, updated({ artifactId: id, metadata }));

    expect(stored.ok).toBe(true);
    expect((await storage.artifacts.list(run.id)).map((row) => row.metadata)).toEqual([metadata]);
    expect(await storage.runs.readState(run.id)).toEqual({ ...seed, lastEventSeq: 1 });

    const refused = [
      await appendRunEvent(storage, run, updated({ artifactId: id })),
      await appendRunEvent(storage, run, updated({ artifactId: id, metadata, repo: "alpha" })),
      await appendRunEvent(storage, run, updated({ artifactId: "a-missing", metadata })),
      await emitRunEvent(run, updated({ artifactId: id, metadata: { head: SHA } }), storage),
    ];
    expect(refused.map((result) => result.ok)).toEqual([false, false, false, false]);
    expect(await storage.runs.readEvents(run.id)).toHaveLength(1);
    expect((await storage.artifacts.list(run.id)).map((row) => row.metadata)).toEqual([metadata]);
  });
});

describe("artifact.registered", () => {
  const registered = (artifact: JsonValue) => ({
    type: "artifact.registered",
    source: "orchestrate",
    nodeId: "design",
    nodeRunId: "design-1",
    payload: { artifacts: [artifact] },
  });

  test("a file and a group are stored with their node run and change no state", async () => {
    const { run, storage } = await storedRun(seed);
    const file = { type: "design", path: "artifacts/design.md", internal: true };
    const group = { type: "screenshots", path: "artifacts/shots/*", title: "Shots" };

    for (const artifact of [file, group]) {
      expect((await appendRunEvent(storage, run, registered(artifact))).ok).toBe(true);
    }

    const events = await storage.runs.readEvents(run.id);
    expect(events.map(({ nodeRunId, payload }) => [nodeRunId, payload])).toEqual([
      ["design-1", { artifacts: [file] }],
      ["design-1", { artifacts: [group] }],
    ]);
    expect(await storage.runs.readState(run.id)).toEqual({ ...seed, lastEventSeq: 2 });
  });

  test.each<Readonly<{ name: string; artifact: JsonValue }>>([
    { name: "a name on a file", artifact: { type: "a", name: "a", path: "artifacts/a.md" } },
    { name: "a * in a folder's name", artifact: { type: "a", path: "artifacts/*/a.md" } },
    { name: "a path outside artifacts/", artifact: { type: "a", path: "state.json" } },
  ])("$name is refused, and nothing is stored", async ({ artifact }) => {
    const { run, storage } = await storedRun(seed);

    expect((await appendRunEvent(storage, run, registered(artifact))).ok).toBe(false);

    expect(await storage.runs.readEvents(run.id)).toEqual([]);
  });
});

describe("comment delivery events", () => {
  test("SC9504 case delivered: artifact.comment.delivered builds with and without sessions", () => {
    const delivered = (payload: Record<string, JsonValue>) =>
      buildEvent(
        "r-7",
        { id: "e1", type: "artifact.comment.delivered", source: "chat", payload },
        1,
      );
    expect(delivered({ ids: ["c1"] }).ok).toBe(true);
    expect(delivered({ ids: ["c1"], sessions: [{ agent: "claude", sessionId: "s1" }] }).ok).toBe(
      true,
    );
  });
});

describe("comment events", () => {
  const PR_URL = "https://github.com/o/alpha/pull/3";
  const H1 = "1".repeat(40);
  const github = {
    platform: "github",
    audience: "team",
    file: PR_URL,
    url: `${PR_URL}#discussion_r11`,
    author: "sam",
    createdAt: "2026-11-30T10:00:00Z",
  };
  const lines = { repo: "alpha", path: "src/a.ts", side: "new", startLine: 3, endLine: 5 };
  const added = (item: Record<string, JsonValue>) => ({
    type: "artifact.comment.added",
    source: "viewer",
    payload: { comments: [item] },
  });
  const replied = (payload: Record<string, JsonValue>) => ({
    type: "artifact.comment.replied",
    source: "viewer",
    payload,
  });
  const waiting: State = {
    ...seed,
    status: "blocked",
    blockers: [
      {
        reason: "approval",
        node: "design",
        since: "2026-09-26T10:00:00Z",
        details: { nodeRunId: "nr-1", file: "artifacts/design.md" },
      },
    ],
    nodeRuns: {
      design: {
        nodeRunId: "nr-1",
        nodeType: "agent",
        status: "running",
        startedAt: "2026-09-26T10:00:00Z",
        completedAt: null,
        artifacts: [],
      },
    },
  };

  test.each([
    [
      "1: a GitHub line comment with no words",
      added({
        id: "11",
        kind: "comment",
        ...github,
        anchor: { ...lines, commit: H1, snippet: " a\n+b\n+c" },
      }),
    ],
    [
      "2: a GitHub file comment",
      added({
        id: "21",
        kind: "global",
        ...github,
        anchor: { repo: "alpha", path: "src/b.ts", commit: H1 },
      }),
    ],
    [
      "3: a GitHub reply with no status and no words",
      replied({ id: "12", by: "user", platform: "github", audience: "team", file: PR_URL }),
    ],
  ])("SC9203: case %s is stored", async (_label, event) => {
    const { run, storage } = await storedRun(seed);
    const stored = await emitRunEvent(run, event, storage);
    expect(stored.ok ? "" : stored.error).toBe("");
    expect(await storage.runs.readEvents(run.id)).toHaveLength(1);
  });

  test("SC9203: cases 4 and 5: an old-shape approve is stored and clears the step's wait, and an old-shape reply is stored", async () => {
    const { run, storage } = await storedRun(waiting);
    const approve = added({ id: "c1", file: "artifacts/design.md", kind: "approve", text: "" });
    const approved = await emitRunEvent(run, approve, storage);
    expect(approved.ok ? "" : approved.error).toBe("");
    expect((await storage.runs.readState(run.id))?.blockers).toEqual([]);
    const reply = replied({
      id: "c1",
      file: "artifacts/design.md",
      by: "agent",
      status: "answered",
      text: "done",
    });
    expect((await emitRunEvent(run, reply, storage)).ok).toBe(true);
    expect(await storage.runs.readEvents(run.id)).toHaveLength(2);
  });

  test.each([
    [
      "6: a code-lines anchor with a short commit",
      added({
        id: "11",
        kind: "comment",
        ...github,
        anchor: { ...lines, commit: "abc", snippet: "" },
      }),
    ],
    ["7: an unknown platform", added({ id: "11", kind: "global", ...github, platform: "gitlab" })],
  ])(
    "SC9203: case %s is refused, naming the event type, and nothing is stored",
    async (_label, event) => {
      const { run, storage } = await storedRun(seed);
      const stored = await emitRunEvent(run, event, storage);
      expect(stored.ok ? "" : stored.error).toContain("artifact.comment.added");
      expect(await storage.runs.readEvents(run.id)).toEqual([]);
    },
  );
});

describe("findNewestArtifacts", () => {
  test("SC26: every pull-request of the newest node that listed one, A1 and W1, and not the older A0", () => {
    const pr = (name: string, url: string) => ({ type: "pull-request", name, url });
    const plan = { type: "plan", path: "artifacts/plan.md" };
    const run = (completedAt: string, artifacts: NodeRun["artifacts"]): NodeRun => ({
      nodeRunId: `nr-${completedAt}`,
      nodeType: "agent",
      status: "completed",
      startedAt: "2026-09-28T09:00:00Z",
      completedAt,
      artifacts,
    });
    const runs = {
      old: run("2026-09-28T09:01:00Z", [pr("api", "https://x/A0")]),
      new: run("2026-09-28T09:02:00Z", [
        pr("api", "https://x/A1"),
        pr("web", "https://x/W1"),
        plan,
      ]),
    };

    expect(findNewestArtifacts("pull-request", runs)).toEqual([
      pr("api", "https://x/A1"),
      pr("web", "https://x/W1"),
    ]);
  });
});
