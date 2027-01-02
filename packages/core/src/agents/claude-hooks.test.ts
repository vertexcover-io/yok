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
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type IStorage,
  noopLogger,
  type PostToolUseHandler,
  type PostToolUseInput,
  type PreToolUseHandler,
  runDirOf,
  type SavedPolicies,
  type State,
  type StopFailureInput,
  type StopHandler,
  type StopInput,
  type ToolCall,
  type ToolUse,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { memoryStorage } from "@yok/sdk/internal";
import { answerWait } from "../hooks/permission-request.ts";
import { answerNotice } from "../hooks/post-tool-use.ts";
import {
  preToolUseHandlers,
  questionNotice,
  recordGuard,
  recordResumed,
} from "../hooks/pre-tool-use.ts";
import { linkSession } from "../hooks/session-start.ts";
import { continueWorkflow, stopHandlers } from "../hooks/stop.ts";
import { recordAgentError } from "../hooks/stop-failure.ts";
import { waitFor } from "../test-orchestrate.ts";
import { claudeAdapter, claudeSettings, readClaudeTranscript } from "./claude-hooks.ts";
// Hand-written, not captured from a live session: whether Claude fills tool_input.answers or
// tool_response.answers is still unproven.
import CLAUDE_POST_TOOL_USE_ASK from "./fixtures/claude-post-tool-use-ask.synthetic.json";

const claudeStop = claudeAdapter.stop;
const claudePreToolUse = claudeAdapter.preToolUse;

const NO_RUNS: IStorage = memoryStorage();

beforeEach(() => {
  spyOn(sdkInternal, "processEnv").mockReturnValue({
    ...process.env,
    YOK_RUN_ID: "r-1",
    YOK_HOME: "/home/u/.yok",
  });
});
afterEach(() => mock.restore());

const line = (value: unknown): string => JSON.stringify(value);
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: "user", ...extra, message: { role: "user", content } });
const assistant = (content: unknown) =>
  line({ type: "assistant", message: { role: "assistant", content } });

describe("readClaudeTranscript", () => {
  test("SC15 — the Claude transcript reads as prompts, shell commands and other tool calls, in order", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "claude-transcript-")), "s1.jsonl");
    const lines = [
      user("go"),
      assistant([
        { type: "text", text: "Running next." },
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "yok orchestrate next --run feat-x" },
        },
      ]),
      user([{ type: "tool_result", tool_use_id: "t1", content: "{}" }]),
      user("Stop hook feedback: node plan is still open", { isMeta: true }),
      user([{ type: "text", text: "Stop hook feedback: run next" }]),
      assistant([{ type: "tool_use", id: "t2", name: "Read", input: { file_path: "/a" } }]),
      assistant([
        { type: "tool_use", id: "t3", name: "AskUserQuestion", input: { questions: [] } },
      ]),
      "{not json",
      user("<task-notification>task b1 completed</task-notification>", {
        origin: { kind: "task-notification" },
      }),
      user([{ type: "text", text: "why?" }]),
      user("Another Claude session sent a message:\ncarry on", {
        isMeta: true,
        origin: { kind: "peer", from: "unknown" },
      }),
      user("This session is being continued from a previous conversation.", {
        isCompactSummary: true,
      }),
    ];
    await writeFile(path, lines.join("\n"));

    expect(await readClaudeTranscript(path)).toEqual([
      { kind: "prompt", text: "go" },
      { kind: "command", command: "yok orchestrate next --run feat-x" },
      { kind: "tool", name: "Read" },
      { kind: "question" },
      { kind: "prompt", text: "why?" },
      { kind: "prompt", text: "Another Claude session sent a message:\ncarry on" },
    ]);
  });

  test("SC15 — no path, or a path that does not exist, is unknown", async () => {
    expect(await readClaudeTranscript(undefined)).toBeUndefined();
    expect(await readClaudeTranscript(join(tmpdir(), "no-such-transcript.jsonl"))).toBeUndefined();
  });
});

describe("claudeAdapter.stop", () => {
  test("SC16 — input Claude's hook cannot read lets the turn end without looking up a run", async () => {
    let lookups = 0;
    const store = memoryStorage();
    const storage: IStorage = {
      ...store,
      runs: {
        ...store.runs,
        findRun: async () => {
          lookups += 1;
          throw new Error("findRun must not be called");
        },
      },
    };
    const deps = { storage, log: noopLogger };

    expect(await claudeStop?.("not json", deps, continueWorkflow)).toBe("");
    expect(await claudeStop?.("{}", deps, continueWorkflow)).toBe("");
    expect(lookups).toBe(0);
  });
});

