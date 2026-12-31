import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentType,
  type IAgentProvider,
  type IStorage,
  type ITerminal,
  type LaunchOptions,
  noopLogger,
  type ResetWait,
  type Result,
  type RunRef,
  runDirOf,
  type WorkflowRun,
} from "@yok/sdk";
import { appendRunEvent, memoryStorage, withStorage } from "@yok/sdk/internal";
import { runAutoResume } from "./auto-resume.ts";
import { initializedRun, orchestrate, tempDir, tempRepo } from "./test-orchestrate.ts";

// a run and the storage it is kept in
type StoredRun = RunRef & Readonly<{ storage: IStorage }>;

const setUp = async (row: Partial<WorkflowRun> = {}) => {
  // a checkout with the run's workflow, for the env a restart loads
  const cwd = tempRepo();
  const storage = memoryStorage();
  const createdAt = new Date().toISOString();
  await storage.projects.add("repo", {
    path: cwd,
    addedBy: { channel: "cli" },
    addedAt: createdAt,
  });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "feature",
    workflowPath: join(cwd, "workflow.yaml"),
    inputs: {},
    sessions: [],
    name: "feat-x",
    terminal: null,
    config: null,
    tiers: null,
    createdAt,
    ...row,
  });
  const run: StoredRun = { id: "r-1", cwd, name: "feat-x", storage };
  mkdirSync(runDirOf(cwd, "feat-x"), { recursive: true });
  writeFileSync(
    join(runDirOf(cwd, "feat-x"), "workflow.yaml"),
    "name: t\nnodes:\n  - { id: plan, type: agent, prompt: p, input: {} }\n",
  );
  return { run };
};

type Stop = Readonly<{ sessionId?: string; agent?: AgentType }>;

const stopReached = async (
  run: StoredRun,
  type: string,
  payload: Readonly<Record<string, string | boolean>>,
): Promise<string> => {
  const stored = await appendRunEvent(run.storage, run, { type, source: "hooks", payload });
  if (!stored.ok) throw new Error(stored.error);
  return stored.value.event.id;
};

const limitReached = (
  run: StoredRun,
  message: string,
  { sessionId = "s1", agent = "claude" }: Stop = {},
) => stopReached(run, "agent.limit.reached", { agent, sessionId, error: "rate_limit", message });

const errorReached = (
  run: StoredRun,
  { sessionId = "s1", agent = "claude", progressed = false }: Stop & { progressed?: boolean } = {},
) =>
  stopReached(run, "agent.error.reached", {
    agent,
    sessionId,
    error: "server_error",
    message: "API Error: Connection lost mid-response",
    progressed,
  });

// What agent.stopped carries for an API error: the error, without the progress the hook read.
const ERROR_STOPPED = {
  agent: "claude",
  sessionId: "s1",
  error: "server_error",
  message: "API Error: Connection lost mid-response",
};

const turnEnded = (run: StoredRun) =>
  appendRunEvent(run.storage, run, {
    type: "hooks.stop.called",
    source: "hooks",
    payload: {
      agent: "claude",
      sessionId: "s1",
      touchedRun: null,
      decision: "allow",
      reason: "run-finished",
      blockStreak: 0,
    },
  });

const errorResumed = (run: StoredRun, errorEventId: string) =>
  stopReached(run, "agent.error.resumed", { sessionId: "s1", errorEventId });

const unused = () => Promise.reject(new Error("unused"));

// The wait hands this to the agent, and reads it only for a draft before a restart.
const TERMINAL: ITerminal = {
  sendText: unused,
  sendKeys: unused,
  capture: async () => ({ ok: true, value: "" }),
  isAlive: unused,
  kill: unused,
  rename: unused,
  respawn: unused,
  attachCommand: () => [],
};

type Relaunch = { terminal: ITerminal; sessionId: string; options: LaunchOptions };
type Seen = {
  waits: { terminal: ITerminal; message: string }[];
  sent: { text: string; inbox: string | undefined }[];
  relaunches: Relaunch[];
};

const RELAUNCHED: Result<void> = { ok: true, value: undefined };

