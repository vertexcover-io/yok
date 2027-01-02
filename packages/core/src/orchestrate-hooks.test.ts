import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentType,
  type IAgentProvider,
  type IStorage,
  type ITerminal,
  type JsonValue,
  type LaunchOptions,
  noopLogger,
  resolveSystemPrompt,
  runDirOf,
  type SavedPolicies,
  type WorkflowRun,
} from "@yok/sdk";
import { appendRunEvent } from "@yok/sdk/internal";
import { unwrap } from "./agents/common.ts";
import { agentAdapters } from "./agents/index.ts";
import { runContextStep, runModelStep } from "./context-step.ts";
import { answerHook, buildHelperLaunch, HOOKS } from "./orchestrate.ts";
import {
  allowQuestion,
  finishStep,
  interruptOpenSteps,
  linkRunSession,
  nextStep,
  requestApproval,
  requestRun,
} from "./runs.ts";
import {
  endRuns,
  onlyStep,
  openHome,
  STAGES_WORKFLOW,
  type StartedRun,
  savedRun,
  seedRuns,
  stageSkills,
  startRun,
  tempDir,
  useEnv,
  waitFor,
  withContext,
} from "./test-orchestrate.ts";

afterEach(endRuns);

const ONE_AGENT = `name: one
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: plan
    type: agent
    prompt: plan it
    input: {}
`;

const TIERED = `name: tiered
inputs:
  prompt: { type: string, required: true }
nodes:
  - { id: think, type: agent, stage: thinker, input: {} }
`;

const RUN_ENV = { YOK_RUN_ID: "r-1" };
const STOP = JSON.stringify({ session_id: "s1", stop_hook_active: false });

type Stored = Readonly<{ storage: IStorage; run: StartedRun["run"] }>;

const hookDeps = (storage: IStorage) => ({ storage, log: noopLogger });

const eventsIn = ({ storage, run }: Stored) => storage.runs.readEvents(run.id);

const stateIn = async ({ storage, run }: Stored) => {
  const state = await storage.runs.readState(run.id);
  if (state === null) throw new Error(`run ${run.id} has no state`);
  return state;
};

const sessionsIn = async ({ storage, run }: Stored) =>
  (await storage.runs.findRun(run.id))?.sessions;

const linkClaude = async ({ storage, run }: Stored, sessionId: string) =>
  expect((await linkRunSession({ storage, run, agent: "claude", sessionId })).ok).toBe(true);

const next = async ({ storage, run }: Stored) =>
  unwrap(await nextStep(storage, run, agentAdapters));

// A run whose claude session s1 was handed node plan by next and has not run done; hooks from here
// on run inside it.
const openNodeRun = async () => {
  const started = await startRun(ONE_AGENT);
  await linkClaude(started, "s1");
  const step = onlyStep(await next(started));
  expect(step).toMatchObject({ kind: "agent", nodeId: "plan" });
  useEnv(started.home, RUN_ENV);
  return { ...started, nodeRunId: step.nodeRunId };
};

const stopHook = (storage: IStorage, input = STOP) =>
  answerHook(HOOKS.stop, "claude", "continue-workflow", input, hookDeps(storage));

