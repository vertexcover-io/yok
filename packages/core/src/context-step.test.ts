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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { dirname, join } from "node:path";
import {
  type IAgentProvider,
  type ILogger,
  type IStorage,
  type ITerminal,
  type LaunchOptions,
  type NodeRun,
  noopLogger,
  type RunRef,
  readState,
  runDirOf,
  type State,
} from "@yok/sdk";
import { appendRunEvent, memoryStorage, type RunDraft } from "@yok/sdk/internal";
import {
  clearDeadSwitchLocks,
  completeContextOnSessionStart,
  findOpenContextRun,
  runContextStep,
  runModelStep,
} from "./context-step.ts";

const RESUME = "/yok:orchestrate --resume feat-x";
// Claude's input box: a ❯ line between two rules. Claude keeps it on screen while it works.
const RULE = "─".repeat(40);
const IDLE = `${RULE}\n❯ \n${RULE}`;
const BUSY = `· Vibing… (3s)\n${IDLE}`;
const REFUSED = `⎿  Not enough messages to compact.\n${IDLE}`;
const COMPACTING = `✻ Compacting conversation… (42s)\n${IDLE}`;
const DRAFT = `${RULE} feat-x ─\n❯ line one\n  line two\n  line three\n${RULE}`;

const seed = (runDir: string): State => ({
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "feat-x",
  runDir,
  config: { path: null, root: runDir },
  version: "2.0.0",
  workflow: { name: "t", path: "workflow.yaml" },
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
  nodeRuns: {
    step: {
      nodeRunId: "nr-1",
      nodeType: "context",
      status: "running",
      startedAt: "2026-09-26T10:00:00Z",
      completedAt: null,
      artifacts: [],
      input: null,
    },
  },
  activeSessions: [{ agent: "claude", sessionId: "A" }],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
});

type SetUpOptions = Readonly<{
  storage?: IStorage;
  run?: Partial<RunDraft>;
  state?: Partial<State>;
}>;

// A run whose one open step is a context node with the given fields.
const setUp = async (
  node: string,
  header = "",
  { storage = memoryStorage(), run: draft = {}, state = {} }: SetUpOptions = {},
) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "context-step-")));
  const run: RunRef = { id: "r-1", cwd, name: "feat-x" };
  const runDir = runDirOf(cwd, "feat-x");
  mkdirSync(join(runDir, "artifacts"), { recursive: true });
  writeFileSync(
    join(runDir, "workflow.yaml"),
    `name: t\n${header}nodes:\n  - { id: step, ${node} }\n`,
  );
  const addedAt = new Date().toISOString();
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "t",
    workflowPath: join(runDir, "workflow.yaml"),
    inputs: {},
    sessions: [{ agent: "claude", sessionId: "A" }],
    name: null,
    terminal: "claude-feat-x-r-1",
    config: null,
    tiers: null,
    createdAt: addedAt,
    ...draft,
  });
  const claimed = await storage.runs.initRun("r-1", "feat-x", { ...seed(runDir), ...state });
  if (!claimed.ok) throw new Error(claimed.error);
  return { run, runDir, storage };
};

type Typed = string | readonly string[];

// A terminal whose screen comes from `screen(captures, typed)`; `onSubmit` runs when Enter follows
// text.
const fakeTerminal = (
  screen: (captures: number, typed: readonly Typed[]) => string,
  onSubmit: (text: string) => Promise<void> = async () => {},
) => {
  const typed: Typed[] = [];
  let captures = 0;
  const done = async () => ({ ok: true as const, value: undefined });
  const terminal: ITerminal = {
    sendText: async (text) => {
      typed.push(text);
      return done();
    },
    sendKeys: async (keys) => {
      typed.push(keys);
      const text = typed.at(-2);
      if (keys[0] === "Enter" && typeof text === "string") await onSubmit(text);
      return done();
    },
    capture: async () => ({ ok: true, value: screen(captures++, typed) }),
    isAlive: async () => true,
    kill: done,
    rename: done,
    respawn: done,
    attachCommand: () => [],
  };
  return { terminal, typed, captureCount: () => captures };
};

type Relaunch = Readonly<{ terminal: ITerminal; sessionId: string; options: LaunchOptions }>;

const fakeProvider = (relaunchOk = true) => {
  const relaunches: Relaunch[] = [];
  const provider: IAgentProvider = {
    type: "claude",
    skillPrefix: "/",
    checks: [],
    launch: async () => ({
      ok: true,
      value: { terminalName: "unused", terminal: fakeTerminal(() => IDLE).terminal },
    }),
    relaunch: async (terminal, sessionId, options) => {
      relaunches.push({ terminal, sessionId, options });
      return relaunchOk ? { ok: true, value: undefined } : { ok: false, error: "no pane" };
    },
    prompt: async () => ({ ok: true, value: undefined }),
    stop: async () => ({ ok: true, value: undefined }),
    run: async () => ({ ok: false, error: new Error("unused") }),
    limitResetWait: async () => null,
    promptWhenReady: async () => ({ ok: true, value: "not-ready" }),
  };
  return { provider, relaunches };
};

// Waits in the helper run on Bun.sleep and Date.now; faking both lets a 180-second timeout pass
// at once.
beforeEach(() => {
  let now = Date.parse("2026-10-01T00:00:00Z");
  setSystemTime(new Date(now));
  spyOn(Bun, "sleep").mockImplementation(async (ms) => {
    now += Number(ms);
    setSystemTime(new Date(now));
  });
});

afterEach(() => {
  setSystemTime();
  mock.restore();
});

const LAUNCH = { cwd: "/repo", orchestrateArgv: ["/o.ts"], pluginDir: "/plugin-repo" };
const HOME = mkdtempSync(join(tmpdir(), "yok-home-"));

type Context = Awaited<ReturnType<typeof setUp>>;

const helper = async (
  context: Context,
  terminal: ITerminal | undefined,
  provider: IAgentProvider = fakeProvider().provider,
  log: ILogger = noopLogger,
) =>
  runContextStep({
    run: context.run,
    nodeRunId: "nr-1",
    oldSessionId: "A",
    terminal,
    storage: context.storage,
    provider,
    launch: LAUNCH,
    home: HOME,
    log,
  });

type Stored = Readonly<{ run: RunRef; storage: IStorage }>;

const eventsOf = ({ run, storage }: Stored) => storage.runs.readEvents(run.id);
const typesOf = (log: readonly Typed[]) =>
  log.map((entry) => (typeof entry === "string" ? entry : entry[0]));
const typesIn = async (context: Stored) => (await eventsOf(context)).map((event) => event.type);
const stateOf = async ({ run, storage }: Stored) => readState(run, storage);
const stepOutput = async (context: Stored) =>
  (await eventsOf(context)).find((event) => event.type === "workflow.node.completed")?.payload;

// A provider whose relaunch plays the fresh Claude: its SessionStart hook fires with the new id.
const startingProvider = (context: Context) => {
  const fake = fakeProvider();
  const provider: IAgentProvider = {
    ...fake.provider,
    relaunch: async (terminal, sessionId, options) => {
      const relaunched = await fake.provider.relaunch(terminal, sessionId, options);
      await completeContextOnSessionStart(context.storage, context.run, sessionId, "startup");
      return relaunched;
    },
  };
  return { provider, relaunches: fake.relaunches };
};

