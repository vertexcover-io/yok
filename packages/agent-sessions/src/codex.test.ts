import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSessionReaders, readSession, SessionRefSchema, type SessionRows } from "./index.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const STAND_IN = join(FIXTURES, "codex-app-server.ts");
const MAIN = "019aaaaa-0000-7000-8000-000000000001";
const SUB = "019aaaaa-0000-7000-8000-000000000002";
const SUB2 = "019aaaaa-0000-7000-8000-000000000003";
const NO_PATH = "019aaaaa-0000-7000-8000-000000000004";
const SCRIPTED = "019aaaaa-0000-7000-8000-0000000000aa";

type Item = { turnId: string; item: Record<string, unknown>; completedAtMs?: number };
type Thread = { thread: Record<string, unknown>; turns: Record<string, unknown>[]; items: Item[] };
type History = { threads: Record<string, Thread> };

const folders: string[] = [];
afterEach(async () => {
  await closeSessionReaders();
  delete process.env.FAKE_CODEX_HISTORY;
  delete process.env.FAKE_CODEX_UNSUPPORTED;
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "codex-sessions-"));
  folders.push(dir);
  return dir;
};

// The stand-in reads the history file on every request, so a test edits it between reads.
const historyFile = (dir: string): string => join(dir, "history.json");
const loadHistory = (dir: string): History => JSON.parse(readFileSync(historyFile(dir), "utf8"));
const saveHistory = (dir: string, history: History): void => {
  writeFileSync(historyFile(dir), JSON.stringify(history));
};

const setup = (): { dir: string; command: readonly string[]; marker: string } => {
  const dir = tempDir();
  cpSync(join(FIXTURES, "codex"), dir, { recursive: true });
  const text = readFileSync(historyFile(dir), "utf8").replaceAll("__ROLLOUT_DIR__", dir);
  writeFileSync(historyFile(dir), text);
  process.env.FAKE_CODEX_HISTORY = historyFile(dir);
  return { dir, command: ["bun", STAND_IN, `marker=${dir}`], marker: `marker=${dir}` };
};

const scripted = (threads: Record<string, Thread>): ReturnType<typeof setup> => {
  const dir = tempDir();
  saveHistory(dir, { threads });
  process.env.FAKE_CODEX_HISTORY = historyFile(dir);
  return { dir, command: ["bun", STAND_IN, `marker=${dir}`], marker: `marker=${dir}` };
};

const thread = (id: string, updatedAt: number): Record<string, unknown> => ({
  id,
  cwd: "/fixture",
  createdAt: 1700000000,
  updatedAt,
  historyMode: "paginated",
});
const turn = (id: string, status = "completed"): Record<string, unknown> => ({
  id,
  status,
  startedAt: 1700000001,
  completedAt: status === "completed" ? 1700000050 : null,
});
const message = (turnId: string, id: string): Item => ({
  turnId,
  item: { id, type: "agentMessage", text: `text ${id}` },
  completedAtMs: 1700000002000,
});
const command = (status: string): Item => ({
  turnId: "t1",
  item: {
    id: "c1",
    type: "commandExecution",
    status,
    command: "sleep 1",
    aggregatedOutput: "ok",
    exitCode: 0,
  },
});

const read = (
  sessionId: string,
  cursor: string | undefined,
  setupResult: ReturnType<typeof setup>,
): ReturnType<typeof readSession> =>
  readSession({ agent: "codex", sessionId }, cursor, {
    codexHome: setupResult.dir,
    codexCommand: setupResult.command,
  });

const running = (marker: string): boolean => Bun.spawnSync(["pgrep", "-f", marker]).exitCode === 0;
const rolloutLines = (dir: string): string[] =>
  readFileSync(join(dir, "rollout-main.jsonl"), "utf8").split("\n").slice(0, -1);

const usageOf = (rows: SessionRows, trackId: string) =>
  rows.entries
    .filter((entry) => entry.msgType === "usage" && entry.trackId === trackId)
    .map((entry) => ({
      id: entry.id,
      ...rows.tokenUsage.find((usage) => usage.entryId === entry.id),
      entryId: undefined,
    }));