// An agent whose reset reading, prompt answer and relaunch are given, recording what it was asked.
const fakeAgent = (
  reset: ResetWait | null,
  answer: "sent" | "not-ready" | "failed" = "sent",
  relaunched: () => Promise<Result<void>> = async () => RELAUNCHED,
): { agent: IAgentProvider; seen: Seen } => {
  const seen: Seen = { waits: [], sent: [], relaunches: [] };
  const agent: IAgentProvider = {
    type: "claude",
    skillPrefix: "/",
    checks: [],
    launch: unused,
    relaunch: async (terminal, sessionId, options) => {
      seen.relaunches.push({ terminal, sessionId, options });
      return relaunched();
    },
    prompt: unused,
    sendMessage: async (_terminal, text, inbox) => {
      seen.sent.push({ text, inbox });
      return answer === "failed"
        ? { ok: false, error: "tmux capture failed" }
        : { ok: true, value: answer };
    },
    readScreen: unused,
    stop: unused,
    run: unused,
    limitResetWait: async (terminal, message) => {
      seen.waits.push({ terminal, message });
      return reset;
    },
  };
  return { agent, seen };
};

let onSleep: () => Promise<void> = async () => {};

beforeEach(() => {
  let now = Date.parse("2026-10-01T13:00:00Z");
  setSystemTime(new Date(now));
  onSleep = async () => {};
  spyOn(Bun, "sleep").mockImplementation(async (ms) => {
    now += Number(ms);
    setSystemTime(new Date(now));
    await onSleep();
  });
});

afterEach(() => {
  setSystemTime();
  mock.restore();
});

const eventsOf = async (run: StoredRun) => run.storage.runs.readEvents(run.id);
const payloadOf = async (run: StoredRun, type: string) =>
  (await eventsOf(run)).find((event) => event.type === type)?.payload;
const payloadsOf = async (run: StoredRun, type: string) =>
  (await eventsOf(run)).filter((event) => event.type === type).map((event) => event.payload);
const payloadsById = async (run: StoredRun, ids: readonly string[]) =>
  (await eventsOf(run)).filter((event) => ids.includes(event.id)).map((event) => event.payload);

const HOUR = 3_600_000;
const LAUNCH = { cwd: "/repo", orchestrateArgv: ["/o.ts"], pluginDir: "/plugin-repo" };
const HOME = mkdtempSync(join(tmpdir(), "yok-home-"));
const ERROR_NOTE =
  "Your last turn on yok run feat-x stopped on an API error. Carry on with the work from where you left off.";
const TOLD = [{ text: ERROR_NOTE, inbox: undefined }];
const NOTE =
  "You were stopped by a usage limit on yok run feat-x and Claude was restarted. Background helpers and background shells you started are gone, and notifications they queued may be lost. Check each helper's output, restart any that did not finish, then carry on with the workflow.";

// What Claude does once it restarts on the session: run its SessionStart hook with source resume.
const restarted = async (run: StoredRun): Promise<Result<void>> => {
  await appendRunEvent(run.storage, run, {
    type: "hooks.session-start.called",
    source: "hooks",
    payload: { agent: "claude", sessionId: "s1", source: "resume" },
  });
  return RELAUNCHED;
};

const waitWith = (run: StoredRun, eventId: string, agent: IAgentProvider) =>
  runAutoResume({
    storage: run.storage,
    run,
    sessionId: "s1",
    eventId,
    agents: { claude: agent },
    terminal: TERMINAL,
    launch: LAUNCH,
    home: HOME,
    log: noopLogger,
  });

