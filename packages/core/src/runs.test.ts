import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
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
import {
  type AgentType,
  createGit,
  emitRunEvent,
  findRoot,
  type IStorage,
  type ITerminal,
  type ITerminalHost,
  noopLogger,
  type ResolvedTiers,
  type RunRef,
  resolveRun,
  type State,
  SubscriberRefSchema,
  type WorkflowRun,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { appendRunEvent, memoryStorage, openStorage, syncState } from "@yok/sdk/internal";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import corePackage from "../package.json";
import { agentAdapters, agentProvider } from "./agents/index.ts";
import { currentTerminal } from "./agents/tmux.ts";
import { NOTIFIER_EVENTS, NOTIFIER_MODULE } from "./notifier.ts";
import {
  addSkip,
  allowQuestion,
  type InitOptions,
  initializeRun,
  linkRunSession,
  nextStep,
  notifyThreadFromEnv,
  readStateKey,
  reportProgress,
  terminalName,
} from "./runs.ts";
import { DEMO_STAGES, writeStages } from "./workflow/test-stages.ts";

afterEach(() => mock.restore());
const makeRun = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: "r-1",
  project: "repo",
  workflow: "demo",
  workflowPath: "/abs/workflow.yaml",
  inputs: {},
  cwd: "/repos/demo",
  sessions: [],
  name: null,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: new Date().toISOString(),
  ...overrides,
});

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "yok-run-")));
const gitCmd = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const makeRepo = (): string => {
  const dir = tempDir();
  gitCmd(dir, "init", "-q", "-b", "main");
  gitCmd(
    dir,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  return dir;
};

const SWITCHING: ReadonlySet<AgentType> = new Set(["claude"]);

const WORKFLOW =
  'name: ok\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n';

// A run `yok run` saved in a fresh git repo, not yet initialized.
const savedRun = async (
  overrides: Partial<WorkflowRun> = {},
  storage: IStorage = memoryStorage(),
) => {
  const cwd = overrides.cwd ?? makeRepo();
  const workflowPath = join(cwd, "ok.yaml");
  writeFileSync(workflowPath, WORKFLOW);
  const addedAt = new Date().toISOString();
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  const run = makeRun({ cwd, workflowPath, ...overrides });
  await storage.runs.addRun(run);
  const init = (name: string, runId = run.id, extra: Partial<InitOptions> = {}) =>
    initializeRun({
      storage,
      runId,
      name,
      git: createGit(),
      log: noopLogger,
      modelSwitchAgents: SWITCHING,
      ...extra,
    });
  const events = () => storage.runs.readEvents(run.id);
  return { cwd, workflowPath, storage, run, init, events };
};

describe("initializeRun", () => {
  test("SC19: writes workflow.yaml, an empty artifacts/ and no state.json, stores one workflow.started event and a state with lastEventSeq 1 and the run's id, folder and running status, and names the run", async () => {
    const { cwd, workflowPath, storage, run, init, events: storedEvents } = await savedRun();

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    const dir = join(cwd, ".yok", "fix-login");
    expect(result.value.dir).toBe(dir);
    expect(readFileSync(join(dir, "workflow.yaml"), "utf8")).toBe(
      readFileSync(workflowPath, "utf8"),
    );
    const events = await storedEvents();
    expect(events).toMatchObject([
      { id: "workflow-started", type: "workflow.started", source: "orchestrate", seq: 1 },
    ]);
    expect(events[0]?.runId).toBe(run.id);
    expect(Math.abs(Date.now() - Date.parse(String(events[0]?.ts)))).toBeLessThan(1000);
    expect(result.value.state).toMatchObject({
      lastEventSeq: 1,
      runId: run.id,
      runName: "fix-login",
      runDir: dir,
      version: String(corePackage.version),
      status: "running",
      input: run.inputs,
      startedAt: events[0]?.ts,
    });
    expect((await storage.runs.findRun(run.id))?.name).toBe("fix-login");
    expect(await storage.runs.readState(run.id)).toEqual(result.value.state);
    expect(existsSync(join(dir, "state.json"))).toBe(false);
    expect(existsSync(join(dir, "artifacts"))).toBe(true);
  });

  test.each<
    [
      string,
      { threadId: string; channel?: string; user?: string } | undefined,
      string[],
      Record<string, string> | undefined,
    ]
  >([
    [
      "SC18: init given notifyThread 100.1 stores notification.thread.started before workflow.started, so state.notification.threadId is 100.1",
      { threadId: "100.1" },
      ["notification.thread.started", "workflow.started"],
      { provider: "slack", threadId: "100.1" },
    ],
    [
      "SC915: init given a Slack thread with channel C1 and requester U7 stores both beside the thread id, so state.notification names them",
      { threadId: "100.1", channel: "C1", user: "U7" },
      ["notification.thread.started", "workflow.started"],
      { provider: "slack", threadId: "100.1", channel: "C1", user: "U7" },
    ],
    [
      "SC19 (regression): init without notifyThread stores no thread event and leaves state.notification unset",
      undefined,
      ["workflow.started"],
      undefined,
    ],
  ])("%s", async (_, notifyThread, eventTypes, notification) => {
    const { init, events: storedEvents } = await savedRun();

    const result = await init("fix-login", undefined, notifyThread && { notifyThread });

    if (!result.ok) throw new Error(result.error);
    expect((await storedEvents()).map((event) => event.type)).toEqual(eventTypes);
    expect(result.value.state.notification).toEqual(notification);
  });

  test.each([
    [
      "the thread ts, its channel and the requester",
      { YOK_SLACK_THREAD: "100.1", SLACK_CHANNEL_ID: "C1", SLACK_MEMBER_ID: "U7" },
      { threadId: "100.1", channel: "C1", user: "U7" },
    ],
    [
      "only the thread ts when the channel and member are empty",
      { YOK_SLACK_THREAD: "100.1", SLACK_CHANNEL_ID: "", SLACK_MEMBER_ID: "" },
      { threadId: "100.1" },
    ],
    [
      "no thread without YOK_SLACK_THREAD",
      { SLACK_CHANNEL_ID: "C9", SLACK_MEMBER_ID: "U9" },
      undefined,
    ],
  ])("SC916: the thread init stores from a session env holds %s", (_case, env, expected) => {
    spyOn(sdkInternal, "processEnv").mockReturnValue({ ...process.env, ...env });
    expect(notifyThreadFromEnv()).toEqual(expected);
  });

  test("SC8: seeds activeSessions with the session yok run launched, without the mode its link names", async () => {
    const session = { agent: "claude", sessionId: "s1" } as const;
    const { init, storage, run } = await savedRun({
      sessions: [{ ...session, mode: "workflow" }],
    });

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.activeSessions).toEqual([session]);
    const stored = await storage.runs.readState(run.id);
    expect(stored?.activeSessions).toEqual([session]);
  });

  test("SC20: a second init, a bad name, and an unknown run are each refused", async () => {
    const { cwd, init, storage, workflowPath } = await savedRun();
    expect((await init("fix-login")).ok).toBe(true);

    expect(await init("fix-login-2")).toEqual({
      ok: false,
      error: "run r-1 is already initialized as fix-login",
    });

    await storage.runs.addRun(makeRun({ id: "r-2", cwd, workflowPath }));

    const badName = await init("Bad Name", "r-2");
    expect(badName.ok ? "" : badName.error).toContain("Bad Name");
    expect((await storage.runs.findRun("r-2"))?.name).toBeNull();

    expect(await init("fix-login", "r-missing")).toEqual({
      ok: false,
      error: "run r-missing not found",
    });
  });

  test("a taken name is refused with the old run's status, its node, and the command that reaches it", async () => {
    const { cwd, init, storage, run, workflowPath } = await savedRun();
    expect((await init("fix-login")).ok).toBe(true);
    const old = { id: run.id, cwd, name: "fix-login" };
    const opened = await nextStep(storage, old, agentAdapters);
    if (!opened.ok) throw new Error(opened.error);
    await storage.runs.addRun(makeRun({ id: "r-2", cwd, workflowPath }));

    expect(await init("fix-login", "r-2")).toEqual({
      ok: false,
      error: "run fix-login already exists (running, at a); attach with `yok attach fix-login`",
    });

    const failed = await appendRunEvent(storage, old, {
      type: "workflow.failed",
      payload: {},
      source: "test",
    });
    if (!failed.ok) throw new Error(failed.error);
    expect(await init("fix-login", "r-2")).toEqual({
      ok: false,
      error: "run fix-login already exists (failed, at a); resume it with `yok resume fix-login`",
    });
    expect((await storage.runs.findRun("r-2"))?.name).toBeNull();
  });

  test("a leftover .yok/dupe folder that no run row holds no longer blocks init of dupe", async () => {
    const { cwd, init, storage, workflowPath } = await savedRun();
    await storage.runs.addRun(makeRun({ id: "r-2", cwd, workflowPath }));
    mkdirSync(join(cwd, ".yok", "dupe"), { recursive: true });

    expect((await init("dupe", "r-2")).ok).toBe(true);
    expect((await storage.runs.findRun("r-2"))?.name).toBe("dupe");
  });

  test("SC220: init with a name a failed run of the same project holds is refused naming its status, and the new run stays unnamed with no state and no event", async () => {
    const { cwd, init, storage, workflowPath } = await savedRun({ id: "r-old" });
    const first = await init("feat-x", "r-old");
    if (!first.ok) throw new Error(first.error);
    const old = { id: "r-old", cwd, name: "feat-x" };
    const failed = await appendRunEvent(storage, old, {
      type: "workflow.failed",
      payload: {},
      source: "test",
    });
    if (!failed.ok) throw new Error(failed.error);
    rmSync(join(cwd, ".yok", "feat-x"), { recursive: true });
    await storage.runs.addRun(makeRun({ id: "r-new", cwd, workflowPath }));

    expect(await init("feat-x", "r-new")).toEqual({
      ok: false,
      error: "run feat-x already exists (failed); resume it with `yok resume feat-x`",
    });
    expect((await storage.runs.findRun("r-new"))?.name).toBeNull();
    expect(await storage.runs.readState("r-new")).toBeNull();
    expect(await storage.runs.readEvents("r-new")).toEqual([]);
  });

  test("SC20: a run whose repo has an invalid config is refused, leaving no run folder and no name", async () => {
    const { cwd, init, storage, run } = await savedRun();
    writeFileSync(join(cwd, "orchestrate.config.json"), JSON.stringify({ packages: {} }));

    const result = await init("fix-login");

    expect(result.ok ? "" : result.error).toContain('expected "version: 2"');
    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(false);
    expect((await storage.runs.findRun(run.id))?.name).toBeNull();
  });

  test("EH10 — init freezes the config's event handlers with absolute modules, so a later config edit changes nothing", async () => {
    const cwd = makeRepo();
    mkdirSync(join(cwd, "scripts"));
    writeFileSync(
      join(cwd, "scripts", "review-state.ts"),
      [
        "export const onReviewNote = (state, event) => ({ ...state, custom: { note: event.payload } });",
        "export const onOther = (state) => ({ ...state, custom: { other: true } });",
      ].join("\n"),
    );
    const config = (handler: string) =>
      writeFileSync(
        join(cwd, "orchestrate.config.json"),
        JSON.stringify({
          version: 2,
          eventHandlers: {
            "custom.review.note": [{ module: "scripts/review-state.ts", handler }],
          },
        }),
      );
    config("onReviewNote");
    const { init, run, storage } = await savedRun({ cwd });

    const result = await init("fix-login");
    if (!result.ok) throw new Error(result.error);
    config("onOther");
    const emitted = await emitRunEvent(
      { id: run.id, cwd, name: "fix-login" },
      { type: "custom.review.note", source: "test", payload: "looks good" },
      storage,
    );

    expect(result.value.state.eventHandlers).toEqual({
      "custom.review.note": [
        { module: join(cwd, "scripts", "review-state.ts"), handler: "onReviewNote" },
      ],
    });
    expect(emitted.ok).toBe(true);
    const state = await storage.runs.readState(run.id);
    expect(state?.custom).toEqual({ note: "looks good" });
  });

  const handlerConfig = (dir: string, file = "orchestrate.config.json"): string => {
    const path = join(dir, file);
    writeFileSync(join(dir, "handlers.ts"), "export const onNote = (state) => state;\n");
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        eventHandlers: { "custom.review.note": [{ module: "handlers.ts", handler: "onNote" }] },
      }),
    );
    return path;
  };

  test("a run in a linked worktree records the worktree's config in state.json and freezes its handlers against the worktree", async () => {
    const main = makeRepo();
    writeFileSync(join(main, "orchestrate.config.json"), JSON.stringify({ version: 2 }));
    const worktree = join(main, ".worktrees", "dev");
    gitCmd(main, "worktree", "add", "-q", "-b", "dev", worktree);
    const cwd = realpathSync(worktree);
    const path = handlerConfig(cwd);
    const { init } = await savedRun({ cwd });

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.config).toEqual({ path, root: cwd });
    expect(result.value.state.eventHandlers).toEqual({
      "custom.review.note": [{ module: join(cwd, "handlers.ts"), handler: "onNote" }],
    });
  });

  test("a run started with --config records that file, and its handlers resolve against the file's folder", async () => {
    const elsewhere = tempDir();
    const path = handlerConfig(elsewhere, "custom.json");
    const { init } = await savedRun({ config: path });

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.config).toEqual({ path, root: elsewhere });
    expect(result.value.state.eventHandlers["custom.review.note"]?.[0]?.module).toBe(
      join(elsewhere, "handlers.ts"),
    );
  });

  test("SC16: a run started with --skip a has a in its first state, so next skips it", async () => {
    const { init } = await savedRun({ skips: ["a"] });

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.skips).toEqual(["a"]);
  });

  test("a run whose checkout has no config records a null path, rooted at the checkout", async () => {
    const { cwd, init } = await savedRun();

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.config).toEqual({ path: null, root: cwd });
  });

  test("a run whose --config file is gone is refused, leaving no run folder", async () => {
    const missing = join(tempDir(), "gone.json");
    const { cwd, init } = await savedRun({ config: missing });

    const result = await init("fix-login");

    expect(result.ok ? "" : result.error).toContain(missing);
    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(false);
  });

  const subscriberConfig = (cwd: string, subscribers: object): void =>
    writeFileSync(
      join(cwd, "orchestrate.config.json"),
      JSON.stringify({ version: 2, subscribers }),
    );

  const flowWithSubscribers = (cwd: string, subscribers: string): string => {
    mkdirSync(join(cwd, "flows"));
    const path = join(cwd, "flows", "flow.yaml");
    writeFileSync(path, `${WORKFLOW}subscribers:\n${subscribers}`);
    return path;
  };

  test("SC107: init freezes config subscribers, then workflow subscribers, with absolute paths and defaults", async () => {
    const cwd = makeRepo();
    mkdirSync(join(cwd, "subscribers"));
    writeFileSync(join(cwd, "subscribers", "a.ts"), "export const run = () => null;\n");
    subscriberConfig(cwd, {
      "workflow.started": [{ name: "a", module: "subscribers/a.ts", handler: "run" }],
    });
    const workflowPath = flowWithSubscribers(
      cwd,
      "  workflow.started:\n    - { name: b, command: ./b.sh, blocking: false }\n",
    );
    writeFileSync(join(cwd, "flows", "b.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const { init } = await savedRun({ cwd, workflowPath });

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.subscribers).toEqual({
      "workflow.started": [
        {
          name: "a",
          blocking: true,
          timeoutSeconds: 20,
          module: join(cwd, "subscribers", "a.ts"),
          handler: "run",
        },
        {
          name: "b",
          blocking: false,
          timeoutSeconds: 60,
          command: "./b.sh",
          cwd: join(cwd, "flows"),
        },
      ],
    });
  });

  test("SC108: a run with no subscribers freezes none, and an appended event records no subscriber call", async () => {
    const { cwd, init, run, storage, events } = await savedRun();
    subscriberConfig(cwd, {});

    const result = await init("fix-login");
    if (!result.ok) throw new Error(result.error);
    const emitted = await emitRunEvent(
      { id: run.id, cwd, name: "fix-login" },
      { type: "custom.review.note", source: "test", payload: "looks good" },
      storage,
    );

    expect(result.value.state.subscribers).toEqual({});
    expect(emitted.ok).toBe(true);
    const types = (await events()).map((event) => event.type);
    expect(types).toEqual(["workflow.started", "custom.review.note"]);
  });

  test("SC109: init refuses a subscriber name the config and the workflow both give one event type", async () => {
    const cwd = makeRepo();
    subscriberConfig(cwd, { "workflow.started": [{ name: "a", command: "true" }] });
    const workflowPath = flowWithSubscribers(
      cwd,
      "  workflow.started:\n    - { name: a, command: 'true' }\n",
    );
    const { init } = await savedRun({ cwd, workflowPath });

    const result = await init("fix-login");

    expect(result).toEqual({
      ok: false,
      error:
        "subscribers for workflow.started: the config and the workflow name the same subscriber",
    });
    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(false);
  });

  test("init refuses a workflow with no nodes, since it reads the whole file, leaving no run folder", async () => {
    const { cwd, init, workflowPath } = await savedRun();
    writeFileSync(workflowPath, "name: ok\nnodes: []\n");

    await expect(init("fix-login")).rejects.toThrow("nodes:");
    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(false);
  });

  test("a storage that refuses to name the run after the folder is filled returns its error and leaves the folder, which may be the winner's", async () => {
    const { cwd, init, storage, run } = await savedRun();
    const taken = { ok: false, error: "run name fix-login is taken in project repo" } as const;
    const failing: IStorage = {
      ...storage,
      runs: { ...storage.runs, initRun: async () => taken },
    };

    expect(await init("fix-login", run.id, { storage: failing })).toEqual(taken);

    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(true);
    expect((await storage.runs.findRun(run.id))?.name).toBeNull();
  });

  test("an init whose start events fail after the name was claimed releases the name and folder, so a retry initializes the run", async () => {
    const { cwd, init, storage, run, events } = await savedRun();
    const busy: IStorage = {
      ...storage,
      runs: {
        ...storage.runs,
        appendEvent: async () => {
          throw new Error("database is locked");
        },
      },
    };

    await expect(init("fix-login", run.id, { storage: busy })).rejects.toThrow(
      "database is locked",
    );
    expect((await storage.runs.findRun(run.id))?.name).toBeNull();
    expect(await storage.runs.readState(run.id)).toBeNull();
    expect(existsSync(join(cwd, ".yok", "fix-login"))).toBe(false);

    const retried = await init("fix-login");

    expect(retried.ok).toBe(true);
    expect((await events()).map((event) => event.type)).toEqual(["workflow.started"]);
  });
});