const tokensOnly = (usage: ReturnType<typeof usageOf>) =>
  usage.map(({ input, output, cacheRead, cacheWrite, thinking }) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
    thinking,
  }));

describe("readSession on a Codex session", () => {
  test("SC27: a first read returns messages, paired tool calls, subagents with their tracks, and one usage entry per distinct token_count line", async () => {
    const s = setup();
    const { rows } = await read(MAIN, undefined, s);

    const main = rows.entries.filter((e) => e.trackId === "main");
    expect(main.map((e) => e.msgType)).toEqual([
      "message",
      "message",
      "message",
      "message",
      "message",
      "toolCall",
      "toolResult",
      "toolCall",
      "toolResult",
      "toolCall",
      "toolResult",
      "compaction",
      "message",
      "turnEvent",
    ]);
    expect(main.filter((e) => e.subType === "toolInjection")).toHaveLength(1);

    const calls = rows.toolCalls.map((c) => c.toolId);
    expect(new Set(calls).size).toBe(calls.length);
    expect(rows.toolResults.map((r) => r.toolId).sort()).toEqual([...calls].sort());
    expect(rows.toolCalls.map((c) => c.toolName).sort()).toEqual([
      "commandExecution",
      "fileChange",
      "spawnAgent",
      "spawnAgent",
    ]);

    expect(rows.entries.filter((e) => e.trackId === `agent:${SUB}`).length).toBeGreaterThan(0);
    expect(rows.entries.filter((e) => e.trackId === `agent:${SUB2}`).length).toBeGreaterThan(0);
    const mainSpawn = rows.toolCalls.find(
      (c) =>
        c.toolName === "spawnAgent" &&
        rows.entries.find((e) => e.id === c.entryId)?.trackId === "main",
    );
    expect(rows.subagents).toHaveLength(2);
    expect(rows.subagents.find((a) => a.agentId === SUB)).toMatchObject({
      agentType: "explorer",
      description: "Scout",
      spawnToolUseId: mainSpawn?.toolId,
    });
    expect(rows.subagents.find((a) => a.agentId === SUB)?.parentAgentId).toBeUndefined();
    expect(rows.subagents.find((a) => a.agentId === SUB2)?.parentAgentId).toBe(SUB);
  });

  test("SC27: a child named only by a subAgentActivity started item, with no spawnAgent item, is read as a subagent with its entries", async () => {
    const child = "019aaaaa-0000-7000-8000-0000000000bb";
    const s = scripted({
      [SCRIPTED]: {
        thread: thread(SCRIPTED, 1700000100),
        turns: [turn("t1")],
        items: [
          {
            turnId: "t1",
            item: {
              id: "call_spawn",
              type: "subAgentActivity",
              kind: "started",
              agentThreadId: child,
              agentPath: "/root/count_exports",
            },
          },
          {
            turnId: "t1",
            item: {
              id: "call_wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              senderThreadId: SCRIPTED,
              receiverThreadIds: [],
            },
          },
          {
            turnId: "t1",
            item: {
              id: "done",
              type: "subAgentActivity",
              kind: "completed",
              agentThreadId: child,
            },
          },
        ],
      },
      [child]: {
        thread: {
          ...thread(child, 1700000100),
          parentThreadId: SCRIPTED,
          forkedFromId: SCRIPTED,
          agentNickname: "Maxwell",
          agentRole: "default",
        },
        turns: [turn("c1")],
        items: [message("c1", "m1")],
      },
    });
    const { rows } = await read(SCRIPTED, undefined, s);
    expect(rows.subagents).toEqual([
      {
        agentId: child,
        agentType: "default",
        description: "Maxwell",
        spawnToolUseId: expect.stringMatching(/^codex:/),
      },
    ]);
    expect(
      rows.entries.filter((e) => e.trackId === `agent:${child}`).map((e) => e.msgType),
    ).toEqual(["message", "turnEvent"]);
    const spawnId = rows.subagents[0]?.spawnToolUseId;
    expect(rows.toolCalls.filter((c) => c.toolName === "spawnAgent")).toEqual([
      expect.objectContaining({
        toolId: spawnId,
        toolInput: expect.objectContaining({
          agentThreadId: child,
          agentPath: "/root/count_exports",
        }),
      }),
    ]);
    expect(rows.toolResults.find((r) => r.toolId === spawnId)?.status).toBe("success");
  });

  test("SC27: a spawn sent both as a spawnAgent call and a subAgentActivity started item is stored once, as the spawnAgent call", async () => {
    const child = "019aaaaa-0000-7000-8000-0000000000cc";
    const s = scripted({
      [SCRIPTED]: {
        thread: thread(SCRIPTED, 1700000100),
        turns: [turn("t1")],
        items: [
          {
            turnId: "t1",
            item: {
              id: "call_spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              receiverThreadIds: [child],
            },
          },
          {
            turnId: "t1",
            item: {
              id: "started",
              type: "subAgentActivity",
              kind: "started",
              agentThreadId: child,
            },
          },
        ],
      },
      [child]: {
        thread: { ...thread(child, 1700000100), parentThreadId: SCRIPTED },
        turns: [turn("c1")],
        items: [message("c1", "m1")],
      },
    });
    const { rows } = await read(SCRIPTED, undefined, s);
    const spawns = rows.toolCalls.filter((c) => c.toolName === "spawnAgent");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.toolInput).toMatchObject({ receiverThreadIds: [child] });
    expect(rows.subagents.map((a) => a.spawnToolUseId)).toEqual([spawns[0]?.toolId]);
  });

  test("SC27: each distinct token_count line gives one usage entry with cached input split out, and a repeated total or info:null adds none", async () => {
    const s = setup();
    const { rows } = await read(MAIN, undefined, s);
    expect(tokensOnly(usageOf(rows, "rollout"))).toEqual([
      { input: 50, output: 20, cacheRead: 30, cacheWrite: 3, thinking: 5 },
      { input: 100, output: 40, cacheRead: 20, cacheWrite: 0, thinking: 10 },
      { input: 0, output: 5, cacheRead: 40, cacheWrite: 0, thinking: 0 },
    ]);
    expect(usageOf(rows, `rollout:${SUB}`)).toHaveLength(1);
  });

  test("SC27: reading again with the cursor, nothing changed, gives no rows and a byte-identical cursor", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const second = await read(MAIN, first.cursor, s);
    expect(second.rows).toMatchObject({
      entries: [],
      raw: [],
      toolCalls: [],
      toolResults: [],
      tokenUsage: [],
      subagents: [],
    });
    expect(second.cursor).toBe(first.cursor);
  });

  test("SC27: a new turn and a new token_count line give only their entries, and the known subagent gets no second row", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const history = loadHistory(s.dir);
    const main = history.threads[MAIN];
    if (main === undefined) throw new Error("fixture lost its main thread");
    main.thread.updatedAt = 1700000200;
    main.turns.push(turn("t2"));
    main.items.push(message("t2", "a2"));
    saveHistory(s.dir, history);
    appendFileSync(
      join(s.dir, "rollout-main.jsonl"),
      `${JSON.stringify({ timestamp: "2026-11-24T12:05:00.000Z", type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { total_tokens: 400 }, last_token_usage: { input_tokens: 70, cached_input_tokens: 10, output_tokens: 9 } } } })}\n`,
    );

    const second = await read(MAIN, first.cursor, s);
    expect(second.rows.entries.map((e) => e.msgType)).toEqual(["message", "turnEvent", "usage"]);
    expect(tokensOnly(usageOf(second.rows, "rollout"))).toEqual([
      { input: 60, output: 9, cacheRead: 10, cacheWrite: 0, thinking: 0 },
    ]);
    expect(second.rows.subagents).toEqual([]);
  });

  test("SC27: a half-written last rollout line is no error, and its entry comes once the line is finished", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const full = JSON.stringify({
      timestamp: "2026-11-24T12:05:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { total_tokens: 500 },
          last_token_usage: { input_tokens: 5, cached_input_tokens: 0, output_tokens: 1 },
        },
      },
    });
    appendFileSync(join(s.dir, "rollout-main.jsonl"), full.slice(0, 60));
    const partial = await read(MAIN, first.cursor, s);
    expect(partial.rows.entries).toEqual([]);

    appendFileSync(join(s.dir, "rollout-main.jsonl"), `${full.slice(60)}\n`);
    const done = await read(MAIN, partial.cursor, s);
    expect(tokensOnly(usageOf(done.rows, "rollout"))).toEqual([
      { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, thinking: 0 },
    ]);
  });

  test("SC27: a rollout cut to its first 3 lines reads without error and keeps the first read's ids", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    writeFileSync(
      join(s.dir, "rollout-main.jsonl"),
      `${rolloutLines(s.dir).slice(0, 3).join("\n")}\n`,
    );
    const second = await read(MAIN, first.cursor, s);
    const firstIds = usageOf(first.rows, "rollout").map((u) => u.id);
    const secondIds = usageOf(second.rows, "rollout").map((u) => u.id);
    expect(secondIds).toEqual(firstIds.slice(0, 1));
  });

  test("SC27: a thread with no rollout path gives its entries and no token rows", async () => {
    const s = setup();
    const { rows } = await read(NO_PATH, undefined, s);
    expect(rows.entries.length).toBeGreaterThan(0);
    expect(rows.tokenUsage).toEqual([]);
    expect(rows.entries.some((e) => e.msgType === "usage")).toBe(false);
  });
});

