import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ITerminalHost, State, WorkflowRun } from "@yok/sdk";
import { noopLogger, runDirOf } from "@yok/sdk";
import { appendRunEvent, type IStorage, memoryStorage, openStorage } from "@yok/sdk/internal";
import {
  deliverEndedRunQuestions,
  lastDelivery,
  resumeDeliveries,
  scheduleDelivery,
  stopDeliveries,
} from "./delivery.ts";
import { claudeOver, EMPTY_BOX, fakeHost, RULE, seedRun, seedState } from "./fake-host.ts";
import {
  CODEX_REFUSAL,
  closeIdleQuestionAgents,
  NO_ANSWER,
  questionTerminal,
} from "./question-agent.ts";

afterEach(stopDeliveries);

const MINUTE = 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A run whose own session s1 is gone and whose state says STATUS, or that has no state; each test
// takes its own id, since the question agent remembers a resumed session per run.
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
          ...(status === "blocked" ? { blocker } : {}),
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

const startedQuestionAgent = async (storage: IStorage, run: WorkflowRun, sessionId: string) => {
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
  const payload = { agent: "claude", terminal: questionTerminal(run.id), sessionId };
  const logged = await appendRunEvent(storage, ref, {
    type: "question-agent.started",
    source: "question-agent",
    payload,
  });
  if (!logged.ok) throw new Error(logged.error);
};

const deliveryDeps = (storage: IStorage, host: ITerminalHost, home: string) => ({
  storage,
  providerFor: () => claudeOver(host),
  host,
  home,
  log: noopLogger,
});

// One delivery attempt, with no retry left waiting behind it.
const attemptOnce = async (runId: string, deps: ReturnType<typeof deliveryDeps>) => {
  await scheduleDelivery(runId, deps);
  stopDeliveries();
};

// Makes comment ID read as written before yok recorded the run's state on comments.
const forgetRunState = (home: string, id: string) => {
  const db = new Database(join(home, "yok.db"));
  db.run("UPDATE comments SET thread = json_remove(thread, '$[0].runState') WHERE id = ?", [id]);
  db.close();
};

const endRun = async (storage: IStorage, run: WorkflowRun) => {
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
  const input = { type: "workflow.completed", source: "test", payload: {} } as const;
  const logged = await appendRunEvent(storage, ref, input);
  if (!logged.ok) throw new Error(logged.error);
};

