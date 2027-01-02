import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowAgent } from "@yok/core";
import type {
  AgentResult,
  ITerminalHost,
  JsonValue,
  RunRequest,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { noopLogger, runDirOf } from "@yok/sdk";
import { appendRunEvent, type IStorage, memoryStorage, openStorage } from "@yok/sdk/internal";
import { describeSavedChange, FOLDER_GONE, NO_ANSWER, RUN_ENDED } from "./chat.ts";
import {
  deliverLeftQuestions,
  lastDelivery,
  resumeDeliveries,
  scheduleDelivery,
  stopDeliveries,
} from "./delivery.ts";
import { claudeOver, EMPTY_BOX, fakeHost, MERGE_WAIT, seedRun, seedState } from "./fake-host.ts";

afterEach(stopDeliveries);

const TIERS = { default: "deep", models: { deep: { model: "opus", effort: "high" } } } as const;

// A run whose own session s1 is gone and whose state says STATUS, or that waits for its merge, or that
// has no state; each test takes its own id, since the last delivery is kept per run.
const seedAskedRun = async (
  id: string,
  overrides: Partial<WorkflowRun> = {},
  status: State["status"] | "waiting" | "no state" = "completed",
  storage: IStorage = memoryStorage(),
) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-ask-")));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-ask-home-")));
  const run: WorkflowRun = {
    id,
    project: "demo",
    workflow: "w",
    workflowPath: "/w.yaml",
    inputs: {},
    cwd,
    sessions: [{ agent: "claude", sessionId: "s1" }],
    name: "demo",
    terminal: "s1",
    config: null,
    tiers: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  const runDir = runDirOf(cwd, "demo");
  mkdirSync(runDir, { recursive: true });
  const blocker = { reason: "stuck", since: run.createdAt, details: { message: null } } as const;
  const state: State | undefined =
    status === "no state"
      ? undefined
      : {
          ...seedState(runDir, {}),
          runId: id,
          status: status === "waiting" ? "blocked" : status,
          tiers: TIERS,
          ...(status === "blocked" ? { blockers: [blocker] } : {}),
          ...(status === "waiting" ? { blockers: [MERGE_WAIT] } : {}),
        };
  await seedRun(storage, run, state);
  const { id: artifactId } = await storage.artifacts.ensureForPath(id, "artifacts/design.md");
  return { run, runDir, home, storage, artifactId };
};

const ask = async (storage: IStorage, runId: string, artifactId: string, text: string) => {
  const [added] = await storage.comments.add(
    runId,
    [{ artifactId, audience: "agent", kind: "global", text }],
    { runState: "finished" },
  );
  if (added === undefined) throw new Error("no comment stored");
  return added;
};

type Reply = AgentResult | (() => Promise<AgentResult>);

type Replies = Readonly<Record<string, readonly [status: string, text: string]>>;

const answersJson = (replies: Replies): string =>
  JSON.stringify({
    answers: Object.entries(replies).map(([id, [status, text]]) => ({ id, status, text })),
  });

const answer = (sessionId: string, replies: Replies): AgentResult => ({
  ok: true,
  sessionId,
  output: answersJson(replies),
});

const FAILED: AgentResult = { ok: false, error: new Error("claude exited with code 1") };
const ABORTED: AgentResult = { ok: false, error: new Error("run aborted") };
const PROSE: AgentResult = { ok: true, sessionId: "s-q", output: "It depends." };

// Delivery deps whose agent's headless call gives the next of REPLIES, a failure past the last, and
// keeps each request and the agent type each was asked of.
const askingDeps = (
  storage: IStorage,
  host: ITerminalHost,
  home: string,
  replies: readonly Reply[] = [],
) => {
  const asked: RunRequest[] = [];
  const agents: WorkflowAgent[] = [];
  const provider = claudeOver(host, async (request) => {
    asked.push(request);
    const reply = replies[asked.length - 1] ?? FAILED;
    return typeof reply === "function" ? reply() : reply;
  });
  const providerFor = (agent: WorkflowAgent) => {
    agents.push(agent);
    return provider;
  };
  return { deps: { storage, providerFor, host, home, log: noopLogger }, asked, agents };
};

// One delivery attempt, with no retry left waiting behind it.
const attemptOnce = async (runId: string, deps: ReturnType<typeof askingDeps>["deps"]) => {
  await scheduleDelivery(runId, deps);
  stopDeliveries();
};

// Makes comment ID read as written before yok recorded the run's state on comments.
const forgetRunState = (home: string, id: string) => {
  const db = new Database(join(home, "yok.db"));
  db.run("UPDATE comments SET thread = json_remove(thread, '$[0].runState') WHERE id = ?", [id]);
  db.close();
};