// What the --resume skill records first, once Claude takes the resume line.
const resumed = ({ run, storage }: Stored) =>
  appendRunEvent(storage, run, {
    type: "orchestrate.resume",
    source: "orchestrate",
    payload: { input: {}, output: { interrupted: [] } },
  });

const typedLine = (line: string) => ["C-u", line, "Enter"];

// What Claude 2.1.309 shows under its /config popup, with the search box focused and after
// leaving it; the popup hides the input box.
const CONFIG_SEARCH_FOOTER = "Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear";
const CONFIG_LIST_FOOTER = "Enter/Space to change · / to search · Esc to close";
// The shape of what Claude 2.1.309 shows for a permission asked mid-turn and for a question: no
// spinner and no input box. An Escape rejects the permission or declines the question.
const PERMISSION_PROMPT = `${RULE}\n Bash command\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend`;
const QUESTION = `${RULE}\n Which colour?\n ❯ 1. Red\n   2. Blue\n Enter to select · ↑/↓ to navigate · Esc to cancel`;
// An Escape here would reject the permission Claude asked for mid-turn.
const BUSY_DIALOG = `· Vibing… (3s)\n${PERMISSION_PROMPT}`;
const isEscape = (entry: Typed) => typeof entry !== "string" && entry[0] === "Escape";
const escapesIn = (typed: readonly Typed[]) => typed.filter(isEscape).length;

// An idle Claude that runs the --resume skill when the resume line is typed.
const resumingTerminal = (context: Stored) =>
  fakeTerminal(
    () => IDLE,
    async (text) => {
      if (text === RESUME) await resumed(context);
    },
  );

describe("runContextStep: new", () => {
  test("records the start, relaunches Claude on a new session, and the new session's SessionStart completes the node", async () => {
    const context = await setUp("type: context, action: new");
    let capturesAtRelaunch = -1;
    let typesAtRelaunch: string[] = [];
    const fake = fakeTerminal((captures) => (captures < 2 ? BUSY : IDLE));
    const starting = startingProvider(context);
    const watched: IAgentProvider = {
      ...starting.provider,
      relaunch: async (terminal, sessionId, options) => {
        capturesAtRelaunch = fake.captureCount();
        typesAtRelaunch = await typesIn(context);
        return starting.provider.relaunch(terminal, sessionId, options);
      },
    };

    await helper(context, fake.terminal, watched);

    expect(capturesAtRelaunch).toBe(3);
    expect(typesAtRelaunch).toEqual(["workflow.session.replaced", "workflow.context.started"]);
    const [relaunch] = starting.relaunches;
    expect(relaunch?.terminal).toBe(fake.terminal);
    expect(relaunch).toMatchObject({
      options: { ...LAUNCH, prompt: RESUME, name: context.run.name },
    });
    const sessionId = relaunch?.sessionId ?? "";
    expect(fake.typed).toEqual([]);
    expect((await context.storage.runs.findRun("r-1"))?.sessions).toContainEqual({
      agent: "claude",
      sessionId,
    });
    expect(await typesIn(context)).toEqual([
      "workflow.session.replaced",
      "workflow.context.started",
      "workflow.node.completed",
    ]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: true, sessionId },
    });
  });

  test("a relaunch that fails undoes the swap, completes unapplied and resumes the old session", async () => {
    const context = await setUp("type: context, action: new");
    const fake = resumingTerminal(context);

    await helper(context, fake.terminal, fakeProvider(false).provider);

    const replaced = (await eventsOf(context))
      .filter((event) => event.type === "workflow.session.replaced")
      .map((event) => event.payload as { previousSessionId: string; sessionId: string });
    const newId = replaced[0]?.sessionId ?? "";
    expect(replaced.map((event) => event.previousSessionId)).toEqual(["A", newId]);
    expect(replaced[1]?.sessionId).toBe("A");
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: false, reason: "no pane" },
    });
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("the new session launches with the run's .env and workflow env, under yok's own", async () => {
    const context = await setUp("type: context, action: new", "env: { FROM_WORKFLOW: '1' }\n");
    writeFileSync(join(context.run.cwd, ".env"), "FROM_DOTENV=1\nYOK_RUN_ID=spoofed\n");
    const starting = startingProvider(context);

    await helper(context, fakeTerminal(() => IDLE).terminal, starting.provider);

    expect(starting.relaunches[0]?.options.env).toEqual({
      FROM_DOTENV: "1",
      FROM_WORKFLOW: "1",
      PATH: expect.stringContaining(join(HOME, "shims")),
      YOK_RUN_ID: "r-1",
      YOK_HOME: HOME,
      YOK_SERVER_TOKEN: "",
      YOK_SERVER_USER: "",
      YOK_SERVER_PASSWORD: "",
    });
  });

  test("a run env that fails to load completes unapplied and resumes the old session, launching nothing", async () => {
    const context = await setUp("type: context, action: new", "envFile: gone.env\n");
    const fake = resumingTerminal(context);
    const { provider, relaunches } = fakeProvider();

    await helper(context, fake.terminal, provider);

    expect(relaunches).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: false },
    });
    expect(JSON.stringify(await stepOutput(context))).toContain("gone.env");
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect((await context.storage.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "claude", sessionId: "A" },
    ]);
    expect(await typesIn(context)).not.toContain("workflow.context.started");
  });

  test("a new session that never starts completes the node unapplied after the timeout", async () => {
    const context = await setUp("type: context, action: new");

    await helper(context, fakeTerminal(() => IDLE).terminal);

    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: false, reason: expect.stringContaining("SessionStart") },
    });
  });

  test("after a relaunch with no SessionStart, the new session already holds the resume line as its prompt: nothing is typed, and a session that sits idle without running it is recorded unreachable", async () => {
    const context = await setUp("type: context, action: new");
    const { provider, relaunches } = fakeProvider();
    const fake = fakeTerminal(() => IDLE);

    await helper(context, fake.terminal, provider);

    expect(fake.typed).toEqual([]);
    const unreachable = (await eventsOf(context)).filter(
      (event) => event.type === "agent.input.unreachable",
    );
    expect(unreachable.map((event) => event.payload)).toEqual([
      { agent: "claude", sessionId: relaunches[0]?.sessionId ?? "", step: "step", line: RESUME },
    ]);
  });

  test("after a relaunch whose SessionStart is late, the new session's own prompt resumes the run: nothing is typed and no notice is sent", async () => {
    const context = await setUp("type: context, action: new");
    const { provider } = fakeProvider();
    const fake = fakeTerminal(() => IDLE);
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async () => {
        // the slow session runs its prompt once the helper has given up on its SessionStart
        if (fake.captureCount() === 3) await resumed(context);
        return fake.terminal.capture();
      },
    };

    await helper(context, terminal, provider);

    expect(fake.typed).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: false },
    });
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  });

  test("a run log that cannot be read after a failed step still ends the helper, with the old session assumed", async () => {
    const context = await setUp("type: context, action: new");
    let broken = false;
    const storage: IStorage = {
      ...context.storage,
      runs: {
        ...context.storage.runs,
        readEvents: async (runId) => {
          if (broken) throw new Error("yok.db unreadable");
          return context.storage.runs.readEvents(runId);
        },
      },
    };
    const { provider } = fakeProvider(false);
    const fake = fakeTerminal(() => IDLE);
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async () => {
        if (fake.captureCount() === 0) broken = true;
        return fake.terminal.capture();
      },
    };

    await expect(helper({ ...context, storage }, terminal, provider)).resolves.toBeUndefined();
  });
});