describe("claudeAdapter.stop background_tasks", () => {
  const deps = { storage: NO_RUNS, log: noopLogger };
  const waitingOnBackground = async (backgroundTasks: unknown): Promise<boolean | undefined> => {
    const seen: StopInput[] = [];
    const spy: StopHandler = {
      name: "spy",
      run: async (input) => {
        seen.push(input);
        return { kind: "allow" };
      },
    };
    await claudeStop?.(line({ session_id: "s1", background_tasks: backgroundTasks }), deps, spy);
    return seen[0]?.waitingOnBackground;
  };

  test.each([
    ["SC137: a running subagent", true, [{ type: "subagent", status: "running" }]],
    ["SC138: a running shell", true, [{ type: "shell", status: "running" }]],
    ["SC139: an empty list", false, []],
    [
      "SC140: only a completed shell and a failed subagent",
      false,
      [
        { type: "shell", status: "completed" },
        { type: "subagent", status: "failed" },
      ],
    ],
    ["a killed shell", false, [{ type: "shell", status: "killed" }]],
    ["a subagent in an unknown status, pending", true, [{ type: "subagent", status: "pending" }]],
    [
      "a completed shell beside a running subagent",
      true,
      [
        { type: "shell", status: "completed" },
        { type: "subagent", status: "running" },
      ],
    ],
    ["a missing field", false, undefined],
    ["a field that is not a list", false, { type: "shell", status: "running" }],
    [
      "a malformed entry beside a running shell",
      true,
      [{ type: "shell" }, { type: "shell", status: "running" }],
    ],
  ])("%s reads as waiting on background %p", async (_label, waiting, tasks) => {
    expect(await waitingOnBackground(tasks)).toBe(waiting);
  });
});

describe("claudeSettings", () => {
  test("SC8, SC13, SC18, SC303 — the status line and every hook run the orchestrate argv with each argument quoted", () => {
    const argv = "'/usr/bin/bun' '/opt/it'\\''s here/orchestrate.ts'";
    const entry = (event: string, handler: string, timeout = 30) => ({
      type: "command",
      command: `${argv} 'hook' '${event}' '--agent' 'claude' '--handler' '${handler}'`,
      timeout,
    });

    expect(claudeSettings(["/usr/bin/bun", "/opt/it's here/orchestrate.ts"])).toEqual({
      statusLine: { type: "command", command: `${argv} 'statusline'`, refreshInterval: 5 },
      hooks: {
        SessionStart: [
          {
            hooks: [
              entry("session-start", "link-session"),
              entry("session-start", "remind-progress"),
            ],
          },
        ],
        Stop: [{ hooks: [entry("stop", "continue-workflow"), entry("stop", "offer-learn")] }],
        StopFailure: [
          { matcher: "rate_limit", hooks: [entry("stop-failure", "resume-after-limit")] },
          { matcher: "*", hooks: [entry("stop-failure", "record-agent-error")] },
        ],
        PreToolUse: [
          {
            matcher: "Write|Edit|MultiEdit|NotebookEdit|Bash",
            hooks: [entry("pre-tool-use", "record-guard"), entry("pre-tool-use", "record-resumed")],
          },
          { matcher: "Bash", hooks: [entry("pre-tool-use", "bash-antipatterns")] },
          {
            matcher: "AskUserQuestion",
            hooks: [
              entry("pre-tool-use", "question-guard"),
              entry("pre-tool-use", "question-notice"),
            ],
          },
        ],
        PostToolUse: [
          { matcher: "AskUserQuestion", hooks: [entry("post-tool-use", "answer-notice")] },
        ],
        PermissionRequest: [
          {
            matcher: "AskUserQuestion",
            hooks: [entry("permission-request", "answer-wait", 604_800)],
          },
        ],
      },
    });
  });
});

describe("claudeAdapter.preToolUse", () => {
  const deps = { storage: NO_RUNS, log: noopLogger };
  const stdin = (tool_name: string, tool_input: Record<string, unknown>) =>
    JSON.stringify({ session_id: "s1", tool_name, tool_input, cwd: "/repo" });
  const TARGET = "$YOK_HOME/yok.db";

  test("SC14 — Claude's tool shapes map to the guard and deny in Claude's format", async () => {
    const inputs = [
      stdin("Write", { file_path: TARGET }),
      stdin("Edit", { file_path: TARGET }),
      stdin("MultiEdit", { file_path: TARGET }),
      stdin("NotebookEdit", { notebook_path: TARGET }),
      stdin("Bash", { command: `rm ${TARGET}` }),
    ];
    for (const input of inputs) {
      const out = (await claudePreToolUse?.(input, deps, recordGuard)) ?? "";
      expect(out.endsWith("\n")).toBe(true);
      expect(JSON.parse(out)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringContaining(
            "Change a run only through `yok orchestrate`",
          ),
        },
      });
    }
    const read = stdin("Read", { file_path: TARGET });
    expect(await claudePreToolUse?.(read, deps, recordGuard)).toBe("");
    expect(await claudePreToolUse?.("not json", deps, recordGuard)).toBe("");
    const missingTool = JSON.stringify({ session_id: "s1", tool_input: {} });
    expect(await claudePreToolUse?.(missingTool, deps, recordGuard)).toBe("");
  });

  test.each([
    ["with agent_id", true, { agent_id: "a1", agent_type: "Explore" }],
    ["without agent_id", false, {}],
  ] as const)("a Bash call %s parses as subagent %p", async (_label, subagent, extra) => {
    const seen: ToolUse[] = [];
    const spy: PreToolUseHandler = {
      name: "spy",
      run: async (use) => {
        seen.push(use);
        return { kind: "allow" };
      },
    };
    const input = JSON.stringify({ ...JSON.parse(stdin("Bash", { command: "ls" })), ...extra });

    expect(await claudePreToolUse?.(input, deps, spy)).toBe("");
    expect(seen).toEqual([expect.objectContaining({ toolName: "Bash", subagent })]);
  });

  test.each<[string, Record<string, unknown>, ToolCall]>([
    [
      "two questions with a header and options",
      {
        questions: [
          {
            question: "Ship it?",
            header: "Release",
            options: [
              { label: "Yes", description: "Open the PR" },
              { label: "No", description: "Keep working" },
            ],
            multiSelect: false,
          },
          { question: "Anything else?", options: [{ label: "No" }], multiSelect: false },
        ],
      },
      {
        kind: "question",
        questions: [
          {
            question: "Ship it?",
            header: "Release",
            options: ["Yes", "No"],
            descriptions: ["Open the PR", "Keep working"],
          },
          { question: "Anything else?", options: ["No"] },
        ],
      },
    ],
    ["no questions", { questions: [] }, { kind: "other" }],
  ])(
    "SC301: Claude's AskUserQuestion with %s parses into its call, with the tool_use_id",
    async (_label, toolInput, call) => {
      const seen: ToolUse[] = [];
      const spy: PreToolUseHandler = {
        name: "spy",
        run: async (use) => {
          seen.push(use);
          return { kind: "allow" };
        },
      };
      const input = JSON.stringify({
        session_id: "s1",
        tool_name: "AskUserQuestion",
        tool_input: toolInput,
        tool_use_id: "toolu_1",
        cwd: "/repo",
      });

      expect(await claudePreToolUse?.(input, deps, spy)).toBe("");
      expect(seen).toEqual([
        expect.objectContaining({ agent: "claude", sessionId: "s1", toolUseId: "toolu_1", call }),
      ]);
    },
  );
});