// An event as the server writes one when it asks a finished run's question.
const logAsked = async (storage: IStorage, run: WorkflowRun, type: string, payload: JsonValue) => {
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
  const node = type.startsWith("workflow.trigger")
    ? { nodeId: "pr-update", nodeRunId: "nr-wait" }
    : {};
  const logged = await appendRunEvent(storage, ref, { type, source: "chat", payload, ...node });
  if (!logged.ok) throw new Error(logged.error);
};

const S1 = { agent: "claude", sessionId: "s1" } as const;
const chat = (sessionId: string) => ({ agent: "claude", sessionId, mode: "chat" }) as const;

const sessionsOf = async (storage: IStorage, runId: string) =>
  (await storage.runs.findRun(runId))?.sessions;

const endRun = async (storage: IStorage, run: WorkflowRun) => {
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
  const input = { type: "workflow.completed", source: "test", payload: {} } as const;
  const logged = await appendRunEvent(storage, ref, input);
  if (!logged.ok) throw new Error(logged.error);
};

const payloadsOf = async (storage: IStorage, runId: string, type: string) =>
  (await storage.runs.readEvents(runId)).filter((e) => e.type === type).map((e) => e.payload);

const threadOf = async (storage: IStorage, runId: string) =>
  (await storage.comments.list(runId)).map((c) => [c.id, c.status, c.thread.at(-1)?.text]);

