import { afterEach, describe, expect, mock, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import type { DoctorRow } from "@yok/core";
import { runDirOf } from "@yok/sdk";
import * as z from "zod";
import { listChats as readChatList } from "./chats.ts";
import { claudeOver, EMPTY_BOX, fakeHost, RULE, seedUser } from "./fake-host.ts";
import {
  addChat,
  addTestProject,
  addTestRun,
  askForRun,
  askQuestion,
  emitOn,
  RUN_REQUEST,
  startTestApp,
  type TestApp,
} from "./test-app.ts";
import { listChatFiles } from "./viewer.ts";

const WORKING = `✻ Reading… (3s · esc to interrupt)\n\n${EMPTY_BOX}`;
const MENU = `Which one first?\n\n❯ 1. Dead code\n  2. Docs\n\n${RULE}\n Enter to select · ↑/↓ to navigate · Esc to cancel`;

const ListSchema = z.object({
  chats: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      project: z.string(),
      agent: z.string(),
      status: z.string(),
      isRunning: z.boolean(),
      request: z.looseObject({ workflow: z.string() }).nullable(),
    }),
  ),
});
const RefusalSchema = z.object({ error: z.object({ message: z.string() }) });
const OpenedSchema = z.object({ id: z.string() });

let app: TestApp;
// what each terminal shows; an empty input box when a test says nothing else
let screens: Map<string, string>;
afterEach(() => app.stop());

const start = async (given: Parameters<typeof startTestApp>[0] = {}): Promise<void> => {
  screens = new Map();
  app = await startTestApp({ agentScreen: (name) => screens.get(name) ?? EMPTY_BOX, ...given });
};