// A terminal where Claude takes a typed line only when TAKES says it took that try of it (1 for
// the first time the line is typed): a taken resume line runs the --resume skill.
const losingTerminal = (
  context: Context,
  takes: (line: string, attempt: number) => boolean,
  screen: (captures: number, typed: readonly Typed[]) => string = () => IDLE,
) => {
  const attempts = new Map<string, number>();
  const fake = fakeTerminal(screen, async (text) => {
    const attempt = (attempts.get(text) ?? 0) + 1;
    attempts.set(text, attempt);
    if (takes(text, attempt) && text === RESUME) await resumed(context);
  });
  return { ...fake, attempts };
};

// A provider whose relaunch plays the relaunched Claude: its SessionStart hooks fire with each
// source, as Claude's do for a `--resume` that starts with /compact.
const compactingProvider = (
  context: Context,
  sources: readonly string[] = ["resume", "compact"],
  relaunchOk = true,
) => {
  const fake = fakeProvider(relaunchOk);
  const provider: IAgentProvider = {
    ...fake.provider,
    relaunch: async (terminal, sessionId, options) => {
      const relaunched = await fake.provider.relaunch(terminal, sessionId, options);
      for (const source of sources) {
        await completeContextOnSessionStart(context.storage, context.run, sessionId, source);
      }
      return relaunched;
    },
  };
  return { provider, relaunches: fake.relaunches };
};

// A screen that is IDLE until the compact has relaunched Claude, then whatever AFTER shows.
const afterRelaunch =
  (relaunches: readonly Relaunch[], after: (typed: readonly Typed[]) => string) =>
  (_: number, typed: readonly Typed[]) =>
    relaunches.length === 0 ? IDLE : after(typed);

type LoggedWarning = Readonly<{ fields: Record<string, unknown>; message: string | undefined }>;

const warningsLogger = (warnings: LoggedWarning[]): ILogger => ({
  ...noopLogger,
  warn: (fields, message) => void warnings.push({ fields, message }),
});

const compactHelper = (context: Context, terminal: ITerminal, sources?: readonly string[]) =>
  helper(context, terminal, compactingProvider(context, sources).provider);

const completions = async (context: Stored) =>
  (await typesIn(context)).filter((type) => type === "workflow.node.completed").length;