const argAfter = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("delivering questions after a run", () => {
  test("SC9507: the first question after a Claude run starts the question agent with it as its first message, never the run's agent, and a team comment is never sent", async () => {
    const { run, runDir, home, storage, artifactId } = await seedFinishedRun("r-9507");
    const c1 = await ask(storage, run.id, artifactId, "Why one file per run?");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "team", kind: "global", text: "for the team" }],
      { runState: "finished" },
    );
    const terminal = questionTerminal(run.id);
    const fake = fakeHost(EMPTY_BOX, false);

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    expect(fake.created.map((spec) => [spec.name, spec.cwd])).toEqual([[terminal, runDir]]);
    const [spec] = fake.created;
    const argv = spec?.argv ?? [];
    expect(argv[0]).toBe("claude");
    const sessionId = argAfter(argv, "--session-id") ?? "";
    expect(sessionId).toMatch(UUID);
    expect(argv).toContain("dontAsk");
    expect(argv.at(-1)).toContain("Why one file per run?");
    expect(argv.at(-1)).not.toContain("for the team");
    expect(spec?.env.YOK_RUN_ID).toBe("");
    expect(fake.typed).toEqual([]);
    const started = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "question-agent.started",
    );
    expect(started.map((e) => e.payload)).toEqual([{ agent: "claude", terminal, sessionId }]);
    const stored = await storage.comments.list(run.id);
    expect(stored.map((c) => [c.id, c.status])).toEqual([
      [c1.id, "delivered"],
      ["c2", "sent"],
    ]);
    const delivered = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "artifact.comment.delivered",
    );
    expect(delivered.map((e) => e.payload)).toEqual([
      { ids: [c1.id], sessions: [{ agent: "claude", sessionId }] },
    ]);
    expect(lastDelivery(run.id)).toEqual({ kind: "delivered", ids: [c1.id] });
  });

  test("SC9507: a later question is typed into the live question agent, never the run's own session", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9507-live");
    await startedQuestionAgent(storage, run, "s-q");
    await ask(storage, run.id, artifactId, "And the second file?");
    const terminal = questionTerminal(run.id);
    const fake = fakeHost(EMPTY_BOX, (name) => name === terminal);

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    expect(fake.created).toEqual([]);
    expect(fake.typed.map((t) => t.name)).toEqual([terminal]);
    expect(fake.typed[0]?.text).toContain("And the second file?");
    expect((await storage.comments.list(run.id)).map((c) => c.status)).toEqual(["delivered"]);
  });

  test("SC9502: the question agent's env blanks the run owner's GitHub token, the server's GitHub and Slack tokens, the Slack thread and the run id", async () => {
    const storage = memoryStorage();
    const owner = { id: 1, login: "owner", name: "O", email: "", token: "gho_owner" };
    const [userId] = await storage.users.saveGitHubUser(owner);
    const { run, home, artifactId } = await seedFinishedRun(
      "r-9502",
      { source: "slack", user: userId },
      "completed",
      storage,
    );
    await ask(storage, run.id, artifactId, "Why?");
    const serverEnv = {
      GH_TOKEN: "server-gh",
      GITHUB_TOKEN: "server-github",
      SLACK_BOT_TOKEN: "xoxb-server",
      SLACK_SIGNING_SECRET: "slack-secret",
      YOK_SLACK_THREAD: "C1/1.2",
    };
    const saved = Object.fromEntries(Object.keys(serverEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, serverEnv);
    const fake = fakeHost(EMPTY_BOX, false);
    try {
      await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const env = fake.created[0]?.env ?? {};
    const blanked = [...Object.keys(serverEnv), "YOK_RUN_ID"];
    expect(Object.fromEntries(blanked.map((key) => [key, env[key]]))).toEqual(
      Object.fromEntries(blanked.map((key) => [key, ""])),
    );
    expect(Object.values(env)).not.toContain("gho_owner");
  });

  test("SC9508: a closed question agent resumes its chat; a failed resume goes on in a recorded new session given the whole thread", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9508");
    await startedQuestionAgent(storage, run, "s-old");
    const c3 = await ask(storage, run.id, artifactId, "Why one file per run?");
    await storage.comments.reply(run.id, c3.id, {
      status: "answered",
      text: "It keeps it simple.",
    });
    await storage.comments.addUserReply(run.id, c3.id, "And for big runs?", {
      runState: "finished",
    });
    const fake = fakeHost(EMPTY_BOX, false);
    const deps = deliveryDeps(storage, fake.host, home);
    const questionEvents = async () =>
      (await storage.runs.readEvents(run.id)).filter((e) => e.type.startsWith("question-agent."));

    await attemptOnce(run.id, deps);
    const resumedArgv = fake.created[0]?.argv ?? [];
    expect(argAfter(resumedArgv, "--resume")).toBe("s-old");
    expect(resumedArgv.at(-2)).toBe("--append-system-prompt");
    expect(await questionEvents()).toHaveLength(1);
    expect(lastDelivery(run.id)).toEqual({
      kind: "waiting",
      reason: "the question agent is starting",
    });

    await attemptOnce(run.id, deps);
    const freshArgv = fake.created[1]?.argv ?? [];
    const fresh = argAfter(freshArgv, "--session-id") ?? "";
    expect(fresh).toMatch(UUID);
    expect((await questionEvents()).at(-1)?.payload).toEqual({ sessionId: fresh });
    expect((await storage.runs.readState(run.id))?.questionAgent?.sessionIds).toEqual([
      "s-old",
      fresh,
    ]);
    const message = freshArgv.at(-1) ?? "";
    const order = [
      "Why one file per run?",
      "agent: It keeps it simple.",
      "user: And for big runs?",
    ];
    const at = order.map((words) => message.indexOf(words));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect(at).toEqual(at.toSorted((a, b) => a - b));
    expect((await storage.comments.list(run.id)).map((c) => c.status)).toEqual(["delivered"]);
  });

  test("SC3: a question agent whose start event is not stored is killed and its question stays sent", async () => {
    // Storage whose event write throws for the one event type given.
    const failingOn = (storage: IStorage, type: string): IStorage => ({
      ...storage,
      runs: {
        ...storage.runs,
        appendEvent: async (runId, write) => {
          if (write.event.type === type) throw new Error("disk full");
          return storage.runs.appendEvent(runId, write);
        },
      },
    });
    const cases = [
      { id: "r-sc3-started", event: "question-agent.started", earlier: false },
      { id: "r-sc3-added", event: "question-agent.session-added", earlier: true },
    ];
    for (const { id, event, earlier } of cases) {
      const { run, home, storage, artifactId } = await seedFinishedRun(id);
      if (earlier) await startedQuestionAgent(storage, run, "s-old");
      const question = await ask(storage, run.id, artifactId, "Why one file per run?");
      const fake = fakeHost(EMPTY_BOX, false);
      const deps = deliveryDeps(failingOn(storage, event), fake.host, home);

      // A run with an earlier session first resumes it, and starts a new one on the next attempt.
      if (earlier) await attemptOnce(run.id, deps);
      await attemptOnce(run.id, deps);

      expect({ event, kind: lastDelivery(run.id)?.kind }).toEqual({ event, kind: "failed" });
      expect(fake.killed.at(-1)).toBe(questionTerminal(run.id));
      expect((await storage.comments.list(run.id)).map((c) => [c.id, c.status])).toEqual([
        [question.id, "sent"],
      ]);
      const delivered = (await storage.runs.readEvents(run.id)).filter(
        (e) => e.type === "artifact.comment.delivered",
      );
      expect(delivered).toEqual([]);
    }
  });

  test("SC9510: a Codex run's question left waiting when it ended is declined, and no agent starts", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9510", {
      sessions: [{ agent: "codex", sessionId: "s1" }],
    });
    const [c1] = await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "global", text: "Why?" }],
      { runState: "running" },
    );
    const fake = fakeHost(EMPTY_BOX, false);

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    const [stored] = await storage.comments.list(run.id);
    expect([stored?.status, stored?.thread.at(-1)?.text]).toEqual(["declined", CODEX_REFUSAL]);
    const replied = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "artifact.comment.replied",
    );
    expect(replied.map((e) => e.payload)).toEqual([expect.objectContaining({ id: c1?.id })]);
    expect(fake.created).toEqual([]);
  });

  test("SC9514 (regression): while a run goes, its agent comment reaches the run's own agent and no question agent starts", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9514", {}, "running");
    await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, (name) => name === "s1");

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    expect(fake.typed.map((t) => t.name)).toEqual(["s1"]);
    expect(fake.typed[0]?.text).toContain("[review] 1 new comment");
    expect(fake.created).toEqual([]);
  });

  test.each([
    ["running", "the run's agent"],
    ["blocked", "the run's agent"],
    ["no state", "the run's agent"],
    ["completed", "the question agent"],
    ["failed", "the question agent"],
    ["cancelled", "the question agent"],
  ] as const)("SC9605: a whole-run question on a run with %s goes to %s", async (status, to) => {
    const going = to === "the run's agent";
    const { run, home, storage } = await seedFinishedRun(`r-9605-${status}`, {}, status);
    await storage.comments.add(
      run.id,
      [{ artifactId: null, audience: "agent", kind: "global", text: "What did this run change?" }],
      { runState: going ? "running" : "finished" },
    );
    const fake = fakeHost(EMPTY_BOX, (name) => going && name === "s1");

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    const message = going ? fake.typed[0]?.text : fake.created[0]?.argv.at(-1);
    expect(message).toContain("c1 · whole run\n  What did this run change?");
    expect(message?.includes("This is a question, not a request for a change")).toBe(going);
    expect(fake.typed.map((t) => t.name)).toEqual(going ? ["s1"] : []);
    expect(fake.created.map((spec) => spec.name)).toEqual(going ? [] : [questionTerminal(run.id)]);
    expect((await storage.comments.list(run.id))[0]?.status).toBe("delivered");
    const delivered = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "artifact.comment.delivered",
    );
    expect(delivered.map((e) => e.payload)).toEqual([expect.objectContaining({ ids: ["c1"] })]);
  });

  test("SC9515: after a restart, an agent comment written while the run went that never reached its agent goes to the question agent; one from before yok recorded the run's state stays sent", async () => {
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

    await attemptOnce(run.id, deliveryDeps(storage, fake.host, home));

    const message = fake.created[0]?.argv.at(-1);
    expect(message).toContain("Left while it ran");
    expect(message).not.toContain("Left before the upgrade");
    expect((await storage.comments.list(run.id)).map((c) => [c.id, c.status])).toEqual([
      ["c1", "delivered"],
      ["c2", "sent"],
    ]);
  });

  test("SC9515: a question that failed to reach the run's stopped agent goes to the question agent on the minute check after the run ends, with no other trigger", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515-down", {}, "running");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "global", text: "Why?" }],
      { runState: "running" },
    );
    const fake = fakeHost(EMPTY_BOX, false);
    const deps = deliveryDeps(storage, fake.host, home);
    await attemptOnce(run.id, deps);
    expect(lastDelivery(run.id)).toEqual({
      kind: "failed",
      reason: "agent session is not running",
    });
    await endRun(storage, run);

    await deliverEndedRunQuestions(deps);
    for (let i = 0; i < 30 && fake.created.length === 0; i++) await Bun.sleep(10);

    expect(fake.created.map((spec) => spec.name)).toEqual([questionTerminal(run.id)]);
    expect((await storage.comments.list(run.id)).map((c) => c.status)).toEqual(["delivered"]);
    const started = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "question-agent.started",
    );
    expect(started).toHaveLength(1);
  });

  test("SC9515: a question typed into the run's agent but not answered before the run ended goes to the question agent on the minute check, once", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515-held", {}, "running");
    await storage.comments.add(
      run.id,
      [{ artifactId, audience: "agent", kind: "global", text: "Why?" }],
      { runState: "running" },
    );
    const going = fakeHost(EMPTY_BOX, (name) => name === "s1");
    await attemptOnce(run.id, deliveryDeps(storage, going.host, home));
    expect(going.typed.map((t) => t.name)).toEqual(["s1"]);
    const typedAt = (await storage.comments.list(run.id))[0]?.deliveredAt ?? "";
    await endRun(storage, run);
    await Bun.sleep(5);

    const fake = fakeHost(EMPTY_BOX, false);
    await deliverEndedRunQuestions(deliveryDeps(storage, fake.host, home));
    for (let i = 0; i < 30 && fake.created.length === 0; i++) await Bun.sleep(10);
    stopDeliveries();

    expect(fake.created.map((spec) => spec.name)).toEqual([questionTerminal(run.id)]);
    expect(fake.created[0]?.argv.at(-1)).toContain("Why?");
    const [handed] = await storage.comments.list(run.id);
    expect(handed?.status).toBe("delivered");
    expect(Date.parse(handed?.deliveredAt ?? "")).toBeGreaterThan(Date.parse(typedAt));

    const live = fakeHost(EMPTY_BOX, (name) => name === questionTerminal(run.id));
    await attemptOnce(run.id, deliveryDeps(storage, live.host, home));
    expect([live.created, live.typed]).toEqual([[], []]);
  });

  test("SC9515: a question typed into the run's agent waits while that agent's terminal is still up after the run ended, and goes to the question agent once it is gone", async () => {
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
    await attemptOnce(run.id, deliveryDeps(storage, runAgentUp.host, home));
    await endRun(storage, run);

    await attemptOnce(run.id, deliveryDeps(storage, runAgentUp.host, home));
    expect(runAgentUp.created).toEqual([]);
    expect(lastDelivery(run.id)).toEqual({ kind: "nothing" });

    const runAgentGone = fakeHost(EMPTY_BOX, false);
    await attemptOnce(run.id, deliveryDeps(storage, runAgentGone.host, home));
    expect(runAgentGone.created.map((spec) => spec.name)).toEqual([questionTerminal(run.id)]);
  });

  test("SC9515: the minute check leaves a going run's question that failed to reach its stopped agent alone", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515-going", {}, "running");
    await ask(storage, run.id, artifactId, "Why?");
    const fake = fakeHost(EMPTY_BOX, false);

    await deliverEndedRunQuestions(deliveryDeps(storage, fake.host, home));
    await Bun.sleep(50);

    expect(lastDelivery(run.id)).toBeUndefined();
    expect(fake.created).toEqual([]);
    expect((await storage.comments.list(run.id)).map((c) => c.status)).toEqual(["sent"]);
  });

  test("SC4: the minute check schedules only the ended run holding an open agent question", async () => {
    const storage = memoryStorage();
    const seed = (id: string, status: State["status"] = "completed") =>
      seedFinishedRun(id, { project: id }, status, storage);
    const open = await seed("r-sc4-open");
    await ask(storage, open.run.id, open.artifactId, "Why?");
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

    await deliverEndedRunQuestions(deliveryDeps(storage, fake.host, open.home));
    for (let i = 0; i < 30 && fake.created.length === 0; i++) await Bun.sleep(10);
    stopDeliveries();

    expect(fake.created.map((spec) => spec.name)).toEqual([questionTerminal(open.run.id)]);
    const others = [team, answered, going].map(({ run }) => [run.id, lastDelivery(run.id)]);
    expect(others).toEqual([team, answered, going].map(({ run }) => [run.id, undefined]));
    expect((await storage.comments.listRunsWithOpenAgentComments()).toSorted()).toEqual(
      [open.run.id, going.run.id].toSorted(),
    );
  });

  test("SC9515: a question left waiting across a server restart reaches the question agent", async () => {
    const { run, home, storage, artifactId } = await seedFinishedRun("r-9515");
    const c1 = await ask(storage, run.id, artifactId, "Why?");
    const terminal = questionTerminal(run.id);
    const fake = fakeHost(EMPTY_BOX, false);

    await resumeDeliveries(deliveryDeps(storage, fake.host, home));
    for (let i = 0; i < 60 && (await storage.comments.list(run.id))[0]?.status !== "delivered"; i++)
      await Bun.sleep(100);

    expect(fake.created.map((spec) => spec.name)).toEqual([terminal]);
    expect((await storage.comments.list(run.id)).map((c) => [c.id, c.status])).toEqual([
      [c1.id, "delivered"],
    ]);
  }, 10_000);
});

