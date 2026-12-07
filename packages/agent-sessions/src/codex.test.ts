import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const responsesOf = (rows: SessionRows, agentId: string) =>
  rows.responses.filter((response) => response.agentId === agentId);
const tokensOf = (rows: SessionRows, agentId: string) =>
  responsesOf(rows, agentId)
    .toSorted((a, b) => (a.nativeId ?? "").localeCompare(b.nativeId ?? ""))
    .map((response) => response.tokens);
const recordLine = (responseId: string, input: number, cached: number, output: number): string =>
  `${JSON.stringify({ timestamp: "2026-11-24T12:05:00.000Z", type: "token_usage_record", payload: { response_id: responseId, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } })}\n`;

describe("readSession on a Codex session", () => {
  test("SC27: a first read returns messages with who wrote each, paired tool calls, and subagents with their entries", async () => {
    const s = setup();
    const { rows } = await read(MAIN, undefined, s);

    const main = rows.entries.filter((e) => e.agentId === "main");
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
    // the environment block Codex hands the model, the typed prompt, a hook's injection
    expect(main.map((e) => e.role)).toEqual([
      "harness",
      "user",
      "harness",
      "agent",
      "agent",
      "agent",
      "tool",
      "agent",
      "tool",
      "agent",
      "tool",
      "harness",
      "agent",
      "harness",
    ]);

    const calls = rows.toolCalls.map((c) => c.toolId);
    expect(new Set(calls).size).toBe(calls.length);
    expect(rows.toolResults.map((r) => r.toolId).sort()).toEqual([...calls].sort());
    expect(rows.toolCalls.map((c) => c.toolName).sort()).toEqual([
      "commandExecution",
      "fileChange",
      "spawnAgent",
      "spawnAgent",
    ]);

    expect(rows.entries.filter((e) => e.agentId === SUB).length).toBeGreaterThan(0);
    expect(rows.entries.filter((e) => e.agentId === SUB2).length).toBeGreaterThan(0);
    const mainSpawn = rows.toolCalls.find(
      (c) =>
        c.toolName === "spawnAgent" &&
        rows.entries.find((e) => e.id === c.entryId)?.agentId === "main",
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
    expect(rows.entries.filter((e) => e.agentId === child).map((e) => e.msgType)).toEqual([
      "message",
      "turnEvent",
    ]);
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

  test("SC27: each token_usage_record is one response with cached input split out, and a token_count line adds none", async () => {
    const s = setup();
    const { rows } = await read(MAIN, undefined, s);
    expect(tokensOf(rows, "main")).toEqual([
      { input: 50, output: 20, cacheRead: 30, cacheWrite: 3, thinking: 5 },
      { input: 100, output: 40, cacheRead: 20, cacheWrite: 0, thinking: 10 },
      { input: 0, output: 5, cacheRead: 40, cacheWrite: 0, thinking: 0 },
    ]);
    expect(
      responsesOf(rows, "main")
        .map((r) => r.nativeId)
        .sort(),
    ).toEqual(["resp_1", "resp_2", "resp_3"]);
    expect(responsesOf(rows, SUB).map((r) => r.nativeId)).toEqual(["resp_s1"]);
    expect(rows.log.tokensUnavailable).toBeUndefined();
  });

  test("SC27: reasoning and reply items point to the call that wrote them; tool items and a call with no item stay apart", async () => {
    const s = setup();
    const { rows } = await read(MAIN, undefined, s);
    const byNative = new Map(rows.responses.map((r) => [r.nativeId, r.id]));
    const main = rows.entries.filter(
      (e) => e.agentId === "main" && e.msgType === "message" && e.role === "agent",
    );
    // r0 and r1 were written by one call, a1 by a later one
    expect(main.map((e) => e.responseId)).toEqual([
      byNative.get("resp_1"),
      byNative.get("resp_1"),
      byNative.get("resp_3"),
    ]);
    expect(rows.entries.filter((e) => e.responseId === byNative.get("resp_2"))).toEqual([]);
    expect(
      rows.entries.filter((e) => e.msgType === "toolCall").every((e) => e.responseId === undefined),
    ).toBe(true);
    const subReply = rows.entries.find(
      (e) => e.agentId === SUB && e.role === "agent" && e.msgType === "message",
    );
    expect(subReply?.responseId).toBe(byNative.get("resp_s1"));
  });

  test("SC27: a rollout with token_count lines and no token_usage_record marks the tokens unavailable, and the conversation still reads", async () => {
    const s = setup();
    const old = rolloutLines(s.dir).filter((l) => !l.includes("token_usage_record"));
    writeFileSync(join(s.dir, "rollout-main.jsonl"), `${old.join("\n")}\n`);
    const { rows } = await read(MAIN, undefined, s);
    expect(rows.log.tokensUnavailable).toMatch(/0\.153/);
    expect(responsesOf(rows, "main").every((r) => r.tokens === undefined)).toBe(true);
    expect(rows.entries.filter((e) => e.agentId === "main").length).toBeGreaterThan(0);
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
      responses: [],
      subagents: [],
    });
    expect(second.cursor).toBe(first.cursor);
    expect(second.changed).toBe(false);
  });

  test("SC27: a new turn and a new token record give only their rows, the reply points to its call, and the known subagent gets no second row", async () => {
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
      `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", id: "a2" } })}\n${recordLine("resp_4", 70, 10, 9)}`,
    );

    const second = await read(MAIN, first.cursor, s);
    expect(second.rows.entries.map((e) => e.msgType)).toEqual(["message", "turnEvent"]);
    const [response] = second.rows.responses.filter((r) => r.nativeId === "resp_4");
    expect(response?.tokens).toEqual({
      input: 60,
      output: 9,
      cacheRead: 10,
      cacheWrite: 0,
      thinking: 0,
    });
    expect(second.rows.entries[0]?.responseId).toBe(response?.id);
    expect(second.rows.subagents).toEqual([]);
  });

  test("SC27: a subagent thread updated while the main thread is idle moves the log's lastMessageAt to its time", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const history = loadHistory(s.dir);
    const sub = history.threads[SUB];
    if (sub === undefined) throw new Error("fixture lost its subagent thread");
    sub.thread.updatedAt = 1700000300;
    saveHistory(s.dir, history);

    const second = await read(MAIN, first.cursor, s);
    expect(second.rows.log.lastMessageAt).toBe(new Date(1700000300 * 1000).toISOString());
  });

  test("SC27: a reply read before its token record lands on the response the record fills later", async () => {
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
      `${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", id: "a2" } })}\n`,
    );
    const early = await read(MAIN, first.cursor, s);
    const open = early.rows.responses;
    expect(open).toHaveLength(1);
    expect(open[0]?.tokens).toBeUndefined();

    appendFileSync(join(s.dir, "rollout-main.jsonl"), recordLine("resp_4", 7, 0, 1));
    const late = await read(MAIN, early.cursor, s);
    expect(late.rows.responses.map((r) => [r.id, r.nativeId])).toEqual([[open[0]?.id, "resp_4"]]);
  });

  test("SC27: a complete rollout line that does not parse is skipped, and the records after it still come", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    appendFileSync(
      join(s.dir, "rollout-main.jsonl"),
      `{"type":"token_usage_record","payload":{"response_id":\n${recordLine("resp_ok", 5, 0, 2)}`,
    );
    const next = await read(MAIN, first.cursor, s);
    expect(next.rows.responses.map((r) => r.nativeId)).toEqual(["resp_ok"]);
    const after = await read(MAIN, next.cursor, s);
    expect(after.changed).toBe(false);
  });

  test("SC27: a call whose items and record arrive over three reads stays one response", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const grow = (at: number, items: Item[], rollout: string): void => {
      const history = loadHistory(s.dir);
      const main = history.threads[MAIN];
      if (main === undefined) throw new Error("fixture lost its main thread");
      main.thread.updatedAt = at;
      if (!main.turns.some((t) => t.id === "t2")) main.turns.push(turn("t2", "inProgress"));
      main.items.push(...items);
      saveHistory(s.dir, history);
      appendFileSync(join(s.dir, "rollout-main.jsonl"), rollout);
    };
    const itemLine = (type: string, id: string): string =>
      `${JSON.stringify({ type: "response_item", payload: { type, id, ...(type === "message" ? { role: "assistant" } : {}) } })}\n`;
    grow(
      1700000200,
      [
        {
          turnId: "t2",
          item: { id: "rX", type: "reasoning", summary: ["thinking"] },
          completedAtMs: 1700000150000,
        },
      ],
      itemLine("reasoning", "rX"),
    );
    const one = await read(MAIN, first.cursor, s);
    grow(1700000300, [message("t2", "mX")], itemLine("message", "mX"));
    const two = await read(MAIN, one.cursor, s);
    grow(1700000400, [], recordLine("resp_x", 9, 1, 3));
    const three = await read(MAIN, two.cursor, s);

    const ids = [...one.rows.entries, ...two.rows.entries]
      .filter((e) => e.role === "agent" && e.msgType === "message")
      .map((e) => e.responseId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(three.rows.responses.map((r) => [r.id, r.nativeId])).toEqual([[ids[0], "resp_x"]]);
  });

  test("SC27: a half-written last rollout line is no error, and its response comes once the line is finished", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    const full = recordLine("resp_9", 5, 0, 1);
    appendFileSync(join(s.dir, "rollout-main.jsonl"), full.slice(0, 60));
    const partial = await read(MAIN, first.cursor, s);
    expect(partial.rows.responses).toEqual([]);

    appendFileSync(join(s.dir, "rollout-main.jsonl"), full.slice(60));
    const done = await read(MAIN, partial.cursor, s);
    expect(tokensOf(done.rows, "main")).toEqual([
      { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, thinking: 0 },
    ]);
  });

  test("SC27: a rollout cut shorter is read again from its first line and keeps the first read's response ids", async () => {
    const s = setup();
    const first = await read(MAIN, undefined, s);
    writeFileSync(
      join(s.dir, "rollout-main.jsonl"),
      `${rolloutLines(s.dir).slice(0, 5).join("\n")}\n`,
    );
    const second = await read(MAIN, first.cursor, s);
    const idOf = (rows: SessionRows) =>
      responsesOf(rows, "main").find((r) => r.nativeId === "resp_1")?.id;
    expect(second.rows.responses.map((r) => r.nativeId)).toEqual(["resp_1"]);
    expect(idOf(second.rows)).toBe(idOf(first.rows));
  });

  test("SC27: a thread with no rollout path gives its entries, and its responses carry no tokens", async () => {
    const s = setup();
    const { rows } = await read(NO_PATH, undefined, s);
    expect(rows.entries.length).toBeGreaterThan(0);
    expect(rows.responses.every((r) => r.tokens === undefined)).toBe(true);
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
    expect(JSON.parse(second.cursor ?? "{}").threads[SCRIPTED].pending).toEqual([]);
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

  test("SC28: a cursor that is not JSON reads the session again from the start", async () => {
    const s = setup();
    const fresh = await read(MAIN, undefined, s);
    const again = await read(MAIN, "{oops", s);
    expect(again.rows.entries.map((e) => e.id)).toEqual(fresh.rows.entries.map((e) => e.id));
    expect(again.changed).toBe(true);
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