describe("runContextStep: compact", () => {
  test("SC40: a compact node relaunches session A with /compact and its prompt once Claude is idle, and types only the resume line", async () => {
    const context = await setUp('type: context, action: compact, prompt: "keep the plan"');
    const fake = losingTerminal(
      context,
      () => true,
      (captures) => (captures < 2 ? BUSY : IDLE),
    );
    const { provider, relaunches } = compactingProvider(context);
    const capturesAtRelaunch: number[] = [];
    const watched: IAgentProvider = {
      ...provider,
      relaunch: async (terminal, sessionId, options) => {
        capturesAtRelaunch.push(fake.captureCount());
        return provider.relaunch(terminal, sessionId, options);
      },
    };

    await helper(context, fake.terminal, watched);

    expect(capturesAtRelaunch).toHaveLength(1);
    expect(capturesAtRelaunch[0]).toBeGreaterThanOrEqual(3);
    expect(relaunches).toHaveLength(1);
    expect(relaunches[0]?.sessionId).toBe("A");
    expect(relaunches[0]?.options).toMatchObject({
      ...LAUNCH,
      resume: true,
      prompt: "/compact keep the plan",
      name: "feat-x",
      env: { YOK_RUN_ID: "r-1" },
    });
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await typesIn(context)).toEqual([
      "workflow.context.started",
      "workflow.node.completed",
      "orchestrate.resume",
    ]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true, sessionId: "A" },
    });
    expect((await context.storage.runs.findRun("r-1"))?.sessions).toEqual([
      { agent: "claude", sessionId: "A" },
    ]);
  });

  test("SC41: a compact node with no prompt relaunches with the bare /compact", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, () => true);
    const { provider, relaunches } = compactingProvider(context);

    await helper(context, fake.terminal, provider);

    expect(relaunches.map((relaunch) => relaunch.options.prompt)).toEqual(["/compact"]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true },
    });
  });

  test("C-u follows the Escape only after Claude's 50 ms escape timeout, so Claude reads a lone Escape and not Alt+C-u", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      afterRelaunch(relaunches, (typed) => (escapesIn(typed) === 0 ? CONFIG_LIST_FOOTER : IDLE)),
    );
    const sentAt: Readonly<{ key: string; at: number }>[] = [];
    const terminal: ITerminal = {
      ...fake.terminal,
      sendKeys: async (keys) => {
        sentAt.push({ key: keys[0] ?? "", at: Date.now() });
        return fake.terminal.sendKeys(keys);
      },
    };

    await helper(context, terminal, provider);

    const at = (key: string) => sentAt.find((sent) => sent.key === key)?.at ?? Number.NaN;
    expect(at("C-u") - at("Escape")).toBeGreaterThan(50);
  });

  test("SC49: a /config popup over the box after the compact, with its search box focused, gets exactly 2 Escapes, then the resume line", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      afterRelaunch(
        relaunches,
        (typed) => [CONFIG_SEARCH_FOOTER, CONFIG_LIST_FOOTER][escapesIn(typed)] ?? IDLE,
      ),
    );

    await helper(context, fake.terminal, provider);

    expect(typesOf(fake.typed)).toEqual(["Escape", "Escape", ...typedLine(RESUME)]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true },
    });
  });

  test.each([
    ["a permission prompt", PERMISSION_PROMPT],
    ["a question", QUESTION],
    [
      "the /config page, a list with its ❯ cursor,",
      readFileSync(join(import.meta.dir, "agents/fixtures/claude-screen-cfg.txt"), "utf8"),
    ],
  ])(
    "%s no one answers, with no spinner, is waited on for 30 seconds: nothing is relaunched or typed, the compaction ends unapplied and the resume line's notice is agent.input.unreachable",
    async (_, screen) => {
      const context = await setUp("type: context, action: compact");
      const fake = losingTerminal(
        context,
        () => true,
        () => screen,
      );
      const { provider, relaunches } = compactingProvider(context);
      const startedAt = Date.now();

      await helper(context, fake.terminal, provider);

      expect(relaunches).toEqual([]);
      expect(fake.typed).toEqual([]);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3 * 30_000);
      expect(await stepOutput(context)).toMatchObject({
        output: { action: "compact", applied: false, reason: "Claude did not go idle" },
      });
      expect(await typesIn(context)).toContain("agent.input.unreachable");
    },
  );

  test("a permission prompt with no spinner gets no Escape: yok waits for a person to answer it and relaunches once the box shows", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(
      context,
      () => true,
      (captures) => (captures < 5 ? PERMISSION_PROMPT : IDLE),
    );

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("a permission dialog raised while Claude works gets no Escape: yok waits for the busy sign to go, and relaunches once the box shows", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(
      context,
      () => true,
      (captures) => (captures < 5 ? BUSY_DIALOG : IDLE),
    );

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("SC47: a Claude that stays busy for 30 seconds after the Stop is not relaunched: the compaction ends unapplied and the resume line is typed once under the busy sign", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(
      context,
      () => true,
      () => BUSY,
    );
    const { provider, relaunches } = compactingProvider(context);

    await helper(context, fake.terminal, provider);

    expect(relaunches).toEqual([]);
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "Claude did not go idle" },
    });
    expect(await typesIn(context)).toContain("orchestrate.resume");
  });

  test("a dialog footer quoted in the transcript above a real input box does not hide the box: the compact relaunches with no Escape", async () => {
    const context = await setUp("type: context, action: compact");
    const quoted = `● The picker shows "Enter to select · Esc to cancel" under its list.\n${IDLE}`;
    const fake = losingTerminal(
      context,
      () => true,
      () => quoted,
    );

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("a permission prompt with an unknown footer under a box left in scrollback gets no line and no Escape: Enter there would approve it", async () => {
    const context = await setUp("type: context, action: compact");
    const stale = `${IDLE}\n Bash command\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Tab to amend`;
    const fake = fakeTerminal(() => stale);

    await compactHelper(context, fake.terminal);

    expect(fake.typed).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "Claude did not go idle" },
    });
  });

  test("a tmux that fails before any line is typed ends the compaction unapplied with the failure and sends one notice: nobody drives the run", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = fakeTerminal(() => IDLE);
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async () => ({ ok: false, error: "tmux hung" }),
    };

    await compactHelper(context, terminal);

    expect(fake.typed).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "tmux hung" },
    });
    const unreachable = (await eventsOf(context)).filter(
      (event) => event.type === "agent.input.unreachable",
    );
    expect(unreachable.map((event) => event.payload)).toEqual([
      { agent: "claude", sessionId: "A", step: "step", line: RESUME },
    ]);
  });

  test("a tmux that fails once the resume line is typed sends no notice: Claude may still take the line", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, (line) => line !== RESUME);
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async () =>
        fake.typed.includes(RESUME) ? { ok: false, error: "tmux hung" } : fake.terminal.capture(),
    };

    await compactHelper(context, terminal);

    expect(typesOf(fake.typed).filter((entry) => entry === RESUME)).toEqual([RESUME]);
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  });

  test("a popup that hides the input box after the relaunch, gone after the resume line's fourth Escape, sends no notice and leaves the node applied", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      // hidden through the first try's 3 Escapes, gone after the second try's first
      afterRelaunch(relaunches, (typed) => (escapesIn(typed) <= 3 ? CONFIG_LIST_FOOTER : IDLE)),
    );

    await helper(context, fake.terminal, provider);

    expect(typesOf(fake.typed)).toEqual([...Array(4).fill("Escape"), ...typedLine(RESUME)]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true },
    });
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  });

  test("SC44: a relaunch that returns an error completes the node unapplied, and the resume line goes to session A without /compact ever typed", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, () => true);
    const { provider } = compactingProvider(context, [], false);

    await helper(context, fake.terminal, provider);

    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "no pane" },
    });
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await typesIn(context)).toContain("orchestrate.resume");
  });

  test("SC45: a three-line draft in the box is logged by its size only, never its text, and the compact relaunches anyway with no clearing keys sent", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      (_, typed) => (relaunches.length === 0 && typed.length === 0 ? DRAFT : IDLE),
    );
    const warnings: LoggedWarning[] = [];

    await helper(context, fake.terminal, provider, warningsLogger(warnings));

    const drafts = warnings.filter((warning) => "chars" in warning.fields);
    expect(drafts.map((warning) => warning.fields)).toEqual([{ chars: 28, lines: 3 }]);
    expect(JSON.stringify(warnings)).not.toContain("line one");
    expect(relaunches.map((relaunch) => relaunch.options.prompt)).toEqual(["/compact"]);
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("SC46: a pane whose box cannot be read is logged as unread, and the compact relaunches anyway", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      (_, typed) => (relaunches.length === 0 && typed.length === 0 ? CONFIG_LIST_FOOTER : IDLE),
    );
    const warnings: LoggedWarning[] = [];

    await helper(context, fake.terminal, provider, warningsLogger(warnings));

    const unread = warnings.filter((warning) => warning.fields.kind === "popup");
    expect(unread).toHaveLength(1);
    expect(unread[0]?.message).toContain("not read");
    expect(relaunches).toHaveLength(1);
  });

  test("a run env that fails to load leaves the compact unapplied with no relaunch, and only the resume line is typed", async () => {
    const context = await setUp("type: context, action: compact", "envFile: gone.env\n");
    const fake = resumingTerminal(context);
    const { provider, relaunches } = compactingProvider(context);

    await helper(context, fake.terminal, provider);

    expect(relaunches).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false },
    });
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("a pane that cannot be captured for the draft check is logged, and the compact relaunches anyway", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = resumingTerminal(context);
    let captures = 0;
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async () =>
        captures++ === 1 ? { ok: false, error: "pane gone" } : fake.terminal.capture(),
    };
    const warnings: LoggedWarning[] = [];

    await helper(context, terminal, provider, warningsLogger(warnings));

    expect(warnings.map((warning) => warning.message)).toContain(
      "Claude's input box not read before the relaunch",
    );
    expect(relaunches.map((relaunch) => relaunch.options.prompt)).toEqual(["/compact"]);
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });

  test("SC2: a resume line lost after a compaction that worked is typed again, and the node stays applied with one completion", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, (line, attempt) => line !== RESUME || attempt === 2);

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual([...typedLine(RESUME), ...typedLine(RESUME)]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true, sessionId: "A" },
    });
    expect(await completions(context)).toBe(1);
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  });

  test("SC48: a compact whose SessionStart never comes completes unapplied after 180 seconds, records no lost line, and the resume line is still typed and taken", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, (line) => line === RESUME);
    const startedAt = Date.now();

    await compactHelper(context, fake.terminal, ["resume"]);

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(180_000);
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: {
        action: "compact",
        applied: false,
        reason:
          "no SessionStart for the compact within 180 seconds, and Claude no longer looks busy",
      },
    });
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
    expect((await stateOf(context))?.status).toBe("running");
    // Its 720 polls each read the event log, which outlasts 5s under a parallel run.
  }, 20_000);

  test("a compact Claude still shows as busy past 180 seconds completes applied once its SessionStart comes, and the resume line follows", async () => {
    const context = await setUp("type: context, action: compact");
    const startedAt = Date.now();
    const { provider, relaunches } = compactingProvider(context, []);
    const fake = losingTerminal(
      context,
      (line) => line === RESUME,
      afterRelaunch(relaunches, () => (Date.now() - startedAt < 300_000 ? COMPACTING : IDLE)),
    );
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async (lines) => {
        if (Date.now() - startedAt >= 300_000) {
          await completeContextOnSessionStart(context.storage, context.run, "A", "compact");
        }
        return fake.terminal.capture(lines);
      },
    };

    await helper(context, terminal, provider);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true, sessionId: "A" },
    });
  }, 30_000);

  test("a compact whose spinner goes away with no SessionStart fails 30 seconds after Claude last looked busy, and the resume line is typed", async () => {
    const context = await setUp("type: context, action: compact");
    const startedAt = Date.now();
    const { provider, relaunches } = compactingProvider(context, []);
    const fake = losingTerminal(
      context,
      (line) => line === RESUME,
      afterRelaunch(relaunches, () => (Date.now() - startedAt < 300_000 ? COMPACTING : IDLE)),
    );

    await helper(context, fake.terminal, provider);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: {
        action: "compact",
        applied: false,
        reason:
          "no SessionStart for the compact within 330 seconds, and Claude no longer looks busy",
      },
    });
  }, 30_000);

  test("a compact Claude shows as busy for good fails at the 10-minute cap, and the resume line is typed into the box under the busy sign", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context, []);
    const fake = losingTerminal(
      context,
      (line) => line === RESUME,
      afterRelaunch(relaunches, () => COMPACTING),
    );

    await helper(context, fake.terminal, provider);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: {
        action: "compact",
        applied: false,
        reason: "no SessionStart for the compact within 600 seconds",
      },
    });
  }, 60_000);

  test("a three-line draft that shows after the relaunch is cleared line by line before the resume line is typed", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      afterRelaunch(relaunches, (typed) =>
        typed.some((entry) => entry.includes("BSpace")) ? IDLE : DRAFT,
      ),
    );

    await helper(context, fake.terminal, provider);

    expect(fake.typed.slice(0, 3)).toEqual([
      ["C-u", "BSpace", "C-u", "BSpace", "C-u"],
      RESUME,
      ["Enter"],
    ]);
  });

  test("a draft the clearing keys do not empty gets no resume line typed", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context);
    const fake = losingTerminal(
      context,
      () => true,
      afterRelaunch(relaunches, () => DRAFT),
    );

    await helper(context, fake.terminal, provider);

    expect(fake.typed.filter((entry) => typeof entry === "string")).toEqual([]);
  });

  test("SC43: Claude refusing the relaunched compact ends the step at once with that reason, not after the 180-second wait, and the resume line is typed", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context, ["resume"]);
    const fake = losingTerminal(
      context,
      (line) => line === RESUME,
      afterRelaunch(relaunches, () => REFUSED),
    );
    const startedAt = Date.now();

    await helper(context, fake.terminal, provider);

    expect(Date.now() - startedAt).toBeLessThan(10_000);
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "Not enough messages to compact." },
    });
  });

  test("an orchestrate resume recorded before the helper started does not confirm the resume line, so it is typed again", async () => {
    const context = await setUp("type: context, action: compact");
    await resumed(context);
    const fake = losingTerminal(context, (line) => line !== RESUME);

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual([...typedLine(RESUME), ...typedLine(RESUME)]);
  });

  test("a resume line typed while Claude finishes a turn is not typed again while Claude shows busy, though that takes longer than the 30-second window", async () => {
    const context = await setUp("type: context, action: compact");
    let typedAt: number | undefined;
    const busyFor = 100_000;
    const { provider, relaunches } = compactingProvider(context);
    const fake = fakeTerminal(
      () =>
        relaunches.length === 0 || (typedAt !== undefined && Date.now() >= typedAt + busyFor)
          ? IDLE
          : BUSY,
      async (text) => {
        if (text === RESUME) typedAt = Date.now();
      },
    );
    let took = false;
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async (lines) => {
        if (!took && typedAt !== undefined && Date.now() >= typedAt + busyFor) {
          took = true;
          await resumed(context);
        }
        return fake.terminal.capture(lines);
      },
    };

    await helper(context, terminal, provider);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  }, 20_000);

  test("a resume line whose orchestrate resume waits 100 seconds on a permission prompt, which draws no spinner, is not typed again", async () => {
    const context = await setUp("type: context, action: compact");
    let typedAt: number | undefined;
    const heldFor = 100_000;
    const fake = fakeTerminal(
      () => (typedAt === undefined || Date.now() >= typedAt + heldFor ? IDLE : PERMISSION_PROMPT),
      async (text) => {
        if (text === RESUME) typedAt = Date.now();
      },
    );
    let took = false;
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async (lines) => {
        if (!took && typedAt !== undefined && Date.now() >= typedAt + heldFor) {
          took = true;
          await resumed(context);
        }
        return fake.terminal.capture(lines);
      },
    };

    await compactHelper(context, terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  }, 20_000);

  test("a resume line typed while Claude finishes a turn that outlasts the 180-second cap is typed once and records no event", async () => {
    const context = await setUp("type: context, action: compact");
    let typedAt: number | undefined;
    const busyFor = 200_000;
    const fake = fakeTerminal(
      () => (typedAt === undefined || Date.now() >= typedAt + busyFor ? IDLE : BUSY),
      async (text) => {
        if (text === RESUME) typedAt = Date.now();
      },
    );

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  }, 20_000);

  test("a resume line Claude shows idle for one screen after it is typed, then works on for 40 seconds before its orchestrate resume, is typed once: the 30-second window counts only continuous idle", async () => {
    const context = await setUp("type: context, action: compact");
    let typedAt: number | undefined;
    let capturesSinceTyped = 0;
    const busyFor = 40_000;
    const fake = fakeTerminal(
      () => {
        if (typedAt === undefined) return IDLE;
        capturesSinceTyped += 1;
        return capturesSinceTyped === 1 || Date.now() >= typedAt + busyFor ? IDLE : BUSY;
      },
      async (text) => {
        if (text === RESUME) typedAt = Date.now();
      },
    );
    let took = false;
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: async (lines) => {
        if (!took && typedAt !== undefined && Date.now() >= typedAt + busyFor) {
          took = true;
          await resumed(context);
        }
        return fake.terminal.capture(lines);
      },
    };

    await compactHelper(context, terminal);

    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  }, 20_000);

  test("SC13: a resume line typed on both tries and never taken records no event, leaves the run running with no blocker, and leaves the node applied", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(context, (line) => line !== RESUME);

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual([...typedLine(RESUME), ...typedLine(RESUME)]);
    const agentEvents = (await typesIn(context)).filter((type) => type.startsWith("agent."));
    expect(agentEvents).toEqual([]);
    expect((await stateOf(context))?.status).toBe("running");
    expect((await stateOf(context))?.blockers).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true, sessionId: "A" },
    });
  });

  test("a resume line typed and not taken on the first try, whose input box never shows on the second, records no event: a line was typed", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = losingTerminal(
      context,
      (line) => line !== RESUME,
      (_, typed) => (typed.includes(RESUME) ? CONFIG_LIST_FOOTER : IDLE),
    );

    await compactHelper(context, fake.terminal);

    expect(typesOf(fake.typed)).toEqual([...typedLine(RESUME), ...Array(3).fill("Escape")]);
    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
  });

  test("SC14: a compact Claude refuses with nothing to compact, then a resume line it takes, records no notice and leaves the run running", async () => {
    const context = await setUp("type: context, action: compact");
    const { provider, relaunches } = compactingProvider(context, ["resume"]);
    const fake = losingTerminal(
      context,
      (line) => line === RESUME,
      afterRelaunch(relaunches, () => REFUSED),
    );

    await helper(context, fake.terminal, provider);

    expect(await typesIn(context)).not.toContain("agent.input.unreachable");
    expect((await stateOf(context))?.status).toBe("running");
  });
});