describe("SC26: orchestrate hook stop", () => {
  test("SC20 — the hook blocks a turn that left an agent node open, and logs the call", async () => {
    const run = await openNodeRun();

    const reply = JSON.parse(await stopHook(run.storage));

    expect(reply).toEqual({
      decision: "block",
      reason: expect.stringContaining("orchestrate done"),
    });
    const last = (await eventsIn(run)).at(-1);
    expect(last).toMatchObject({
      type: "hooks.stop.called",
      payload: {
        agent: "claude",
        sessionId: "s1",
        decision: "continue",
        reason: "node-not-done",
        blockStreak: 1,
        message: reply.reason,
      },
    });
    expect((await stateIn(run)).stopHook).toEqual({ blockStreak: 1, seq: last?.seq ?? 0 });
  });

  test("a turn that ran orchestrate but not next is sent back with the next command", async () => {
    const run = await startRun(ONE_AGENT);
    await linkClaude(run, "s1");
    useEnv(run.home, RUN_ENV);
    const transcript = join(tempDir(), "s1.jsonl");
    const command = "yok orchestrate done n1 --run feat-x";
    const lines = [
      { type: "user", message: { role: "user", content: "go" } },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] },
      },
    ];
    writeFileSync(transcript, lines.map((line) => JSON.stringify(line)).join("\n"));
    const input = JSON.stringify({ session_id: "s1", transcript_path: transcript });

    const reply = JSON.parse(await stopHook(run.storage, input));

    expect(reply.reason).toContain("yok orchestrate next --run feat-x");
  });

  test("an unknown handler, and a handler that throws, answer with nothing, so no agent is ever trapped", async () => {
    const deps = {
      get storage(): never {
        throw new Error("yok.db cannot open");
      },
      log: noopLogger,
    };
    useEnv(tempDir(), RUN_ENV);

    expect(await answerHook(HOOKS.stop, "claude", "nope", "{}", deps)).toBe("");
    expect(
      await answerHook(HOOKS.stop, "claude", "continue-workflow", '{"session_id":"s1"}', deps),
    ).toBe("");
  });

  describe("orchestrate await-approval", () => {
    const artifactsOf = (repo: string) => join(runDirOf(repo, "feat-x"), "artifacts");
    const writeDesign = (repo: string) => {
      mkdirSync(artifactsOf(repo), { recursive: true });
      writeFileSync(join(artifactsOf(repo), "design.md"), "# Design\n");
    };
    const awaitingRun = async () => {
      const run = await openNodeRun();
      writeDesign(run.repo);
      return run;
    };
    const awaitApproval = ({ storage, run }: Stored, nodeRunId: string, file: string) =>
      requestApproval(storage, run, nodeRunId, file);
    const eventsOfType = async (run: Stored, type: string) =>
      (await eventsIn(run)).filter((event) => event.type === type);
    const approvalRequests = (run: Stored) => eventsOfType(run, "artifact.approval.requested");
    const UNATTENDED: SavedPolicies = {
      values: { interaction: false, learning: true, questionTimeout: 0 },
      sources: { interaction: "cli" },
    };
    const unattendedRun = async () => {
      const run = await startRun(ONE_AGENT, undefined, { policies: UNATTENDED });
      return { ...run, nodeRunId: onlyStep(await next(run)).nodeRunId };
    };

    test("SC5: await-approval on the open agent node records the request, and the next stop is let through as awaiting-approval", async () => {
      const run = await awaitingRun();

      const reply = await awaitApproval(run, run.nodeRunId, "artifacts/design.md");

      expect(reply).toEqual({
        ok: true,
        value: { nodeRunId: run.nodeRunId, path: "artifacts/design.md" },
      });
      expect(await approvalRequests(run)).toEqual([
        expect.objectContaining({
          nodeId: "plan",
          nodeRunId: run.nodeRunId,
          payload: { path: "artifacts/design.md" },
        }),
      ]);
      expect(await stopHook(run.storage)).toBe("");
      expect((await eventsIn(run)).at(-1)).toMatchObject({
        type: "hooks.stop.called",
        payload: { decision: "allow", reason: "awaiting-approval", nodeRunId: run.nodeRunId },
      });
    });

    test("SC6: await-approval refuses an unknown node run, a missing file, a file outside artifacts/ and a directory under it, writing no request", async () => {
      const run = await awaitingRun();
      writeFileSync(join(runDirOf(run.repo, "feat-x"), "notes.md"), "notes\n");
      mkdirSync(join(artifactsOf(run.repo), "drafts"));

      const replies = [
        await awaitApproval(run, "nr-unknown", "artifacts/design.md"),
        await awaitApproval(run, run.nodeRunId, "artifacts/missing.md"),
        await awaitApproval(run, run.nodeRunId, "notes.md"),
        await awaitApproval(run, run.nodeRunId, "artifacts/drafts"),
      ];

      expect(replies).toEqual([
        { ok: false, error: expect.stringContaining("nr-unknown") },
        { ok: false, error: expect.stringContaining("artifacts/missing.md") },
        { ok: false, error: expect.stringContaining("notes.md") },
        { ok: false, error: expect.stringContaining("artifacts/drafts") },
      ]);
      expect(await approvalRequests(run)).toEqual([]);
    });

    test("SC518: with interaction off, await-approval approves at once, records policy.applied, and done then completes the node", async () => {
      const run = await unattendedRun();
      writeDesign(run.repo);

      const reply = await awaitApproval(run, run.nodeRunId, "artifacts/design.md");

      expect(reply).toEqual({
        ok: true,
        value: { nodeRunId: run.nodeRunId, path: "artifacts/design.md", autoApproved: true },
      });
      expect((await stateIn(run)).blockers).toEqual([]);
      expect((await stateIn(run)).autoApproved).toEqual(["artifacts/design.md"]);
      expect(await eventsOfType(run, "policy.applied")).toEqual([
        expect.objectContaining({
          nodeRunId: run.nodeRunId,
          payload: {
            policy: "interaction",
            effect: "auto-approved",
            nodeId: "plan",
            path: "artifacts/design.md",
          },
        }),
      ]);
      expect(await approvalRequests(run)).toEqual([]);
      const outcome = { output: "{}", summary: "Planned." };
      const done = await finishStep(run.storage, run.run, run.nodeRunId, outcome, []);
      expect(done).toMatchObject({ ok: true, value: { status: "completed" } });
      expect((await stateIn(run)).nodeRuns.plan?.status).toBe("completed");
    });

    const writePlan = (repo: string, title: string) => {
      mkdirSync(join(artifactsOf(repo), "phases"), { recursive: true });
      writeFileSync(join(artifactsOf(repo), "plan.md"), `# ${title}\n`);
      writeFileSync(join(artifactsOf(repo), "phases", "phase-1.md"), "# Phase 1: Export\n");
    };
    const planPage = (repo: string) => join(artifactsOf(repo), "plan.html");

    test("SC713: await-approval on artifacts/plan.html with no plan.md fails naming plan.md and records no request", async () => {
      const run = await awaitingRun();

      const reply = await awaitApproval(run, run.nodeRunId, "artifacts/plan.html");

      expect(reply).toEqual({ ok: false, error: expect.stringContaining("plan.md") });
      expect(reply).toEqual({
        ok: false,
        error: expect.stringContaining("artifacts/plan.html was not rebuilt"),
      });
      expect(await approvalRequests(run)).toEqual([]);
    });

    test("SC714: with interaction off, await-approval still builds artifacts/plan.html before auto-approving it", async () => {
      const run = await unattendedRun();
      writePlan(run.repo, "Plan: Export");

      const reply = await awaitApproval(run, run.nodeRunId, "artifacts/plan.html");

      expect(reply).toMatchObject({ ok: true, value: { autoApproved: true } });
      expect(existsSync(planPage(run.repo))).toBe(true);
      expect(await eventsOfType(run, "policy.applied")).toHaveLength(1);
    });

    test("SC715: await-approval on artifacts/design.md writes no plan.html", async () => {
      const run = await awaitingRun();
      writePlan(run.repo, "Plan: Export");

      expect((await awaitApproval(run, run.nodeRunId, "artifacts/design.md")).ok).toBe(true);
      expect(existsSync(planPage(run.repo))).toBe(false);
    });
  });
});