describe("the notifier at init", () => {
  // The frozen notifier runs in a detached runner that inherits this environment; without these
  // keys it can never reach Slack.
  const SLACK_KEYS = [
    "SLACK_BOT_TOKEN",
    "SLACK_CHANNEL_ID",
    "SLACK_MEMBER_ID",
    "YOK_HOME",
  ] as const;
  const saved = Object.fromEntries(SLACK_KEYS.map((key) => [key, process.env[key]]));

  beforeEach(() => {
    for (const key of SLACK_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of SLACK_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const NOTIFIER_REF = {
    name: "notifier",
    blocking: false,
    timeoutSeconds: 60,
    module: NOTIFIER_MODULE,
    handler: "slack",
  };
  const notifierOnly = Object.fromEntries(NOTIFIER_EVENTS.map((type) => [type, [NOTIFIER_REF]]));
  const subscriberA = { name: "a", command: "true" };

  const notifierRun = async (config: object, workflowNotifier: string) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, "orchestrate.config.json"), JSON.stringify({ version: 2, ...config }));
    const workflowPath = join(cwd, "flow.yaml");
    writeFileSync(workflowPath, `${WORKFLOW}${workflowNotifier}`);
    // the notifier's detached runner inherits YOK_HOME and opens the same yok.db
    const home = tempDir();
    process.env.YOK_HOME = home;
    return savedRun({ cwd, workflowPath }, openStorage(home));
  };

  test.each([
    [
      "a config notifier lands after the config's own subscriber a on workflow.started",
      { notifier: {}, subscribers: { "workflow.started": [subscriberA] } },
      "",
      (cwd: string) => ({
        ...notifierOnly,
        "workflow.started": [
          { ...subscriberA, blocking: true, timeoutSeconds: 20, cwd },
          NOTIFIER_REF,
        ],
      }),
    ],
    [
      "a workflow's enabled: false turns the config's notifier off",
      { notifier: {} },
      "notifier: { enabled: false }\n",
      () => ({}),
    ],
    ["a workflow notifier alone turns it on", {}, "notifier: {}\n", () => notifierOnly],
  ])("SC209: %s", async (_label, config, workflowNotifier, expected) => {
    const { cwd, init } = await notifierRun(config, workflowNotifier);

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.subscribers).toEqual(expected(cwd));
  });

  const SAMSKARA_REF = {
    name: "samskara",
    blocking: false,
    timeoutSeconds: 300,
    module: "yok:samskara",
    handler: "upload",
  };
  const samskaraOnly = { "workflow.node.completed": [SAMSKARA_REF] };

  test.each([
    ["a config samskara block freezes the upload", { samskara: {} }, "", samskaraOnly],
    [
      "a workflow's enabled: false turns the config's samskara off",
      { samskara: {} },
      "samskara: { enabled: false }\n",
      {},
    ],
    ["a workflow samskara block alone turns it on", {}, "samskara: {}\n", samskaraOnly],
    ["no samskara block freezes nothing", {}, "", {}],
    [
      "with the notifier on too, the notifier comes first on workflow.node.completed",
      { notifier: {}, samskara: {} },
      "",
      {
        ...notifierOnly,
        "workflow.node.completed": [NOTIFIER_REF, SAMSKARA_REF],
      },
    ],
  ])("SC409: %s", async (_label, config, workflowSamskara, expected) => {
    const { init } = await notifierRun(config, workflowSamskara);

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.subscribers).toEqual(expected);
  });

  test("SC85: a frozen notifier subscriber names yok:notifier and slack, and SubscriberRefSchema takes only yok: names as built-ins", async () => {
    const { init } = await notifierRun({ notifier: {} }, "");

    const result = await init("fix-login");

    if (!result.ok) throw new Error(result.error);
    const refs = Object.values(result.value.state.subscribers ?? {}).flat();
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref).toMatchObject({ module: "yok:notifier", handler: "slack" });
      expect(SubscriberRefSchema.safeParse(ref).success).toBe(true);
    }
    const subscriber = { name: "x", blocking: true, timeoutSeconds: 5, handler: "slack" };
    expect(SubscriberRefSchema.safeParse({ ...subscriber, module: "notifier.ts" }).success).toBe(
      false,
    );
    expect(SubscriberRefSchema.safeParse({ ...subscriber, module: "other:notifier" }).success).toBe(
      false,
    );
  });

  test("SC213: a notifier with no Slack variables is a failed non-blocking call naming SLACK_BOT_TOKEN, and the run keeps running", async () => {
    const { cwd, init, storage, run, events } = await notifierRun({ notifier: {} }, "");
    expect(existsSync(join(cwd, ".env"))).toBe(false);

    const result = await init("fix-login");
    if (!result.ok) throw new Error(result.error);
    const notifierCall = async () =>
      (await events()).find((event) => event.type === "subscriber.called");
    const deadline = Date.now() + 5000;
    let call = await notifierCall();
    while (call === undefined && Date.now() < deadline) {
      await Bun.sleep(50);
      call = await notifierCall();
    }

    expect(call?.payload).toMatchObject({
      subscriber: "notifier",
      eventType: "workflow.started",
      blocking: false,
      status: "failed",
      error: { message: expect.stringContaining("SLACK_BOT_TOKEN") },
    });
    expect((await storage.runs.readState(run.id))?.status).toBe("running");
  });
});

