import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type WorkflowAgent, WorkflowAgentSchema } from "@yok/core";
import type { ITerminalHost, NodeRun, RunRequest, WorkflowRun } from "@yok/sdk";
import { noopLogger, runDirOf } from "@yok/sdk";
import { appendRunEvent, type IStorage, memoryStorage } from "@yok/sdk/internal";
import * as z from "zod";
import MENU_SCREENS from "../../core/src/agents/fixtures/menu-screens.json";
import {
  deliverComments,
  lastDelivery,
  resumeDeliveries,
  scheduleDelivery,
  stopDeliveries,
} from "./delivery.ts";
import {
  agentOver,
  claudeOver,
  EMPTY_BOX,
  fakeHost,
  type HeadlessCall,
  menuLinesOf,
  openInbox,
  RULE,
  seedRun,
  seedState,
} from "./fake-host.ts";
import { menuReasons } from "./menu.ts";

afterEach(stopDeliveries);

// A home no question call reaches: these runs are all still going.
const HOME = join(tmpdir(), "yok-delivery-home");
const MENU_TEXT = " Which colour?\n ❯ 1. Red\n   2. Blue\n Enter to select · Esc to cancel";
const MENU = `${RULE}\n${MENU_TEXT}`;
const FAST = { model: "claude-fast", effort: "low" } as const;

const CONTEXT_RUNNING: NodeRun = {
  nodeRunId: "n1",
  nodeType: "context",
  status: "running",
  startedAt: null,
  completedAt: null,
  artifacts: [],
};

type SeedComment = Readonly<{ kind: "global" | "approve"; text: string }>;
const ONE_AND_TWO: readonly SeedComment[] = [
  { kind: "global", text: "one" },
  { kind: "global", text: "two" },
];

const setup = async (
  overrides: Partial<WorkflowRun> = {},
  nodeRuns: Readonly<Record<string, NodeRun>> = {},
  comments = ONE_AND_TWO,
) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-delivery-")));
  const run: WorkflowRun = {
    id: "r-1",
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
  const storage = memoryStorage();
  const tiers = { default: "fast", models: { fast: FAST } };
  await seedRun(storage, run, { ...seedState(runDir, nodeRuns), tiers });
  const { id: artifactId } = await storage.artifacts.ensureForPath(run.id, "artifacts/a.md");
  await storage.comments.add(
    run.id,
    comments.map((comment) => ({ ...comment, artifactId, audience: "agent" as const })),
    { runState: "running" },
  );
  return { run, runDir, storage };
};

const statuses = async (storage: IStorage, runId: string): Promise<string[]> =>
  (await storage.comments.list(runId)).map((c) => c.status);

describe("deliverComments", () => {
  test("SC311 (SC23): two sent comments are typed once, submitted once, marked delivered and logged", async () => {
    const { run, storage } = await setup();
    const { host, calls } = fakeHost(EMPTY_BOX);

    const outcome = await deliverComments(run, {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    });

    expect(outcome).toEqual({ kind: "delivered", ids: ["c1", "c2"] });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("2 new comments");
    expect(calls[1]).toBe("keys:Enter");
    const stored = await storage.comments.list(run.id);
    expect(stored.map((c) => [c.status, typeof c.deliveredAt])).toEqual([
      ["delivered", "string"],
      ["delivered", "string"],
    ]);
    const delivered = (await storage.runs.readEvents(run.id)).filter(
      (e) => e.type === "artifact.comment.delivered",
    );
    expect(delivered.map((e) => e.payload)).toEqual([
      { ids: ["c1", "c2"], sessions: [{ agent: "claude", sessionId: "s1" }] },
    ]);
  });

  test("comments are typed into an empty box while Claude works under a spinner", async () => {
    const { run, storage } = await setup();
    const { host, calls } = fakeHost(`· Ionizing… (6s · ↓ 359 tokens)\n${EMPTY_BOX}`);

    const outcome = await deliverComments(run, {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    });

    expect(outcome).toEqual({ kind: "delivered", ids: ["c1", "c2"] });
    expect(calls[0]).toContain("2 new comments");
    expect(await statuses(storage, run.id)).toEqual(["delivered", "delivered"]);
  });

  test("SC312 (SC24): delivery waits with its own reason and changes nothing when typing is unsafe", async () => {
    const cases = [
      [await setup({ name: null }), EMPTY_BOX, true, "run has no name yet"],
      [await setup({}, { c: CONTEXT_RUNNING }), EMPTY_BOX, true, "agent is clearing its context"],
      [await setup(), MENU, true, "agent has a menu open"],
    ] as const;

    for (const [{ run, storage }, screen, alive, reason] of cases) {
      const { host, calls } = fakeHost(screen, alive);
      const outcome = await deliverComments(run, {
        storage,
        providerFor: () => claudeOver(host),
        host,
        home: HOME,
        log: noopLogger,
      });
      expect(outcome).toEqual({ kind: "waiting", reason });
      expect(calls).toEqual([]);
      expect(await statuses(storage, run.id)).toEqual(["sent", "sent"]);
    }
  });

  test("SC312: a session that is gone fails delivery without retrying, and changes nothing", async () => {
    for (const [made, alive] of [
      [await setup({ terminal: null }), true],
      [await setup(), false],
    ] as const) {
      const { host, calls } = fakeHost(EMPTY_BOX, alive);
      const deps = {
        storage: made.storage,
        providerFor: () => claudeOver(host),
        host,
        home: HOME,
        log: noopLogger,
      };
      const outcome = await deliverComments(made.run, deps);
      expect(outcome).toEqual({ kind: "failed", reason: "agent session is not running" });
      expect(calls).toEqual([]);
      expect(await statuses(made.storage, made.run.id)).toEqual(["sent", "sent"]);
    }
  });
});

const DEAD_INBOX = join(tmpdir(), "gone.sock");
const claudeSession = (inbox?: string) =>
  ({ agent: "claude", sessionId: "s1", ...(inbox === undefined ? {} : { inbox }) }) as const;

