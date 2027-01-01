import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noopLogger, runDirOf, type State } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { appendRunEvent, memoryStorage, type RunDraft } from "@yok/sdk/internal";
import { linkSession, remindProgress } from "./session-start.ts";

afterEach(() => mock.restore());

const setup = async (name: string | null) => {
  const home = mkdtempSync(join(tmpdir(), "yok-session-start-"));
  const cwd = mkdtempSync(join(tmpdir(), "yok-session-start-repo-"));
  const run: RunDraft = {
    id: "r-1",
    project: "repo",
    workflow: "demo",
    workflowPath: join(cwd, "demo.yaml"),
    inputs: {},
    sessions: [],
    name,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: new Date().toISOString(),
  };
  const storage = memoryStorage();
  const addedAt = new Date().toISOString();
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  await storage.runs.addRun(run);
  if (name !== null) mkdirSync(runDirOf(cwd, name), { recursive: true });
  spyOn(sdkInternal, "processEnv").mockReturnValue({
    ...process.env,
    YOK_RUN_ID: "r-1",
    YOK_HOME: home,
  });
  const deps = { storage, log: noopLogger };
  return { storage, deps, events: () => storage.runs.readEvents("r-1") };
};

const input = { agent: "codex", sessionId: "s1", source: "startup" } as const;

describe("link-session", () => {
  test("SC3: a session starting before init is linked to its pending run and records no event", async () => {
    const { storage, deps, events } = await setup(null);

    await linkSession.run(input, deps);

    expect((await storage.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "codex", sessionId: "s1" },
    ]);
    expect(await events()).toEqual([]);
  });

  test("SC3: a session starting on a named run is linked and records the session-start event", async () => {
    const { storage, deps, events } = await setup("feat-x");

    await linkSession.run(input, deps);

    expect((await storage.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "codex", sessionId: "s1" },
    ]);
    expect(await events()).toMatchObject([
      { type: "hooks.session-start.called", payload: { agent: "codex", sessionId: "s1" } },
    ]);
  });
});

// what init stores
const STATE: State = {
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

describe("remind-progress", () => {
  const compacted = { ...input, source: "compact" } as const;

  const openRun = async () => {
    const opened = await setup(null);
    const claimed = await opened.storage.runs.initRun("r-1", "feat-x", STATE);
    if (!claimed.ok) throw new Error(claimed.error);
    const run = { id: "r-1", cwd: "/repo", name: "feat-x" };
    const emit = (event: Omit<Parameters<typeof appendRunEvent>[2], "source">) =>
      appendRunEvent(opened.storage, run, { source: "orchestrate", ...event });
    await linkSession.run(input, opened.deps);
    return { ...opened, emit };
  };
  const openStep = async () => {
    const opened = await openRun();
    await opened.emit({
      type: "workflow.node.started",
      nodeId: "implement",
      nodeRunId: "nr-7",
      payload: { nodeType: "agent", mode: "inline" },
    });
    return opened;
  };

  test("a compacted session is told when to report progress, with the command for the step it has open", async () => {
    const { deps } = await openStep();

    const reminder = await remindProgress.run(compacted, deps);

    expect(reminder).toContain("the Progress section of your step's skill");
    expect(reminder).toContain("before any command likely to take over 2 minutes");
    expect(reminder).toContain("when a file worth reading is written");
    expect(reminder).toContain("when the work changes course");
    expect(reminder).toContain("Never one line per command");
    expect(reminder).toContain('yok orchestrate progress nr-7 "TEXT" --run feat-x');
    expect(reminder).toContain('`--link "NAME=URL"`');
    expect(reminder).toContain("no double quote, dollar sign or backtick");
    expect(reminder).toContain("If the command fails, carry on");
  });

  test("with no step open, or a context step that takes no progress, the command names no step", async () => {
    const { deps, emit } = await openRun();
    const unnamed = 'yok orchestrate progress NODE_RUN_ID "TEXT" --run feat-x';

    expect(await remindProgress.run(compacted, deps)).toContain(unnamed);
    await emit({
      type: "workflow.node.started",
      nodeId: "compact",
      nodeRunId: "nr-8",
      payload: { nodeType: "context" },
    });
    expect(await remindProgress.run(compacted, deps)).toContain(unnamed);
  });

  test("a session that started for another reason, one that is not the run's, and one whose run is over are told nothing", async () => {
    const { deps, emit } = await openStep();

    expect(await remindProgress.run({ ...input, source: "resume" }, deps)).toBeUndefined();
    expect(await remindProgress.run({ ...compacted, sessionId: "s2" }, deps)).toBeUndefined();
    await emit({ type: "workflow.cancelled", payload: {} });
    expect(await remindProgress.run(compacted, deps)).toBeUndefined();
  });
});