const initializedRun = async () => {
  const context = await savedRun();
  const result = await context.init("fix-login");
  if (!result.ok) throw new Error(result.error);
  return context;
};

describe("resolveRun", () => {
  test("finds an initialized run by its name and folder, and refuses a name no run has", async () => {
    const { cwd, storage, run } = await initializedRun();

    expect(await resolveRun({ storage, root: cwd, name: "fix-login" })).toEqual({
      ok: true,
      value: { id: run.id, cwd, name: "fix-login" },
    });
    const missing = await resolveRun({ storage, root: cwd, name: "other" });
    expect(missing.ok ? "" : missing.error).toContain('no run named "other"');
  });

  test("finds a run started inside a linked worktree when named from the main checkout", async () => {
    const main = makeRepo();
    const worktree = join(main, ".worktrees", "dev");
    gitCmd(main, "worktree", "add", "-q", "-b", "dev", worktree);
    const context = await savedRun({ cwd: realpathSync(worktree) });
    const init = await context.init("fix-login");
    if (!init.ok) throw new Error(init.error);
    const root = await findRoot(worktree);
    if (!root.ok) throw new Error(root.error);

    const result = await resolveRun({
      storage: context.storage,
      root: root.value,
      name: "fix-login",
    });

    expect(result).toEqual({
      ok: true,
      value: { id: context.run.id, cwd: realpathSync(worktree), name: "fix-login" },
    });
  });

  test("SC27: a run whose folder was deleted is refused, and nothing is recreated", async () => {
    const { cwd, storage } = await initializedRun();
    rmSync(join(cwd, ".yok"), { recursive: true });

    const result = await resolveRun({ storage, root: cwd, name: "fix-login" });

    expect(result.ok ? "" : result.error).toContain("no longer exists");
    expect(existsSync(join(cwd, ".yok"))).toBe(false);
  });
});