describe("answering a question on Overview: what Claude asks", () => {
  test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "descriptions on every option and multiSelect true keeps both",
      {
        options: [
          { label: "Postgres", description: "One server" },
          { label: "SQLite", description: "One file" },
        ],
        multiSelect: true,
      },
      {
        options: ["Postgres", "SQLite"],
        descriptions: ["One server", "One file"],
        multiSelect: true,
      },
    ],
    [
      "one option described has an empty text for the other",
      { options: [{ label: "Postgres" }, { label: "SQLite", description: "One file" }] },
      { options: ["Postgres", "SQLite"], descriptions: ["", "One file"] },
    ],
    [
      "no descriptions and multiSelect false has neither field",
      { options: [{ label: "Postgres" }, { label: "SQLite" }], multiSelect: false },
      { options: ["Postgres", "SQLite"] },
    ],
  ])("SC5: a question with %s", async (_label, given, kept) => {
    const seen: ToolUse[] = [];
    const spy: PreToolUseHandler = {
      name: "spy",
      run: async (use) => {
        seen.push(use);
        return { kind: "allow" };
      },
    };
    const input = line({
      session_id: "s1",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Which database?", ...given }] },
      tool_use_id: "toolu_1",
      cwd: "/repo",
    });
    await claudePreToolUse?.(input, { storage: NO_RUNS, log: noopLogger }, spy);
    expect(seen.map((use): unknown => use.call)).toEqual([
      { kind: "question", questions: [{ question: "Which database?", ...kept }] },
    ]);
  });
});

describe("claudeAdapter.postToolUse", () => {
  const deps = { storage: NO_RUNS, log: noopLogger };
  const ask = (toolInput: Record<string, unknown>, toolResponse: Record<string, unknown> = {}) => ({
    session_id: "s1",
    hook_event_name: "PostToolUse",
    tool_name: "AskUserQuestion",
    tool_use_id: "toolu_2",
    tool_input: toolInput,
    tool_response: toolResponse,
  });
  const twoQuestions = [
    { question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] },
    { question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] },
  ];

  test.each<[string, unknown, PostToolUseInput]>([
    [
      "the fixture",
      CLAUDE_POST_TOOL_USE_ASK,
      {
        agent: "claude",
        sessionId: "8f1c2b7e-3d4a-4c9b-9e21-5a6f7d8c9b10",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_01AbCdEfGhIjKlMnOpQrStUv",
        result: {
          kind: "answers",
          answers: [
            {
              question: "How should hooks run after a run event is saved?",
              answer: "Detached helper (Recommended)",
            },
            {
              question: "Which moments should the built-in Slack notifier post?",
              answer:
                "Can you compare to current v1 implementation. My sense is every node start/end, ask question, rate limit",
            },
          ],
        },
      },
    ],
    [
      "two questions and an answer only to the first",
      ask({ questions: twoQuestions, answers: { "Ship it?": "No" } }),
      {
        agent: "claude",
        sessionId: "s1",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_2",
        result: { kind: "answers", answers: [{ question: "Ship it?", answer: "No" }] },
      },
    ],
    [
      "answers only in tool_response",
      ask({ questions: twoQuestions }, { questions: twoQuestions, answers: { "Ship it?": "Yes" } }),
      {
        agent: "claude",
        sessionId: "s1",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_2",
        result: { kind: "answers", answers: [{ question: "Ship it?", answer: "Yes" }] },
      },
    ],
    [
      "a rejected question, whose tool_response is the string Claude writes",
      { ...ask({ questions: twoQuestions }), tool_response: "User rejected tool use" },
      {
        agent: "claude",
        sessionId: "s1",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_2",
        result: { kind: "other" },
      },
    ],
    [
      'a multi-select answer ["A", "B"], joined as "A, B"',
      ask({ questions: twoQuestions }, { answers: { "Ship it?": ["A", "B"] } }),
      {
        agent: "claude",
        sessionId: "s1",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_2",
        result: { kind: "answers", answers: [{ question: "Ship it?", answer: "A, B" }] },
      },
    ],
    [
      "annotations carrying notes on one answer and a preview on another",
      ask(
        { questions: twoQuestions },
        {
          answers: { "Ship it?": "Yes", "Which database?": "SQLite" },
          annotations: {
            "Ship it?": { notes: "after the demo" },
            "Which database?": { preview: "one file", notes: "" },
          },
        },
      ),
      {
        agent: "claude",
        sessionId: "s1",
        toolName: "AskUserQuestion",
        toolUseId: "toolu_2",
        result: {
          kind: "answers",
          answers: [
            { question: "Ship it?", answer: "Yes", notes: "after the demo" },
            { question: "Which database?", answer: "SQLite" },
          ],
        },
      },
    ],
    [
      "a Bash call",
      { session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } },
      { agent: "claude", sessionId: "s1", toolName: "Bash", result: { kind: "other" } },
    ],
  ])(
    "SC307: Claude's PostToolUse for %s parses into what the handler sees, and prints nothing",
    async (_label, payload, expected) => {
      const seen: PostToolUseInput[] = [];
      const spy: PostToolUseHandler = { name: "spy", run: async (input) => void seen.push(input) };

      expect(await claudeAdapter.postToolUse?.(JSON.stringify(payload), deps, spy)).toBe("");
      expect(seen).toEqual([expected]);
    },
  );
});