describe("comments and the session's inbox", () => {
  const deliver = async ({ run, storage }: Awaited<ReturnType<typeof setup>>, screen: string) => {
    const { host, calls } = fakeHost(screen);
    const outcome = await deliverComments(run, {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    });
    const events = await storage.runs.readEvents(run.id);
    return {
      outcome: outcome.kind === "waiting" ? outcome.reason : outcome.kind,
      calls,
      statuses: await statuses(storage, run.id),
      deliveredEvents: events.filter((e) => e.type === "artifact.comment.delivered").length,
    };
  };

  const TWO_COMMENTS = "[review] 2 new comments from the viewer:\n";
  const toInbox: Readonly<{
    name: string;
    screen: string;
    content: string;
    comments?: readonly SeedComment[];
    sessions?: (live: string) => WorkflowRun["sessions"];
  }>[] = [
    {
      name: "two comments, one of two lines, over an empty input box",
      screen: EMPTY_BOX,
      content: `${TWO_COMMENTS}c1 · artifacts/a.md · whole file\n  one\nmore\nc2 · artifacts/a.md · whole file\n  two\n`,
      comments: [
        { kind: "global", text: "one\nmore" },
        { kind: "global", text: "two" },
      ],
    },
    {
      name: "text typed in the input box",
      screen: `${RULE}\n❯ half typed\n${RULE}\n  Model: Opus`,
      content: TWO_COMMENTS,
    },
    { name: "a menu open", screen: MENU, content: TWO_COMMENTS },
    {
      name: "an approval",
      screen: EMPTY_BOX,
      content: "c1 · artifacts/a.md · approved: finish the stage that waits on it\n",
      comments: [{ kind: "approve", text: "Approved" }],
    },
    {
      name: "a dead inbox before the live one, and a session without one after it",
      screen: EMPTY_BOX,
      content: TWO_COMMENTS,
      sessions: (live) => [
        { agent: "claude", sessionId: "s0", inbox: DEAD_INBOX },
        claudeSession(live),
        { agent: "claude", sessionId: "s2" },
      ],
    },
  ];
  test.each(toInbox)(
    "SC9723: a comment goes to the inbox as one line and nothing is typed: $name",
    async ({ screen, content, comments, sessions }) => {
      using inbox = await openInbox();
      const linked = sessions?.(inbox.path) ?? [claudeSession(inbox.path)];
      const made = await setup({ sessions: linked }, {}, comments);

      const sent = await deliver(made, screen);

      await waitFor(() => inbox.lines.length > 0);
      expect(inbox.lines.map((line) => JSON.parse(line))).toEqual([
        {
          msgV: 1,
          msg_id: expect.any(String),
          type: "user",
          message: { role: "user", content: expect.stringContaining(content) },
          priority: "next",
        },
      ]);
      expect(sent).toEqual({
        outcome: "delivered",
        calls: [],
        statuses: (comments ?? ONE_AND_TWO).map(() => "delivered"),
        deliveredEvents: 1,
      });
    },
  );

  const BYPASS = "  ⏵⏵ bypass permissions on (shift+tab to cycle)";
  test.each([
    { name: "a session with no inbox is typed into", inbox: "none", typed: true },
    { name: "one whose socket file is gone is typed into", inbox: "gone", typed: true },
    { name: "one whose socket never closes has it from the socket", inbox: "stuck", typed: false },
    {
      name: "one that bypasses permission prompts is typed into",
      inbox: "live",
      screen: `${EMPTY_BOX}\n${BYPASS}`,
      typed: true,
    },
    {
      name: "one whose transcript alone quotes the bypass line gets it on the socket",
      inbox: "live",
      screen: `${BYPASS}\n${EMPTY_BOX}`,
      typed: false,
    },
  ] as const)("SC9724: a comment is sent once: $name", async ({ inbox: kind, typed, ...rest }) => {
    using inbox = await openInbox({ stuck: kind === "stuck" });
    const path = { none: undefined, gone: DEAD_INBOX, stuck: inbox.path, live: inbox.path }[kind];
    const made = await setup({ sessions: [claudeSession(path)] });

    const sent = await deliver(made, "screen" in rest ? rest.screen : EMPTY_BOX);

    expect(sent).toEqual({
      outcome: "delivered",
      calls: typed ? [expect.stringContaining(`text:${TWO_COMMENTS}`), "keys:Enter"] : [],
      statuses: ["delivered", "delivered"],
      deliveredEvents: 1,
    });
    await waitFor(() => typed || inbox.lines.length > 0);
    expect(inbox.lines).toHaveLength(typed ? 0 : 1);
  });

  test("SC9724: a run started to bypass permission prompts keeps its comment while a menu hides that mode, and its inbox gets nothing", async () => {
    using inbox = await openInbox();
    const sessions = [claudeSession(inbox.path)];
    const made = await setup({ sessions, permissionMode: "bypassPermissions" });

    expect(await deliver(made, MENU)).toEqual({
      outcome: "agent has a menu open",
      calls: [],
      statuses: ["sent", "sent"],
      deliveredEvents: 0,
    });
    expect(inbox.lines).toEqual([]);
  });

  test("SC9739: while the agent clears its context, the comment stays with yok and the inbox gets nothing", async () => {
    using inbox = await openInbox();
    const made = await setup({ sessions: [claudeSession(inbox.path)] }, { c: CONTEXT_RUNNING });

    expect(await deliver(made, EMPTY_BOX)).toEqual({
      outcome: "agent is clearing its context",
      calls: [],
      statuses: ["sent", "sent"],
      deliveredEvents: 0,
    });
    expect(inbox.lines).toEqual([]);
  });
});

const waitFor = async (isTrue: () => boolean | Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 120 && !(await isTrue()); i++) await Bun.sleep(50);
};

// No test waits out the seconds between a server's looks at a menu and its tries to deliver.
const QUICK = { retryMs: 50, watchMs: 50, closeLookMs: 5 };