const api = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  fetch(`${app.origin}/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const listChats = async () => ListSchema.parse(await (await api("/chats")).json()).chats;
const statusOf = async (id: string) => (await listChats()).find((chat) => chat.id === id)?.status;
const refusal = async (res: Response): Promise<string> =>
  RefusalSchema.parse(await res.json()).error.message;

const eventTypes = async (id: string) =>
  (await app.storage.runs.readEvents(id)).map(({ type }) => type);
const eventually = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`not in 5 seconds: ${check}`);
    await Bun.sleep(10);
  }
};

describe("the list of chats", () => {
  test("a chat shows in the chats and never among the runs, and a run never among the chats", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    await addChat(app, "cards", { cwd });
    await addTestRun(app, { name: "fix-login", project: "shop", cwd, live: true });

    expect((await listChats()).map(({ name }) => name)).toEqual(["cards"]);
    const { runs } = z
      .object({ runs: z.array(z.object({ name: z.string() })) })
      .parse(await (await api("/runs?all=true")).json());
    expect(runs.map(({ name }) => name)).toEqual(["fix-login"]);
  });

  test("a chat's status follows its agent: its screen, its question, its request and whether it runs", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    expect(await statusOf(chat.id)).toBe("your-turn");
    screens.set("t-cards", WORKING);
    expect(await statusOf(chat.id)).toBe("working");
    screens.set("t-cards", MENU);
    expect(await statusOf(chat.id)).toBe("asked");
    screens.delete("t-cards");
    await askForRun(app, chat);
    expect(await listChats()).toMatchObject([{ status: "wants-run", request: RUN_REQUEST }]);
    app.alive.delete("t-cards");
    expect(await statusOf(chat.id)).toBe("stopped");
  });

  test("a question left open by a stop does not count once the chat runs again, and one on screen does", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await askQuestion(app, chat, {
      toolUseId: "toolu_1",
      questions: [{ question: "Which one first?", options: ["Dead code", "Docs"] }],
    });
    screens.set("t-cards", MENU);
    expect(await statusOf(chat.id)).toBe("asked");

    await api(`/chats/${chat.id}/stop`, {});
    screens.delete("t-cards");
    await api(`/chats/${chat.id}/open`, {});

    expect(await statusOf(chat.id)).toBe("your-turn");
  });

  test("a question above a half-written message reads as asked", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    screens.set(
      "t-cards",
      `Which one first?\n  1. Dead code\n  2. Docs\n\n${RULE}\n❯ and also\n${RULE}`,
    );
    expect(await statusOf(chat.id)).toBe("your-turn");
    await askQuestion(app, chat, {
      toolUseId: "toolu_1",
      questions: [{ question: "Which one first?", options: ["Dead code", "Docs"] }],
    });
    expect(await statusOf(chat.id)).toBe("asked");
  });

  test("the chat used last is first, whenever it was started", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const old = await addChat(app, "old", { cwd, used: 60 });
    await addChat(app, "newer", { cwd, used: 30 });
    expect((await listChats()).map(({ name }) => name)).toEqual(["newer", "old"]);
    await emitOn(app, old, "hooks.stop.called", {
      agent: "claude",
      sessionId: "s-old",
      touchedRun: null,
      decision: "allow",
      reason: "chat",
      blockStreak: 0,
    });
    expect((await listChats()).map(({ name }) => name)).toEqual(["old", "newer"]);
  });
});

test("one look at the terminals serves every chat of a listing", async () => {
  await start();
  const cwd = await addTestProject(app, "shop");
  for (const name of ["a", "b", "c"]) await addChat(app, name, { cwd, live: name === "a" });
  const { host } = fakeHost(EMPTY_BOX, () => {
    throw new Error("asked for one terminal");
  });
  const list = mock(async () => ["t-a"]);
  const chats = await readChatList(undefined, {
    storage: app.storage,
    host: { ...host, list },
    providerFor: () => claudeOver(host),
    now: () => new Date(),
  });
  expect(chats.filter(({ isRunning }) => isRunning)).toMatchObject([{ name: "a" }]);
  expect(list).toHaveBeenCalledTimes(1);
});

describe("starting a chat", () => {
  test.each(["claude", "codex", "pi"])(
    "a %s chat starts as a run of the chat workflow on that agent",
    async (agent) => {
      await start();
      await addTestProject(app, "shop");

      const res = await api("/chats", { prompt: "Saved cards?", project: "shop", agent });

      expect(res.status).toBe(201);
      const { id } = OpenedSchema.parse(await res.json());
      const run = await app.storage.runs.findRun(id);
      expect(run).toMatchObject({
        source: "chat",
        workflow: "chat",
        inputs: { prompt: "Saved cards?", agent },
      });
      expect(app.launches[0]?.prompt).toContain("workflows/chat.yaml");
      expect(await listChats()).toMatchObject([{ id, name: null, agent, status: "working" }]);
    },
  );

  test("a chat waits for the person's answer for ever, whatever the project's config says", async () => {
    await start();
    await addTestProject(app, "shop", {
      "orchestrate.config.yaml":
        "version: 2\npolicies:\n  interaction: false\n  questionTimeout: 5\n",
    });
    const body = { prompt: "Saved cards?", project: "shop", agent: "claude" };
    const { id } = OpenedSchema.parse(await (await api("/chats", body)).json());
    expect((await app.storage.runs.findRun(id))?.policies?.values).toEqual({
      interaction: true,
      learning: false,
      questionTimeout: 0,
    });
  });

  test("a start the doctor blocks is refused with its reason, and leaves no chat", async () => {
    await start({
      checks: [{ name: "tmux", status: "fail", optional: false, detail: "not found", fix: [] }],
    });
    await addTestProject(app, "shop");
    const res = await api("/chats", { prompt: "Saved cards?", project: "shop", agent: "claude" });
    expect(res.status).toBe(400);
    expect(await listChats()).toEqual([]);
  });
});

describe("how many chats run at once", () => {
  const LIMITS = "YOK_CHATS_SOFT_LIMIT=2\nYOK_CHATS_HARD_LIMIT=3\n";

  test("at the soft limit opening one closes the idle chat used longest ago, and no run's agent", async () => {
    await start({ env: LIMITS });
    const cwd = await addTestProject(app, "shop");
    await addTestRun(app, { name: "fix-login", project: "shop", cwd, live: true });
    await addChat(app, "a", { cwd, used: 30 });
    await addChat(app, "b", { cwd, used: 20 });
    const wanted = await addChat(app, "c", { cwd, live: false, used: 40 });

    expect((await api(`/chats/${wanted.id}/open`, {})).status).toBe(200);

    expect([...app.alive].toSorted()).toEqual(["t-b", "t-c", "t-fix-login"]);
  });

  test("a chat closed to make room still reads Your turn in its place in the list, and Stopped once its agent ends by itself", async () => {
    await start({ env: "YOK_CHATS_SOFT_LIMIT=1\nYOK_CHATS_HARD_LIMIT=3\n" });
    const cwd = await addTestProject(app, "shop");
    const idle = await addChat(app, "idle", { cwd, used: 30 });
    await addChat(app, "stopped", { cwd, live: false, used: 20 });
    const wanted = await addChat(app, "wanted", { cwd, live: false, used: 10 });
    await api(`/chats/${wanted.id}/open`, {});
    await eventually(() => !app.alive.has("t-idle"));

    expect(await listChats()).toMatchObject([
      { name: "wanted", isRunning: true },
      { name: "stopped", status: "stopped", isRunning: false },
      { name: "idle", status: "your-turn", isRunning: false },
    ]);

    await api(`/chats/${idle.id}/open`, {});
    expect(app.alive.has("t-idle")).toBe(true);
    const session = { agent: "claude", sessionId: "s-idle", source: "resume" };
    await emitOn(app, idle, "hooks.session-start.called", session);
    expect(await statusOf(idle.id)).toBe("your-turn");
    app.alive.delete("t-idle");
    expect(await statusOf(idle.id)).toBe("stopped");
  });

  test("a chat at work, one showing a menu and one that wants a run are never closed, so the count goes over the soft limit", async () => {
    await start({ env: "YOK_CHATS_SOFT_LIMIT=1\nYOK_CHATS_HARD_LIMIT=9\n" });
    const cwd = await addTestProject(app, "shop");
    await addChat(app, "working", { cwd });
    await addChat(app, "asking", { cwd });
    await askForRun(app, await addChat(app, "wanting", { cwd }));
    screens.set("t-working", WORKING);
    screens.set("t-asking", MENU);
    const wanted = await addChat(app, "c", { cwd, live: false });

    expect((await api(`/chats/${wanted.id}/open`, {})).status).toBe(200);

    expect([...app.alive].toSorted()).toEqual(["t-asking", "t-c", "t-wanting", "t-working"]);
  });

  test("the chat a page shows is never closed, and can be once the page has left", async () => {
    await start({ env: LIMITS });
    const cwd = await addTestProject(app, "shop");
    const shown = await addChat(app, "shown", { cwd, used: 30 });
    await addChat(app, "b", { cwd, used: 20 });
    const wanted = await addChat(app, "c", { cwd, live: false });
    const page = new WebSocket(`${app.origin.replace("http", "ws")}/runs/${shown.id}/stream`);
    await new Promise((resolve) => page.addEventListener("message", resolve, { once: true }));

    const opened = await api(`/chats/${wanted.id}/open`, {});
    expect(await opened.json()).toEqual({ id: wanted.id });
    expect([...app.alive].toSorted()).toEqual(["t-c", "t-shown"]);

    const left = new Promise((resolve) => page.addEventListener("close", resolve, { once: true }));
    page.close();
    await left;
    screens.set("t-c", WORKING);
    const last = await addChat(app, "d", { cwd, live: false });
    // the server notices a closed page at its next look
    await eventually(async () => {
      await api(`/chats/${last.id}/stop`, {});
      await api(`/chats/${last.id}/open`, {});
      return !app.alive.has("t-shown");
    });
  });

  test("at the hard limit a stopped chat and a new one are refused with what to do, and nothing is closed", async () => {
    await start({ env: LIMITS });
    const cwd = await addTestProject(app, "shop");
    for (const name of ["a", "b", "c"]) await addChat(app, name, { cwd });
    const wanted = await addChat(app, "email-copy", { cwd, live: false });
    const words =
      "You have 3 chats running, which is the most you can run at once. Stop one, or wait for one to finish, and then";

    const opened = await api(`/chats/${wanted.id}/open`, {});
    expect(opened.status).toBe(409);
    expect(await refusal(opened)).toBe(`${words} open "email-copy" again.`);
    const body = { prompt: "x", project: "shop", agent: "claude" };
    expect(await refusal(await api("/chats", body))).toBe(`${words} press Start chat again.`);
    expect(app.alive.size).toBe(3);
  });

  test("two chats opened at the same moment cannot both take the last place", async () => {
    await start({ env: "YOK_CHATS_SOFT_LIMIT=2\nYOK_CHATS_HARD_LIMIT=2\n" });
    const cwd = await addTestProject(app, "shop");
    await addChat(app, "a", { cwd });
    screens.set("t-a", WORKING);
    const closed = [
      await addChat(app, "b", { cwd, live: false }),
      await addChat(app, "c", { cwd, live: false }),
    ];
    const statuses = await Promise.all(
      closed.map(async ({ id }) => (await api(`/chats/${id}/open`, {})).status),
    );
    expect(statuses.toSorted()).toEqual([200, 409]);
  });

  test("with no settings six run at once, and a seventh is refused", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    for (const name of ["a", "b", "c", "d", "e"]) {
      await addChat(app, name, { cwd });
      screens.set(`t-${name}`, WORKING);
    }
    const [sixth, seventh] = [
      await addChat(app, "f", { cwd, live: false }),
      await addChat(app, "g", { cwd, live: false }),
    ];
    expect((await api(`/chats/${sixth.id}/open`, {})).status).toBe(200);
    screens.set("t-f", WORKING);
    expect(await refusal(await api(`/chats/${seventh.id}/open`, {}))).toStartWith(
      "You have 6 chats running",
    );
  });
});

describe("stopping and opening", () => {
  test("Stop chat ends the agent and leaves the chat's run as it was", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    expect((await api(`/chats/${chat.id}/stop`, {})).status).toBe(200);
    expect(app.alive.size).toBe(0);
    expect(await statusOf(chat.id)).toBe("stopped");
    const state = await app.storage.runs.readState(chat.id);
    expect(state?.status).toBe("running");
    expect(state?.nodeRuns.chat?.status).toBe("running");
  });

  test("opening a stopped chat continues its conversation, reads Resuming meanwhile, and says nothing to the agent", async () => {
    const gate = Promise.withResolvers<void>();
    await start({ launching: () => gate.promise });
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd, live: false });

    const opening = api(`/chats/${chat.id}/open`, {});
    await eventually(() => app.launches.length === 1);
    expect(await statusOf(chat.id)).toBe("resuming");
    gate.resolve();
    expect((await opening).status).toBe(200);

    expect(app.launches[0]?.continueSession).toEqual({ id: "s-cards", terminalName: "t-cards" });
    expect(app.launches[0]).not.toHaveProperty("prompt");
    expect(await statusOf(chat.id)).toBe("your-turn");
  });

  test("opening one that runs starts nothing", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    expect(await (await api(`/chats/${chat.id}/open`, {})).json()).toEqual({ id: chat.id });
    expect(app.launches).toEqual([]);
  });

  test("a chat stopped before its agent named it starts over from its first message", async () => {
    await start();
    await addTestProject(app, "shop");
    const body = { prompt: "Saved cards?", project: "shop", agent: "codex" };
    const { id } = OpenedSchema.parse(await (await api("/chats", body)).json());
    await api(`/chats/${id}/stop`, {});

    const opened = OpenedSchema.parse(await (await api(`/chats/${id}/open`, {})).json());

    expect(await listChats()).toMatchObject([{ id: opened.id, agent: "codex" }]);
    expect(app.launches[1]?.prompt).toContain("Saved cards?");
  });

  test.each([
    ["with a name", "cards"],
    ["its agent never named", null],
  ])(
    "a chat %s that fails to open stays as it was, and opens once it can",
    async (_which, name) => {
      const checks: DoctorRow[] = [
        { name: "tmux", status: "fail", optional: false, detail: "not found", fix: [] },
      ];
      await start({ checks });
      const cwd = await addTestProject(app, "shop");
      const chat = await addChat(app, "cards", { cwd, live: false, run: { name } });

      expect((await api(`/chats/${chat.id}/open`, {})).status).toBe(400);
      expect(await listChats()).toMatchObject([{ id: chat.id, name, status: "stopped" }]);

      checks.length = 0;
      expect((await api(`/chats/${chat.id}/open`, {})).status).toBe(200);
      expect(await listChats()).toHaveLength(1);
    },
  );

  test("two pages that open a stopped chat share one start, and Stop waits for it", async () => {
    const gate = Promise.withResolvers<void>();
    await start({ launching: () => gate.promise });
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd, live: false });

    const both = [api(`/chats/${chat.id}/open`, {}), api(`/chats/${chat.id}/open`, {})];
    await eventually(() => app.launches.length === 1);
    const stopped = await api(`/chats/${chat.id}/stop`, {});
    expect(stopped.status).toBe(409);
    expect(await refusal(stopped)).toStartWith("This chat is still starting.");
    gate.resolve();

    expect((await Promise.all(both)).map(({ status }) => status)).toEqual([200, 200]);
    expect(app.launches).toHaveLength(1);
  });
});

describe("a run the agent asks for", () => {
  const ANSWER = {
    prompt: "Build sections 1 and 2",
    project: "shop",
    workflow: "quick",
    interaction: false,
  };

  test("Start run starts what the person confirmed, as Home does, and tells the agent", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await askForRun(app, chat);

    const res = await api(`/chats/${chat.id}/run/start`, ANSWER);

    expect(res.status).toBe(201);
    const reply = z.object({ run: OpenedSchema, name: z.string() }).parse(await res.json());
    expect(reply.name).toBe("cards-api");
    expect(await app.storage.runs.findRun(reply.run.id)).toMatchObject({
      source: "web",
      workflow: "quick",
      inputs: { prompt: "Build sections 1 and 2" },
      policies: { values: { interaction: false } },
    });
    expect(app.launches[0]?.prompt).toEndWith(" --name cards-api");
    await eventually(() =>
      app.calls.includes("text:yok: started run cards-api (quick, shop), as you confirmed"),
    );
    expect(await statusOf(chat.id)).toBe("your-turn");
  });

  test("a name another run of the project has is left for the new run's agent to choose", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await addTestRun(app, { name: "cards-api", project: "shop", cwd, live: false });
    await askForRun(app, chat);
    expect((await api(`/chats/${chat.id}/run/start`, ANSWER)).status).toBe(201);
    expect(app.launches[0]?.prompt).not.toContain("--name");
  });

  test("Cancel starts nothing and tells the agent", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await askForRun(app, chat);
    expect((await api(`/chats/${chat.id}/run/cancel`, {})).status).toBe(200);
    await eventually(() => app.calls.includes("text:yok: you cancelled the run"));
    expect(app.launches).toEqual([]);
    expect(await statusOf(chat.id)).toBe("your-turn");
  });

  test("a run that cannot start gives its reason, and the request stays open", async () => {
    await start({
      checks: [{ name: "gh", status: "fail", optional: false, detail: "not signed in", fix: [] }],
    });
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await askForRun(app, chat);
    expect((await api(`/chats/${chat.id}/run/start`, ANSWER)).status).toBe(400);
    expect(await statusOf(chat.id)).toBe("wants-run");
    expect(await eventTypes(chat.id)).not.toContain("agent.run.answered");
  });

  test("a request answered once takes no second answer", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    await askForRun(app, chat);
    const both = await Promise.all([
      api(`/chats/${chat.id}/run/start`, ANSWER),
      api(`/chats/${chat.id}/run/start`, ANSWER),
    ]);
    expect(both.map(({ status }) => status).toSorted()).toEqual([201, 409]);
    expect(app.launches).toHaveLength(1);
  });

  const CANCELLED = "text:yok: you cancelled the run";
  const cancelled = () => app.calls.filter((call) => call === CANCELLED);

  test("an answer given while a menu is open reaches the agent once the menu is gone", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    screens.set("t-cards", MENU);
    await askForRun(app, chat);
    await api(`/chats/${chat.id}/run/cancel`, {});
    await Bun.sleep(50);
    expect(cancelled()).toEqual([]);

    screens.delete("t-cards");
    await eventually(() => cancelled().length === 1);
  });

  test.each([
    ["while the agent is not running", false],
    ["behind a menu, before the chat is stopped", true],
  ])("an answer given %s reaches it once, when the chat is next opened", async (_when, live) => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd, live });
    screens.set("t-cards", MENU);
    await askForRun(app, chat);
    await api(`/chats/${chat.id}/run/cancel`, {});
    await api(`/chats/${chat.id}/stop`, {});
    expect(cancelled()).toEqual([]);

    screens.delete("t-cards");
    await api(`/chats/${chat.id}/open`, {});
    await eventually(async () =>
      (await eventTypes(chat.id)).includes("agent.run.answer.delivered"),
    );
    await api(`/chats/${chat.id}/stop`, {});
    await api(`/chats/${chat.id}/open`, {});
    // longer than the wait before yok tries again
    await Bun.sleep(2500);
    expect(cancelled()).toHaveLength(1);
  });
});

describe("a chat's files", () => {
  test("every file under artifacts shows, with no list of them, titled by its heading, the newest first", async () => {
    await start();
    const cwd = await addTestProject(app, "shop");
    const chat = await addChat(app, "cards", { cwd });
    const dir = join(runDirOf(cwd, "cards"), "artifacts");
    await Bun.write(join(dir, "notes", "vault.md"), "intro\n\n# What the vault allows\n");
    await Bun.sleep(20);
    await Bun.write(join(dir, "options.html"), "<title>Three ways &amp; more</title><p>hi</p>");
    await Bun.write(join(dir, ".DS_Store"), "x");

    const res = await fetch(`${app.origin}/runs/${chat.id}/files`);

    const { files } = z
      .object({ files: z.array(z.looseObject({ path: z.string() })) })
      .parse(await res.json());
    expect(files).toMatchObject([
      { path: "artifacts/options.html", title: "Three ways & more", type: "html" },
      { path: "artifacts/notes/vault.md", title: "What the vault allows", type: "md" },
    ]);
  });
});

// Bun's own WebSocket takes headers, which the browser's type does not know.
const CookieSocket = WebSocket as unknown as new (
  url: string,
  options: Bun.WebSocketOptions,
) => WebSocket;

test("a file is read for its title again only once it is written again", async () => {
  await start();
  const cwd = await addTestProject(app, "shop");
  await addChat(app, "cards", { cwd });
  const runDir = runDirOf(cwd, "cards");
  const spec = join(runDir, "artifacts", "spec.md");
  const title = async () => (await listChatFiles(runDir))[0]?.title;
  await Bun.write(spec, "# First");
  utimesSync(spec, 1000, 1000);
  expect(await title()).toBe("First");

  await Bun.write(spec, "# Second");
  utimesSync(spec, 1000, 1000);
  expect(await title()).toBe("First");
  utimesSync(spec, 2000, 2000);
  expect(await title()).toBe("Second");
});

test("the live list is sent again after a chat was stopped and opened, also when it reads the same", async () => {
  await start();
  const cwd = await addTestProject(app, "shop");
  const chat = await addChat(app, "cards", { cwd });
  const messages: unknown[] = [];
  const page = new WebSocket(`${app.origin.replace("http", "ws")}/chats/stream`);
  page.addEventListener("message", ({ data }) => messages.push(JSON.parse(data)));
  await eventually(() => messages.length === 1);

  await api(`/chats/${chat.id}/stop`, {});
  await api(`/chats/${chat.id}/open`, {});

  await eventually(() => messages.length > 1 && Bun.deepEquals(messages.at(-1), messages[0]));
  page.close();
});

describe("whose chats", () => {
  test("a person sees and opens only their own, and another person's do not count towards their limit", async () => {
    await start({ gated: true, env: "YOK_CHATS_SOFT_LIMIT=1\nYOK_CHATS_HARD_LIMIT=1\n" });
    const cwd = await addTestProject(app, "shop");
    const ann = await seedUser(app.storage, { name: "Ann", github: { id: 1, login: "ann" } });
    const bo = await seedUser(app.storage, { name: "Bo", github: { id: 2, login: "bo" } });
    const hers = await addChat(app, "hers", { cwd, run: { user: ann } });
    const his = await addChat(app, "his", { cwd, live: false, run: { user: bo } });
    const cookie = await app.sessionCookie(bo);
    const ask = (path: string, method = "POST") =>
      fetch(`${app.origin}/api${path}`, { method, headers: { cookie, origin: app.origin } });

    const { chats } = ListSchema.parse(await (await ask("/chats", "GET")).json());
    expect(chats.map(({ name }) => name)).toEqual(["his"]);
    expect((await ask(`/chats/${his.id}/open`)).status).toBe(200);
    expect((await ask(`/chats/${hers.id}/stop`)).status).toBe(403);
    expect(app.alive.has("t-hers")).toBe(true);

    const page = new CookieSocket(`${app.origin.replace("http", "ws")}/chats/stream`, {
      headers: { cookie, origin: app.origin },
    });
    const first = await new Promise((resolve) =>
      page.addEventListener("message", ({ data }) => resolve(JSON.parse(data)), { once: true }),
    );
    page.close();
    expect(first).toMatchObject({ data: { chats: [{ name: "his" }] } });
  });
});