describe("completeContextOnSessionStart", () => {
  const started = (context: Context, action: "new" | "compact", sessionId: string) =>
    appendRunEvent(context.storage, context.run, {
      type: "workflow.context.started",
      source: "orchestrate",
      payload: { nodeRunId: "nr-1", action, sessionId },
    });

  test("only a session start that matches the started action completes the node", async () => {
    const context = await setUp("type: context, action: new");
    await completeContextOnSessionStart(context.storage, context.run, "s-new", "startup");
    expect(await stepOutput(context)).toBeUndefined();

    await started(context, "new", "s-new");
    await completeContextOnSessionStart(context.storage, context.run, "s-other", "startup");
    await completeContextOnSessionStart(context.storage, context.run, "s-new", "compact");
    expect(await stepOutput(context)).toBeUndefined();

    await completeContextOnSessionStart(context.storage, context.run, "s-new", "startup");
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: true, sessionId: "s-new" },
    });
  });

  test("SC42: a SessionStart with source resume leaves a compact node open, and the one with source compact completes it", async () => {
    const context = await setUp("type: context, action: compact");
    await started(context, "compact", "A");

    await completeContextOnSessionStart(context.storage, context.run, "A", "resume");
    expect(await stepOutput(context)).toBeUndefined();

    await completeContextOnSessionStart(context.storage, context.run, "A", "compact");
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true, sessionId: "A" },
    });
  });
});