describe("claudeAdapter.stopFailure", () => {
  const deps = { storage: NO_RUNS, log: noopLogger };
  test.each([
    ["server_error", false, true],
    ["unknown", false, true],
    [undefined, false, true],
    ["rate_limit", true, false],
    ["authentication_failed", false, false],
    ["billing_error", false, false],
    ["invalid_request", false, false],
    ["max_output_tokens", false, false],
  ])(
    "SC1: Claude's error %p reaches the handler with usageLimit %p and retryable %p, and the hook prints nothing",
    async (error, usageLimit, retryable) => {
      const seen: StopFailureInput[] = [];
      const handler = {
        name: "spy",
        run: async (input: StopFailureInput) => void seen.push(input),
      };
      const stdin = line({
        session_id: "s1",
        hook_event_name: "StopFailure",
        ...(error === undefined ? {} : { error }),
        error_details: "429",
        last_assistant_message: "You've hit your limit · resets 3pm (UTC)",
      });
      const printed = await claudeAdapter.stopFailure?.(stdin, deps, handler);
      expect(printed).toBe("");
      expect(seen).toEqual([
        {
          agent: "claude",
          sessionId: "s1",
          error: error ?? "unknown",
          usageLimit,
          retryable,
          message: "You've hit your limit · resets 3pm (UTC)",
          readTranscript: expect.any(Function),
        },
      ]);
    },
  );

  test("the handler reads the session's transcript from transcript_path", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "claude-transcript-")), "s1.jsonl");
    const bash = { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } };
    await writeFile(path, [user("continue"), assistant([bash])].join("\n"));
    const seen: StopFailureInput[] = [];
    const handler = { name: "spy", run: async (input: StopFailureInput) => void seen.push(input) };
    const stdin = line({ session_id: "s1", transcript_path: path, error: "server_error" });
    await claudeAdapter.stopFailure?.(stdin, deps, handler);
    expect(await seen[0]?.readTranscript()).toEqual([
      { kind: "prompt", text: "continue" },
      { kind: "command", command: "bun test" },
    ]);
  });
});

describe("claudeSettings handlers", () => {
  const settings = claudeSettings(["bun", "orchestrate.ts"]);
  const handlerNames = (groups: readonly { hooks: readonly { command: string }[] }[]): string[] =>
    groups.flatMap((group) =>
      group.hooks.map((hook) => /'--handler' '([^']+)'/.exec(hook.command)?.[1] ?? ""),
    );

  test("SC2: Claude registers only handlers that orchestrate hook knows", () => {
    const stop = handlerNames(settings.hooks.Stop);
    const preToolUse = handlerNames(settings.hooks.PreToolUse);
    for (const name of stop) expect(Object.keys(stopHandlers)).toContain(name);
    for (const name of preToolUse) expect(Object.keys(preToolUseHandlers)).toContain(name);
    expect([...stop, ...preToolUse]).toEqual(
      expect.arrayContaining([
        "continue-workflow",
        "record-guard",
        "record-resumed",
        "bash-antipatterns",
      ]),
    );
  });
});

// A run r-1 named feat-x in a temp repo, owned by Claude session s-1; with the state given, as init
// stores it.
const linkedRun = async (stateIn?: (runDir: string) => State) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "claude-hooks-repo-")));
  const storage = memoryStorage();
  await storage.projects.add("repo", {
    path: cwd,
    addedBy: { channel: "cli" },
    addedAt: new Date().toISOString(),
  });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "feature",
    workflowPath: join(cwd, "workflow.yaml"),
    inputs: {},
    sessions: [{ agent: "claude", sessionId: "s-1" }],
    name: stateIn === undefined ? "feat-x" : null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-10-02T10:00:00Z",
  });
  const runDir = runDirOf(cwd, "feat-x");
  await mkdir(runDir, { recursive: true });
  if (stateIn !== undefined) {
    const named = await storage.runs.initRun("r-1", "feat-x", stateIn(runDir));
    if (!named.ok) throw new Error(named.error);
  }
  const deps = { storage, log: noopLogger, pollMs: 20 };
  return { cwd, deps, events: () => storage.runs.readEvents("r-1") };
};