describe("SC26: orchestrate hook pre-tool-use", () => {
  test("an unknown handler prints nothing, so no agent is ever trapped", async () => {
    const run = await openNodeRun();
    const input = JSON.stringify({
      session_id: "s1",
      tool_name: "Bash",
      tool_input: { command: `rm ${run.home}/yok.db` },
      cwd: run.repo,
    });

    const reply = await answerHook(
      HOOKS.preToolUse,
      "claude",
      "nope",
      input,
      hookDeps(run.storage),
    );

    expect(reply).toBe("");
  });
});

describe("SC26: a question blocks the run", () => {
  test("SC136: the real AskUserQuestion hooks block the run on the make stage in its state, and its answer unblocks it", async () => {
    const run = await startRun(STAGES_WORKFLOW);
    await linkClaude(run, "s1");
    expect(onlyStep(await next(run))).toMatchObject({ kind: "stage", nodeId: "make" });
    useEnv(run.home, RUN_ENV);

    const question = "Ship the plan as is?";
    const toolInput = {
      questions: [
        { question, header: "Plan", options: [{ label: "Approve" }, { label: "Revise" }] },
      ],
    };
    const call = { session_id: "s1", tool_name: "AskUserQuestion", tool_use_id: "tu-1" };

    await answerHook(
      HOOKS.preToolUse,
      "claude",
      "question-notice",
      JSON.stringify({ ...call, tool_input: toolInput, cwd: run.repo }),
      hookDeps(run.storage),
    );
    expect(await stateIn(run)).toMatchObject({
      status: "blocked",
      blockers: [
        {
          reason: "question",
          node: "make",
          details: { questions: [{ question, header: "Plan", options: ["Approve", "Revise"] }] },
        },
      ],
    });

    const answered = {
      tool_input: toolInput,
      tool_response: { answers: { [question]: "Approve" } },
    };
    await answerHook(
      HOOKS.postToolUse,
      "claude",
      "answer-notice",
      JSON.stringify({ ...call, ...answered }),
      hookDeps(run.storage),
    );
    const state = await stateIn(run);
    expect(state.status).toBe("running");
    expect(state.blockers).toEqual([]);
  });
});