describe("runContextStep: guards", () => {
  test("of two helpers started at once for the same node, only one goes ahead", async () => {
    const context = await setUp("type: context, action: new");
    const first = startingProvider(context);
    const second = startingProvider(context);

    // Each helper pauses on its first screen check, so both are past their node lookup before
    // either completes the node: without the lock, both would go ahead.
    const slowTerminal = () => {
      const { terminal } = fakeTerminal(() => IDLE);
      // a real 50ms pause: Bun.sleep is faked in these tests
      const capture = async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return terminal.capture();
      };
      return { ...terminal, capture };
    };
    await Promise.all([
      helper(context, slowTerminal(), first.provider),
      helper(context, slowTerminal(), second.provider),
    ]);

    expect(first.relaunches.length + second.relaunches.length).toBe(1);
    expect(existsSync(join(context.runDir, "locks", "context-nr-1.lock"))).toBe(true);
    expect(await typesIn(context)).toEqual([
      "workflow.session.replaced",
      "workflow.context.started",
      "workflow.node.completed",
    ]);
  });

  test("outside tmux the node completes unapplied and nothing is relaunched", async () => {
    const context = await setUp("type: context, action: new");
    const { provider, relaunches } = fakeProvider();

    await helper(context, undefined, provider);

    expect(relaunches).toEqual([]);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "new", applied: false, reason: "not inside tmux" },
    });
  });

  test("a tmux call that throws completes the node unapplied and still resumes the run", async () => {
    const context = await setUp("type: context, action: compact");
    const fake = resumingTerminal(context);
    let captures = 0;
    const terminal: ITerminal = {
      ...fake.terminal,
      capture: (lines) => {
        captures += 1;
        if (captures === 1) return Promise.reject(new Error("tmux timed out after 10s"));
        return fake.terminal.capture(lines);
      },
    };

    await helper(context, terminal);

    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: false, reason: "tmux timed out after 10s" },
    });
    expect(typesOf(fake.typed)).toEqual(typedLine(RESUME));
  });
});

// A run with an open model switch to opus-x (and EFFORT); gives back the request's seq.
const setUpSwitch = async (effort?: "high", options: SetUpOptions = {}) => {
  const context = await setUp("type: context, action: new", "", options);
  const requested = await appendRunEvent(context.storage, context.run, {
    type: "workflow.model.requested",
    source: "workflow",
    payload: { node: "think", model: "opus-x", ...(effort === undefined ? {} : { effort }) },
  });
  if (!requested.ok) throw new Error(requested.error);
  return { ...context, seq: requested.value.event.seq };
};

const modelHelper = (
  context: Context & Readonly<{ seq: number }>,
  terminal: ITerminal | undefined,
  provider: IAgentProvider = fakeProvider().provider,
  seq = context.seq,
) =>
  runModelStep({
    run: context.run,
    seq,
    sessionId: "s-1",
    terminal,
    provider,
    launch: LAUNCH,
    storage: context.storage,
    home: HOME,
    log: noopLogger,
  });

const sessionStarted = ({ run, storage }: Stored, sessionId: string, source: string) =>
  appendRunEvent(storage, run, {
    type: "hooks.session-start.called",
    source: "hooks",
    payload: { agent: "claude", sessionId, source },
  });

// A provider whose relaunch plays the resumed Claude: its SessionStart hook fires with source resume.
const resumingProvider = (context: Context) => {
  const fake = fakeProvider();
  const provider: IAgentProvider = {
    ...fake.provider,
    relaunch: async (terminal, sessionId, options) => {
      const relaunched = await fake.provider.relaunch(terminal, sessionId, options);
      await sessionStarted(context, sessionId, "resume");
      return relaunched;
    },
  };
  return { provider, relaunches: fake.relaunches };
};

const appliedEvents = async (context: Stored) =>
  (await eventsOf(context))
    .filter((event) => event.type === "workflow.model.applied")
    .map((event) => event.payload);