describe("asking a finished run's questions", () => {
  test("SC9507: the first question after a Claude run is one headless call with the run's own settings, its session is linked to the run as a chat, its answer is posted under it, no terminal is opened, and a team comment is never sent", async () => {
    const { run, runDir, home, storage, artifactId } = await seedAskedRun("r-9507", {
      permissionMode: "auto",
    });
    const c1 = await ask(storage, run.id, artifactId, "Why one file per run?");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "team", kind: "global", text: "for the team" }],
      { runState: "finished" },
    );
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked, agents } = askingDeps(storage, fake.host, home, [
      answer("s-q", { [c1.id]: ["answered", "It keeps it simple."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect([fake.created, fake.typed]).toEqual([[], []]);
    expect(agents).toEqual(["claude"]);
    expect(asked).toHaveLength(1);
    const [request] = asked;
    expect(request).toMatchObject({
      cwd: runDir,
      permissionMode: "auto",
      model: "opus",
      effort: "high",
    });
    expect(request?.session).toBeUndefined();
    expect(request?.outputFormat).toBeUndefined();
    expect(request?.abortSignal).toBeInstanceOf(AbortSignal);
    expect(request?.prompt).toContain("Why one file per run?");
    expect(request?.prompt).not.toContain("for the team");
    expect(request?.systemPrompt).toContain(`yok orchestrate history show --run-id ${run.id}`);
    expect(request?.env).toMatchObject({ YOK_RUN_ID: run.id, YOK_HOME: home });
    expect(await threadOf(storage, run.id)).toEqual([
      [c1.id, "answered", "It keeps it simple."],
      ["c2", "sent", "for the team"],
    ]);
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-q")]);
    expect((await storage.runs.readEvents(run.id)).map((event) => event.type)).toEqual([
      "artifact.comment.delivered",
      "artifact.comment.replied",
    ]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.delivered")).toEqual([
      { ids: [c1.id], sessions: [] },
    ]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.replied")).toEqual([
      expect.objectContaining({
        id: c1.id,
        status: "answered",
        sessions: [{ agent: "claude", sessionId: "s-q" }],
      }),
    ]);
    expect(lastDelivery(run.id)).toEqual({ kind: "delivered", ids: [c1.id] });
  });

  test("SC9507: a follow-up resumes the chat the run's sessions end with, asks a run that stored no permission mode in auto, the mode a trigger defaults to, and links no second session", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9507-resume", {
      sessions: [S1, chat("s-q")],
    });
    const c1 = await ask(storage, run.id, artifactId, "And the second file?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { [c1.id]: ["answered", "It holds the events."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect(asked.map((request) => request.session)).toEqual([{ mode: "resume", id: "s-q" }]);
    expect(asked[0]?.permissionMode).toBe("auto");
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "It holds the events."]]);
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-q")]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.delivered")).toEqual([
      { ids: [c1.id], sessions: [{ agent: "claude", sessionId: "s-q" }] },
    ]);
  });

  test("a run's saved systemPrompt leaves the chat's own instructions as they are for a run that has none", async () => {
    const promptAsked = async (overrides: Partial<WorkflowRun>) => {
      const { run, home, storage, artifactId } = await seedAskedRun("r-chat-prompt", overrides);
      const c1 = await ask(storage, run.id, artifactId, "Why?");
      const { deps, asked } = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [
        answer("s-q", { [c1.id]: ["answered", "Because."] }),
      ]);
      await attemptOnce(run.id, deps);
      expect(asked).toHaveLength(1);
      return asked[0]?.systemPrompt;
    };

    const plain = await promptAsked({});
    const saved = await promptAsked({ systemPrompt: { mode: "replace", text: "Speak French." } });

    expect(plain).toStartWith("You answer questions about this run's code and artifacts.");
    expect(saved).toBe(plain);
  });

  test("SC9508: a chat that will not resume is replaced by a new one linked after it, given the whole thread", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9508", {
      sessions: [S1, chat("s-old")],
    });
    const c1 = await ask(storage, run.id, artifactId, "Why one file per run?");
    await storage.comments.reply(run.id, c1.id, {
      status: "answered",
      text: "It keeps it simple.",
    });
    await storage.comments.addUserReply(run.id, c1.id, "And for big runs?", {
      runState: "finished",
    });
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      FAILED,
      answer("s-new", { [c1.id]: ["answered", "Still one file."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect(asked.map((request) => request.session)).toEqual([
      { mode: "resume", id: "s-old" },
      undefined,
    ]);
    const message = asked[1]?.prompt ?? "";
    const order = [
      "Why one file per run?",
      "agent: It keeps it simple.",
      "user: And for big runs?",
    ];
    const at = order.map((words) => message.indexOf(words));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect(at).toEqual(at.toSorted((a, b) => a - b));
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-old"), chat("s-new")]);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "Still one file."]]);
  });

  test("SC9508: a workflow session linked after the last chat, as yok resume links one, makes the next question start a new chat", async () => {
    const s2 = { agent: "claude", sessionId: "s2" } as const;
    const { run, home, storage, artifactId } = await seedAskedRun("r-9508-resumed", {
      sessions: [S1, chat("s-old"), s2],
    });
    const c1 = await ask(storage, run.id, artifactId, "What did the second pass change?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-new", { [c1.id]: ["answered", "One test."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect(asked.map((request) => request.session)).toEqual([undefined]);
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-old"), s2, chat("s-new")]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.delivered")).toEqual([
      { ids: [c1.id], sessions: [] },
    ]);
  });

  test("SC9510: a Codex run's question is asked of Codex and answered, not refused", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9510", {
      sessions: [{ agent: "codex", sessionId: "s1" }],
    });
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, agents } = askingDeps(storage, fake.host, home, [
      answer("t-1", { [c1.id]: ["answered", "Because."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect(agents).toEqual(["codex"]);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "Because."]]);
    expect(await sessionsOf(storage, run.id)).toEqual([
      { agent: "codex", sessionId: "s1" },
      { agent: "codex", sessionId: "t-1", mode: "chat" },
    ]);
  });

  test("SC9510: a question on a run whose folder is gone is declined with the reason, and no agent is asked", async () => {
    const { run, runDir, home, storage, artifactId } = await seedAskedRun("r-9510-gone");
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    rmSync(runDir, { recursive: true });
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home);

    await attemptOnce(run.id, deps);

    expect(asked).toEqual([]);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "declined", FOLDER_GONE]]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.replied")).toEqual([
      expect.objectContaining({ id: c1.id }),
    ]);
  });

  test("SC9510: a question on a run with no linked agent session is declined as unanswered, and no agent is asked", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9510-unlinked", {
      sessions: [],
    });
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home);

    await attemptOnce(run.id, deps);

    expect(asked).toEqual([]);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "declined", NO_ANSWER]]);
  });

  test("SC9511: each question takes the status the agent gave it, and one whose id the answer leaves out is declined as unanswered", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9511");
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    const c2 = await ask(storage, run.id, artifactId, "Rename it for me");
    const c3 = await ask(storage, run.id, artifactId, "And this?");
    const fake = fakeHost(EMPTY_BOX, false);
    const json = answersJson({
      [c1.id]: ["answered", "Because."],
      [c2.id]: ["declined", "Not from here; I would rename x to y."],
      c99: ["answered", "to no question"],
    });
    const fenced = `Here you go:\n\`\`\`json\n${json}\n\`\`\``;
    const { deps } = askingDeps(storage, fake.host, home, [
      { ok: true, sessionId: "s-q", output: fenced },
    ]);

    await attemptOnce(run.id, deps);

    expect(await threadOf(storage, run.id)).toEqual([
      [c1.id, "answered", "Because."],
      [c2.id, "declined", "Not from here; I would rename x to y."],
      [c3.id, "declined", NO_ANSWER],
    ]);
  });

  test.each([
    ["failed", "the call fails", FAILED],
    ["aborted", "the call is cut off at its time limit", ABORTED],
    ["prose", "the reply is not the JSON asked for", PROSE],
    [
      "status",
      "the reply gives a status that is not one",
      answer("s-q", { c1: ["changed", "I renamed it."] }),
    ],
    [
      "requested",
      "the reply asks the run, which has ended, for a change",
      answer("s-q", { c1: ["requested", ""] }),
    ],
    ["empty", "the reply's answer is empty", answer("s-q", { c1: ["answered", " "] })],
  ] as const)(
    "SC9511 %s: when %s, the question is declined as unanswered",
    async (id, _name, reply) => {
      const { run, home, storage, artifactId } = await seedAskedRun(`r-9511-${id}`);
      const c1 = await ask(storage, run.id, artifactId, "Why?");
      const fake = fakeHost(EMPTY_BOX, false);
      const { deps, asked } = askingDeps(storage, fake.host, home, [reply]);

      await attemptOnce(run.id, deps);

      expect(asked).toHaveLength(1);
      expect(await threadOf(storage, run.id)).toEqual([[c1.id, "declined", NO_ANSWER]]);
      expect(await payloadsOf(storage, run.id, "artifact.comment.replied")).toHaveLength(1);
    },
  );

  test("SC9512: a follow-up posted while the call is in flight gets no answer written over it, and is asked next with the whole thread", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9512");
    const c1 = await ask(storage, run.id, artifactId, "Why one file per run?");
    const c2 = await ask(storage, run.id, artifactId, "And the name?");
    const fake = fakeHost(EMPTY_BOX, false);
    let release = () => {};
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = answer("s-q", {
      [c1.id]: ["answered", "It keeps it simple."],
      [c2.id]: ["answered", "From the branch."],
    });
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      () => inFlight.then(() => first),
      answer("s-q", { [c1.id]: ["answered", "Still one file."] }),
    ]);

    const asking = scheduleDelivery(run.id, deps);
    for (let i = 0; i < 100 && asked.length === 0; i++) await Bun.sleep(10);
    await storage.comments.addUserReply(run.id, c1.id, "I meant for big runs", {
      runState: "finished",
    });
    const followUp = scheduleDelivery(run.id, deps);
    await Bun.sleep(20);
    expect(asked).toHaveLength(1);
    release();
    await asking;
    expect(await threadOf(storage, run.id)).toEqual([
      [c1.id, "sent", "I meant for big runs"],
      [c2.id, "answered", "From the branch."],
    ]);
    await followUp;
    stopDeliveries();

    expect(asked.map((request) => request.session)).toEqual([
      undefined,
      { mode: "resume", id: "s-q" },
    ]);
    expect(asked[1]?.prompt).toContain("user: I meant for big runs");
    expect(asked[1]?.prompt).not.toContain("And the name?");
    expect(await threadOf(storage, run.id)).toEqual([
      [c1.id, "answered", "Still one file."],
      [c2.id, "answered", "From the branch."],
    ]);
  });

  test.each([
    ["closed", false],
    ["still open", true],
  ])(
    "SC9513: a question left delivered by a server that stopped during its call is asked again, once, with the run's own agent %s",
    async (_label, isOpen) => {
      const { run, home, storage, artifactId } = await seedAskedRun(`r-9513-${isOpen}`);
      const c1 = await ask(storage, run.id, artifactId, "Why?");
      await storage.comments.markDelivered(run.id, [c1]);
      await logAsked(storage, run, "artifact.comment.delivered", { ids: [c1.id], sessions: [] });
      const fake = fakeHost(EMPTY_BOX, isOpen);
      const { deps, asked } = askingDeps(storage, fake.host, home, [
        answer("s-q", { [c1.id]: ["answered", "Because."] }),
      ]);

      await deliverLeftQuestions(deps);
      for (let i = 0; i < 100 && asked.length === 0; i++) await Bun.sleep(10);
      await attemptOnce(run.id, deps);

      expect(asked).toHaveLength(1);
      expect(asked[0]?.prompt).toContain("Why?");
      expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "Because."]]);
    },
  );

  test("a question the run's agent got in its last turn is left to it while that agent is open", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-last-turn");
    const place = { artifactId, audience: "agent", kind: "global" } as const;
    const [c1] = await storage.comments.add(run.id, [{ ...place, text: "Why?" }], {
      runState: "running",
    });
    if (c1 === undefined) throw new Error("no comment stored");
    await storage.comments.markDelivered(run.id, [c1]);
    const { deps, asked } = askingDeps(storage, fakeHost(EMPTY_BOX, true).host, home, []);
    await attemptOnce(run.id, deps);
    expect(asked).toHaveLength(0);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "delivered", "Why?"]]);
  });

  test.each([
    ["running", "the run's agent"],
    ["blocked", "the run's agent"],
    ["no state", "the run's agent"],
    ["completed", "a headless call"],
    ["failed", "a headless call"],
    ["cancelled", "a headless call"],
    ["waiting", "a headless call"],
  ] as const)("SC9605: a whole-run question on a run with %s goes to %s", async (status, to) => {
    const going = to === "the run's agent";
    const { run, home, storage } = await seedAskedRun(`r-9605-${status}`, {}, status);
    await storage.comments.add(
      run.id,
      [{ artifactId: null, audience: "agent", kind: "global", text: "What did this run change?" }],
      { runState: going || status === "waiting" ? "running" : "finished" },
    );
    const fake = fakeHost(EMPTY_BOX, (name) => going && name === "s1");
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { c1: ["answered", "One file."] }),
    ]);

    await attemptOnce(run.id, deps);

    const message = going ? fake.typed[0]?.text : asked[0]?.prompt;
    expect(message).toContain("c1 · whole run\n  What did this run change?");
    expect(message).not.toContain("This is a question");
    expect(fake.typed.map((t) => t.name)).toEqual(going ? ["s1"] : []);
    expect(asked).toHaveLength(going ? 0 : 1);
    expect((await storage.comments.list(run.id))[0]?.status).toBe(going ? "delivered" : "answered");
    expect(await payloadsOf(storage, run.id, "artifact.comment.delivered")).toEqual([
      expect.objectContaining({ ids: ["c1"] }),
    ]);
  });

  test("SC9515: after a restart, an agent comment written while the run went that never reached its agent is asked; one from before yok recorded the run's state stays sent", async () => {
    const dbHome = realpathSync(mkdtempSync(join(tmpdir(), "yok-ask-db-")));
    const made = await seedAskedRun("r-9515-old", {}, "completed", openStorage(dbHome));
    const { run, home, storage, artifactId } = made;
    await storage.comments.add(
      run.id,
      [
        { artifactId, audience: "agent", kind: "global", text: "Left while it ran" },
        { artifactId, audience: "agent", kind: "global", text: "Left before the upgrade" },
      ],
      { runState: "running" },
    );
    forgetRunState(dbHome, "c2");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { c1: ["answered", "Noted."] }),
    ]);

    await attemptOnce(run.id, deps);

    expect(asked[0]?.prompt).toContain("Left while it ran");
    expect(asked[0]?.prompt).not.toContain("Left before the upgrade");
    expect((await storage.comments.list(run.id)).map((c) => [c.id, c.status])).toEqual([
      ["c1", "answered"],
      ["c2", "sent"],
    ]);
  });

  test("SC9515: a question that failed to reach the run's stopped agent is asked on the next check after the run ends, with no other trigger", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9515-down", {}, "running");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "global", text: "Why?" }],
      { runState: "running" },
    );
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { c1: ["answered", "Because."] }),
    ]);
    await attemptOnce(run.id, deps);
    expect(lastDelivery(run.id)).toEqual({
      kind: "failed",
      reason: "agent session is not running",
    });
    await endRun(storage, run);

    await deliverLeftQuestions(deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);

    expect(asked).toHaveLength(1);
    expect(await threadOf(storage, run.id)).toEqual([["c1", "answered", "Because."]]);
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-q")]);
  });

  test("SC9515: a question typed into the run's agent waits while that agent's terminal is still up after the run ended, and is asked on the next check once it is gone, once", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9515-ending", {}, "running");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "global", text: "Why?" }],
      { runState: "running" },
    );
    const runAgentUp = fakeHost(EMPTY_BOX, (name) => name === "s1");
    const up = askingDeps(storage, runAgentUp.host, home);
    await attemptOnce(run.id, up.deps);
    expect(runAgentUp.typed.map((t) => t.name)).toEqual(["s1"]);
    await endRun(storage, run);

    await attemptOnce(run.id, up.deps);
    expect(up.asked).toEqual([]);
    expect(lastDelivery(run.id)).toEqual({ kind: "nothing" });

    const runAgentGone = fakeHost(EMPTY_BOX, false);
    const gone = askingDeps(storage, runAgentGone.host, home, [
      answer("s-q", { c1: ["answered", "Because."] }),
    ]);
    await deliverLeftQuestions(gone.deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);
    await attemptOnce(run.id, gone.deps);

    expect(gone.asked).toHaveLength(1);
    expect(gone.asked[0]?.prompt).toContain("Why?");
    expect(await threadOf(storage, run.id)).toEqual([["c1", "answered", "Because."]]);
  });

  test("SC4: the check of left questions asks only the ended run holding an open agent question", async () => {
    const storage = memoryStorage();
    const seed = (id: string, status: State["status"] = "completed") =>
      seedAskedRun(id, { project: id }, status, storage);
    const open = await seed("r-sc4-open");
    const why = await ask(storage, open.run.id, open.artifactId, "Why?");
    const team = await seed("r-sc4-team");
    await storage.comments.add(
      team.run.id,
      [{ artifactId: team.artifactId, audience: "team", kind: "global", text: "for the team" }],
      { runState: "finished" },
    );
    const answered = await seed("r-sc4-answered");
    const done = await ask(storage, answered.run.id, answered.artifactId, "Why?");
    await storage.comments.reply(answered.run.id, done.id, {
      status: "answered",
      text: "Because.",
    });
    const going = await seed("r-sc4-going", "running");
    await ask(storage, going.run.id, going.artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, open.home, [
      answer("s-q", { [why.id]: ["answered", "One file per run."] }),
    ]);

    await deliverLeftQuestions(deps);
    for (let i = 0; i < 30 && lastDelivery(open.run.id) === undefined; i++) await Bun.sleep(10);
    stopDeliveries();

    expect(asked.map((request) => request.cwd)).toEqual([open.runDir]);
    const others = [team, answered, going].map(({ run }) => [run.id, lastDelivery(run.id)]);
    expect(others).toEqual([team, answered, going].map(({ run }) => [run.id, undefined]));
    expect((await storage.comments.listRunsWithOpenAgentComments()).toSorted()).toEqual(
      [going.run.id].toSorted(),
    );
  });

  test("SC9515: a question left waiting across a server restart is asked", async () => {
    const { run, home, storage, artifactId } = await seedAskedRun("r-9515");
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { [c1.id]: ["answered", "Because."] }),
    ]);

    await resumeDeliveries(deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);

    expect(asked).toHaveLength(1);
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "Because."]]);
  });
});