describe("readSession on Codex items that change under the cursor", () => {
  const withCommand = (
    status: string,
    turnStatus: string,
    updatedAt: number,
  ): Record<string, Thread> => ({
    [SCRIPTED]: {
      thread: thread(SCRIPTED, updatedAt),
      turns: [turn("t1", turnStatus)],
      items: [
        {
          turnId: "t1",
          item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
        },
        command(status),
      ],
    },
  });

  test("SC28: an item read inProgress and then completed gives one tool call row and, on the second read, its result", async () => {
    const s = scripted(withCommand("inProgress", "inProgress", 1700000100));
    const first = await read(SCRIPTED, undefined, s);
    expect(first.rows.toolCalls).toHaveLength(1);
    expect(first.rows.toolResults).toHaveLength(0);

    saveHistory(s.dir, { threads: withCommand("completed", "completed", 1700000200) });
    const second = await read(SCRIPTED, first.cursor, s);
    expect(second.rows.toolCalls).toHaveLength(0);
    expect(second.rows.toolResults).toHaveLength(1);
    expect(second.rows.toolResults[0]?.toolId).toBe(first.rows.toolCalls[0]?.toolId);
  });

  test("SC28: a pending item whose turn is rolled back leaves the cursor and adds no row", async () => {
    const s = scripted(withCommand("inProgress", "inProgress", 1700000100));
    const first = await read(SCRIPTED, undefined, s);

    saveHistory(s.dir, {
      threads: {
        [SCRIPTED]: {
          thread: thread(SCRIPTED, 1700000200),
          turns: [turn("t9")],
          items: [message("t9", "m9")],
        },
      },
    });
    const second = await read(SCRIPTED, first.cursor, s);
    expect(second.rows.toolResults).toEqual([]);
    expect(JSON.parse(second.cursor).threads[SCRIPTED].pending).toEqual([]);
  });

  test("SC28: a thread whose saved end turn is gone comes back whole with the same ids", async () => {
    const both = (updatedAt: number, turns: string[]): Record<string, Thread> => ({
      [SCRIPTED]: {
        thread: thread(SCRIPTED, updatedAt),
        turns: turns.map((id) => turn(id)),
        items: turns.map((id) => message(id, `m-${id}`)),
      },
    });
    const s = scripted(both(1700000100, ["t1", "t2"]));
    const first = await read(SCRIPTED, undefined, s);

    saveHistory(s.dir, { threads: both(1700000200, ["t1"]) });
    const second = await read(SCRIPTED, first.cursor, s);
    const t1Ids = first.rows.entries.filter((e) => e.lineNumber <= 2).map((e) => e.id);
    expect(second.rows.entries.map((e) => e.id)).toEqual(t1Ids);
  });

  test("SC28: a write in the same second as a read, with updatedAt unchanged, comes back on the next read", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const make = (ids: string[]): Record<string, Thread> => ({
      [SCRIPTED]: {
        thread: thread(SCRIPTED, future),
        turns: [turn("t1", "inProgress")],
        items: ids.map((id) => message("t1", id)),
      },
    });
    const s = scripted(make(["m1"]));
    const first = await read(SCRIPTED, undefined, s);

    saveHistory(s.dir, { threads: make(["m1", "m2"]) });
    const second = await read(SCRIPTED, first.cursor, s);
    expect(second.rows.entries.filter((e) => e.msgType === "message")).toHaveLength(1);
  });

  test("SC28: a cursor that is not JSON makes the read reject", async () => {
    const s = setup();
    await expect(read(MAIN, "{oops", s)).rejects.toThrow();
  });
});