describe("a chat's messages and the session's inbox", () => {
  const ANSWER = "yok: you cancelled the run";
  const addAnswer = (storage: IStorage, run: WorkflowRun) =>
    appendRunEvent(
      storage,
      { id: run.id, cwd: run.cwd, name: run.name ?? "" },
      {
        type: "agent.run.answered",
        source: "viewer",
        payload: { outcome: "cancelled", message: ANSWER },
      },
    );

  test.each([
    ["a comment", [{ kind: "global", text: "one" }] as const, "one"],
    ["an answer on a run", [], ANSWER],
  ])(
    "%s waits with yok while a menu is open, and is in the inbox once when the menu is gone",
    async (_what, comments, words) => {
      using inbox = await openInbox();
      const sessions = [claudeSession(inbox.path)];
      const { run, storage } = await setup({ source: "chat", sessions }, {}, comments);
      if (comments.length === 0) await addAnswer(storage, run);
      let screen = MENU;
      const { host } = fakeHost(() => screen);
      const deps = {
        storage,
        providerFor: () => claudeOver(host),
        host,
        home: HOME,
        log: noopLogger,
        ...QUICK,
      };

      void scheduleDelivery(run.id, deps);
      await Bun.sleep(300);
      expect(inbox.lines).toEqual([]);

      screen = `✻ Reading… (3s · esc to interrupt)\n\n${EMPTY_BOX}`;
      await scheduleDelivery(run.id, deps);
      await waitFor(() => inbox.lines.length > 0);
      await scheduleDelivery(run.id, deps);
      expect(inbox.lines).toHaveLength(1);
      expect(inbox.lines[0]).toContain(words);
    },
  );
});