describe("allow-question: with interaction off, a step asks the person once", () => {
  const FIX_STEP = `name: fixer
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: fix
    type: agent
    prompt: fix every item; item 03 needs the person to decide
    input: {}
`;
  const policies: SavedPolicies = {
    values: { interaction: false, learning: true, questionTimeout: 0 },
    sources: { interaction: "cli" },
  };

  test("SC7: allow-question with no agent step running is refused, names why, and writes no orchestrate.question.allowed", async () => {
    const run = await startRun(FIX_STEP, undefined, { policies });

    const reply = await allowQuestion(run.storage, run.run, "askUser: 03");

    expect(reply).toEqual({
      ok: false,
      error: expect.stringContaining("no agent step is running"),
    });
    const types = (await eventsIn(run)).map((event) => event.type);
    expect(types).not.toContain("orchestrate.question.allowed");
    expect(await stateIn(run)).not.toHaveProperty("questionAllowed");
  });
});

describe("start-run: a chat's agent asks yok to start a run", () => {
  const REQUEST = {
    workflow: "task",
    project: "repo",
    prompt: "Build .yok/feat-x/artifacts/spec.md",
  };
  const openChat = async (agent: AgentType = "claude") => {
    const sessions = [{ agent, sessionId: "s1" }];
    const started = await startRun(ONE_AGENT, undefined, { source: "chat", sessions });
    const step = onlyStep(await next(started));
    useEnv(started.home, RUN_ENV);
    return { ...started, nodeRunId: step.nodeRunId };
  };

  test("the request blocks the chat on the person, and the agent's turn may end", async () => {
    const chat = await openChat();

    const reply = await requestRun(chat.storage, chat.run, REQUEST);

    expect(reply).toEqual({ ok: true, value: REQUEST });
    expect(await stateIn(chat)).toMatchObject({
      status: "blocked",
      blockers: [{ reason: "run-request", node: "plan", details: REQUEST }],
    });
    expect(await stopHook(chat.storage)).toBe("");
  });

  test("a request that names no project is for the chat's own", async () => {
    const chat = await openChat();
    const { project: _, ...rest } = REQUEST;
    expect(await requestRun(chat.storage, chat.run, rest)).toEqual({ ok: true, value: REQUEST });
  });

  test.each([
    ["a workflow the project does not have", { workflow: "tsk" }, "task"],
    ["a project yok does not know", { project: "billing" }, "repo"],
  ])("%s is refused with the names there are, and blocks nothing", async (_name, wrong, names) => {
    const chat = await openChat();
    expect(await requestRun(chat.storage, chat.run, { ...REQUEST, ...wrong })).toEqual({
      ok: false,
      error: expect.stringContaining(names),
    });
    expect((await stateIn(chat)).blockers).toEqual([]);
  });

  test("a run that is not a chat is told to use yok run", async () => {
    const run = await openNodeRun();
    expect(await requestRun(run.storage, run.run, REQUEST)).toEqual({
      ok: false,
      error: expect.stringContaining("yok run"),
    });
  });

  test("a chat's step is recorded as run by the agent the chat was started with", async () => {
    const chat = await openChat("codex");
    expect((await stateIn(chat)).nodeRuns.plan?.agentState?.agent).toBe("codex");
  });
});