describe("the Codex reader's failures and shutdown", () => {
  test("SC29: a missing codex binary rejects naming it, and a Claude read in the same process still succeeds", async () => {
    const dir = tempDir();
    cpSync(join(FIXTURES, "claude"), dir, { recursive: true });
    await expect(
      readSession({ agent: "codex", sessionId: MAIN }, undefined, {
        codexHome: dir,
        codexCommand: ["/nonexistent/codex"],
      }),
    ).rejects.toThrow(/nonexistent\/codex/);
    const claude = await readSession(
      { agent: "claude", sessionId: "f147591e-1ac3-448d-9c41-e5b581e62bfa" },
      undefined,
      { claudeDir: dir },
    );
    expect(claude.rows.entries.length).toBeGreaterThan(0);
  });

  test("SC29: closeSessionReaders ends the history process before it resolves", async () => {
    const s = setup();
    await read(MAIN, undefined, s);
    expect(running(s.marker)).toBe(true);
    await closeSessionReaders();
    expect(running(s.marker)).toBe(false);
  });

  test("SC29: a history process killed between two reads is replaced by the second read", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const pid = Number(
      Bun.spawnSync(["pgrep", "-f", s.marker]).stdout.toString().trim().split("\n")[0],
    );
    process.kill(pid, "SIGKILL");
    while (running(s.marker)) await Bun.sleep(20);
    await Bun.sleep(100);
    const second = await read(MAIN, first.cursor, s);
    expect(second.cursor).toBe(first.cursor);
    expect(running(s.marker)).toBe(true);
  });

  test("SC29: a -32601 answer to thread/turns/list asks to update the Codex CLI", async () => {
    const s = setup();
    process.env.FAKE_CODEX_UNSUPPORTED = "thread/turns/list";
    await expect(read(MAIN, undefined, s)).rejects.toThrow(/Update the Codex CLI/);
  });

  test("SC29: a process that only reads Claude sessions never starts the history process", async () => {
    const s = setup();
    const dir = tempDir();
    cpSync(join(FIXTURES, "claude"), dir, { recursive: true });
    await readSession(
      { agent: "claude", sessionId: "f147591e-1ac3-448d-9c41-e5b581e62bfa" },
      undefined,
      {
        claudeDir: dir,
        codexHome: s.dir,
        codexCommand: s.command,
      },
    );
    expect(running(s.marker)).toBe(false);
  });

  test("SC29: SessionRefSchema accepts the codex agent and a uuid id, and refuses pi and a path", () => {
    expect(SessionRefSchema.parse({ agent: "codex", sessionId: "x" }).agent).toBe("codex");
    expect(SessionRefSchema.safeParse({ agent: "pi", sessionId: "x" }).success).toBe(false);
    expect(SessionRefSchema.safeParse({ agent: "claude", sessionId: "../../../x" }).success).toBe(
      false,
    );
    expect(SessionRefSchema.parse({ agent: "codex", sessionId: MAIN }).sessionId).toBe(MAIN);
  });
});