describe("a menu open over the agent", () => {
  const ONE: readonly SeedComment[] = [{ kind: "global", text: "Stop, use green" }];
  const MOVED = MENU.replace("❯ 1. Red\n   2. Blue", "  1. Red\n ❯ 2. Blue");
  const OTHER_MENU = `${RULE}\n Which size?\n ❯ 1. Small\n   2. Large`;

  // A run with one waiting comment, over a screen the test can change; Escape closes what it shows.
  // `answer` is what the stand-in model says, checked against the shape it was asked for; it copies the
  // whole screen as the open menu unless it says otherwise.
  const openMenu = async (
    options: Readonly<{
      agent?: WorkflowAgent;
      inbox?: string;
      screen?: string;
      afterEscape?: string | (() => string);
      answer: (asked: number, request: RunRequest) => unknown;
      wrapHost?: (host: ITerminalHost) => ITerminalHost;
    }>,
  ) => {
    const { agent = "claude", inbox, afterEscape = EMPTY_BOX } = options;
    const session = { agent, sessionId: "s1", ...(inbox === undefined ? {} : { inbox }) };
    const made = await setup({ sessions: [session] }, {}, ONE);
    const pane = { screen: options.screen ?? MENU, looks: 0 };
    const asked: RunRequest[] = [];
    const fake = fakeHost(() => {
      pane.looks += 1;
      if (!fake.calls.includes("keys:Escape")) return pane.screen;
      return typeof afterEscape === "string" ? afterEscape : afterEscape();
    });
    const model: HeadlessCall = async (request) => {
      asked.push(request);
      const said = await options.answer(asked.length, request);
      if (said instanceof Error) return { ok: false, error: said };
      const menuLines = menuLinesOf(JSON.parse(request.prompt).screen);
      const parsed = request.outputFormat?.safeParse({
        menuOpen: true,
        menuLines,
        ...Object(said),
      });
      return parsed?.success === true
        ? { ok: true, output: parsed.data, sessionId: "m1" }
        : { ok: false, error: new Error("an answer in another shape") };
    };
    const host = options.wrapHost?.(fake.host) ?? fake.host;
    const deps = {
      storage: made.storage,
      providerFor: () => agentOver(agent, host, model),
      host,
      home: HOME,
      log: noopLogger,
      ...QUICK,
    };
    const readCancelled = async () =>
      (await made.storage.runs.readEvents(made.run.id))
        .filter((e) => e.type === "agent.menu.cancelled")
        .map((e) => e.payload);
    return { ...made, deps, pane, asked, calls: fake.calls, readCancelled };
  };

  type Opened = Awaited<ReturnType<typeof openMenu>>;

  // By then yok has tried to deliver again more than once, each time with a look or two.
  const untilTriedAgain = async ({ pane }: Opened): Promise<void> => {
    const before = pane.looks;
    await waitFor(() => pane.looks >= before + 12);
    expect(pane.looks).toBeGreaterThanOrEqual(before + 12);
  };

  // The model's decision is acted on after the delivery: by then its reason shows, or none will.
  const untilDecided = async (made: Opened, showsReason: boolean): Promise<void> => {
    await waitFor(() => made.asked.length > 0);
    if (showsReason) await waitFor(() => menuReasons(made.run.id).c1 !== undefined);
    else await Bun.sleep(50);
  };

  const record = async (
    { run, storage }: Awaited<ReturnType<typeof setup>>,
    type: string,
    payload: Parameters<typeof appendRunEvent>[2]["payload"],
  ): Promise<void> => {
    const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
    expect((await appendRunEvent(storage, ref, { type, source: "test", payload })).ok).toBe(true);
  };
  const CALL = { agent: "claude", sessionId: "s1", toolUseId: "tu1" };
  const askColour = (made: Awaited<ReturnType<typeof setup>>) =>
    record(made, "agent.question.asked", {
      ...CALL,
      questions: [{ question: "Which colour?", options: ["Red", "Blue"] }],
    });

  const CANCEL = { decision: "cancel", reason: "The comment asks for green." };
  const WAIT = { decision: "wait", reason: "The comment is about a button." };

  test("SC9729: on cancel the menu is closed with one Escape, recorded with its text and the reason, and ends the run's question", async () => {
    using inbox = await openInbox();
    const made = await openMenu({ inbox: inbox.path, answer: () => CANCEL });
    await askColour(made);

    const outcome = await deliverComments(made.run, made.deps);

    expect(outcome).toEqual({ kind: "delivered", ids: ["c1"] });
    await waitFor(async () => (await made.readCancelled()).length > 0);
    expect(made.asked).toHaveLength(1);
    const [request] = made.asked;
    expect(request).toMatchObject({ modelOnly: true, ...FAST });
    expect(JSON.parse(request?.prompt ?? "")).toEqual({
      screen: MENU,
      comments: expect.stringContaining("Stop, use green"),
    });
    expect(made.calls).toEqual(["keys:Escape"]);
    expect(await made.readCancelled()).toEqual([
      { ids: ["c1"], menu: MENU_TEXT, reason: CANCEL.reason },
    ]);
    expect(await made.storage.runs.readState(made.run.id)).toMatchObject({
      status: "running",
      blockers: [],
    });
    expect(menuReasons(made.run.id)).toEqual({});
  });

  const refuseKeys = (host: ITerminalHost): ITerminalHost => ({
    ...host,
    find: (name) => ({
      ...host.find(name),
      sendKeys: async () => ({ ok: false, error: "no such pane" }),
    }),
  });
  test.each<{
    name: string;
    meanwhile: (made: Opened) => unknown;
    wrapHost?: (host: ITerminalHost) => ITerminalHost;
    reasons: object;
  }>([
    {
      name: "the menu closed",
      meanwhile: ({ pane }) => {
        pane.screen = EMPTY_BOX;
      },
      reasons: {},
    },
    {
      name: "the cursor moved to another option",
      meanwhile: ({ pane }) => {
        pane.screen = MOVED;
      },
      reasons: { c1: expect.stringContaining("changed") },
    },
    {
      name: "a person sent the answer from the page",
      meanwhile: (made) =>
        record(made, "agent.question.submitted", {
          toolUseId: "tu1",
          answers: [{ question: "Which colour?", answer: "Red" }],
        }),
      reasons: {},
    },
    {
      name: "nothing, but the terminal refuses the key press",
      meanwhile: () => undefined,
      wrapHost: refuseKeys,
      reasons: { c1: expect.stringContaining("left it open") },
    },
  ])("SC9730: no menu is closed when, while the model decided to cancel: $name", async (c) => {
    using inbox = await openInbox();
    const made: Opened = await openMenu({
      inbox: inbox.path,
      answer: async () => {
        await c.meanwhile(made);
        return CANCEL;
      },
      ...(c.wrapHost === undefined ? {} : { wrapHost: c.wrapHost }),
    });
    await askColour(made);

    await deliverComments(made.run, made.deps);
    await untilDecided(made, "c1" in c.reasons);

    expect(made.asked).toHaveLength(1);
    expect(made.calls).toEqual([]);
    expect(await made.readCancelled()).toEqual([]);
    expect<object>(menuReasons(made.run.id)).toEqual(c.reasons);
  });

  test("defects-2: a menu one Escape does not close is not recorded as closed; its comment says why, and no more is asked or pressed", async () => {
    const afterEscape = MENU.replace("Enter to select · Esc to cancel", "esc to close");
    const made = await openMenu({ afterEscape, answer: () => CANCEL });
    await askColour(made);

    await scheduleDelivery(made.run.id, made.deps);
    await untilTriedAgain(made);

    expect(made.calls).toEqual(["keys:Escape"]);
    expect(made.asked).toHaveLength(1);
    expect(await made.readCancelled()).toEqual([]);
    expect((await made.storage.runs.readState(made.run.id))?.blockers).toHaveLength(1);
    expect<object>(menuReasons(made.run.id)).toEqual({ c1: expect.stringContaining("Escape") });
  });

  test("simplify-2: the model is not asked while an answer sent from the page is on its way", async () => {
    using inbox = await openInbox();
    const made = await openMenu({ inbox: inbox.path, answer: () => CANCEL });
    await askColour(made);
    await record(made, "agent.question.submitted", {
      toolUseId: "tu1",
      answers: [{ question: "Which colour?", answer: "Red" }],
    });

    await deliverComments(made.run, made.deps);
    await Bun.sleep(100);

    expect(made.pane.looks).toBeGreaterThan(1);
    expect(made.asked).toEqual([]);
    expect(made.calls).toEqual([]);
  });

  const untilStopped = ({ abortSignal }: RunRequest) =>
    new Promise<Error>((resolve) =>
      abortSignal?.addEventListener("abort", () => resolve(new Error("run aborted"))),
    );
  const OWN_REASON = expect.stringContaining("could not decide");
  test.each([
    { name: "wait", answer: () => WAIT, reason: WAIT.reason },
    { name: "a call that fails", answer: () => new Error("exit code 1"), reason: OWN_REASON },
    {
      name: "defects-4: a call that throws",
      answer: () => Promise.reject(new Error("no space left on device")),
      reason: OWN_REASON,
    },
    {
      name: "a call its time limit stops",
      answer: (_: number, request: RunRequest) => untilStopped(request),
      reason: OWN_REASON,
    },
    {
      name: "press yes, which is neither answer",
      answer: () => ({ decision: "press yes", reason: "Press yes." }),
      reason: OWN_REASON,
    },
  ])(
    "SC9731: the menu stays open and the comment says why, on $name",
    async ({ answer, reason }) => {
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      using limit = spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
      using inbox = await openInbox();
      const made = await openMenu({ inbox: inbox.path, answer });

      await deliverComments(made.run, made.deps);
      await untilDecided(made, true);

      expect(limit).toHaveBeenCalledWith(20_000);
      expect(made.calls).toEqual([]);
      expect(await made.readCancelled()).toEqual([]);
      expect(await statuses(made.storage, made.run.id)).toEqual(["delivered"]);
      expect<object>(menuReasons(made.run.id)).toEqual({ c1: reason });
    },
  );

  test.each([
    { name: "the menu closes", next: EMPTY_BOX },
    // the agent read the comment as the first one closed
    { name: "a different menu takes its place", next: OTHER_MENU },
  ])(
    "SC9731: the reason stays while the cursor moves and goes once $name, with the model asked once",
    async ({ next }) => {
      using inbox = await openInbox();
      const made = await openMenu({ inbox: inbox.path, answer: () => WAIT });
      await deliverComments(made.run, made.deps);
      await untilDecided(made, true);

      made.pane.screen = MOVED;
      const looks = made.pane.looks;
      await waitFor(() => made.pane.looks > looks);
      await Bun.sleep(20);
      expect(made.pane.looks).toBeGreaterThan(looks);
      expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason });

      made.pane.screen = next;
      await waitFor(() => menuReasons(made.run.id).c1 === undefined);
      expect(menuReasons(made.run.id)).toEqual({});
      expect(made.asked).toHaveLength(1);
      expect(made.calls).toEqual([]);
    },
  );

  const TICKS = MENU.replace("1. Red", "1. [ ] Red").replace("2. Blue", "2. [ ] Blue");
  test("spec-2: the reason stays while the menu is open, after somebody ticks an option", async () => {
    using inbox = await openInbox();
    const made = await openMenu({ inbox: inbox.path, screen: TICKS, answer: () => WAIT });
    await deliverComments(made.run, made.deps);
    await untilDecided(made, true);
    expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason });

    made.pane.screen = TICKS.replace("[ ] Red", "[✔] Red");
    const looks = made.pane.looks;
    await waitFor(() => made.pane.looks > looks);
    await Bun.sleep(20);
    expect(made.pane.looks).toBeGreaterThan(looks);
    expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason });
    expect(made.calls).toEqual([]);
  });

  test.each<{ name: string; second: typeof CANCEL; calls: unknown[] }>([
    {
      name: "is asked about too, and closed",
      second: CANCEL,
      calls: ["keys:Escape", expect.stringContaining("Stop, use green"), "keys:Enter"],
    },
    { name: "is asked about too, and left open", second: WAIT, calls: [] },
  ])(
    "for a comment to type, a different menu that replaced the first while the model decided $name",
    async ({ second, calls }) => {
      const made: Opened = await openMenu({
        answer: (asked) => {
          made.pane.screen = OTHER_MENU;
          return asked === 1 ? CANCEL : second;
        },
      });
      await scheduleDelivery(made.run.id, made.deps);

      expect(made.asked.map(({ prompt }) => JSON.parse(prompt).screen)).toEqual([MENU, OTHER_MENU]);
      expect<unknown[]>(made.calls).toEqual(calls);
      expect(menuReasons(made.run.id)).toEqual(second === WAIT ? { c1: WAIT.reason } : {});
    },
  );

  test("a question that replaced the menu after the agent had the comment is left open, and the model is not asked about it", async () => {
    using inbox = await openInbox();
    const made: Opened = await openMenu({
      inbox: inbox.path,
      answer: () => {
        made.pane.screen = OTHER_MENU;
        return CANCEL;
      },
    });
    await deliverComments(made.run, made.deps);
    await waitFor(() => made.asked.length > 0);
    await Bun.sleep(200);

    expect(made.asked).toHaveLength(1);
    expect(made.calls).toEqual([]);
    expect(menuReasons(made.run.id)).toEqual({});
  });

  test("a menu that is still open at the first 19 looks after Escape is recorded, once it is gone", async () => {
    using inbox = await openInbox();
    let looks = 0;
    const made = await openMenu({
      inbox: inbox.path,
      afterEscape: () => {
        looks += 1;
        return looks < 20 ? MENU : EMPTY_BOX;
      },
      answer: () => CANCEL,
    });
    await deliverComments(made.run, made.deps);
    await waitFor(() => looks >= 3);
    expect(await made.readCancelled()).toEqual([]);
    await waitFor(async () => (await made.readCancelled()).length > 0);
    expect(await made.readCancelled()).toHaveLength(1);
    expect(made.calls).toEqual(["keys:Escape"]);
  });

  // A line of the agent's own that counts the seconds, on every look.
  const ticking = (screen: string) => {
    let seconds = 0;
    return () => `✻ Waiting for 1 background agent to finish (${++seconds}s)\n${screen}`;
  };

  test("a panel that one Escape does not close gets no second one while the screen above it counts seconds", async () => {
    const stays = MENU.replace("Enter to select · Esc to cancel", "esc to close");
    const made = await openMenu({ afterEscape: ticking(stays), answer: () => CANCEL });

    await scheduleDelivery(made.run.id, made.deps);
    await untilTriedAgain(made);

    expect(made.calls).toEqual(["keys:Escape"]);
    expect(made.asked).toHaveLength(1);
    expect<object>(menuReasons(made.run.id)).toEqual({ c1: expect.stringContaining("Escape") });
  });

  test.each([
    { name: "says no menu is open", answer: () => ({ ...WAIT, menuOpen: false }) },
    { name: "fails", answer: () => new Error("exit code 1") },
  ])(
    "when the model $name on a screen that counts seconds, it is asked once, not on every try",
    async ({ answer }) => {
      const made = await openMenu({ answer });
      const show = ticking(MENU);
      const pane = {
        get screen() {
          return show();
        },
      };
      Object.defineProperty(
        made.pane,
        "screen",
        Object.getOwnPropertyDescriptor(pane, "screen") ?? {},
      );

      await scheduleDelivery(made.run.id, made.deps);
      await untilTriedAgain(made);

      expect(made.asked).toHaveLength(1);
      expect(made.calls).toEqual([]);
      expect(menuReasons(made.run.id).c1).toBeDefined();
    },
  );

  const addSecond = (made: Opened) =>
    made.storage.comments.add(
      made.run.id,
      [{ artifactId: null, audience: "agent", kind: "global", text: "And bigger" }],
      { runState: "running" },
    );

  // The second comment is sent while the model decides on the first.
  const sendTwo = async (inbox: string, answers: readonly unknown[]) => {
    const later: Promise<void>[] = [];
    const made: Opened = await openMenu({
      inbox,
      answer: async (asked) => {
        if (asked === 1) {
          await addSecond(made);
          later.push(scheduleDelivery(made.run.id, made.deps));
          await Bun.sleep(50);
        }
        return answers[asked - 1];
      },
    });
    await scheduleDelivery(made.run.id, made.deps);
    await waitFor(() => later.length > 0);
    await Promise.all(later);
    return made;
  };

  test("SC9740: a comment sent while the model decides to cancel waits its turn, so one Escape is pressed in all", async () => {
    using inbox = await openInbox();
    const made = await sendTwo(inbox.path, [CANCEL, CANCEL]);
    await waitFor(async () => (await made.readCancelled()).length > 0);
    await Bun.sleep(50);

    expect(made.calls).toEqual(["keys:Escape"]);
    expect(made.asked).toHaveLength(1);
    expect(await statuses(made.storage, made.run.id)).toEqual(["delivered", "delivered"]);
  });

  test.each([
    { name: "close it", second: CANCEL },
    { name: "wait behind it", second: WAIT },
  ])(
    "a question the agent asked after it read a second comment is left open, though the model would have that comment $name",
    async ({ second }) => {
      using inbox = await openInbox();
      const made: Opened = await openMenu({
        inbox: inbox.path,
        answer: async (asked) => {
          if (asked > 1) return second;
          await addSecond(made);
          await scheduleDelivery(made.run.id, made.deps);
          made.pane.screen = OTHER_MENU;
          return WAIT;
        },
      });
      await deliverComments(made.run, made.deps);
      await waitFor(() => made.asked.length > 0);
      await Bun.sleep(300);

      expect(await statuses(made.storage, made.run.id)).toEqual(["delivered", "delivered"]);
      expect(made.calls).toEqual([]);
      expect(await made.readCancelled()).toEqual([]);
      expect(menuReasons(made.run.id).c2).toBeUndefined();
    },
  );

  test("simplify-1: a comment sent while the model still decides on the first is in the inbox at once", async () => {
    using inbox = await openInbox();
    const decided = Promise.withResolvers<unknown>();
    const made = await openMenu({ inbox: inbox.path, answer: () => decided.promise });
    void scheduleDelivery(made.run.id, made.deps);
    await waitFor(() => made.asked.length === 1);

    await addSecond(made);
    await Promise.race([scheduleDelivery(made.run.id, made.deps), Bun.sleep(500)]);

    expect(await statuses(made.storage, made.run.id)).toEqual(["delivered", "delivered"]);
    expect(lastDelivery(made.run.id)?.kind).toBe("delivered");
    expect(made.asked).toHaveLength(1);
    decided.resolve(WAIT);
    await waitFor(() => menuReasons(made.run.id).c2 !== undefined);
  });

  test("simplify-1: stopping deliveries while the model decides presses nothing and leaves no watch", async () => {
    using inbox = await openInbox();
    const made: Opened = await openMenu({
      inbox: inbox.path,
      answer: () => {
        stopDeliveries();
        return CANCEL;
      },
    });

    await scheduleDelivery(made.run.id, made.deps);
    await untilDecided(made, false);

    expect(made.calls).toEqual([]);
    expect(menuReasons(made.run.id)).toEqual({});
  });

  test("SC9740: two comments that both wait behind one menu each show their own reason", async () => {
    using inbox = await openInbox();
    const second = { decision: "wait", reason: "Size is another question." };
    const made = await sendTwo(inbox.path, [WAIT, second]);
    await waitFor(() => menuReasons(made.run.id).c2 !== undefined);

    expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason, c2: second.reason });
    expect(made.calls).toEqual([]);
  });

  test("SC9749: a comment that could not be typed is typed as soon as the model has the menu closed", async () => {
    const made = await openMenu({ answer: () => CANCEL });

    await scheduleDelivery(made.run.id, made.deps);

    expect(made.asked).toHaveLength(1);
    expect(await statuses(made.storage, made.run.id)).toEqual(["delivered"]);
    expect(made.calls).toEqual([
      "keys:Escape",
      expect.stringContaining("Stop, use green"),
      "keys:Enter",
    ]);
  });

  test("SC9749: while the menu stays open, a comment that could not be typed keeps the model's reason from one request", async () => {
    const made = await openMenu({ answer: () => WAIT });

    await scheduleDelivery(made.run.id, made.deps);
    await untilTriedAgain(made);

    expect(await statuses(made.storage, made.run.id)).toEqual(["sent"]);
    expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason });
    expect(made.asked).toHaveLength(1);
    expect(made.calls).toEqual([]);
  });

  test("a comment to type is judged again when another menu replaces the one it waited behind", async () => {
    const made = await openMenu({ answer: (asked) => (asked === 1 ? WAIT : CANCEL) });
    await scheduleDelivery(made.run.id, made.deps);
    expect(menuReasons(made.run.id)).toEqual({ c1: WAIT.reason });

    made.pane.screen = OTHER_MENU;
    await waitFor(async () => (await statuses(made.storage, made.run.id))[0] === "delivered");

    expect(made.asked).toHaveLength(2);
    expect(made.calls.filter((call) => call === "keys:Escape")).toHaveLength(1);
  });

  const LIMIT_MENU = `${RULE}\n What do you want to do?\n ❯ 1. Upgrade your plan\n   2. Stop and wait for limit to reset`;
  test.each([
    { name: "an empty input box", screen: EMPTY_BOX, calls: [] },
    { name: "the usage-limit menu", screen: LIMIT_MENU, calls: ["keys:Down+Enter"] },
    {
      name: "an empty input box, over which a menu opens after the look",
      screen: EMPTY_BOX,
      later: MENU,
      calls: [],
    },
  ])("SC9732: the model is not asked about $name", async ({ screen, calls, later }) => {
    using inbox = await openInbox();
    const made = await openMenu({ inbox: inbox.path, screen, answer: () => CANCEL });

    await scheduleDelivery(made.run.id, made.deps);
    if (later !== undefined) {
      made.pane.screen = later;
      await Bun.sleep(5 * QUICK.watchMs);
    }

    expect(await statuses(made.storage, made.run.id)).toEqual(["delivered"]);
    expect(made.asked).toEqual([]);
    expect<readonly string[]>(made.calls).toEqual(calls);
    expect(menuReasons(made.run.id)).toEqual({});
  });
});