describe("SC26: orchestrate hook session-start", () => {
  const START = JSON.stringify({ session_id: "B", source: "clear", cwd: "/x" });

  const sessionStart = (storage: IStorage, input = START) =>
    answerHook(HOOKS.sessionStart, "claude", "link-session", input, hookDeps(storage));

  test("SC10: a new session id after /clear is linked to its run and its Stop hook call is recognized", async () => {
    const run = await startRun(ONE_AGENT);
    await linkClaude(run, "A");
    useEnv(run.home, RUN_ENV);

    expect(await sessionStart(run.storage)).toBe("");

    expect(await sessionsIn(run)).toEqual([
      { agent: "claude", sessionId: "A" },
      { agent: "claude", sessionId: "B" },
    ]);
    expect((await eventsIn(run)).at(-1)).toMatchObject({
      type: "hooks.session-start.called",
      payload: { agent: "claude", sessionId: "B", source: "clear" },
    });
    await stopHook(run.storage, JSON.stringify({ session_id: "B" }));
    expect((await eventsIn(run)).at(-1)?.type).toBe("hooks.stop.called");
  });

  test("SC11: a session with no run is left alone, and one on a run with no name yet is linked without an event", async () => {
    const run = await startRun(ONE_AGENT);
    const before = (await eventsIn(run)).length;
    const runsBefore = await run.storage.runs.listRuns();

    useEnv(run.home, { YOK_RUN_ID: undefined });
    expect(await sessionStart(run.storage)).toBe("");
    useEnv(run.home, { YOK_RUN_ID: "unknown" });
    expect(await sessionStart(run.storage)).toBe("");

    expect(await run.storage.runs.listRuns()).toEqual(runsBefore);
    expect(await eventsIn(run)).toHaveLength(before);

    const home = tempDir();
    await seedRuns(home, [savedRun(run.repo)]);
    const unnamed = openHome(home);
    useEnv(home, RUN_ENV);
    expect(await sessionStart(unnamed)).toBe("");
    expect((await unnamed.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "claude", sessionId: "B" },
    ]);
    expect(await unnamed.runs.readEvents("r-1")).toEqual([]);
    expect(await eventsIn(run)).toHaveLength(before);
  });

  test("SC12: input that is not JSON is answered with nothing", async () => {
    const run = await startRun(ONE_AGENT);
    useEnv(run.home, RUN_ENV);

    expect(await sessionStart(run.storage, "not json")).toBe("");
  });
});

const RESUME = "/yok:orchestrate --resume feat-x";
// Claude's input box with nothing typed and no spinner over it.
const RULE = "─".repeat(40);
const IDLE = `${RULE}\n❯ \n${RULE}`;

// An idle Claude pane; onSubmit runs when Enter follows a typed line.
const idlePane = (onSubmit: (line: string) => Promise<unknown>): ITerminal => {
  const lines: string[] = [];
  const done = async () => ({ ok: true as const, value: undefined });
  return {
    sendText: async (text) => {
      lines.push(text);
      return done();
    },
    sendKeys: async (keys) => {
      const line = lines.pop();
      if (keys[0] === "Enter" && line !== undefined) await onSubmit(line);
      return done();
    },
    capture: async () => ({ ok: true, value: IDLE }),
    isAlive: async () => true,
    kill: done,
    rename: done,
    respawn: done,
    attachCommand: () => [],
  };
};

type Relaunch = Readonly<{ sessionId: string; options: LaunchOptions }>;

// A Claude provider that records each relaunch and then runs onStart, as the relaunched Claude runs
// its SessionStart hook.
const relaunchingClaude = (onStart: (sessionId: string) => Promise<unknown>) => {
  const relaunches: Relaunch[] = [];
  const unused = async () => ({ ok: true as const, value: undefined });
  const provider: IAgentProvider = {
    type: "claude",
    skillPrefix: "/",
    checks: [],
    launch: async () => ({ ok: false, error: "unused" }),
    relaunch: async (_terminal, sessionId, options) => {
      relaunches.push({ sessionId, options });
      await onStart(sessionId);
      return { ok: true, value: undefined };
    },
    prompt: unused,
    stop: unused,
    run: async () => ({ ok: false, error: new Error("unused") }),
    limitResetWait: async () => null,
    sendMessage: async () => ({ ok: true, value: "not-ready" }),
    readScreen: async () => ({ ok: true, value: null }),
  };
  return { provider, relaunches };
};

