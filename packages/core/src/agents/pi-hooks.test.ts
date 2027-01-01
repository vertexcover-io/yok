import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGit, noopLogger, type SavedPolicies } from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { memoryStorage } from "@yok/sdk/internal";
import { answerNotice } from "../hooks/post-tool-use.ts";
import { questionGuard, questionNotice, recordGuard } from "../hooks/pre-tool-use.ts";
import { linkSession, remindProgress } from "../hooks/session-start.ts";
import { continueWorkflow } from "../hooks/stop.ts";
import { initializeRun, nextStep } from "../runs.ts";
import { agentAdapters } from "./index.ts";
import { piAdapter } from "./pi-hooks.ts";

beforeEach(() => {
  spyOn(sdkInternal, "processEnv").mockReturnValue({
    ...process.env,
    YOK_RUN_ID: "r-1",
    YOK_HOME: "/home/u/.yok",
  });
});
afterEach(() => mock.restore());

const deps = { storage: memoryStorage(), log: noopLogger };

const INTERACTION_OFF: SavedPolicies = {
  values: { interaction: false, learning: true, questionTimeout: 0 },
  sources: { interaction: "cli" },
};
const NO_SWITCHES = new Set<never>();

// Run feat-x of a one-agent-node workflow in a fresh git repo, owned by pi's session s1, with the
// node `ask` open.
const openPiRun = async (policies?: SavedPolicies) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-run-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const workflowPath = join(cwd, "ask.yaml");
  await writeFile(
    workflowPath,
    "name: ask\nnodes:\n  - { id: ask, type: agent, prompt: hi, input: {} }\n",
  );
  const storage = memoryStorage();
  const addedAt = "2026-10-15T10:00:00Z";
  await storage.projects.add("repo", { path: cwd, addedBy: { channel: "cli" }, addedAt });
  await storage.runs.addRun({
    id: "r-1",
    project: "repo",
    workflow: "ask",
    workflowPath,
    inputs: {},
    sessions: [{ agent: "pi", sessionId: "s1" }],
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: "2026-10-15T10:00:00Z",
    ...(policies === undefined ? {} : { policies }),
  });
  const init = await initializeRun({
    storage,
    runId: "r-1",
    name: "feat-x",
    git: createGit(),
    log: noopLogger,
    modelSwitchAgents: NO_SWITCHES,
  });
  if (!init.ok) throw new Error(init.error);
  const run = { id: "r-1", cwd, name: "feat-x" };
  const opened = await nextStep(storage, run, agentAdapters);
  if (!opened.ok) throw new Error(opened.error);
  const deps = { storage, log: noopLogger };
  const events = () => storage.runs.readEvents("r-1");
  return { run, deps, events };
};

describe("piAdapter.stop", () => {
  const stop = JSON.stringify({
    session_id: "s1",
    transcript: [
      { kind: "prompt", text: "go" },
      { kind: "command", command: "yok orchestrate next --run feat-x" },
    ],
    waiting_on_background: false,
    last_assistant_message: "Which database should this use?",
  });

  test("unreadable input lets the turn end", async () => {
    expect(await piAdapter.stop?.("not json", deps, continueWorkflow)).toBe("");
    expect(await piAdapter.stop?.("{}", deps, continueWorkflow)).toBe("");
  });

  test("a block reply is pi's stop JSON, an allow prints nothing", async () => {
    const seen: unknown[] = [];
    const handler = (kind: "continue" | "allow") => ({
      name: "t",
      run: async (input: { agent: string; sessionId: string }) => {
        seen.push([input.agent, input.sessionId]);
        return kind === "continue" ? { kind, message: "keep going" } : { kind };
      },
    });

    const blocked = await piAdapter.stop?.(stop, deps, handler("continue"));
    const allowed = await piAdapter.stop?.(stop, deps, handler("allow"));

    expect(JSON.parse(blocked ?? "")).toEqual({ decision: "block", reason: "keep going" });
    expect(allowed).toBe("");
    expect(seen[0]).toEqual(["pi", "s1"]);
  });
});

describe("piAdapter.sessionStart", () => {
  test("SC9742: the inbox pi's extension reports is stored with the session, and a compaction that reports none keeps it", async () => {
    const { deps } = await openPiRun();
    const start = async (input: Readonly<Record<string, string>>) => {
      const stdin = JSON.stringify({ session_id: "s1", ...input });
      await piAdapter.sessionStart?.(stdin, deps, linkSession);
      return (await deps.storage.runs.findRun("r-1"))?.sessions;
    };
    const linked = [{ agent: "pi" as const, sessionId: "s1", inbox: "/tmp/yok-pi-1/inbox.sock" }];

    expect(await start({ source: "startup", inbox: "/tmp/yok-pi-1/inbox.sock" })).toEqual(linked);
    expect(await start({ source: "compact" })).toEqual(linked);
  });

  test("defects-5: a reload stores pi's new inbox, and is not recorded as another session start", async () => {
    const { deps } = await openPiRun();
    const start = (source: string, inbox: string) =>
      piAdapter.sessionStart?.(
        JSON.stringify({ session_id: "s1", source, inbox }),
        deps,
        linkSession,
      );

    await start("startup", "/tmp/a.sock");
    await start("reload", "/tmp/b.sock");

    const sessions = [{ agent: "pi" as const, sessionId: "s1", inbox: "/tmp/b.sock" }];
    expect((await deps.storage.runs.findRun("r-1"))?.sessions).toEqual(sessions);
    const events = await deps.storage.runs.readEvents("r-1");
    const starts = events.filter((e) => e.type === "hooks.session-start.called");
    expect(starts.map((e) => e.payload)).toMatchObject([{ source: "startup" }]);
  });
});