// Whole visible screens of Claude Code 2.1.358, Codex 0.180.0 and pi 1.11.0. menu: the open menu's
// lines, null when none keeps the agent from reading; draft: what the input box holds.
const SCREENS = z
  .array(
    z.object({
      agent: WorkflowAgentSchema,
      name: z.string(),
      screen: z.array(z.string()),
      menu: z.array(z.string()).nullable(),
      draft: z.string().nullable(),
    }),
  )
  .parse(MENU_SCREENS)
  .map(({ screen, ...rest }) => ({ ...rest, screen: screen.join("\n") }));

describe("whole screens of the three agents", () => {
  const PI_RULE = "─".repeat(130);
  const EMPTY: Readonly<Record<WorkflowAgent, string>> = {
    claude: EMPTY_BOX,
    codex: "› \n\n  GPT-6.1 Sol high · /repo",
    pi: `${PI_RULE}\n\n${PI_RULE}\n/repo`,
  };
  const REASON = "The comment stops this work.";
  const PRESSED = "keys:Escape";

  // One comment for an agent on SCREEN. The stand-in model answers with `said`.
  const comment = async (
    { agent, screen }: Pick<(typeof SCREENS)[number], "agent" | "screen">,
    inbox: string | undefined,
    said: object,
  ) => {
    const session = { agent, sessionId: "s1", ...(inbox === undefined ? {} : { inbox }) };
    const made = await setup({ sessions: [session] }, {}, [{ kind: "global", text: "Stop" }]);
    let [asked, looks] = [0, 0];
    const fake = fakeHost(() => {
      looks += 1;
      const isClear = fake.calls.some((call) => call === PRESSED || call.includes("C-u"));
      return isClear ? EMPTY[agent] : screen;
    });
    const model: HeadlessCall = async ({ outputFormat }) => {
      asked += 1;
      const parsed = outputFormat?.safeParse({ reason: REASON, ...said });
      return parsed?.success === true
        ? { ok: true, output: parsed.data, sessionId: "m1" }
        : { ok: false, error: new Error("an answer in another shape") };
    };
    const deps = {
      storage: made.storage,
      providerFor: () => agentOver(agent, fake.host, model),
      host: fake.host,
      home: HOME,
      log: noopLogger,
      ...QUICK,
    };
    await scheduleDelivery(made.run.id, deps);
    const readCancelled = async () =>
      (await made.storage.runs.readEvents(made.run.id)).flatMap((e) =>
        e.type === "agent.menu.cancelled" ? [e.payload] : [],
      );
    return { ...made, calls: fake.calls, asked: () => asked, looks: () => looks, readCancelled };
  };

  const inboxOf = async (agent: WorkflowAgent) => {
    const inbox = await openInbox();
    return {
      path: agent === "codex" ? undefined : inbox.path,
      [Symbol.dispose]: () => inbox[Symbol.dispose](),
    };
  };

  const menus = SCREENS.flatMap(({ menu, ...rest }) => (menu === null ? [] : [{ ...rest, menu }]));
  test.each(menus)(
    "$agent, $name: on cancel it is closed with one Escape and recorded with its own lines",
    async ({ menu, ...shown }) => {
      using inbox = await inboxOf(shown.agent);
      const made = await comment(shown, inbox.path, {
        menuOpen: true,
        menuLines: menu,
        decision: "cancel",
      });
      await waitFor(async () => (await made.readCancelled()).length > 0);

      expect(await made.readCancelled()).toEqual([
        { ids: ["c1"], menu: menu.join("\n"), reason: REASON },
      ]);
      expect(made.calls.filter((call) => call === PRESSED)).toHaveLength(1);
      expect(await statuses(made.storage, made.run.id)).toEqual(["delivered"]);
      // Codex has no inbox, so its comment is typed once the box is back
      const typed = [expect.stringContaining("Stop"), "keys:Enter"];
      expect(made.calls).toEqual([PRESSED, ...(shown.agent === "codex" ? typed : [])]);
    },
  );

  test.each(menus)(
    "$agent, $name: on wait no key is pressed and the reason shows",
    async (shown) => {
      using inbox = await inboxOf(shown.agent);
      const made = await comment(shown, inbox.path, {
        menuOpen: true,
        menuLines: shown.menu,
        decision: "wait",
      });
      await waitFor(() => menuReasons(made.run.id).c1 !== undefined);

      expect(menuReasons(made.run.id)).toEqual({ c1: REASON });
      expect(made.calls).toEqual([]);
    },
  );

  const quiet = SCREENS.filter(({ menu }) => menu === null);
  const quietAnswers = [
    { answer: "no menu", said: { menuOpen: false, menuLines: [], decision: "wait" } },
    // decision counts for nothing once menuOpen is false
    { answer: "no menu, yet cancel", said: { menuOpen: false, menuLines: [], decision: "cancel" } },
  ];
  test.each(quiet.flatMap((shown) => quietAnswers.map((given) => ({ ...shown, ...given }))))(
    "$agent, $name, with the model saying $answer: Escape is never pressed and no reason shows",
    async ({ said, ...shown }) => {
      using inbox = await inboxOf(shown.agent);
      const made = await comment(shown, inbox.path, said);
      if (shown.agent !== "codex") await waitFor(() => made.asked() > 0);
      await Bun.sleep(50);

      expect(made.calls).not.toContain(PRESSED);
      expect(await statuses(made.storage, made.run.id)).toEqual(["delivered"]);
      expect(menuReasons(made.run.id)).toEqual({});
    },
  );

  const drafts = SCREENS.filter(({ name }) => name === "a draft that names esc to cancel");
  test.each(drafts.filter(({ agent }) => agent !== "codex"))(
    "$agent: a draft the model takes for a menu gets no Escape",
    async (shown) => {
      using inbox = await inboxOf(shown.agent);
      const made = await comment(shown, inbox.path, {
        menuOpen: true,
        menuLines: [shown.draft],
        decision: "cancel",
      });
      await waitFor(() => menuReasons(made.run.id).c1 !== undefined);

      expect(made.calls).toEqual([]);
      expect(await made.readCancelled()).toEqual([]);
    },
  );

  test.each([
    {
      name: "a line that is not on the screen",
      change: (menu: string[]) => [...menu, " 9. Maybe"],
    },
    { name: "lines in another order", change: (menu: string[]) => menu.toReversed() },
    { name: "no lines", change: () => [] },
  ])("a model that gives $name as the menu closes nothing", async ({ change }) => {
    for (const shown of menus.filter(({ name }) => name === "a question")) {
      using inbox = await inboxOf(shown.agent);
      const made = await comment(shown, inbox.path, {
        menuOpen: true,
        menuLines: change(shown.menu),
        decision: "cancel",
      });
      await waitFor(() => menuReasons(made.run.id).c1 !== undefined);

      expect<object>(menuReasons(made.run.id)).toEqual({
        c1: expect.stringContaining("could not decide"),
      });
      expect(made.calls).toEqual([]);
    }
  });

  test("a model that wrongly says no menu is open, when yok has to type, gets nothing typed and is asked once", async () => {
    for (const shown of menus.filter(({ draft }) => draft === null)) {
      const made = await comment(shown, undefined, {
        menuOpen: false,
        menuLines: [],
        decision: "cancel",
      });
      const before = made.looks();
      await waitFor(() => made.looks() >= before + 12);

      expect(made.calls).toEqual([]);
      expect(await statuses(made.storage, made.run.id)).toEqual(["sent"]);
      expect<object>(menuReasons(made.run.id)).toEqual({
        c1: expect.stringContaining("input box"),
      });
      expect(made.asked()).toBe(1);
      stopDeliveries();
    }
  }, 30_000);
});