describe("linkRunSession", () => {
  test("SC22: links a new agent session and refuses an unknown agent without changing the run", async () => {
    const { cwd, storage, run } = await initializedRun();
    const link = (agent: string, sessionId: string) =>
      linkRunSession({ storage, run: { id: run.id, cwd, name: "fix-login" }, agent, sessionId });

    expect(await link("codex", "s2")).toEqual({
      ok: true,
      value: [{ agent: "codex", sessionId: "s2" }],
    });

    const unknown = await link("gpt", "s3");
    expect(unknown.ok ? "" : unknown.error).toContain("agent");
    expect((await storage.runs.findRun(run.id))?.sessions).toEqual([
      { agent: "codex", sessionId: "s2" },
    ]);
  });

  test("SC22: refuses a session id that names a path, and links a uuid", async () => {
    const { cwd, storage, run } = await initializedRun();
    const link = (sessionId: string) =>
      linkRunSession({
        storage,
        run: { id: run.id, cwd, name: "fix-login" },
        agent: "claude",
        sessionId,
      });

    const traversal = await link("../../../outside/x");
    expect(traversal.ok ? "" : traversal.error).toContain("sessionId");
    expect((await storage.runs.findRun(run.id))?.sessions).toEqual([]);
    expect((await link("f147591e-1ac3-448d-9c41-e5b581e62bfa")).ok).toBe(true);
  });
});

