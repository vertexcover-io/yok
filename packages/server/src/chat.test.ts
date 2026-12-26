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
import { FOLDER_GONE, NO_ANSWER } from "./chat.ts";
import {
  deliverEndedRunQuestions,
  lastDelivery,
  resumeDeliveries,
  scheduleDelivery,
  stopDeliveries,
} from "./delivery.ts";
import { claudeOver, EMPTY_BOX, fakeHost, seedRun, seedState } from "./fake-host.ts";

afterEach(stopDeliveries);

const TIERS = { default: "deep", models: { deep: { model: "opus", effort: "high" } } } as const;

// A run whose own session s1 is gone and whose state says STATUS, or that has no state; each test
// takes its own id, since the last delivery is kept per run.
const seedFinishedRun = async (
  id: string,
  overrides: Partial<WorkflowRun> = {},
  status: State["status"] | "no state" = "completed",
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
          status,
          tiers: TIERS,
          ...(status === "blocked" ? { blockers: [blocker] } : {}),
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
  const logged = await appendRunEvent(storage, ref, { type, source: "chat", payload });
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
    const { run, runDir, home, storage, artifactId } = await seedFinishedRun("r-9507", {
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9507-resume", {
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
      const { run, home, storage, artifactId } = await seedFinishedRun("r-chat-prompt", overrides);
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9508", {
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9508-resumed", {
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9510", {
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
    const { run, runDir, home, storage, artifactId } = await seedFinishedRun("r-9510-gone");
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9510-unlinked", {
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9511");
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
    ["empty", "the reply's answer is empty", answer("s-q", { c1: ["answered", " "] })],
  ] as const)(
    "SC9511 %s: when %s, the question is declined as unanswered",
    async (id, _name, reply) => {
      const { run, home, storage, artifactId } = await seedFinishedRun(`r-9511-${id}`);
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9512");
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

  test("SC9513: a question left delivered by a server that stopped during its call is asked again, once", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9513");
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    await storage.comments.markDelivered(run.id, [c1]);
    await logAsked(storage, run, "artifact.comment.delivered", { ids: [c1.id], sessions: [] });
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home, [
      answer("s-q", { [c1.id]: ["answered", "Because."] }),
    ]);

    await deliverEndedRunQuestions(deps);
    for (let i = 0; i < 100 && asked.length === 0; i++) await Bun.sleep(10);
    await attemptOnce(run.id, deps);

    expect(asked).toHaveLength(1);
    expect(asked[0]?.prompt).toContain("Why?");
    expect(await threadOf(storage, run.id)).toEqual([[c1.id, "answered", "Because."]]);
  });

  test("SC9514 (regression): while a run goes, its agent comment reaches the run's own agent and no headless call is made", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9514", {}, "running");
    await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, (name) => name === "s1");
    const { deps, asked } = askingDeps(storage, fake.host, home);

    await attemptOnce(run.id, deps);

    expect(fake.typed.map((t) => t.name)).toEqual(["s1"]);
    expect(fake.typed[0]?.text).toContain("[review] 1 new comment");
    expect(asked).toEqual([]);
  });

  test.each([
    ["running", "the run's agent"],
    ["blocked", "the run's agent"],
    ["no state", "the run's agent"],
    ["completed", "a headless call"],
    ["failed", "a headless call"],
    ["cancelled", "a headless call"],
  ] as const)("SC9605: a whole-run question on a run with %s goes to %s", async (status, to) => {
    const going = to === "the run's agent";
    const { run, home, storage } = await seedFinishedRun(`r-9605-${status}`, {}, status);
    await storage.comments.add(
      run.id,
      [{ artifactId: null, audience: "agent", kind: "global", text: "What did this run change?" }],
      { runState: going ? "running" : "finished" },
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
    const made = await seedFinishedRun("r-9515-old", {}, "completed", openStorage(dbHome));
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

  test("SC9515: a question that failed to reach the run's stopped agent is asked on the minute check after the run ends, with no other trigger", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515-down", {}, "running");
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

    await deliverEndedRunQuestions(deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);

    expect(asked).toHaveLength(1);
    expect(await threadOf(storage, run.id)).toEqual([["c1", "answered", "Because."]]);
    expect(await sessionsOf(storage, run.id)).toEqual([S1, chat("s-q")]);
  });

  test("SC9515: a question typed into the run's agent waits while that agent's terminal is still up after the run ended, and is asked on the minute check once it is gone, once", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun(
      "r-9515-ending",
      {},
      "running",
    );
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
    await deliverEndedRunQuestions(gone.deps);
    for (let i = 0; i < 100 && lastDelivery(run.id)?.kind !== "delivered"; i++) await Bun.sleep(10);
    await attemptOnce(run.id, gone.deps);

    expect(gone.asked).toHaveLength(1);
    expect(gone.asked[0]?.prompt).toContain("Why?");
    expect(await threadOf(storage, run.id)).toEqual([["c1", "answered", "Because."]]);
  });

  test("SC9515: the minute check leaves a going run's question that failed to reach its stopped agent alone", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515-going", {}, "running");
    await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);
    const { deps, asked } = askingDeps(storage, fake.host, home);

    await deliverEndedRunQuestions(deps);
    await Bun.sleep(50);

    expect(lastDelivery(run.id)).toBeUndefined();
    expect(asked).toEqual([]);
    expect((await storage.comments.list(run.id)).map((c) => c.status)).toEqual(["sent"]);
  });

  test("SC4: the minute check asks only the ended run holding an open agent question", async () => {
    const storage = memoryStorage();
    const seed = (id: string, status: State["status"] = "completed") =>
      seedFinishedRun(id, { project: id }, status, storage);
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

    await deliverEndedRunQuestions(deps);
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
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515");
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