describe("runModelStep", () => {
  test("SC127 (SC33): the model-switch relaunch of a run owned by a connected user carries their GitHub token and noreply author", async () => {
    const home = mkdtempSync(join(tmpdir(), "yok-owned-home-"));
    const storage = memoryStorage();
    const signIn = { id: 42, login: "ritesh-gh", name: "R", email: "", token: "gho_u1" };
    const [userId] = await storage.users.saveGitHubUser(signIn);
    const context = await setUpSwitch(undefined, {
      storage,
      run: { source: "slack", user: userId },
    });
    const { provider, relaunches } = resumingProvider(context);

    await runModelStep({
      run: context.run,
      seq: context.seq,
      sessionId: "s-1",
      terminal: fakeTerminal(() => IDLE).terminal,
      provider,
      launch: LAUNCH,
      storage,
      home,
      log: noopLogger,
    });

    expect(relaunches[0]?.options.env).toMatchObject({
      GH_TOKEN: "gho_u1",
      GIT_AUTHOR_EMAIL: "42+ritesh-gh@users.noreply.github.com",
    });
  });

  test("SC25: resumes session s-1 on opus-x at high effort with the resume prompt, records the switch, and types nothing", async () => {
    const context = await setUpSwitch("high");
    const pane = fakeTerminal(() => IDLE);
    const { provider, relaunches } = resumingProvider(context);

    await modelHelper(context, pane.terminal, provider);

    expect(relaunches).toHaveLength(1);
    expect(relaunches[0]?.sessionId).toBe("s-1");
    expect(relaunches[0]?.options).toMatchObject({
      resume: true,
      model: "opus-x",
      effort: "high",
      prompt: RESUME,
      name: context.run.name,
    });
    expect(await appliedEvents(context)).toEqual([
      { requestSeq: context.seq, node: "think", model: "opus-x", effort: "high", applied: true },
    ]);
    expect(pane.typed).toEqual([]);
  });

  test("SC26: a request for opus-x with no effort relaunches with no effort key", async () => {
    const context = await setUpSwitch();
    const { provider, relaunches } = resumingProvider(context);

    await modelHelper(context, fakeTerminal(() => IDLE).terminal, provider);

    expect(relaunches[0]?.options.model).toBe("opus-x");
    expect(relaunches[0]?.options).not.toHaveProperty("effort");
  });

  test("SC9, SC27: a relaunch that fails with respawn failed is recorded as failed, and the resume prompt is typed once at the input box and taken", async () => {
    const context = await setUpSwitch("high");
    const pane = resumingTerminal(context);
    const provider: IAgentProvider = {
      ...fakeProvider().provider,
      relaunch: async () => ({ ok: false, error: "respawn failed" }),
    };

    await modelHelper(context, pane.terminal, provider);

    expect(await appliedEvents(context)).toEqual([
      {
        requestSeq: context.seq,
        node: "think",
        model: "opus-x",
        effort: "high",
        applied: false,
        reason: "respawn failed",
      },
    ]);
    expect(typesOf(pane.typed)).toEqual(typedLine(RESUME));
  });

  test("after a failed switch, a resume line whose input box never shows is recorded unreachable for the switch's node and the session it was to resume", async () => {
    const context = await setUpSwitch();
    const pane = fakeTerminal(() => CONFIG_LIST_FOOTER);

    await modelHelper(context, pane.terminal, fakeProvider(false).provider);

    expect(typesOf(pane.typed)).toEqual(Array(6).fill("Escape"));
    const unreachable = (await eventsOf(context)).filter(
      (event) => event.type === "agent.input.unreachable",
    );
    expect(unreachable.map((event) => event.payload)).toEqual([
      { agent: "claude", sessionId: "s-1", step: "think", line: RESUME },
    ]);
  });

  test("a resumed session with no SessionStart within 60 seconds, counting none from before the relaunch, is recorded as failed and the run resumed", async () => {
    const context = await setUpSwitch();
    await sessionStarted(context, "s-1", "resume");
    const pane = resumingTerminal(context);

    await modelHelper(context, pane.terminal);

    expect(await appliedEvents(context)).toEqual([
      {
        requestSeq: context.seq,
        node: "think",
        model: "opus-x",
        applied: false,
        reason: "no SessionStart within 60 seconds after resuming on opus-x",
      },
    ]);
    expect(typesOf(pane.typed)).toEqual(typedLine(RESUME));
  });

  test("SC15: of two helpers started for the same switch, only one relaunches and stores the result", async () => {
    const context = await setUpSwitch();
    // a real 50ms pause on each screen check: Bun.sleep is faked in these tests
    const slowPane = () => {
      const pane = fakeTerminal(() => IDLE);
      const capture = async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return pane.terminal.capture();
      };
      return { ...pane.terminal, capture };
    };
    const { provider, relaunches } = resumingProvider(context);

    await Promise.all([
      modelHelper(context, slowPane(), provider),
      modelHelper(context, slowPane(), provider),
    ]);

    expect(relaunches).toHaveLength(1);
    expect(await appliedEvents(context)).toHaveLength(1);
  });

  test("a helper whose pid write into model-N.lock fails with ENOSPC still runs the switch it claimed", async () => {
    const context = await setUpSwitch();
    const { provider, relaunches } = fakeProvider();
    const probe = await open(join(context.runDir, "probe"), "w");
    // every FileHandle shares this prototype, so the helper's own handle fails its write
    const handle: FileHandle = Object.getPrototypeOf(probe);
    await probe.close();
    const write = spyOn(handle, "writeFile").mockRejectedValueOnce(new Error("ENOSPC"));

    await modelHelper(context, fakeTerminal(() => IDLE).terminal, provider);

    expect(write).toHaveBeenCalledTimes(1);
    expect(relaunches).toHaveLength(1);
    expect(await appliedEvents(context)).toHaveLength(1);
  });

  test("a helper for a seq that is not the pending request, or for one already answered, relaunches nothing and stores nothing", async () => {
    const context = await setUpSwitch();
    const pane = fakeTerminal(() => IDLE);
    const { provider, relaunches } = fakeProvider();

    await modelHelper(context, pane.terminal, provider, context.seq + 1);
    const answer = { requestSeq: context.seq, node: "think", model: "opus-x", applied: true };
    await appendRunEvent(context.storage, context.run, {
      type: "workflow.model.applied",
      source: "t",
      payload: answer,
    });
    await modelHelper(context, pane.terminal, provider);

    expect(relaunches).toEqual([]);
    expect(pane.typed).toEqual([]);
    expect(await appliedEvents(context)).toEqual([answer]);
  });

  test("a result that cannot be stored releases the switch's lock, so the next stop's helper relaunches again", async () => {
    const module = join(mkdtempSync(join(tmpdir(), "refuse-")), "refuse.ts");
    writeFileSync(module, 'export const refuse = () => { throw new Error("disk full"); };\n');
    const eventHandlers = { "workflow.model.applied": [{ module, handler: "refuse" }] };
    const context = await setUpSwitch(undefined, { state: { eventHandlers } });
    const { provider, relaunches } = fakeProvider();

    await modelHelper(context, fakeTerminal(() => IDLE).terminal, provider);
    await modelHelper(context, fakeTerminal(() => IDLE).terminal, provider);

    expect(relaunches).toHaveLength(2);
    expect(await appliedEvents(context)).toEqual([]);
  });

  test("outside tmux the switch is recorded as failed: not inside tmux", async () => {
    const context = await setUpSwitch();

    await modelHelper(context, undefined);

    expect(await appliedEvents(context)).toEqual([
      {
        requestSeq: context.seq,
        node: "think",
        model: "opus-x",
        applied: false,
        reason: "not inside tmux",
      },
    ]);
  });
});

describe("findOpenContextRun", () => {
  const nodeRun = (nodeType: string, status: string, nodes?: Record<string, unknown>) =>
    ({
      nodeRunId: `${nodeType}-${status}`,
      nodeType,
      status,
      startedAt: null,
      completedAt: null,
      artifacts: [],
      ...(nodes === undefined ? {} : { nodes }),
    }) as unknown as NodeRun;

  test("SC15: a running context step is found at the top level and inside a loop, a completed one is not", () => {
    const inLoop = { loop: nodeRun("loop", "running", { c: nodeRun("context", "running") }) };
    const done = { c: nodeRun("context", "completed"), a: nodeRun("agent", "running") };
    expect(findOpenContextRun(inLoop)?.nodeRunId).toBe("context-running");
    expect(findOpenContextRun({ c: nodeRun("context", "running") })).toBeDefined();
    expect(findOpenContextRun(done)).toBeUndefined();
  });
});