describe("Claude's SessionStart in a run", () => {
  test.each([
    [
      "a session Claude Code gave a socket is linked with its path",
      "/tmp/cc-socks/1.sock",
      { inbox: "/tmp/cc-socks/1.sock" },
    ],
    ["a session with no socket is linked without one", undefined, {}],
  ])("SC9722: %s", async (_label, socket, inbox) => {
    const { deps } = await linkedRun();
    spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      YOK_RUN_ID: "r-1",
      CLAUDE_CODE_MESSAGING_SOCKET: socket,
    });
    const stdin = line({ session_id: "s-2", hook_event_name: "SessionStart", source: "resume" });

    expect(await claudeAdapter.sessionStart?.(stdin, deps, linkSession)).toBe("");

    expect((await deps.storage.runs.findRun("r-1"))?.sessions).toStrictEqual([
      { agent: "claude", sessionId: "s-1" },
      { agent: "claude", sessionId: "s-2", ...inbox },
    ]);
  });
});

describe("Claude's question hooks in a run", () => {
  const QUESTION = {
    question: "Ship it?",
    header: "Release",
    options: [{ label: "Yes" }, { label: "No" }],
  };
  const askCall = (sessionId: string) =>
    line({
      session_id: sessionId,
      hook_event_name: "PreToolUse",
      tool_name: "AskUserQuestion",
      tool_use_id: "toolu_1",
      tool_input: { questions: [QUESTION] },
      cwd: "/repo",
    });
  const answerCall = (sessionId: string) =>
    line({
      session_id: sessionId,
      hook_event_name: "PostToolUse",
      tool_name: "AskUserQuestion",
      tool_use_id: "toolu_1",
      tool_input: { questions: [QUESTION] },
      tool_response: { questions: [QUESTION], answers: { "Ship it?": "Yes" }, annotations: {} },
    });

  test("SC304: a question and its answer from session s-1 are recorded in order, linked by toolu_1", async () => {
    const { deps, events } = await linkedRun();

    expect(await claudeAdapter.preToolUse?.(askCall("s-1"), deps, questionNotice)).toBe("");
    expect(await claudeAdapter.postToolUse?.(answerCall("s-1"), deps, answerNotice)).toBe("");

    const stored = await events();
    expect(stored.map((event) => [event.type, event.payload])).toEqual([
      [
        "agent.question.asked",
        {
          agent: "claude",
          sessionId: "s-1",
          toolUseId: "toolu_1",
          questions: [{ question: "Ship it?", header: "Release", options: ["Yes", "No"] }],
        },
      ],
      [
        "agent.question.answered",
        {
          agent: "claude",
          sessionId: "s-1",
          toolUseId: "toolu_1",
          answers: [{ question: "Ship it?", answer: "Yes" }],
        },
      ],
    ]);
  });

  test("SC305: a question and answer from session s-9, which no run owns, are allowed and record nothing", async () => {
    const { deps, events } = await linkedRun();

    expect(await claudeAdapter.preToolUse?.(askCall("s-9"), deps, questionNotice)).toBe("");
    expect(await claudeAdapter.postToolUse?.(answerCall("s-9"), deps, answerNotice)).toBe("");

    expect(await events()).toEqual([]);
  });
});

const RUNNING: Omit<State, "runDir"> = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-1",
  runName: "feat-x",
  version: "2.0.0",
  workflow: { name: "feature", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: "2026-10-02T10:00:00Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: {
    type: "mono",
    path: "/repo",
    repositories: {
      repo: { path: "/repo", git: { branch: "b", baseBranch: "main", startSha: "a" } },
    },
  },
  nodeRuns: {},
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
};