describe("a compacted session", () => {
  const added = {
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Report" },
  };

  test.each([
    ["claude", added],
    ["codex", added],
    ["pi", { context: "Report" }],
  ] as const)(
    "%s is handed the reminder in the form it reads, and nothing when there is none",
    async (agent, reply) => {
      const adapter = agentAdapters[agent];
      const stdin = JSON.stringify({ session_id: "s1", source: "compact" });
      const remind = (text: string | undefined) => ({ ...remindProgress, run: async () => text });

      const told = await adapter.sessionStart?.(stdin, deps, remind("Report"));

      expect(JSON.parse(told ?? "")).toEqual(reply);
      expect(await adapter.sessionStart?.(stdin, deps, remind(undefined))).toBe("");
    },
  );
});

describe("piAdapter.preToolUse", () => {
  const stdin = (tool_name: string, tool_input: Record<string, unknown>) =>
    JSON.stringify({ session_id: "s1", tool_name, tool_input, cwd: "/repo" });
  const TARGET = "$YOK_HOME/yok.db";

  test("a shell write to yok.db is denied in pi's block format, and harmless calls pass", async () => {
    const denied =
      (await piAdapter.preToolUse?.(
        stdin("bash", { command: `rm ${TARGET}` }),
        deps,
        recordGuard,
      )) ?? "";
    expect(JSON.parse(denied)).toEqual({
      block: true,
      reason: expect.stringContaining("Change a run only through `yok orchestrate`"),
    });
    for (const input of [
      stdin("bash", { command: "echo hi" }),
      stdin("edit", { path: "notes.md" }),
      "not json",
    ]) {
      expect(await piAdapter.preToolUse?.(input, deps, recordGuard)).toBe("");
    }
  });

  test("ask_user_question is denied with the policy's message on a run with interaction off, and allowed with it on", async () => {
    const ask = JSON.stringify({
      session_id: "s1",
      tool_name: "ask_user_question",
      tool_input: {
        questions: [
          {
            header: "Database",
            question: "Which database should this use?",
            options: [{ label: "Postgres" }],
          },
        ],
      },
      cwd: "/repo",
    });
    const off = await openPiRun(INTERACTION_OFF);
    const on = await openPiRun();

    const refused = (await piAdapter.preToolUse?.(ask, off.deps, questionGuard)) ?? "";
    const allowed = await piAdapter.preToolUse?.(ask, on.deps, questionGuard);

    expect(JSON.parse(refused)).toEqual({
      block: true,
      reason: expect.stringMatching(/^No one will answer in this run\./),
    });
    expect(allowed).toBe("");
  });
});

describe("piAdapter question ids", () => {
  test("SC7: a pi question's asked event carries pi's call id t1, the same id as its answered event", async () => {
    const { deps, events } = await openPiRun();
    const call = {
      session_id: "s1",
      tool_name: "ask_user_question",
      tool_input: { questions: [{ question: "Which db?", options: [{ label: "Postgres" }] }] },
      tool_call_id: "t1",
      cwd: "/repo",
    };
    const response = {
      cancelled: false,
      answers: [{ questionIndex: 0, question: "Which db?", kind: "option", answer: "Postgres" }],
    };

    await piAdapter.preToolUse?.(JSON.stringify(call), deps, questionNotice);
    await piAdapter.postToolUse?.(
      JSON.stringify({ ...call, tool_response: response }),
      deps,
      answerNotice,
    );

    const questions = (await events())
      .filter((e) => e.type === "agent.question.asked" || e.type === "agent.question.answered")
      .map(({ type, payload }) => ({ type, payload }));
    expect(questions).toEqual([
      { type: "agent.question.asked", payload: expect.objectContaining({ toolUseId: "t1" }) },
      { type: "agent.question.answered", payload: expect.objectContaining({ toolUseId: "t1" }) },
    ]);
  });
});

describe("piAdapter.postToolUse", () => {
  test("the answers in rpiv-ask-user-question's result are recorded, multi-select and notes included", async () => {
    const { deps, events } = await openPiRun();
    const ask = JSON.stringify({
      session_id: "s1",
      tool_name: "ask_user_question",
      tool_input: {
        questions: [
          { question: "Which db?", options: [{ label: "Postgres" }] },
          { question: "Which caches?", options: [{ label: "Redis" }, { label: "Memcached" }] },
          { question: "Unanswered?", options: [{ label: "Yes" }] },
        ],
      },
      tool_response: {
        cancelled: false,
        answers: [
          {
            questionIndex: 0,
            question: "Which db?",
            kind: "option",
            answer: "Postgres",
            notes: "v17",
          },
          {
            questionIndex: 1,
            question: "Which caches?",
            kind: "multi",
            answer: null,
            selected: ["Redis", "Memcached"],
          },
        ],
      },
      tool_call_id: "t1",
    });
    await piAdapter.postToolUse?.(ask, deps, answerNotice);
    const stored = await events();
    expect(
      stored.filter((e) => e.type === "agent.question.answered").map((e) => e.payload),
    ).toEqual([
      expect.objectContaining({
        agent: "pi",
        sessionId: "s1",
        answers: [
          { question: "Which db?", answer: "Postgres", notes: "v17" },
          { question: "Which caches?", answer: "Redis, Memcached" },
        ],
      }),
    ]);
  });
});