describe("clearDeadSwitchLocks", () => {
  const deadPid = async (): Promise<number> => {
    const child = Bun.spawn(["true"]);
    await child.exited;
    return child.pid;
  };

  test("SC630: model-3.lock and context-nr-2.lock with a dead pid and an empty model-4.lock are removed; context-nr-1.lock held by this process and the state and subscriber lock folders stay", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "switch-locks-"));
    const locks = join(runDir, "locks");
    mkdirSync(join(locks, "state.lock"), { recursive: true });
    mkdirSync(join(locks, "subscriber-notify.lock"));
    const dead = String(await deadPid());
    writeFileSync(join(locks, "model-3.lock"), dead);
    writeFileSync(join(locks, "context-nr-2.lock"), dead);
    writeFileSync(join(locks, "context-nr-1.lock"), String(process.pid));
    writeFileSync(join(locks, "model-4.lock"), "");

    const { removed, held } = await clearDeadSwitchLocks(runDir, seed(runDir), []);

    expect([...removed].sort()).toEqual(["context-nr-2.lock", "model-3.lock", "model-4.lock"]);
    expect(held).toEqual(["context-nr-1.lock"]);
    expect(readdirSync(locks).sort()).toEqual([
      "context-nr-1.lock",
      "state.lock",
      "subscriber-notify.lock",
    ]);
  });

  test("SC631: model-1.lock claimed by a helper holds this process's pid and survives the clear while switch 1 is still requested", async () => {
    const context = await setUp("type: context, action: new");

    await modelHelper({ ...context, seq: 1 }, fakeTerminal(() => IDLE).terminal);
    const requested = await appendRunEvent(context.storage, context.run, {
      type: "workflow.model.requested",
      source: "workflow",
      payload: { node: "think", model: "opus-x" },
    });

    const lock = join(context.runDir, "locks", "model-1.lock");
    expect(requested.ok && requested.value.event.seq).toBe(1);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    const events = await eventsOf(context);
    expect(await clearDeadSwitchLocks(context.runDir, seed(context.runDir), events)).toEqual({
      removed: [],
      held: ["model-1.lock"],
    });
    expect(existsSync(lock)).toBe(true);
  });

  test("a model lock whose switch was applied and a context lock whose node completed are removed though both hold this live process's pid, since a finished helper's pid can belong to another process", async () => {
    const context = await setUpSwitch();
    await appendRunEvent(context.storage, context.run, {
      type: "workflow.model.applied",
      source: "t",
      payload: { requestSeq: context.seq, node: "think", model: "opus-x", applied: true },
    });
    const locks = join(context.runDir, "locks");
    mkdirSync(locks, { recursive: true });
    writeFileSync(join(locks, `model-${context.seq}.lock`), String(process.pid));
    writeFileSync(join(locks, "context-nr-1.lock"), String(process.pid));
    const step: NodeRun = {
      nodeRunId: "nr-1",
      nodeType: "context",
      status: "completed",
      startedAt: "2026-09-26T10:00:00Z",
      completedAt: "2026-09-26T10:01:00Z",
      artifacts: [],
      input: null,
    };
    const state = { ...seed(context.runDir), nodeRuns: { step } };
    const events = await eventsOf(context);

    const { removed, held } = await clearDeadSwitchLocks(context.runDir, state, events);

    expect([...removed].sort()).toEqual(["context-nr-1.lock", `model-${context.seq}.lock`]);
    expect(held).toEqual([]);
    expect(readdirSync(locks)).toEqual([]);
  });

  test("a model-5.lock holding a live pid but written before the last boot is removed, since a reboot can hand its pid to another process", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "switch-locks-"));
    const lock = join(runDir, "locks", "model-5.lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, String(process.pid));
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60_000);
    utimesSync(lock, beforeBoot, beforeBoot);

    expect(await clearDeadSwitchLocks(runDir, seed(runDir), [])).toEqual({
      removed: ["model-5.lock"],
      held: [],
    });
    expect(existsSync(lock)).toBe(false);
  });

  test("SC632: a run folder with no locks folder clears nothing and creates nothing", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "switch-locks-"));

    expect(await clearDeadSwitchLocks(runDir, seed(runDir), [])).toEqual({ removed: [], held: [] });
    expect(readdirSync(runDir)).toEqual([]);
  });
});

const piScreen = (name: string): string =>
  readFileSync(join(import.meta.dir, "agents", "fixtures", `pi-screen-${name}.txt`), "utf8");

describe("runContextStep: pi", () => {
  const PI_IDLE = piScreen("idle");
  const PI_BUSY = piScreen("busy.synthetic");
  const PI_DRAFT = piScreen("draft");
  const PI_RESUME = "/skill:orchestrate --resume feat-x";
  const PI_RUN = { run: { sessions: [{ agent: "pi" as const, sessionId: "A" }] } };

  const asPi = (provider: IAgentProvider): IAgentProvider => ({
    ...provider,
    type: "pi",
    skillPrefix: "/skill:",
  });

  // A pi pane whose Enter on /compact compacts in place, as pi's session_compact hook reports, and
  // whose Enter on the resume line runs the --resume skill.
  const compactingPiTerminal = (context: Context, screen: (captures: number) => string) => {
    const compactsAt: number[] = [];
    const fake = fakeTerminal(screen, async (text) => {
      if (text === "/compact") {
        compactsAt.push(fake.captureCount());
        await completeContextOnSessionStart(context.storage, context.run, "A", "compact");
      }
      if (text === PI_RESUME) await resumed(context);
    });
    return { ...fake, compactsAt };
  };

  test("SC11: a pi compact types /compact only once pi's working status is gone, then the resume line", async () => {
    const context = await setUp("type: context, action: compact", "", PI_RUN);
    const fake = compactingPiTerminal(context, (captures) => (captures < 2 ? PI_BUSY : PI_IDLE));

    await helper(context, fake.terminal, asPi(fakeProvider().provider));

    expect(fake.compactsAt).toHaveLength(1);
    expect(fake.compactsAt[0]).toBeGreaterThanOrEqual(3);
    expect(fake.typed.filter((entry) => entry === PI_RESUME)).toHaveLength(1);
    expect(await stepOutput(context)).toMatchObject({
      output: { action: "compact", applied: true },
    });
  });

  test("SC11: a pi new-session step relaunches pi only once its working line is gone", async () => {
    const context = await setUp("type: context, action: new", "", PI_RUN);
    const fake = fakeTerminal((captures) => (captures < 2 ? PI_BUSY : PI_IDLE));
    const starting = startingProvider(context);
    let capturesAtRelaunch = -1;
    const watched = asPi({
      ...starting.provider,
      relaunch: async (terminal, sessionId, options) => {
        capturesAtRelaunch = fake.captureCount();
        return starting.provider.relaunch(terminal, sessionId, options);
      },
    });

    await helper(context, fake.terminal, watched);

    expect(capturesAtRelaunch).toBe(3);
    expect(await stepOutput(context)).toMatchObject({ output: { action: "new", applied: true } });
  });

  test("SC12: a pi compact is never typed while pi stays busy or over a draft, and ends unapplied", async () => {
    for (const [screen, reason] of [
      [PI_BUSY, "pi did not go idle"],
      [PI_DRAFT, "Could not reach pi's input"],
    ] as const) {
      const context = await setUp("type: context, action: compact", "", PI_RUN);
      const fake = compactingPiTerminal(context, () => screen);

      await helper(context, fake.terminal, asPi(fakeProvider().provider));

      expect(fake.typed).not.toContain("/compact");
      expect(await stepOutput(context)).toMatchObject({
        output: { action: "compact", applied: false, reason },
      });
    }
  });
});