describe("answering a question on Overview: the waiting hook", () => {
  const toolInput = {
    questions: [
      {
        question: "Which databases?",
        header: "Database",
        options: [
          { label: "Postgres", description: "One server" },
          { label: "SQLite", description: "One file" },
        ],
        multiSelect: true,
      },
    ],
    metadata: { source: "plan" },
  };
  const call = (event: string, extra: Record<string, unknown> = {}) =>
    line({
      session_id: "s-1",
      hook_event_name: event,
      tool_name: "AskUserQuestion",
      tool_input: toolInput,
      cwd: "/repo",
      ...extra,
    });

  type Asked = Readonly<{
    input?: typeof toolInput;
    policies?: SavedPolicies;
    agoMs?: number;
    blockers?: State["blockers"];
  }>;

  // A run at work that Claude session s-1 asked something agoMs ago, as Claude's hooks leave it.
  const askedRun = async (asked: Asked = {}) => {
    const { input = toolInput, policies, agoMs = 0, blockers = [] } = asked;
    const { cwd, deps, events } = await linkedRun((runDir) => ({
      ...RUNNING,
      runDir,
      status: blockers.length === 0 ? "running" : "blocked",
      blockers: [...blockers],
      ...(policies === undefined ? {} : { policies }),
    }));
    const { storage } = deps;
    setSystemTime(new Date(Date.now() - agoMs));
    await claudeAdapter.preToolUse?.(
      call("PreToolUse", { tool_use_id: "toolu_1", tool_input: input }),
      deps,
      questionNotice,
    );
    setSystemTime();
    const eventsOf = async (type: string) =>
      (await events()).filter((event) => event.type === type).map((event) => event.payload);
    return {
      storage,
      wait: (extra: Record<string, unknown> = {}) =>
        claudeAdapter.permissionRequest?.(
          call("PermissionRequest", { tool_input: input, ...extra }),
          deps,
          answerWait,
        ),
      submit: async (answer: string) => {
        const answers = [{ question: "Which databases?", answer }];
        const stored = await sdkInternal.appendRunEvent(
          storage,
          { id: "r-1", cwd, name: "feat-x" },
          {
            type: "agent.question.submitted",
            source: "viewer",
            payload: { toolUseId: "toolu_1", answers, userId: "u1" },
          },
        );
        if (!stored.ok) throw new Error(stored.error);
      },
      // On Esc, Claude kills the hook that waits on toolu_1 and reports nothing.
      dismiss: async () => {
        const killed = Bun.spawn(["true"]);
        await killed.exited;
        const payload = {
          agent: "claude",
          sessionId: "s-1",
          toolUseId: "toolu_1",
          pid: killed.pid,
        };
        const stored = await sdkInternal.appendRunEvent(
          storage,
          { id: "r-1", cwd, name: "feat-x" },
          { type: "agent.question.waiting", source: "hooks", payload },
        );
        if (!stored.ok) throw new Error(stored.error);
      },
      answerInClaude: (answer: string, toolUseId = "toolu_1") =>
        claudeAdapter.postToolUse?.(
          call("PostToolUse", {
            tool_use_id: toolUseId,
            tool_response: { ...toolInput, answers: { "Which databases?": answer } },
          }),
          deps,
          answerNotice,
        ),
      askAlso: async (toolUseId: string, tool_input: object, askedMsAgo = agoMs) => {
        setSystemTime(new Date(Date.now() - askedMsAgo));
        await claudeAdapter.preToolUse?.(
          call("PreToolUse", { tool_use_id: toolUseId, tool_input }),
          deps,
          questionNotice,
        );
        setSystemTime();
      },
      runBash: () =>
        claudeAdapter.preToolUse?.(
          call("PreToolUse", { tool_name: "Bash", tool_input: { command: "ls" } }),
          deps,
          recordResumed,
        ),
      waits: () => eventsOf("agent.question.waiting"),
      submitted: () => eventsOf("agent.question.submitted"),
      delivered: () => eventsOf("agent.question.delivered"),
      answered: () => eventsOf("agent.question.answered"),
      resumed: () => eventsOf("agent.resumed"),
    };
  };
  type AskedRun = Awaited<ReturnType<typeof askedRun>>;

  const untilWaiting = (run: AskedRun) => waitFor(async () => (await run.waits()).length > 0);

  test.each([
    ["one label", "Postgres"],
    ["several labels", "Postgres, SQLite"],
    ["own words", "Whatever the API already uses"],
  ])(
    "SC9: %s sent while the hook waits is handed to Claude with its whole input, after one waiting event and one delivered event",
    async (_label, answer) => {
      const run = await askedRun();
      const reply = run.wait();
      await untilWaiting(run);
      await run.submit(answer);

      expect(JSON.parse((await reply) ?? "")).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: {
            behavior: "allow",
            updatedInput: { ...toolInput, answers: { "Which databases?": answer } },
          },
        },
      });
      expect(await run.waits()).toEqual([
        { agent: "claude", sessionId: "s-1", toolUseId: "toolu_1", pid: process.pid },
      ]);
      expect(await run.delivered()).toEqual([{ toolUseId: "toolu_1" }]);
    },
  );

  test.each<[string, (run: AskedRun) => Promise<string> | undefined]>([
    ["is answered in Claude's menu", (run) => run.answerInClaude("SQLite")],
    ["is left behind by the main agent's Bash call", (run) => run.runBash()],
  ])(
    "SC10: the hook ends with no output at its next look, and records nothing delivered, once its question %s",
    async (_label, close) => {
      const run = await askedRun();
      const reply = run.wait();
      await untilWaiting(run);
      await close(run);

      expect(await Promise.race([reply, Bun.sleep(2000).then(() => "still waiting")])).toBe("");
      expect(await run.delivered()).toEqual([]);
    },
  );

  test("SC11: a hook whose Claude is killed while it records its wait ends at its next look, with nothing delivered", async () => {
    const run = await askedRun();
    const parent = Object.getOwnPropertyDescriptor(process, "ppid");
    if (parent === undefined) throw new Error("process has no ppid");
    try {
      const reply = run.wait();
      Object.defineProperty(process, "ppid", { ...parent, get: () => 1 });

      expect(await Promise.race([reply, Bun.sleep(2000).then(() => "still waiting")])).toBe("");
      expect(await run.delivered()).toEqual([]);
    } finally {
      Object.defineProperty(process, "ppid", parent);
    }
  });

  const interactionOff: SavedPolicies = {
    values: { interaction: false, learning: true, questionTimeout: 0 },
    sources: { interaction: "cli" },
  };
  const otherQuestions = { tool_input: { questions: [{ question: "Ship it?", options: [] }] } };
  test.each<[string, SavedPolicies | undefined, string | undefined, Record<string, unknown>]>([
    ["a session no run owns", undefined, undefined, { session_id: "s-9" }],
    ["a question refused with questions off", interactionOff, undefined, {}],
    ["a question that already has a submitted answer", undefined, "SQLite", {}],
    ["other questions than the run waits on", undefined, undefined, otherQuestions],
  ])(
    "SC10: for %s the hook ends at once with no output and records no wait",
    async (_label, policies, sent, extra) => {
      const run = await askedRun(policies === undefined ? {} : { policies });
      if (sent !== undefined) await run.submit(sent);

      const ended = Promise.race([run.wait(extra), Bun.sleep(2000).then(() => "still waiting")]);

      expect(await ended).toBe("");
      expect(await run.waits()).toEqual([]);
    },
  );

  test.each([
    ["Claude took u1's answer, so it names u1", "Postgres", { userId: "u1" }],
    ["Claude's menu gave another answer, so it names nobody", "SQLite", {}],
  ])("SC12: one answer is recorded: %s", async (_label, taken, by) => {
    const run = await askedRun();
    await run.submit("Postgres");
    await run.answerInClaude(taken);

    expect(await run.answered()).toEqual([
      {
        agent: "claude",
        sessionId: "s-1",
        toolUseId: "toolu_1",
        answers: [{ question: "Which databases?", answer: taken }],
        ...by,
      },
    ]);
  });

  describe("when nobody answers", () => {
    const MINUTE = 60_000;
    const waitingUpTo = (questionTimeout: number): SavedPolicies => ({
      values: { interaction: true, learning: true, questionTimeout },
      sources: { questionTimeout: "cli" },
    });
    const REPLY =
      "No one answered in 30 minutes. Use your recommended option if it is safe and can be undone. " +
      "This is not permission for anything else: take the safest option there. Record what you assumed.";
    const replied = [{ question: "Which databases?", answer: REPLY }];
    const answersIn = (reply: string | undefined): unknown =>
      JSON.parse(reply ?? "").hookSpecificOutput.decision.updatedInput.answers;
    const within = (reply: Promise<string> | undefined, ms: number) =>
      Promise.race([reply, Bun.sleep(ms).then(() => "still waiting")]);
    // The clock of a question asked 29 minutes ago goes past its 30 minutes.
    const passMinute = () => setSystemTime(new Date(Date.now() + MINUTE));
    afterEach(() => {
      setSystemTime();
    });

    test("a question asked 30 minutes ago gets the reply once its 30 minutes are over, not before, as delivered, and both records say it was automatic", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 29 * MINUTE });
      const reply = run.wait();
      await untilWaiting(run);
      expect(await within(reply, 200)).toBe("still waiting");
      passMinute();

      expect(answersIn(await within(reply, 4000))).toEqual({ "Which databases?": REPLY });
      expect(await run.submitted()).toEqual([
        { toolUseId: "toolu_1", answers: replied, autoAfterMinutes: 30 },
      ]);
      expect(await run.delivered()).toEqual([{ toolUseId: "toolu_1" }]);

      await run.answerInClaude(REPLY);
      expect(await run.answered()).toEqual([
        {
          agent: "claude",
          sessionId: "s-1",
          toolUseId: "toolu_1",
          answers: replied,
          autoAfterMinutes: 30,
        },
      ]);
    });

    test("every question of the call gets the reply", async () => {
      const second = { question: "Ship it?", header: "Release", options: [], multiSelect: false };
      const input = { ...toolInput, questions: [...toolInput.questions, second] };
      const run = await askedRun({ input, policies: waitingUpTo(30), agoMs: 480 * MINUTE });

      expect(answersIn(await within(run.wait(), 4000))).toEqual({
        "Which databases?": REPLY,
        "Ship it?": REPLY,
      });
    });

    test("two question calls sent in one message each get the reply", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 31 * MINUTE });
      const second = { questions: [{ question: "Ship it?", options: [], multiSelect: false }] };
      await run.askAlso("toolu_2", second);
      const replies = [run.wait(), run.wait({ tool_input: second })];

      expect(answersIn(await within(replies[0], 4000))).toEqual({ "Which databases?": REPLY });
      expect(answersIn(await within(replies[1], 4000))).toEqual({ "Ship it?": REPLY });
    });

    test("a question asked again after the person dismissed it waits its own 30 minutes, and the reply stays marked as automatic", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 31 * MINUTE });
      await run.dismiss();
      await run.askAlso("toolu_2", toolInput, 29 * MINUTE);
      const reply = run.wait();
      await waitFor(async () => (await run.waits()).length > 1);
      expect((await run.waits()).at(-1)).toMatchObject({ toolUseId: "toolu_2" });
      expect(await within(reply, 200)).toBe("still waiting");
      passMinute();
      expect(answersIn(await within(reply, 4000))).toEqual({ "Which databases?": REPLY });

      await run.answerInClaude(REPLY, "toolu_2");
      expect(await run.answered()).toMatchObject([{ toolUseId: "toolu_2", autoAfterMinutes: 30 }]);
      expect(await run.storage.runs.readState("r-1")).toMatchObject({
        status: "running",
        blockers: [],
      });
    });

    test("once the question after a dismissed one is answered, the run waits on nothing", async () => {
      const run = await askedRun();
      await run.dismiss();
      await run.askAlso("toolu_2", { questions: [{ question: "Ship it?", options: [] }] });
      await run.answerInClaude("Yes", "toolu_2");

      expect(await run.storage.runs.readState("r-1")).toMatchObject({
        status: "running",
        blockers: [],
      });
    });

    test("a third question closes the dismissed one and leaves the one still waiting open for its answer", async () => {
      const second = { questions: [{ question: "Ship it?", options: [], multiSelect: false }] };
      const run = await askedRun({ policies: waitingUpTo(30) });
      await run.askAlso("toolu_2", second);
      const reply = run.wait({ tool_input: second });
      await untilWaiting(run);
      await run.dismiss();
      await run.askAlso("toolu_3", { questions: [{ question: "Which port?", options: [] }] });

      expect(await run.storage.runs.readState("r-1")).toMatchObject({
        status: "blocked",
        blockers: [{ details: { toolUseId: "toolu_2" } }, { details: { toolUseId: "toolu_3" } }],
      });
      expect(await run.resumed()).toEqual([
        {
          agent: "claude",
          sessionId: "s-1",
          reason: "question",
          tool: "AskUserQuestion",
          toolUseId: "toolu_1",
        },
      ]);

      await run.answerInClaude("Yes", "toolu_2");
      expect(await reply).toBe("");
    });

    test("with the timeout at 0, a question asked two days ago still waits, and takes a person's answer", async () => {
      const run = await askedRun({ policies: waitingUpTo(0), agoMs: 2880 * MINUTE });
      const reply = run.wait();
      await untilWaiting(run);
      expect(await within(reply, 200)).toBe("still waiting");

      await run.submit("SQLite");
      expect(answersIn(await reply)).toEqual({ "Which databases?": "SQLite" });
    });

    test("a person's answer from the page just before the deadline is the one Claude gets", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 29 * MINUTE });
      const reply = run.wait();
      await untilWaiting(run);
      await run.submit("Postgres");
      passMinute();

      expect(answersIn(await reply)).toEqual({ "Which databases?": "Postgres" });
      expect(await run.submitted()).toHaveLength(1);
    });

    test("a person's answer in the terminal just before the deadline leaves nothing to reply to", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 29 * MINUTE });
      const reply = run.wait();
      await untilWaiting(run);
      await run.answerInClaude("Postgres");
      passMinute();

      expect(await reply).toBe("");
      expect(await run.submitted()).toEqual([]);
    });

    test("an answer from the page that lands between the hook's last look and its reply stands", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 29 * MINUTE });
      const reply = run.wait();
      await untilWaiting(run);
      const { runs } = run.storage;
      const readEvents = runs.readEvents.bind(runs);
      const looks = spyOn(runs, "readEvents").mockImplementation(async (...args) => {
        const seen = await readEvents(...args);
        looks.mockRestore();
        passMinute();
        await run.submit("Postgres");
        return seen;
      });

      expect(answersIn(await within(reply, 4000))).toEqual({ "Which databases?": "Postgres" });
      expect(await run.submitted()).toHaveLength(1);
    });

    test("an answer in Claude's menu that differs from the automatic one is recorded as the person's", async () => {
      const run = await askedRun({ policies: waitingUpTo(30), agoMs: 31 * MINUTE });
      await within(run.wait(), 4000);
      await run.answerInClaude("SQLite");

      const [answered] = await run.answered();
      expect(answered).not.toHaveProperty("autoAfterMinutes");
    });

    test("a plan that waited two hours for approval still waits after the question beside it was answered for the person", async () => {
      const approval = {
        reason: "approval" as const,
        since: new Date(Date.now() - 120 * MINUTE).toISOString(),
        details: { nodeRunId: "nr-plan", file: "artifacts/plan.md" },
      };
      const run = await askedRun({
        policies: waitingUpTo(30),
        agoMs: 31 * MINUTE,
        blockers: [approval],
      });
      await within(run.wait(), 4000);
      await run.answerInClaude(REPLY);

      const state = await run.storage.runs.readState("r-1");
      expect(state).toMatchObject({ status: "blocked", blockers: [approval] });
      expect(state?.blockers).toHaveLength(1);
    });
  });
});

describe("Claude's StopFailure in a run", () => {
  const stopFailure = (error: string, message: string) =>
    line({
      session_id: "s-1",
      hook_event_name: "StopFailure",
      error,
      last_assistant_message: message,
    });

  test.each([
    [
      "authentication_failed records agent.stopped with its message, and no limit",
      "authentication_failed",
      "Invalid API key",
      [
        [
          "agent.stopped",
          {
            agent: "claude",
            sessionId: "s-1",
            error: "authentication_failed",
            message: "Invalid API key",
          },
        ],
      ],
    ],
  ])("SC306: %s", async (_label, error, message, expected) => {
    const { deps, events } = await linkedRun();

    await claudeAdapter.stopFailure?.(stopFailure(error, message), deps, recordAgentError);

    expect((await events()).map((event) => [event.type, event.payload])).toEqual(expected);
  });
});