describe("scheduleDelivery", () => {
  const scheduled = async (screen: () => string) => {
    const made = await setup();
    const { host, calls } = fakeHost(screen);
    const deps = {
      storage: made.storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
      ...QUICK,
    };
    return { ...made, deps, calls };
  };

  test("SC313: a batch held back by a menu is typed once the menu closes, without a new request", async () => {
    let screen = MENU;
    const { run, storage, deps, calls } = await scheduled(() => screen);

    await scheduleDelivery(run.id, deps);
    expect(lastDelivery(run.id)?.kind).toBe("waiting");
    expect(calls).toEqual([]);

    screen = EMPTY_BOX;
    for (let i = 0; i < 40 && (await statuses(storage, run.id))[0] !== "delivered"; i++)
      await Bun.sleep(100);
    expect(await statuses(storage, run.id)).toEqual(["delivered", "delivered"]);
    expect(calls.filter((c) => c.startsWith("text:"))).toHaveLength(1);
  });

  test("SC313: two deliveries started at once type the batch only once", async () => {
    const { run, storage, deps, calls } = await scheduled(() => EMPTY_BOX);

    await Promise.all([scheduleDelivery(run.id, deps), scheduleDelivery(run.id, deps)]);

    expect(calls.filter((c) => c.startsWith("text:"))).toHaveLength(1);
    expect(await statuses(storage, run.id)).toEqual(["delivered", "delivered"]);
  });
});