describe("readStateKey", () => {
  const app = { path: "/repo", git: { branch: "b", baseBranch: "main", startSha: "a1b2" } };
  const state: State = {
    schemaVersion: 1,
    lastEventSeq: 0,
    runId: "r-1",
    runName: "feat-x",
    runDir: "/repo/.yok/feat-x",
    config: { path: null, root: "/repo" },
    version: "2.0.0",
    workflow: { name: "t", path: "workflow.yaml" },
    input: {},
    scope: null,
    startedAt: "2026-09-26T10:00:00Z",
    completedAt: null,
    status: "running",
    blockers: [],
    workspace: { type: "mono", path: "/repo", repositories: { app } },
    nodeRuns: {},
    activeSessions: [{ agent: "claude", sessionId: "A" }],
    tiers: null,
    eventHandlers: {},
    subscribers: {},
  };

  test("SC401: a dotted key reads the start commit, the whole repositories object, and a null completedAt as null", () => {
    expect(readStateKey(state, "workspace.repositories.app.git.startSha")).toEqual({
      ok: true,
      value: "a1b2",
    });
    expect(readStateKey(state, "workspace.repositories")).toEqual({ ok: true, value: { app } });
    expect(readStateKey(state, "completedAt")).toEqual({ ok: true, value: null });
  });

  test("SC402: workspace.nope is an error naming the key and the run", () => {
    expect(readStateKey(state, "workspace.nope")).toEqual({
      ok: false,
      error: "run feat-x has no workspace.nope in its state",
    });
  });

  test("SC403: status.length, activeSessions.0 and workspace.constructor read nothing, never a length, a session or a function", () => {
    for (const key of ["status.length", "activeSessions.0", "workspace.constructor"]) {
      expect(readStateKey(state, key).ok).toBe(false);
    }
  });
});

const tmux = (socket: string, ...args: string[]): string =>
  execFileSync("tmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();

const privateTmux = () => {
  const socket = `yok-init-${crypto.randomUUID()}`;
  tmux(socket, "new-session", "-d", "-s", "old-name", "sleep", "60");
  const path = tmux(socket, "display-message", "-p", "#{socket_path}");
  const pane = tmux(socket, "list-panes", "-a", "-F", "#{pane_id}");
  const spy = spyOn(sdkInternal, "processEnv").mockReturnValue({
    ...process.env,
    TMUX: `${path},1,0`,
    TMUX_PANE: pane,
  });
  const terminal = currentTerminal();
  spy.mockRestore();
  return { socket, terminal };
};

describe("terminal naming", () => {
  test("SC5: the name is AGENT-NAME- plus the last 4 characters of the run id", () => {
    expect(terminalName("codex", "fix-login", "r-1a2b3c4d")).toBe("codex-fix-login-3c4d");
  });

  test("SC3: init renames the pane's tmux session and records the name", async () => {
    const { socket, terminal } = privateTmux();
    try {
      const { storage, run, init } = await savedRun({ id: "r-1a2b3c4d" });

      const result = await init("fix-login", run.id, { terminal });

      expect(result.ok).toBe(true);
      expect(tmux(socket, "list-sessions", "-F", "#{session_name}")).toBe("claude-fix-login-3c4d");
      expect((await storage.runs.findRun(run.id))?.terminal).toBe("claude-fix-login-3c4d");
    } finally {
      killTmuxServer(socket);
    }
  });

  test("SC5: init names the tmux session after the run's first session's agent", async () => {
    const { socket, terminal } = privateTmux();
    try {
      const { run, init } = await savedRun({
        id: "r-1a2b3c4d",
        sessions: [{ agent: "codex", sessionId: "s1" }],
      });

      await init("fix-login", run.id, { terminal });

      expect(tmux(socket, "list-sessions", "-F", "#{session_name}")).toBe("codex-fix-login-3c4d");
    } finally {
      killTmuxServer(socket);
    }
  });

  const rule = "─".repeat(40);
  const claudeBox = (text: string) => `· Working… (3s)\n${rule}\n❯ ${text}\n${rule}`;
  // Codex keeps colors in its capture: a dim hint in an empty box, plain typed text
  const codexBox = (text: string) =>
    `• Working (3s • esc to interrupt)\n\x1b[1m›\x1b[0m ${text || "\x1b[2mAsk Codex to do anything\x1b[0m"}`;
  test.each<[string, "claude" | "codex" | "pi", string, boolean, (string | readonly string[])[]]>([
    [
      "a Claude pane with an empty input box gets /rename fix-login typed and submitted",
      "claude",
      claudeBox(""),
      false,
      ["/rename fix-login", ["Enter"]],
    ],
    [
      "a Claude pane whose box holds the user's text has it cleared for the /rename",
      "claude",
      claudeBox("half a th"),
      false,
      [["C-k", "C-u"], "/rename fix-login", ["Enter"]],
    ],
    [
      "a Codex pane whose box shows only its hint gets /rename fix-login typed and submitted",
      "codex",
      codexBox(""),
      false,
      ["/rename fix-login", ["Enter"]],
    ],
    [
      "a Codex pane whose text does not go when cleared gets no /rename typed after it",
      "codex",
      `${codexBox("half a th")}\n  GPT-6.1 Sol · ~/repo`,
      false,
      [["C-k", "C-u"]],
    ],
    [
      "a pi pane gets nothing typed: pi has no /rename and was named by --name at launch",
      "pi",
      "",
      false,
      [],
    ],
    [
      "a Claude pane that refuses the typed /rename gets no Enter",
      "claude",
      claudeBox(""),
      true,
      ["/rename fix-login"],
    ],
  ])("%s at init", async (_label, agent, screen, typingFails, expected) => {
    const typed: (string | readonly string[])[] = [];
    const ok = async () => ({ ok: true as const, value: undefined });
    const terminal: ITerminal = {
      ...({} as ITerminal),
      rename: ok,
      isAlive: async () => true,
      capture: async () => ({ ok: true, value: screen }),
      sendText: async (text) => {
        typed.push(text);
        return typingFails ? { ok: false, error: "pane closed" } : ok();
      },
      sendKeys: async (keys) => {
        typed.push(keys);
        return ok();
      },
    };
    const provider = agentProvider({
      agent,
      host: {} as ITerminalHost,
      log: noopLogger,
    });
    const { run, init } = await savedRun({ sessions: [{ agent, sessionId: "s1" }] });

    const result = await init("fix-login", run.id, { terminal, provider });

    expect(result.ok).toBe(true);
    expect(typed).toEqual(expected);
  });

  test.each<[string, ITerminal | undefined]>([
    ["SC4: init outside tmux", undefined],
    [
      "SC5: a rename that fails",
      { ...({} as ITerminal), rename: () => Promise.resolve({ ok: false, error: "no such pane" }) },
    ],
    [
      "SC5: a rename that throws",
      { ...({} as ITerminal), rename: () => Promise.reject(new Error("timed out after 10s")) },
    ],
  ])(
    "%s leaves the terminal name alone, and init succeeds with its run folder",
    async (_label, terminal) => {
      const { storage, run, init } = await savedRun({ terminal: "old" });

      const result = await init("fix-login", run.id, terminal === undefined ? {} : { terminal });

      expect(result.ok).toBe(true);
      expect(existsSync(result.ok ? result.value.dir : "")).toBe(true);
      expect((await storage.runs.findRun(run.id))?.terminal).toBe("old");
    },
  );
});

const CLAUDE_TIERS: ResolvedTiers = {
  default: "deep",
  models: {
    fast: { model: "claude-sonnet-5-6" },
    deep: { model: "claude-opus-5-6", effort: "high" },
  },
};

// a run and the storage it is kept in
type StagedRef = RunRef & Readonly<{ storage: IStorage }>;

type StagedRunOptions = Partial<{
  tiers: ResolvedTiers | null;
  config: object;
  header: string;
  source: WorkflowRun["source"];
}>;

// An initialized run of NODES registered with TIERS, with the demo stages under stages/, the
// config CONFIG and HEADER at the top of its workflow.
const stagedRun = async (nodes: string, options: StagedRunOptions = {}) => {
  const { tiers = CLAUDE_TIERS, config = {}, header = "", source } = options;
  const { cwd, workflowPath, init, run, storage } = await savedRun({
    tiers,
    ...(source === undefined ? {} : { source }),
  });
  writeStages(join(cwd, "stages"), {
    ...DEMO_STAGES,
    odd: { tier: "balanced" },
    other: { tier: "turbo" },
  });
  writeFileSync(workflowPath, `name: ok\n${header}nodes:\n${nodes}`);
  writeFileSync(join(cwd, "orchestrate.config.json"), JSON.stringify({ version: 2, ...config }));
  const result = await init("tiered");
  const ref: StagedRef = { id: run.id, cwd, name: "tiered", storage };
  return { cwd, result, ref };
};

const stageNode = (id: string, stage: string) =>
  `  - { id: ${id}, type: agent, stage: stages/${stage}, input: {} }\n`;

describe("initializeRun with tiers", () => {
  test("writes the registry run's tiers to state.json as they are, though the config on disk now maps fast to haiku-x and defaults to it", async () => {
    const config = {
      agents: { claude: { tiers: { default: "fast", models: { fast: { model: "haiku-x" } } } } },
    };
    const { result, ref } = await stagedRun(stageNode("make", "producer"), { config });

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.tiers).toEqual(CLAUDE_TIERS);
    expect((await ref.storage.runs.readState(ref.id))?.tiers).toEqual(CLAUDE_TIERS);
  });

  test.each<[string, string, StagedRunOptions, string]>([
    [
      "stages that declare tiers balanced and, inside a loop, turbo, though the config maps both,",
      `${stageNode("a", "odd")}  - id: fix
    type: loop
    until: "{{ true }}"
    maxIterations: 2
    input: {}
    nodes:
  ${stageNode("b", "other")}`,
      {
        config: {
          agents: {
            claude: { tiers: { models: { balanced: { model: "b-x" }, turbo: { model: "t-x" } } } },
          },
        },
      },
      'stages/odd has tier "balanced", stages/other has tier "turbo"; the claude tiers are fast, deep',
    ],
    [
      "a prompt agent node in a switch case that declares tier: turbo",
      `  - id: pick
    type: switch
    expression: "{{ true }}"
    input: {}
    cases:
      - id: yes
        value: true
        nodes:
          - { id: ask, type: agent, prompt: hi, input: {}, tier: turbo }
`,
      {},
      'ask has tier "turbo"; the claude tiers are fast, deep',
    ],
    ...(["group", "parallel"] as const).map((type): [string, string, StagedRunOptions, string] => [
      `a prompt agent node in a ${type} that declares tier: turbo`,
      `  - id: prep
    type: ${type}
    nodes:
      - { id: ask, type: agent, prompt: hi, input: {}, tier: turbo }
`,
      {},
      'ask has tier "turbo"; the claude tiers are fast, deep',
    ]),
  ])(
    "a claude run with %s fails against its registered tiers, naming them, and leaves no run folder",
    async (_label, nodes, options, error) => {
      const { cwd, result } = await stagedRun(nodes, options);

      expect(result).toEqual({ ok: false, error });
      expect(existsSync(join(cwd, ".yok", "tiered"))).toBe(false);
    },
  );

  test.each<[string, string, StagedRunOptions, ResolvedTiers | null]>([
    [
      "a node tier: deep over a stage tier balanced nothing maps inits, since the node's tier wins",
      "  - { id: a, type: agent, stage: stages/odd, input: {}, tier: deep }\n",
      {},
      CLAUDE_TIERS,
    ],
    [
      "a claude run registered with no tiers inits with a stage tier nothing maps, and state.json holds no tiers",
      stageNode("a", "odd"),
      { tiers: null },
      null,
    ],
    [
      "a codex run, which never switches models, inits with a stage tier it has no model for",
      stageNode("a", "odd"),
      { header: "agent: codex\n" },
      CLAUDE_TIERS,
    ],
  ])("%s", async (_label, nodes, options, tiers) => {
    const { result } = await stagedRun(nodes, options);

    if (!result.ok) throw new Error(result.error);
    expect(result.value.state.tiers).toEqual(tiers);
  });
});