// What Claude does once a session starts, resumes or finishes a compact: run its SessionStart hook.
const startSession = (storage: IStorage, sessionId: string, source: string) =>
  answerHook(
    HOOKS.sessionStart,
    "claude",
    "link-session",
    JSON.stringify({ session_id: sessionId, source }),
    hookDeps(storage),
  );

// How the helper a hook starts launches the agent again: from the run's saved row.
const helperLaunch = async ({ storage, run }: Stored) =>
  buildHelperLaunch(run, await storage.runs.findRun(run.id));

// A run on claude session A, driven to its context node.
const runToContextNode = async (
  node: string,
  overrides: Partial<WorkflowRun> = {},
  header = "",
) => {
  const started = await startRun(header + withContext(node), undefined, overrides);
  await linkClaude(started, "A");
  const first = onlyStep(await next(started));
  const outcome = { output: "{}", summary: "Did the work." };
  const done = await finishStep(started.storage, started.run, first.nodeRunId, outcome, []);
  expect(done.ok).toBe(true);
  const context = await next(started);
  if (context.kind !== "context") throw new Error(`no context step: ${JSON.stringify(context)}`);
  useEnv(started.home, RUN_ENV);
  return { ...started, context };
};

// The relaunch the context helper makes for the run's open context node, in an idle pane whose
// Claude runs its SessionStart hook and takes the resume line.
const relaunchForContext = async (flow: Awaited<ReturnType<typeof runToContextNode>>) => {
  const { storage, run, home, context } = flow;
  const source = context.action === "compact" ? "compact" : "startup";
  const { provider, relaunches } = relaunchingClaude((sessionId) =>
    startSession(storage, sessionId, source),
  );
  await runContextStep({
    run,
    nodeRunId: context.nodeRunId,
    oldSessionId: "A",
    terminal: idlePane(async (line) => {
      if (line === RESUME) await interruptOpenSteps(storage, run);
    }),
    storage,
    provider,
    launch: await helperLaunch(flow),
    home,
    log: noopLogger,
  });
  expect(relaunches).toHaveLength(1);
  return relaunches[0];
};

const TIERS = {
  default: "fast",
  models: { fast: { model: "sonnet-x" }, deep: { model: "opus-x" } },
};

const modelEvents = async (run: Stored) =>
  (await eventsIn(run)).filter((event) => event.type.startsWith("workflow.model."));

// A tiered run on claude session A whose next asked for the deep tier's model, and the relaunch the
// model helper then makes in an idle pane whose Claude runs its SessionStart hook.
const relaunchForSwitch = async (overrides: Partial<WorkflowRun>, header = "") => {
  const env = { YOK_SKILLS_DIR: stageSkills() };
  const started = await startRun(
    header + TIERED,
    undefined,
    { tiers: TIERS, ...overrides },
    { env },
  );
  const { storage, run, home } = started;
  await linkClaude(started, "A");
  expect(await next(started)).toEqual({ kind: "model", nodeId: "think", model: "opus-x" });
  useEnv(home, { ...RUN_ENV, ...env });
  const [requested] = await modelEvents(started);
  const { provider, relaunches } = relaunchingClaude((sessionId) =>
    startSession(storage, sessionId, "resume"),
  );
  await runModelStep({
    run,
    seq: requested?.seq ?? 0,
    sessionId: "A",
    terminal: idlePane(async () => {}),
    provider,
    launch: await helperLaunch(started),
    storage,
    home,
    log: noopLogger,
  });
  expect(relaunches).toHaveLength(1);
  return { ...started, relaunch: relaunches[0] };
};