describe("closing question agents", () => {
  const ANSWERED_ONLY = "answered";
  const TYPING = `${RULE}\n❯ half a question\n${RULE}\n  Model: Opus`;
  const BUSY = `· Ionizing… (6s · ↓ 359 tokens)\n${EMPTY_BOX}`;

  const liveAgent = async (id: string, state: typeof ANSWERED_ONLY | "delivered") => {
    const made = await seedFinishedRun(id);
    await startedQuestionAgent(made.storage, made.run, "s-q");
    const c1 = await ask(made.storage, id, made.artifactId, "Why?");
    if (state === "answered") {
      await made.storage.comments.reply(id, c1.id, { status: "answered", text: "Because." });
    } else {
      await made.storage.comments.markDelivered(id, [c1]);
    }
    return made;
  };

  const close = async (
    made: Awaited<ReturnType<typeof liveAgent>>,
    screen: string,
    afterMinutes: number,
  ) => {
    const fake = fakeHost(screen, (name) => name === questionTerminal(made.run.id));
    const now = () => new Date(Date.now() + afterMinutes * MINUTE);
    await closeIdleQuestionAgents({ storage: made.storage, host: fake.host, now, log: noopLogger });
    return fake;
  };

  test("SC9511 idle: a question agent with nothing open, quiet 6 minutes at an empty box, is killed", async () => {
    const made = await liveAgent("r-9511-idle", "answered");
    expect((await close(made, EMPTY_BOX, 6)).killed).toEqual([questionTerminal(made.run.id)]);
  });

  test("SC9511 idle: a question agent quiet 6 minutes with only Claude's dim suggestion in its box is killed", async () => {
    const made = await liveAgent("r-9511-suggestion", "answered");
    const suggestion = `${RULE}\n❯\u00a0\x1b[2mTry "fix lint errors"\x1b[0m\n${RULE}\n  Model: Opus`;
    expect((await close(made, suggestion, 6)).killed).toEqual([questionTerminal(made.run.id)]);
  });

  test("SC9511 recent, typing, busy and slow: the question agent is left running", async () => {
    const cases = [
      ["r-9511-recent", "answered", EMPTY_BOX, 4],
      ["r-9511-typing", "answered", TYPING, 6],
      ["r-9511-busy", "answered", BUSY, 6],
      ["r-9511-slow", "delivered", EMPTY_BOX, 9],
    ] as const;
    for (const [id, state, screen, minutes] of cases) {
      const fake = await close(await liveAgent(id, state), screen, minutes);
      expect({ id, killed: fake.killed }).toEqual({ id, killed: [] });
    }
  });

  test("SC9511 stuck: a question delivered 11 minutes ago with no answer kills the agent and is declined", async () => {
    const made = await liveAgent("r-9511-stuck", "delivered");

    const fake = await close(made, EMPTY_BOX, 11);

    expect(fake.killed).toEqual([questionTerminal(made.run.id)]);
    const [stored] = await made.storage.comments.list(made.run.id);
    expect([stored?.status, stored?.thread.at(-1)?.text]).toEqual(["declined", NO_ANSWER]);
    const replied = (await made.storage.runs.readEvents(made.run.id)).filter(
      (e) => e.type === "artifact.comment.replied",
    );
    expect(replied).toHaveLength(1);
  });

  test("SC9511 stuck and gone: a question delivered 11 minutes ago into an agent whose session died is declined", async () => {
    const made = await liveAgent("r-9511-gone", "delivered");
    const fake = fakeHost(EMPTY_BOX, false);
    const now = () => new Date(Date.now() + 11 * MINUTE);

    await closeIdleQuestionAgents({ storage: made.storage, host: fake.host, now, log: noopLogger });

    expect(fake.killed).toEqual([]);
    const [stored] = await made.storage.comments.list(made.run.id);
    expect([stored?.status, stored?.thread.at(-1)?.text]).toEqual(["declined", NO_ANSWER]);
  });

  test("SC9511 old: an agent comment from before yok recorded the run's state is never declined and holds back no idle close", async () => {
    const dbHome = realpathSync(mkdtempSync(join(tmpdir(), "yok-ask-db-")));
    const made = await seedFinishedRun("r-9511-old", {}, "completed", openStorage(dbHome));
    await startedQuestionAgent(made.storage, made.run, "s-q");
    await made.storage.comments.add(
      made.run.id,
      [{ artifactId: made.artifactId, audience: "agent", kind: "global", text: "Old" }],
      { runState: "running" },
    );
    forgetRunState(dbHome, "c1");

    const fake = await close(made, EMPTY_BOX, 11);

    expect(fake.killed).toEqual([questionTerminal(made.run.id)]);
    expect((await made.storage.comments.list(made.run.id)).map((c) => c.status)).toEqual(["sent"]);
  });

  test("SC9511 none: a run with no question agent is not touched", async () => {
    const made = await seedFinishedRun("r-9511-none");
    let captured = 0;
    const fake = fakeHost(() => {
      captured++;
      return EMPTY_BOX;
    });
    await closeIdleQuestionAgents({
      storage: made.storage,
      host: fake.host,
      now: () => new Date(Date.now() + 60 * MINUTE),
      log: noopLogger,
    });
    expect([fake.killed, captured]).toEqual([[], 0]);
  });

  test("SC9512: closing and delivering for one run take turns, so nothing is typed into a closing agent", async () => {
    const made = await liveAgent("r-9512", "answered");
    const terminal = questionTerminal(made.run.id);
    const order: string[] = [];
    const fake = fakeHost(
      EMPTY_BOX,
      (name) => name === terminal && fake.killed.length <= fake.created.length,
    );
    let release = () => {};
    const captureGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let capturing = false;
    const host: ITerminalHost = {
      ...fake.host,
      create: async (spec) => {
        order.push("create");
        return fake.host.create(spec);
      },
      find: (name) => {
        const pane = fake.host.find(name);
        return {
          ...pane,
          capture: async () => {
            capturing = true;
            await captureGate;
            return pane.capture();
          },
          kill: async () => {
            order.push("kill");
            return pane.kill();
          },
          sendText: async (text) => {
            order.push("text");
            return pane.sendText(text);
          },
        };
      },
    };
    const now = () => new Date(Date.now() + 6 * MINUTE);

    const closing = closeIdleQuestionAgents({ storage: made.storage, host, now, log: noopLogger });
    for (let i = 0; i < 50 && !capturing; i++) await Bun.sleep(10);
    const c5 = await ask(made.storage, made.run.id, made.artifactId, "One more?");
    const delivering = scheduleDelivery(made.run.id, deliveryDeps(made.storage, host, made.home));
    release();
    await Promise.all([closing, delivering]);
    stopDeliveries();
    await attemptOnce(made.run.id, deliveryDeps(made.storage, host, made.home));

    expect(order).toEqual(["kill", "create", "text"]);
    const stored = (await made.storage.comments.list(made.run.id)).find((c) => c.id === c5.id);
    expect(stored?.status).toBe("delivered");
  });
});