describe("nextStep with stage tiers", () => {
  test.each<[string, string, string, Parameters<typeof stagedRun>[1]]>([
    [
      "SC17: next on a Codex run with a fast model mapped for codex hands out the stage",
      "make",
      "quick",
      {
        tiers: {
          default: "deep",
          models: { deep: { model: "gpt-x" }, fast: { model: "gpt-mini" } },
        },
        header: "agent: codex\n",
      },
    ],
    [
      "a Claude run launched on its default deep tier hands out its first deep stage",
      "think",
      "thinker",
      undefined,
    ],
    [
      "a Claude run registered with no tiers hands out its fast stage",
      "make",
      "quick",
      { tiers: null },
    ],
  ])("%s, never a model step", async (_, nodeId, tier, options) => {
    const { ref } = await stagedRun(stageNode(nodeId, tier), options);

    const reply = await nextStep(ref.storage, ref, agentAdapters);

    expect(reply).toMatchObject({
      ok: true,
      value: { kind: "steps", steps: [{ kind: "stage", nodeId }] },
    });
  });

  test("SC16, SC22: a fast stage on a run whose tiers map fast to sonnet-y gets a model step for sonnet-y, logged as orchestrate.next, and once applied the stage", async () => {
    const tiers = {
      ...CLAUDE_TIERS,
      models: { ...CLAUDE_TIERS.models, fast: { model: "sonnet-y" } },
    };
    const { ref } = await stagedRun(stageNode("make", "quick"), { tiers });

    const first = await nextStep(ref.storage, ref, agentAdapters);
    expect(first).toEqual({
      ok: true,
      value: { kind: "model", nodeId: "make", model: "sonnet-y" },
    });
    const events = await ref.storage.runs.readEvents(ref.id);
    expect(events.at(-1)).toMatchObject({
      type: "orchestrate.next",
      payload: { output: { kind: "model", nodeId: "make", model: "sonnet-y" } },
    });
    const requestSeq = events.find((event) => event.type === "workflow.model.requested")?.seq;
    const applied = await appendRunEvent(ref.storage, ref, {
      type: "workflow.model.applied",
      source: "orchestrate",
      payload: { requestSeq: requestSeq ?? 0, node: "make", model: "sonnet-y", applied: true },
    });
    expect(applied.ok).toBe(true);

    expect(await nextStep(ref.storage, ref, agentAdapters)).toMatchObject({
      ok: true,
      value: { kind: "steps", steps: [{ kind: "stage", nodeId: "make" }] },
    });
  });
  test("SC7: next on a Claude run replies to a fast subagent stage with its tier and no model step", async () => {
    const { ref } = await stagedRun(
      "  - { id: make, type: agent, stage: stages/quick, input: {}, mode: subagent }\n",
    );

    const step = await nextSingleStep(ref);

    expect(step).toMatchObject({ kind: "stage", nodeId: "make", mode: "subagent", tier: "fast" });
    expect(step).not.toHaveProperty("model");
  });

  test("SC8: next on a Codex run replies to a subagent stage with mode: inline", async () => {
    const { ref } = await stagedRun(
      "  - { id: make, type: agent, stage: stages/quick, input: {}, mode: subagent }\n",
      { header: "agent: codex\n" },
    );

    const step = await nextSingleStep(ref);

    expect(step).toMatchObject({ kind: "stage", nodeId: "make", mode: "inline" });
    expect(step).not.toHaveProperty("tier");
  });
});