describe("SC26: context node: what the helper relaunches the agent with", () => {
  test.each([
    [
      "with no switch made, on the default tier's model and effort, and no permission mode",
      { tiers: { default: "deep", models: { deep: { model: "opus", effort: "high" as const } } } },
      undefined,
      { model: "opus", effort: "high" },
      "permissionMode",
    ],
    [
      "SC18: after a switch from the default fast tier's sonnet-x to opus-x is applied, with --model opus-x",
      { tiers: { default: "fast", models: { fast: { model: "sonnet-x" } } } },
      "opus-x",
      { model: "opus-x" },
      "effort",
    ],
    [
      "for a trigger's run, in the permission mode saved on the run",
      { tiers: null, permissionMode: "auto" as const },
      undefined,
      { permissionMode: "auto" },
      "model",
    ],
  ])(
    "new: the restarted session launches %s",
    async (_case, overrides, switchTo, launched, absent) => {
      const flow = await runToContextNode("action: new", overrides);
      if (switchTo !== undefined) {
        // emit refuses engine-owned events, so the switch is stored the way next and the helper do
        const record = (type: string, payload: JsonValue) =>
          appendRunEvent(flow.storage, flow.run, { type, source: "orchestrate", payload });
        const request = { node: "second", model: switchTo };
        const requestSeq = unwrap(await record("workflow.model.requested", request)).event.seq;
        expect(
          await record("workflow.model.applied", { ...request, requestSeq, applied: true }),
        ).toMatchObject({ ok: true });
      }

      const relaunch = await relaunchForContext(flow);

      expect(relaunch?.options).toMatchObject(launched);
      expect(relaunch?.options).not.toHaveProperty(absent);
    },
  );

  test("model: before a deep stage on a trigger's run launched on fast in auto, next asks for opus-x; the stop's helper resumes session A on it in auto, and its SessionStart records the switch", async () => {
    const flow = await relaunchForSwitch({ permissionMode: "auto" });

    expect(flow.relaunch?.sessionId).toBe("A");
    expect(flow.relaunch?.options).toMatchObject({
      resume: true,
      model: "opus-x",
      permissionMode: "auto",
      prompt: RESUME,
    });
    const [requested, applied] = await modelEvents(flow);
    expect(applied?.payload).toEqual({
      requestSeq: requested?.seq ?? 0,
      node: "think",
      model: "opus-x",
      applied: true,
    });
    expect(onlyStep(await next(flow))).toMatchObject({ kind: "stage", nodeId: "think" });
  });
});

describe("a run's saved systemPrompt and mcpServers reach the helper's relaunch", () => {
  const PROMPT = "  Answer in \"French\".\n\n$HOME and 'quotes' stay as typed.\n";
  const SAVED = { mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] } };
  // what the workflow file says now, which a relaunch must not pick up
  const MCP_HEADER = "mcpServers:\n  other: { command: other-server }\n";

  test.each([
    ["a context step's new session", "edited", "append", "action: new"],
    ["a compact's relaunch", "deleted", "replace", "action: compact"],
    ["a model switch", "edited", "replace", undefined],
  ] as const)(
    "%s, after the file was %s, launches with the original text in %s mode, and with the MCP servers the run saved, not the ones its files hold now",
    async (_step, change, mode, contextNode) => {
      const dir = tempDir();
      const file = join(dir, "prompt.md");
      writeFileSync(file, PROMPT);
      const workflow = { mode, file };
      const systemPrompt = unwrap(
        await resolveSystemPrompt({ workflow, config: undefined, cwd: dir, configRoot: dir }),
      );
      if (change === "edited") writeFileSync(file, "Edited since.");
      else rmSync(file);
      const header = `systemPrompt: ${JSON.stringify(workflow)}\n${MCP_HEADER}`;
      const saved = { systemPrompt, mcpServers: SAVED };

      const relaunch =
        contextNode === undefined
          ? (await relaunchForSwitch(saved, header)).relaunch
          : await relaunchForContext(await runToContextNode(contextNode, saved, header));

      expect(relaunch?.options.systemPrompt).toEqual({ mode, text: PROMPT });
      expect(relaunch?.options.mcpServers).toEqual(SAVED);
    },
  );
});