describe("team comments", () => {
  const addTeamComment = async (storage: IStorage, runId: string, text: string) => {
    const { id } = await storage.artifacts.ensureForPath(runId, "artifacts/a.md");
    await storage.comments.add(
      runId,
      [{ artifactId: id, audience: "team", kind: "global", text }],
      { runState: "running" },
    );
  };

  test("SC9413: delivery types only the agent comments, and the team comment stays sent and untyped", async () => {
    const { run, storage } = await setup();
    await addTeamComment(storage, run.id, "for the team");
    const { host, calls } = fakeHost(EMPTY_BOX);

    const outcome = await deliverComments(run, {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    });

    expect(outcome).toEqual({ kind: "delivered", ids: ["c1", "c2"] });
    expect(calls[0]).toContain("2 new comments");
    expect(calls[0]).not.toContain("for the team");
    expect(await statuses(storage, run.id)).toEqual(["delivered", "delivered", "sent"]);
  });

  test("SC9413: after a restart only the run with an agent comment waiting is typed into", async () => {
    const { run, runDir, storage } = await setup();
    const teamOnly: WorkflowRun = { ...run, id: "r-2", name: "two", terminal: "s2" };
    await seedRun(storage, teamOnly, { ...seedState(runDir, {}), runId: "r-2", runName: "two" });
    await addTeamComment(storage, teamOnly.id, "for the team");
    const { host, calls } = fakeHost(EMPTY_BOX);
    const deps = {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    };

    await resumeDeliveries(deps);
    for (let i = 0; i < 40 && (await statuses(storage, run.id))[0] !== "delivered"; i++)
      await Bun.sleep(50);

    expect(await statuses(storage, run.id)).toEqual(["delivered", "delivered"]);
    expect(await statuses(storage, teamOnly.id)).toEqual(["sent"]);
    expect(calls.filter((c) => c.startsWith("text:"))).toHaveLength(1);
    expect(lastDelivery(teamOnly.id)).toBeUndefined();
  });

  test("a server that starts gives a chat's agent the answer on a run it never got", async () => {
    const { run, storage } = await setup({ source: "chat" }, {}, []);
    const ref = { id: run.id, cwd: run.cwd, name: run.name ?? "" };
    const message = "yok: you cancelled the run";
    const payload = { outcome: "cancelled", message };
    await appendRunEvent(storage, ref, { type: "agent.run.answered", source: "viewer", payload });
    const { host, calls } = fakeHost(EMPTY_BOX);
    const deps = {
      storage,
      providerFor: () => claudeOver(host),
      host,
      home: HOME,
      log: noopLogger,
    };

    await resumeDeliveries(deps);
    await scheduleDelivery(run.id, deps);
    await scheduleDelivery(run.id, deps);

    expect(calls.filter((call) => call.startsWith("text:"))).toEqual([`text:${message}`]);
  });
});