const execNode = (id: string, extra = "") =>
  `  - { id: ${id}, type: exec, runtime: sh, script: "true", input: {}${extra} }\n`;

// A parallel block p holding NODES, written as top-level node lines.
const sideBySide = (nodes: string): string =>
  `  - id: p\n    type: parallel\n    nodes:\n${nodes.replaceAll(/^ {2}/gm, "      ")}`;

// The one step a `next` reply hands out.
const nextSingleStep = async (ref: StagedRef) => {
  const reply = await nextStep(ref.storage, ref, agentAdapters);
  if (!reply.ok || reply.value.kind !== "steps") throw new Error(JSON.stringify(reply));
  const [step, ...rest] = reply.value.steps;
  if (step === undefined || rest.length > 0) throw new Error(JSON.stringify(reply));
  return step;
};

// Records the step completed, as `orchestrate exec` would; parents are the containers around it.
const completeStep = async (
  ref: StagedRef,
  step: Readonly<{ nodeId: string; nodeRunId: string }>,
  parents: readonly string[] = [],
): Promise<void> => {
  const placed = parents.length === 0 ? {} : { parents: [...parents] };
  const ended = await appendRunEvent(ref.storage, ref, {
    type: "workflow.node.completed",
    source: "orchestrate",
    nodeId: step.nodeId,
    nodeRunId: step.nodeRunId,
    payload: { nodeType: "exec", attempts: 1, output: {}, ...placed },
  });
  if (!ended.ok) throw new Error(ended.error);
};

describe("nextStep with parallel nodes", () => {
  test("SC6: an exec, a subagent stage and an inline stage side by side after the completed a go out in one steps reply, ordered exec, subagent, inline", async () => {
    const { ref } = await stagedRun(
      `${execNode("a")}${sideBySide(`  - { id: inline, type: agent, stage: stages/plain, input: {} }
  - { id: sub, type: agent, stage: stages/delegated, input: {} }
${execNode("run")}`)}`,
    );
    await completeStep(ref, await nextSingleStep(ref));

    const reply = await nextStep(ref.storage, ref, agentAdapters);

    if (!reply.ok || reply.value.kind !== "steps") throw new Error(JSON.stringify(reply));
    expect(reply.value.steps).toMatchObject([
      { kind: "exec", nodeId: "run" },
      { kind: "stage", nodeId: "sub", mode: "subagent" },
      { kind: "stage", nodeId: "inline", mode: "inline" },
    ]);
  });

  test("on a Codex run, b and c, side by side after the completed a, go out one per next", async () => {
    const { ref } = await stagedRun(
      `${execNode("a")}${sideBySide(execNode("b") + execNode("c"))}`,
      { header: "agent: codex\n" },
    );
    await completeStep(ref, await nextSingleStep(ref));

    expect(await nextSingleStep(ref)).toMatchObject({ kind: "exec", nodeId: "b" });
  });

  test("exec d, handed out alone once b completes while the inline stage c beside its lane is still open, runs in the background", async () => {
    const { ref } = await stagedRun(
      `${execNode("a")}${sideBySide(`  - id: g
    type: group
    nodes:
${execNode("b").replace("  ", "      ")}${execNode("d").replace("  ", "      ")}  - { id: c, type: agent, stage: stages/plain, input: {} }
`)}`,
    );
    await completeStep(ref, await nextSingleStep(ref));
    const second = await nextStep(ref.storage, ref, agentAdapters);
    if (!second.ok || second.value.kind !== "steps") throw new Error(JSON.stringify(second));
    const b = second.value.steps.find(({ nodeId }) => nodeId === "b");
    if (b === undefined) throw new Error(JSON.stringify(second));
    await completeStep(ref, b, ["p", "g"]);

    expect(await nextSingleStep(ref)).toMatchObject({
      kind: "exec",
      nodeId: "d",
      mode: "background",
    });
  });

  test("SC12: an exec handed out alone with nothing open keeps its own mode, and two execs handed out together each run in the background", async () => {
    const { ref } = await stagedRun(`${execNode("a")}${sideBySide(execNode("b") + execNode("c"))}`);

    const first = await nextSingleStep(ref);
    expect(first).toMatchObject({ kind: "exec", nodeId: "a", mode: "inline" });
    await completeStep(ref, first);
    const second = await nextStep(ref.storage, ref, agentAdapters);

    expect(second).toMatchObject({
      ok: true,
      value: {
        kind: "steps",
        steps: [
          { kind: "exec", nodeId: "b", mode: "background" },
          { kind: "exec", nodeId: "c", mode: "background" },
        ],
      },
    });
  });
});