describe("comments on a run that waits for its merge", () => {
  const SAVED = "Added to the list. Press Start when you're ready.";

  // What the call gives each comment, on a waiting run whose session is closed.
  const askWaiting = async (id: string, words: readonly string[], replies: Replies) => {
    const seeded = await seedAskedRun(id, {}, "waiting");
    const { run, home, storage, artifactId } = seeded;
    const place = { artifactId, audience: "agent", kind: "global" } as const;
    await storage.comments.add(
      run.id,
      words.map((text) => ({ ...place, text })),
      { runState: "running" },
    );
    const { deps, asked } = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [
      answer("s-q", replies),
    ]);
    return { ...seeded, deps, asked };
  };

  test("one call tells a question from a change request: each gets its status, the question the call's words and the change yok's own, and the run stays as it was", async () => {
    const { run, storage, deps, asked } = await askWaiting(
      "r-wait-both",
      ["Why a loop?", "Rename total to sum."],
      { c1: ["answered", "It retries."], c2: ["requested", ""] },
    );
    const before = await storage.runs.readState(run.id);

    await attemptOnce(run.id, deps);

    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain("with the status answered or declined or requested");
    expect(await threadOf(storage, run.id)).toEqual([
      ["c1", "answered", "It retries."],
      ["c2", "requested", SAVED],
    ]);
    expect(await payloadsOf(storage, run.id, "artifact.comment.replied")).toEqual([
      expect.objectContaining({ id: "c1", status: "answered" }),
      expect.objectContaining({ id: "c2", status: "requested" }),
    ]);
    const after = await storage.runs.readState(run.id);
    expect([after?.status, after?.blockers]).toEqual([before?.status, before?.blockers]);
  });

  test("a comment left delivered by a server that stopped during its call is asked again on the next check", async () => {
    const { run, storage, deps, asked } = await askWaiting("r-wait-left", ["Rename it."], {
      c1: ["requested", ""],
    });
    await storage.comments.markDelivered(run.id, await storage.comments.list(run.id));

    await deliverLeftQuestions(deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);
    await deliverLeftQuestions(deps);
    await attemptOnce(run.id, deps);

    expect(asked).toHaveLength(1);
    expect((await storage.comments.list(run.id))[0]?.status).toBe("requested");
  });

  test("a change the call gives no text is saved, and the question beside it keeps its answer", async () => {
    const { run, home, storage } = await askWaiting("r-wait-no-text", ["Why?", "Rename it."], {});
    const answers = [
      { id: "c1", status: "answered", text: "It retries." },
      { id: "c2", status: "requested" },
    ];
    const reply = async () => ({
      ok: true as const,
      sessionId: "s-q",
      output: JSON.stringify({ answers }),
    });
    const { deps } = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [reply]);

    await attemptOnce(run.id, deps);

    expect(await threadOf(storage, run.id)).toEqual([
      ["c1", "answered", "It retries."],
      ["c2", "requested", SAVED],
    ]);
  });

  test("a saved change whose follow-up fails while the pull request is merged says so", async () => {
    const { run, home, storage, deps } = await askWaiting("r-wait-fail", ["Rename it."], {
      c1: ["requested", ""],
    });
    await attemptOnce(run.id, deps);
    await storage.comments.addUserReply(run.id, "c1", "Why total?", { runState: "running" });
    const url = "https://github.com/o/r/pull/1";
    const merged = { state: "merged", prs: [{ url, state: "merged" }], items: [] };
    const failing = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [
      async () => {
        await logAsked(storage, run, "workflow.trigger.fired", merged);
        return { ok: false, error: new Error("usage limit") };
      },
    ]);

    await attemptOnce(run.id, failing.deps);

    const said = "Not done: the pull request was merged first.";
    expect(await threadOf(storage, run.id)).toEqual([["c1", "declined", said]]);
  });

  test.each<[string, readonly (readonly [string, string])[], string]>([
    ["one message", [["Rename total", SAVED]], "Rename total"],
    ["one saved with other words", [["Rename total", "The run takes it."]], "Rename total"],
    [
      "a question that became a change",
      [
        ["Is total right?", "Yes."],
        ["Rename it", SAVED],
      ],
      "Rename it (after: Is total right?)",
    ],
    [
      "a question about the saved change",
      [
        ["Rename total", SAVED],
        ["Which files?", `Only cart.ts.\n\n${SAVED}`],
      ],
      "Rename total · Which files?",
    ],
    [
      "two questions the working agent answered",
      [
        ["Rename total", SAVED],
        ["Which files?", "Only cart.ts.\n\nThe change is still on the list."],
        ["Any tests?", "One.\n\nThe change is still on the list."],
      ],
      "Rename total · Which files? · Any tests?",
    ],
    [
      "a question whose call failed",
      [
        ["Rename total", SAVED],
        ["Which files?", "no answer was given"],
      ],
      "Rename total · Which files?",
    ],
    [
      "a change after one that was made",
      [
        ["Rename total", SAVED],
        ["Done?", "Renamed in abc1234."],
        ["Rename the test too", SAVED],
      ],
      "Rename the test too (after: Rename total)",
    ],
  ])("a saved change is listed by %s", (_name, said, words) => {
    const thread = said.flatMap(([asked, answer]) => [
      { by: "user" as const, text: asked },
      { by: "agent" as const, text: answer },
    ]);
    expect(describeSavedChange(thread)).toBe(words);
  });

  test("a change that was removed gets no reply when the run ends, and the run is not looked at for it", async () => {
    const { run, storage, deps } = await askWaiting("r-wait-removed", ["Rename it."], {
      c1: ["requested", ""],
    });
    await attemptOnce(run.id, deps);
    await storage.comments.setResolved(run.id, "c1", true);
    await endRun(storage, run);

    expect(await storage.comments.listRunsWithOpenAgentComments()).toEqual([]);
    await attemptOnce(run.id, deps);

    expect((await storage.comments.list(run.id))[0]).toMatchObject({ status: "requested" });
  });

  test("a request the run never answered is declined on the next check once the run has ended, with no call", async () => {
    const { run, storage, deps, asked } = await askWaiting("r-wait-ended", ["Rename it."], {
      c1: ["requested", ""],
    });
    await attemptOnce(run.id, deps);
    await endRun(storage, run);

    await deliverLeftQuestions(deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "nothing"; i++) await Bun.sleep(10);

    expect(asked).toHaveLength(1);
    expect(await threadOf(storage, run.id)).toEqual([["c1", "declined", RUN_ENDED]]);
  });

  test.each<[string, string, JsonValue]>([
    ["no work", "", null],
    [
      "a round the wake started",
      "workflow.trigger.fired",
      { state: "open", prs: [{ url: "https://github.com/o/r/pull/1", state: "open" }], items: [] },
    ],
    [
      "a session of the run's agent",
      "hooks.session-start.called",
      { agent: "claude", sessionId: "s1", source: "resume" },
    ],
  ])(
    "the next question after %s resumes the chat only when that chat saw the run's work",
    async (name, type, payload) => {
      const id = `r-wait-stale-${type || "none"}`;
      const { run, storage, home } = await seedAskedRun(id, {}, "waiting");
      const place = { artifactId: null, audience: "agent", kind: "global" } as const;
      const write = (text: string) =>
        storage.comments.add(run.id, [{ ...place, text }], { runState: "running" });
      const { deps, asked } = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [
        answer("s-q", { c1: ["answered", "It retries."] }),
        answer("s-q2", { c2: ["answered", "Twice."] }),
      ]);
      await write("Why a loop?");
      await attemptOnce(run.id, deps);
      if (type !== "") await logAsked(storage, run, type, payload);
      await write("How often?");
      await attemptOnce(run.id, deps);

      const resumed = name === "no work" ? ({ mode: "resume", id: "s-q" } as const) : undefined;
      expect(asked.map((request) => request.session)).toEqual([undefined, resumed]);
    },
  );

  test("the call is told to check the run's work before it asks for a change, and is not sent an approval left unanswered", async () => {
    const { run, storage, artifactId, deps, asked } = await askWaiting(
      "r-wait-approve",
      ["Rename it."],
      { c2: ["answered", "Already renamed."] },
    );
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "approve", text: "" }],
      { runState: "running" },
    );
    const [first, approval] = await storage.comments.list(run.id);
    await storage.comments.markDelivered(run.id, approval === undefined ? [] : [approval]);
    await storage.comments.reply(run.id, first?.id ?? "", { status: "answered", text: "Ok." });
    await storage.comments.addUserReply(run.id, first?.id ?? "", "And now?", {
      runState: "running",
    });

    await attemptOnce(run.id, deps);

    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).not.toContain("approved");
    expect(asked[0]?.systemPrompt).toContain("whether the run's work already holds it");
    expect(asked[0]?.systemPrompt).toContain("and an empty text");
  });

  test("a question under an earlier approval is asked, with the whole thread", async () => {
    const { run, storage, artifactId, deps, asked } = await askWaiting("r-wait-approved", [], {
      c1: ["answered", "They are not."],
    });
    const approval = { artifactId, audience: "agent", kind: "approve", text: "" } as const;
    await storage.comments.add(run.id, [approval], { runState: "running" });
    await storage.comments.reply(run.id, "c1", { status: "answered", text: "Going on." });
    await storage.comments.addUserReply(run.id, "c1", "Are prices rounded?", {
      runState: "running",
    });

    await attemptOnce(run.id, deps);

    expect(asked[0]?.prompt).toContain("  user: Are prices rounded?");
    const [answered] = await storage.comments.list(run.id);
    expect([answered?.status, answered?.thread.at(-1)?.text]).toEqual([
      "answered",
      "They are not.",
    ]);
  });

  const fired = (state: "open" | "merged" | "closed"): JsonValue => ({
    state,
    prs: [{ url: "https://github.com/o/r/pull/1", state }],
    items: [],
  });
  const beforeRequest = (state: string) => `Not done: the pull request was ${state} first.`;

  test.each<[string, string, JsonValue, string, string]>([
    [
      "the pull request merges",
      "workflow.trigger.fired",
      fired("merged"),
      "declined",
      beforeRequest("merged"),
    ],
    [
      "the pull request closes",
      "workflow.trigger.fired",
      fired("closed"),
      "declined",
      beforeRequest("closed"),
    ],
    ["the run ends", "workflow.completed", {}, "declined", RUN_ENDED],
    [
      "the run wakes for something else",
      "workflow.trigger.fired",
      fired("open"),
      "requested",
      SAVED,
    ],
  ])(
    "when %s during the call, the change request gets the matching status and words",
    async (name, type, payload, status, words) => {
      const id = `r-wait-mid-${name.replaceAll(" ", "-")}`;
      const { run, storage, home } = await seedAskedRun(id, {}, "waiting");
      await storage.comments.add(
        run.id,
        [{ artifactId: null, audience: "agent", kind: "global", text: "Rename it." }],
        { runState: "running" },
      );
      const { deps } = askingDeps(storage, fakeHost(EMPTY_BOX, false).host, home, [
        async () => {
          await logAsked(storage, run, type, payload);
          return answer("s-q", { c1: ["requested", ""] });
        },
      ]);

      await attemptOnce(run.id, deps);

      expect(await threadOf(storage, run.id)).toEqual([["c1", status, words]]);
    },
  );
});