describe("runAutoResume", () => {
  test.each<[string, ResetWait | null, string]>([
    ["message", { ms: 2 * HOUR, from: "message" }, "2026-10-01T15:00:00.000Z"],
    ["screen", { ms: 3 * HOUR, from: "screen" }, "2026-10-01T16:00:00.000Z"],
    ["fallback", null, "2026-10-01T13:15:00.000Z"],
  ])(
    "SC11: a reset read from the %s sets resumeAt, and once it passes Claude is restarted on the session",
    async (from, reset, resumeAt) => {
      const { run } = await setUp();
      const limitEventId = await limitReached(run, "You've hit your limit");
      const { agent, seen } = fakeAgent(reset, "sent", () => restarted(run));

      await waitWith(run, limitEventId, agent);

      expect(seen.waits).toEqual([{ terminal: TERMINAL, message: "You've hit your limit" }]);
      expect(await payloadOf(run, "agent.limit.waiting")).toEqual({
        sessionId: "s1",
        limitEventId,
        resumeAt,
        from,
      });
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(resumeAt));
      expect(seen.sent).toEqual([]);
      expect(seen.relaunches.map((relaunch) => relaunch.sessionId)).toEqual(["s1"]);
      expect(await payloadOf(run, "agent.limit.resumed")).toEqual({
        sessionId: "s1",
        limitEventId,
      });
    },
  );

  test("a usage limit at its reset restarts Claude on the session with --resume, the note as its first message, the run's current model and YOK_RUN_ID, and agent.limit.resumed follows its SessionStart", async () => {
    const { run } = await setUp();
    const record = async (
      type: string,
      payload: Readonly<Record<string, string | number | boolean>>,
    ) => {
      const stored = await appendRunEvent(run.storage, run, {
        type,
        source: "orchestrate",
        payload,
      });
      if (!stored.ok) throw new Error(stored.error);
      return stored.value.event.seq;
    };
    const request = { node: "think", model: "opus-x", effort: "high" };
    const requestSeq = await record("workflow.model.requested", request);
    await record("workflow.model.applied", { ...request, requestSeq, applied: true });
    const limitEventId = await limitReached(run, "You've hit your limit");
    let resumedAtRelaunch: unknown = "unread";
    const { agent, seen } = fakeAgent({ ms: HOUR, from: "message" }, "sent", async () => {
      resumedAtRelaunch = await payloadOf(run, "agent.limit.resumed");
      return restarted(run);
    });

    await waitWith(run, limitEventId, agent);

    expect(seen.relaunches).toHaveLength(1);
    expect(seen.relaunches[0]?.terminal).toBe(TERMINAL);
    expect(seen.relaunches[0]?.sessionId).toBe("s1");
    expect(seen.relaunches[0]?.options).toMatchObject({
      ...LAUNCH,
      resume: true,
      prompt: NOTE,
      name: "feat-x",
      model: "opus-x",
      effort: "high",
      env: { YOK_RUN_ID: "r-1" },
    });
    expect(seen.sent).toEqual([]);
    expect(resumedAtRelaunch).toBeUndefined();
    expect(await payloadOf(run, "agent.limit.resumed")).toEqual({ sessionId: "s1", limitEventId });
    expect(await payloadOf(run, "agent.stopped")).toBeUndefined();
  });

  test.each([
    ["a relaunch that fails", async (): Promise<Result<void>> => ({ ok: false, error: "no pane" })],
    ["a restart with no SessionStart within 60 seconds", async () => RELAUNCHED],
  ])(
    "after a usage limit, %s records agent.stopped and no agent.limit.resumed",
    async (_, relaunched) => {
      const { run } = await setUp();
      const limitEventId = await limitReached(run, "limit");
      const { agent, seen } = fakeAgent({ ms: HOUR, from: "message" }, "sent", relaunched);
      await waitWith(run, limitEventId, agent);
      expect(seen.relaunches).toHaveLength(1);
      expect(await payloadOf(run, "agent.limit.resumed")).toBeUndefined();
      expect(await payloadsOf(run, "agent.stopped")).toEqual(
        await payloadsById(run, [limitEventId]),
      );
    },
  );

  test("a resume SessionStart from an earlier restart does not count for this one, so a relaunch with no new SessionStart records agent.stopped", async () => {
    const { run } = await setUp();
    await restarted(run);
    const limitEventId = await limitReached(run, "limit");
    const { agent, seen } = fakeAgent({ ms: HOUR, from: "message" });
    await waitWith(run, limitEventId, agent);
    expect(seen.relaunches).toHaveLength(1);
    expect(await payloadOf(run, "agent.limit.resumed")).toBeUndefined();
    expect(await payloadsOf(run, "agent.stopped")).toEqual(await payloadsById(run, [limitEventId]));
  });

  test.each<[string, Partial<WorkflowRun>, string | undefined]>([
    [
      "the socket of the session that stopped, not of a later one",
      {
        sessions: [
          { agent: "claude", sessionId: "s1", inbox: "/s1.sock" },
          { agent: "claude", sessionId: "s2", inbox: "/s2.sock" },
        ],
      },
      "/s1.sock",
    ],
    [
      "no socket when the run bypasses permission prompts, since Claude would hold the message",
      {
        permissionMode: "bypassPermissions",
        sessions: [{ agent: "claude", sessionId: "s1", inbox: "/s1.sock" }],
      },
      undefined,
    ],
  ])("after an API error the agent is told to carry on, on %s", async (_, row, inbox) => {
    const { run } = await setUp(row);
    const errorEventId = await errorReached(run);
    const { agent, seen } = fakeAgent(null);
    await waitWith(run, errorEventId, agent);
    expect(seen.sent).toEqual([{ text: ERROR_NOTE, inbox }]);
    expect(await payloadOf(run, "agent.error.resumed")).toEqual({ sessionId: "s1", errorEventId });
  });

  test.each([
    ["not ready for input", "not-ready"],
    ["unreachable when the message is sent", "failed"],
  ] as const)(
    "an agent %s gets no resumed event, and agent.stopped is recorded so a person is pinged",
    async (_, answer) => {
      const { run } = await setUp();
      const errorEventId = await errorReached(run);
      const { agent, seen } = fakeAgent(null, answer);
      await waitWith(run, errorEventId, agent);
      expect(seen.sent).toEqual(TOLD);
      expect(await payloadOf(run, "agent.error.resumed")).toBeUndefined();
      expect(await payloadsOf(run, "agent.stopped")).toEqual([ERROR_STOPPED]);
    },
  );

  test.each<
    [
      string,
      (run: StoredRun) => Promise<string>,
      (run: StoredRun) => Promise<void>,
      ResetWait | null,
      "sent" | "not-ready",
    ]
  >([
    [
      "a newer limit for the session",
      (run) => limitReached(run, "limit"),
      async (run) => void (await limitReached(run, "limit")),
      { ms: 2 * HOUR, from: "message" },
      "sent",
    ],
    [
      "any later hook call from the session, such as a tool call after a manual resume",
      (run) => limitReached(run, "limit"),
      async (run) =>
        void (await appendRunEvent(run.storage, run, {
          type: "hooks.pre-tool-use.called",
          source: "hooks",
          payload: {
            agent: "claude",
            sessionId: "s1",
            tool: "Bash",
            handler: "h",
            decision: "allow",
          },
        })),
      { ms: 2 * HOUR, from: "message" },
      "sent",
    ],
    [
      "a new session starting, such as after /clear in the same terminal",
      (run) => limitReached(run, "limit"),
      async (run) =>
        void (await appendRunEvent(run.storage, run, {
          type: "hooks.session-start.called",
          source: "hooks",
          payload: { agent: "claude", sessionId: "s2", source: "clear" },
        })),
      { ms: 2 * HOUR, from: "message" },
      "sent",
    ],
    [
      "SC8: a newer API error",
      async (run) => {
        for (const _ of Array.from({ length: 3 })) await errorReached(run);
        return errorReached(run);
      },
      async (run) => void (await errorReached(run)),
      null,
      "sent",
    ],
    [
      "a person typing continue, so the agent resumes its work,",
      (run) => errorReached(run),
      async (run) =>
        void (await appendRunEvent(run.storage, run, {
          type: "agent.resumed",
          source: "hooks",
          payload: { agent: "claude", sessionId: "s1", reason: "api-error", tool: "Bash" },
        })),
      null,
      "not-ready",
    ],
  ])(
    "%s ends the wait within a minute, with no prompt, no restart and no resumed or stopped event",
    async (_, stopReachedFor, duringWait, reset, answer) => {
      const { run } = await setUp();
      const eventId = await stopReachedFor(run);
      onSleep = () => duringWait(run);
      const { agent, seen } = fakeAgent(reset, answer);
      await waitWith(run, eventId, agent);
      expect(seen.sent).toEqual([]);
      expect(seen.relaunches).toEqual([]);
      expect(Date.now()).toBeLessThanOrEqual(Date.parse("2026-10-01T13:01:00Z"));
      expect(await payloadOf(run, "agent.limit.resumed")).toBeUndefined();
      expect(await payloadOf(run, "agent.error.resumed")).toBeUndefined();
      expect(await payloadOf(run, "agent.stopped")).toBeUndefined();
    },
  );

  test("a limit in another session leaves this session's wait to restart Claude", async () => {
    const { run } = await setUp();
    const limitEventId = await limitReached(run, "limit");
    onSleep = async () => void (await limitReached(run, "limit", { sessionId: "s2" }));
    const { agent, seen } = fakeAgent({ ms: 2 * HOUR, from: "message" }, "sent", () =>
      restarted(run),
    );
    await waitWith(run, limitEventId, agent);
    expect(seen.relaunches.map((relaunch) => relaunch.sessionId)).toEqual(["s1"]);
  });

  test("Claude compacting during the wait leaves the wait to restart Claude", async () => {
    const { run } = await setUp();
    const limitEventId = await limitReached(run, "limit");
    onSleep = async () =>
      void (await appendRunEvent(run.storage, run, {
        type: "hooks.session-start.called",
        source: "hooks",
        payload: { agent: "claude", sessionId: "s1", source: "compact" },
      }));
    const { agent, seen } = fakeAgent({ ms: 2 * HOUR, from: "message" }, "sent", () =>
      restarted(run),
    );
    await waitWith(run, limitEventId, agent);
    expect(seen.relaunches.map((relaunch) => relaunch.sessionId)).toEqual(["s1"]);
  });

  test.each<
    [
      string,
      (run: StoredRun) => Promise<string>,
      (run: StoredRun, id: string) => ReturnType<typeof payloadsById>,
    ]
  >([
    [
      "SC9: the 21st usage limit in a row",
      async (run) => {
        for (const _ of Array.from({ length: 20 })) await limitReached(run, "credits");
        return limitReached(run, "credits");
      },
      (run, id) => payloadsById(run, [id]),
    ],
    [
      "the 21st usage limit after 20 restarts, the restart's own resume SessionStart keeping the count,",
      async (run) => {
        for (const _ of Array.from({ length: 20 })) {
          await limitReached(run, "credits");
          await restarted(run);
        }
        return limitReached(run, "credits");
      },
      (run, id) => payloadsById(run, [id]),
    ],
    [
      "the 5th API error with a resume SessionStart between, keeping the count,",
      async (run) => {
        for (const _ of Array.from({ length: 4 })) await errorReached(run);
        await restarted(run);
        return errorReached(run);
      },
      async () => [ERROR_STOPPED],
    ],
    [
      "SC5: the 5th API error in a row",
      async (run) => {
        for (const _ of Array.from({ length: 4 })) await errorReached(run);
        return errorReached(run);
      },
      async () => [ERROR_STOPPED],
    ],
  ])("%s records agent.stopped with no wait and no prompt", async (_, stopPastCap, stoppedOf) => {
    const { run } = await setUp();
    const eventId = await stopPastCap(run);
    const { agent, seen } = fakeAgent(null);
    await waitWith(run, eventId, agent);
    expect(seen.sent).toEqual([]);
    expect(seen.relaunches).toEqual([]);
    expect(await payloadOf(run, "agent.limit.waiting")).toBeUndefined();
    expect(await payloadOf(run, "agent.error.waiting")).toBeUndefined();
    expect(await payloadsOf(run, "agent.stopped")).toEqual(await stoppedOf(run, eventId));
  });

  test("SC10: an agent with no provider, or no terminal to reach, gets no wait and records agent.stopped", async () => {
    const { run } = await setUp();
    const { agent, seen } = fakeAgent({ ms: HOUR, from: "message" });
    const codexLimit = await limitReached(run, "limit", { agent: "codex" });
    await waitWith(run, codexLimit, agent);
    const claudeLimit = await limitReached(run, "limit");
    await runAutoResume({
      storage: run.storage,
      run,
      sessionId: "s1",
      eventId: claudeLimit,
      agents: { claude: agent },
      terminal: undefined,
      launch: LAUNCH,
      home: HOME,
      log: noopLogger,
    });
    expect(seen.waits).toEqual([]);
    expect(seen.sent).toEqual([]);
    expect(await payloadOf(run, "agent.limit.waiting")).toBeUndefined();
    expect(await payloadsOf(run, "agent.stopped")).toEqual(
      await payloadsById(run, [codexLimit, claudeLimit]),
    );
  });

  test.each([
    [1, "2026-10-01T13:00:30.000Z"],
    [2, "2026-10-01T13:01:00.000Z"],
    [3, "2026-10-01T13:02:00.000Z"],
    [4, "2026-10-01T13:04:00.000Z"],
  ])(
    "SC4: API error %p in a row waits until %s, then tells the agent to carry on once and restarts nothing",
    async (inARow, resumeAt) => {
      const { run } = await setUp();
      for (const _ of Array.from({ length: inARow - 1 })) await errorReached(run);
      const errorEventId = await errorReached(run);
      const { agent, seen } = fakeAgent({ ms: HOUR, from: "message" });

      await waitWith(run, errorEventId, agent);

      expect(await payloadOf(run, "agent.error.waiting")).toEqual({
        sessionId: "s1",
        errorEventId,
        error: "server_error",
        resumeAt,
      });
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(resumeAt));
      expect(seen.sent).toEqual(TOLD);
      expect(seen.waits).toEqual([]);
      expect(seen.relaunches).toEqual([]);
      expect(await payloadOf(run, "agent.error.resumed")).toEqual({
        sessionId: "s1",
        errorEventId,
      });
    },
  );

  test("SC6: a usage limit between two API errors neither resets nor adds to the count, so the 2nd waits 1m", async () => {
    const { run } = await setUp();
    await errorReached(run);
    await limitReached(run, "limit");
    const errorEventId = await errorReached(run);
    const { agent } = fakeAgent(null);
    await waitWith(run, errorEventId, agent);
    expect(await payloadOf(run, "agent.error.waiting")).toMatchObject({
      resumeAt: "2026-10-01T13:01:00.000Z",
    });
  });

  test.each([
    [false, "adds to the count, so the 5th stops"],
    [true, "starts the count again, so it waits 30s and continues"],
  ])(
    "SC7: an API error whose transcript shows progress since continue (%p) %s",
    async (progressed, _) => {
      const { run } = await setUp();
      for (const _ of Array.from({ length: 4 })) await errorResumed(run, await errorReached(run));
      const errorEventId = await errorReached(run, { progressed });
      const { agent, seen } = fakeAgent(null);
      await waitWith(run, errorEventId, agent);
      expect(seen.sent).toEqual(progressed ? TOLD : []);
      expect(await payloadOf(run, "agent.error.waiting")).toEqual(
        progressed ? expect.objectContaining({ resumeAt: "2026-10-01T13:00:30.000Z" }) : undefined,
      );
      expect(await payloadsOf(run, "agent.stopped")).toEqual(progressed ? [] : [ERROR_STOPPED]);
    },
  );

  test("SC7: the turn ending between API errors starts the count again, so the next waits 30s and continues", async () => {
    const { run } = await setUp();
    for (const _ of Array.from({ length: 4 })) await errorReached(run);
    await turnEnded(run);
    const errorEventId = await errorReached(run);
    const { agent, seen } = fakeAgent(null);
    await waitWith(run, errorEventId, agent);
    expect(await payloadOf(run, "agent.error.waiting")).toMatchObject({
      resumeAt: "2026-10-01T13:00:30.000Z",
    });
    expect(seen.sent).toEqual(TOLD);
    expect(await payloadOf(run, "agent.stopped")).toBeUndefined();
  });
});

describe("orchestrate auto-resume", () => {
  test("for a session the run has not linked, it records agent.stopped so a person is pinged", async () => {
    const repo = tempRepo();
    const home = tempDir();
    const saved = await initializedRun(home, repo);
    const run = { id: saved.id, cwd: repo, name: "feat-x" };
    const payload = { agent: "claude", sessionId: "s1", error: "rate_limit", message: "limit" };
    const limitEventId = await withStorage(home, async (storage) => {
      const stored = await appendRunEvent(storage, run, {
        type: "agent.limit.reached",
        source: "hooks",
        payload,
      });
      if (!stored.ok) throw new Error(stored.error);
      return stored.value.event.id;
    });

    const args = ["auto-resume", limitEventId, "--run", "feat-x", "--session-id", "s1"];
    expect(orchestrate(repo, home, args).code).toBe(0);

    const events = await withStorage(home, (storage) => storage.runs.readEvents(run.id));
    expect(events.filter((event) => event.type === "agent.stopped").map((e) => e.payload)).toEqual([
      payload,
    ]);
  });
});