describe("addSkip", () => {
  test("a next that starts b between the skip's check and its write leaves b unskipped and the skip refused", async () => {
    const { ref } = await stagedRun(execNode("a") + execNode("b"));
    await completeStep(ref, await nextSingleStep(ref));
    let raced = false;
    const racing: IStorage = {
      ...ref.storage,
      runs: {
        ...ref.storage.runs,
        readEvents: async (runId, afterSeq) => {
          const events = await ref.storage.runs.readEvents(runId, afterSeq);
          if (raced) return events;
          raced = true;
          await nextSingleStep(ref);
          return events;
        },
      },
    };

    const skipped = await addSkip(racing, ref, "b");

    expect(skipped).toMatchObject({
      ok: false,
      error: expect.stringContaining("b has already started"),
    });
    expect((await syncState(ref.storage, ref.id))?.skips ?? []).toEqual([]);
  });

  test("a loop's fixer, skipped by its when on pass 1, takes a skip for the later passes while review runs", async () => {
    const { ref } = await stagedRun(`  - id: l
    type: loop
    until: "{{ iteration.index == iteration.max }}"
    maxIterations: 2
    nodes:
${execNode("fixer", ', when: "{{ iteration.index > 1 }}"').replaceAll(/^ {2}/gm, "      ")}${execNode("review").replaceAll(/^ {2}/gm, "      ")}`);
    expect(await nextSingleStep(ref)).toMatchObject({ nodeId: "review" });

    const skipped = await addSkip(ref.storage, ref, "l.fixer");

    expect(skipped).toEqual({ ok: true, value: { skips: ["l.fixer"] } });
  });

  test("SC4: a skip of a is accepted once its only reader b is already skipped, and refused while b still runs", async () => {
    const reader = `  - { id: b, type: exec, runtime: sh, script: "true", input: { seen: "{{ nodes.a.output }}" } }\n`;
    const nodes = execNode("a") + reader + execNode("c");
    const { ref } = await stagedRun(nodes);
    const fresh = (await stagedRun(nodes)).ref;

    await addSkip(ref.storage, ref, "b");
    const afterReader = await addSkip(ref.storage, ref, "a");
    const alone = await addSkip(fresh.storage, fresh, "a");

    expect(afterReader).toEqual({ ok: true, value: { skips: ["b", "a"] } });
    expect(alone).toMatchObject({
      ok: false,
      error: expect.stringContaining("b reads nodes.a.output"),
    });
  });
});

describe("allowQuestion", () => {
  test.each([
    ["started through the API", "api", true],
    ["started by a trigger, which no one is attached to answer", "trigger", false],
  ] as const)(
    "a run %s opens the gate for its running agent step: %p",
    async (_name, source, opens) => {
      const { ref } = await stagedRun(stageNode("fix", "producer"), { source });
      await nextSingleStep(ref);

      const opened = await allowQuestion(ref.storage, ref, "askUser: 03");

      expect(opened.ok).toBe(opens);
      if (!opened.ok) expect(opened.error).toContain("started by a trigger");
      const state = await ref.storage.runs.readState(ref.id);
      expect(state?.questionAllowed !== undefined).toBe(opens);
    },
  );
});

describe("reportProgress", () => {
  const progressEvents = async (ref: StagedRef) =>
    (await ref.storage.runs.readEvents(ref.id)).filter(
      (event) => event.type === "workflow.node.progressed",
    );

  test("a stage in a loop that reports on both rounds stores each trimmed line under its own node run, with the stage and the loop as parent, and leaves the run's state as it was", async () => {
    const { ref } = await stagedRun(`  - id: l
    type: loop
    until: "{{ iteration.index == iteration.max }}"
    maxIterations: 2
    nodes:
${stageNode("build", "plain").replaceAll(/^ {2}/gm, "      ")}`);
    const first = await nextSingleStep(ref);
    const readFolded = async () => ({
      ...(await ref.storage.runs.readState(ref.id)),
      lastEventSeq: null,
    });
    const before = await readFolded();

    const reported = await reportProgress(
      ref.storage,
      ref,
      first.nodeRunId,
      " Phase 1 of 2 done\n",
    );

    expect(reported).toEqual({
      ok: true,
      value: { nodeRunId: first.nodeRunId, text: "Phase 1 of 2 done" },
    });
    expect(await readFolded()).toEqual(before);
    await completeStep(ref, first, ["l"]);
    const second = await nextSingleStep(ref);
    await reportProgress(ref.storage, ref, second.nodeRunId, "Phase 2 of 2 done");
    expect(second.nodeRunId).not.toBe(first.nodeRunId);
    expect(await progressEvents(ref)).toMatchObject([
      {
        nodeId: "build",
        nodeRunId: first.nodeRunId,
        stage: "plain",
        payload: { text: "Phase 1 of 2 done", parents: ["l"] },
      },
      {
        nodeId: "build",
        nodeRunId: second.nodeRunId,
        stage: "plain",
        payload: { text: "Phase 2 of 2 done", parents: ["l"] },
      },
    ]);
  });

  test("a top-level prompt-only agent node's line carries no stage and no parents", async () => {
    const { ref } = await stagedRun("  - { id: ask, type: agent, prompt: look, input: {} }\n");
    const { nodeRunId } = await nextSingleStep(ref);

    await reportProgress(ref.storage, ref, nodeRunId, "Read the logs");

    const [event] = await progressEvents(ref);
    expect(event).toMatchObject({ nodeId: "ask", nodeRunId });
    expect(event).not.toHaveProperty("stage");
    expect(event?.payload).toEqual({ text: "Read the logs" });
  });

  test.each([
    ["blank", "  \n", "is empty"],
    ["201 characters long", "a".repeat(201), "over 200 characters"],
    ["on two lines", "one\ntwo", "more than one line"],
  ])("a line that is %s is refused and not stored", async (_name, text, reason) => {
    const { ref } = await stagedRun(stageNode("build", "plain"));
    const { nodeRunId } = await nextSingleStep(ref);

    const reported = await reportProgress(ref.storage, ref, nodeRunId, text);

    expect(reported).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
    expect(await progressEvents(ref)).toEqual([]);
  });

  test("a line's files and links are stored on its event, and a file outside artifacts/ or a link that is not https is refused and stores nothing", async () => {
    const { ref } = await stagedRun(stageNode("review", "plain"));
    const { nodeRunId } = await nextSingleStep(ref);
    const attached = {
      files: ["artifacts/review.md"],
      links: [{ name: "PR #7", url: "https://github.com/a/b/pull/7" }],
    };

    const reported = await reportProgress(ref.storage, ref, nodeRunId, "Report written", attached);
    const refused = await Promise.all(
      [
        { files: ["../secrets.md"] },
        { files: ["scratch/notes.md"] },
        { links: [{ name: "app", url: "http://localhost:3000" }] },
      ].map((bad) => reportProgress(ref.storage, ref, nodeRunId, "Report written", bad)),
    );

    expect(reported).toEqual({
      ok: true,
      value: { nodeRunId, text: "Report written", ...attached },
    });
    expect(refused.map((reply) => reply.ok)).toEqual([false, false, false]);
    expect((await progressEvents(ref)).map((event) => event.payload)).toEqual([
      { text: "Report written", ...attached },
    ]);
  });

  test("an unknown node run, a finished one and a running exec node's are each refused by id, and nothing is stored", async () => {
    const { ref } = await stagedRun(stageNode("build", "plain") + execNode("check"));
    const build = await nextSingleStep(ref);
    await completeStep(ref, build);
    const check = await nextSingleStep(ref);

    for (const [nodeRunId, reason] of [
      ["nr-unknown", "not the step this run is running"],
      [build.nodeRunId, "not the step this run is running"],
      [check.nodeRunId, "node of type exec"],
    ] as const) {
      const reported = await reportProgress(ref.storage, ref, nodeRunId, "Still going");
      expect(reported).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
      expect(reported.ok ? "" : reported.error).toContain(nodeRunId);
    }

    expect(await progressEvents(ref)).toEqual([]);
  });
});