describe("SC26: orchestrate hook stop-failure", () => {
  // The test itself may run inside tmux; the helper must not find this pane and type into it.
  const NO_PANE = { ...RUN_ENV, TMUX: undefined, TMUX_PANE: undefined };

  test.each([
    ["SC26: a usage limit", "resume-after-limit", "rate_limit", "agent.limit.reached", {}],
    [
      "SC15: a server_error",
      "record-agent-error",
      "server_error",
      "agent.error.reached",
      // no transcript_path, so no progress to read
      { progressed: false },
    ],
  ])(
    "%s is logged as its reached event, and its detached wait, with no terminal, records agent.stopped",
    async (_label, handler, error, reachedType, read) => {
      const run = await startRun(ONE_AGENT);
      await linkClaude(run, "A");
      useEnv(run.home, NO_PANE);
      const input = { session_id: "A", error, last_assistant_message: "resets 3pm (UTC)" };

      const reply = await answerHook(
        HOOKS.stopFailure,
        "claude",
        handler,
        JSON.stringify(input),
        hookDeps(run.storage),
      );

      expect(reply).toBe("");
      const payload = { agent: "claude", sessionId: "A", error, message: "resets 3pm (UTC)" };
      const find = async (type: string) =>
        (await eventsIn(run)).find((event) => event.type === type);
      await waitFor(async () => (await find("agent.stopped")) !== undefined);
      expect((await find(reachedType))?.payload).toEqual({ ...payload, ...read });
      expect((await find("agent.stopped"))?.payload).toEqual(payload);
    },
    20_000,
  );
});

describe("SC26: orchestrate hook --agent codex", () => {
  const common = { cwd: "/x", hook_event_name: "X", model: "gpt-5", permission_mode: "default" };
  const codexInput = (stdin: Record<string, unknown>) =>
    JSON.stringify({ ...common, transcript_path: null, ...stdin });

  test("SC12: session-start links the Codex session, pre-tool-use denies a yok.db write, stop blocks an open node", async () => {
    const run = await startRun(ONE_AGENT);
    const deps = hookDeps(run.storage);
    useEnv(run.home, RUN_ENV);

    const start = await answerHook(
      HOOKS.sessionStart,
      "codex",
      "link-session",
      codexInput({ session_id: "c1", source: "startup" }),
      deps,
    );
    expect(start).toBe("");
    expect(await sessionsIn(run)).toEqual([{ agent: "codex", sessionId: "c1" }]);

    expect(onlyStep(await next(run))).toMatchObject({ kind: "agent", nodeId: "plan" });

    const denied = await answerHook(
      HOOKS.preToolUse,
      "codex",
      "record-guard",
      codexInput({
        session_id: "c1",
        tool_name: "apply_patch",
        tool_input: {
          command: `*** Begin Patch\n*** Update File: ${run.home}/yok.db\n*** End Patch`,
        },
        cwd: run.repo,
      }),
      deps,
    );
    expect(JSON.parse(denied).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(
        "Change a run only through `yok orchestrate`",
      ),
    });

    const stopped = await answerHook(
      HOOKS.stop,
      "codex",
      "continue-workflow",
      codexInput({
        session_id: "c1",
        stop_hook_active: false,
        last_assistant_message: "done",
        turn_id: "t1",
      }),
      deps,
    );
    expect(JSON.parse(stopped)).toEqual({
      decision: "block",
      reason: expect.stringContaining("orchestrate done"),
    });
    expect((await eventsIn(run)).at(-1)).toMatchObject({
      type: "hooks.stop.called",
      payload: { agent: "codex", sessionId: "c1", decision: "continue" },
    });
  });
});

describe("buildHelperLaunch", () => {
  test("a helper relaunches the agent in the run's folder with the permission mode, system prompt and MCP servers the run saved, and none it did not", () => {
    const repo = tempDir();
    const run = { id: "r-1", cwd: repo, name: "feat-x" };
    const saved = {
      permissionMode: "auto" as const,
      systemPrompt: { mode: "append" as const, text: "Answer in French." },
      mcpServers: {
        mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] },
      },
    };

    expect(buildHelperLaunch(run, { ...savedRun(repo), ...saved })).toMatchObject({
      cwd: repo,
      ...saved,
    });
    const bare = buildHelperLaunch(run, undefined);
    expect(bare.cwd).toBe(repo);
    expect(Object.keys(bare)).not.toContain("systemPrompt");
    expect(Object.keys(bare)).not.toContain("mcpServers");
    expect(Object.keys(bare)).not.toContain("permissionMode");
  });
});
