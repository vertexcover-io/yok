import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_MIGRATIONS } from "./db.ts";
import type { ISessionStore, SessionRowsInput } from "./session-store.ts";
import { memorySessionStore, openSessionStore, openStorage } from "./storage.ts";

const homes: string[] = [];
const freshHome = (): string => {
  const home = join(mkdtempSync(join(tmpdir(), "yok-sessions-")), "home");
  homes.push(home);
  return home;
};
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(join(home, ".."), { recursive: true, force: true });
});

const at = (n: number): string => `2026-11-24T10:00:${String(n).padStart(2, "0")}.000Z`;

const entry = (lineNumber: number, lineUuid: string, trackId = "main") => ({
  id: `${lineUuid}-${lineNumber}-0`,
  lineUuid,
  subIndex: 0,
  trackId,
  lineNumber,
  timestamp: at(lineNumber),
  msgType: "message" as const,
  content: [{ type: "text", value: `line ${lineNumber}` }],
  sourceSchemaVersion: 1,
});

// A call on line 2, its result on line 3, a second call with no result yet on line 4.
const sessionRows = (uuid = "u"): SessionRowsInput => {
  const t = (id: string): string => `${uuid}-${id}`;
  const entries = [
    entry(1, `${uuid}1`),
    { ...entry(2, `${uuid}2`), msgType: "toolCall" as const },
    { ...entry(3, `${uuid}3`), msgType: "toolResult" as const },
    { ...entry(4, `${uuid}4`), msgType: "toolCall" as const },
    entry(1, `${uuid}5`, "agent:a1"),
  ];
  const [, call, result, open] = entries;
  return {
    log: {
      source: "/tmp/s1.jsonl",
      model: "opus",
      startedAt: at(1),
      lastMessageAt: at(4),
      title: "Fixture",
      cost: { totalUsd: 1.5, byModel: { opus: 1.5 } },
    },
    entries,
    raw: entries.map((e, index) => ({
      trackId: e.trackId,
      lineNumber: e.lineNumber,
      byteOffset: index * 10,
      size: 3,
      data: new Uint8Array([1, 2, 3]),
    })),
    toolCalls: [
      { toolId: t("t1"), entryId: call?.id ?? "", toolName: "Bash", toolInput: { command: "ls" } },
      { toolId: t("t2"), entryId: open?.id ?? "", toolName: "Read", toolInput: null },
    ],
    toolResults: [{ toolId: t("t1"), entryId: result?.id ?? "", result: "ok", status: "success" }],
    tokenUsage: [
      { entryId: call?.id ?? "", input: 2, output: 3, cacheRead: 4, cacheWrite: 5, thinking: 0 },
    ],
    subagents: [{ agentId: "a1", agentType: "general-purpose", description: "first" }],
  };
};

const link = async (store: ISessionStore, id = "s1", runId = "r1"): Promise<void> =>
  store.linkLog({ id, runId, agent: "claude" });

describe("session store", () => {
  test("SC7: a saved session reads back whole, saving twice stores nothing twice, and the first start stands", async () => {
    const store = memorySessionStore();
    await link(store);
    await link(store);
    expect((await store.liveLogs()).map((log) => log.id)).toEqual(["s1"]);

    const rows = sessionRows();
    await store.save("s1", rows, "C");
    await store.save("s1", rows, "C");
    const second: SessionRowsInput = {
      ...rows,
      log: { lastMessageAt: at(9) },
      entries: [],
      raw: [],
      toolCalls: [],
      toolResults: [],
      tokenUsage: [
        {
          entryId: rows.tokenUsage[0]?.entryId ?? "",
          input: 20,
          output: 3,
          cacheRead: 4,
          cacheWrite: 5,
          thinking: 0,
        },
      ],
      subagents: [{ agentId: "a1", description: "changed" }],
    };
    await store.save("s1", second, "C2");
    const raws = await store.listForRun("r1");
    expect(raws[0]?.startedAt).toBe(at(1));
    expect(raws[0]?.lastMessageAt).toBe(at(9));
    expect(raws[0]?.title).toBe("Fixture");
    expect(raws[0]).not.toHaveProperty("cursor");

    const detail = await store.readLog("r1", "s1");
    expect(detail?.messages).toHaveLength(5);
    expect(detail?.messages.map((m) => `${m.trackId}:${m.lineNumber}`)).toEqual([
      "agent:a1:1",
      "main:1",
      "main:2",
      "main:3",
      "main:4",
    ]);
    expect(detail?.tokenUsage).toEqual([
      {
        entryId: rows.tokenUsage[0]?.entryId ?? "",
        input: 20,
        output: 3,
        cacheRead: 4,
        cacheWrite: 5,
        thinking: 0,
      },
    ]);
    expect(detail?.subagents).toEqual([
      expect.objectContaining({
        agentId: "a1",
        agentType: "general-purpose",
        description: "changed",
      }),
    ]);
    const [done, open] = detail?.toolCalls ?? [];
    expect(done).toMatchObject({
      toolId: "u-t1",
      result: "ok",
      status: "success",
      resultAt: at(3),
    });
    expect(open).toMatchObject({ toolId: "u-t2", result: null, status: null, resultAt: null });
    expect(JSON.stringify(detail)).not.toContain('"data"');
    expect(JSON.stringify(detail)).not.toContain("cursor");
  });

  test("SC7: 500 entries saved at once all read back, and a batch with one bad row stores none of its rows and keeps the cursor", async () => {
    const store = memorySessionStore();
    await link(store);
    const many = Array.from({ length: 500 }, (_, index) => entry(index + 1, `m${index}`));
    await store.save(
      "s1",
      {
        ...sessionRows(),
        entries: many,
        raw: [],
        toolCalls: [],
        toolResults: [],
        tokenUsage: [],
        subagents: [],
      },
      "C",
    );
    expect((await store.readLog("r1", "s1"))?.messages).toHaveLength(500);

    const bad: SessionRowsInput = {
      ...sessionRows("b"),
      tokenUsage: [
        { entryId: "b2-2-0", input: -1, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 },
      ],
    };
    await expect(store.save("s1", bad, "D")).rejects.toThrow();
    const detail = await store.readLog("r1", "s1");
    expect(detail?.messages).toHaveLength(500);
    expect((await store.liveLogs())[0]?.cursor).toBe("C");
  });

  test("SC8: a line another session of the same run holds is stored once; another run stores it", async () => {
    const store = memorySessionStore();
    await link(store, "s1", "r1");
    await link(store, "s2", "r1");
    await link(store, "s3", "r2");
    const first = sessionRows("same");
    await store.save("s1", first, "C");
    const copy: SessionRowsInput = {
      ...sessionRows("same"),
      entries: [
        ...first.entries.slice(0, 1).map((e) => ({ ...e, id: `${e.id}-copy` })),
        { ...entry(9, "fresh"), id: "fresh-id" },
      ],
      raw: [
        { trackId: "main", lineNumber: 1, size: 1, data: new Uint8Array([1]) },
        { trackId: "main", lineNumber: 9, size: 1, data: new Uint8Array([1]) },
      ],
      toolCalls: [],
      toolResults: [],
      tokenUsage: [],
      subagents: [],
    };
    await store.save("s2", copy, "C");
    await store.save(
      "s3",
      { ...copy, entries: copy.entries.map((e) => ({ ...e, id: `s3-${e.id}` })) },
      "C",
    );
    const ids = async (run: string, log: string) =>
      (await store.readLog(run, log))?.messages.map((m) => m.lineUuid);
    expect(await ids("r1", "s2")).toEqual(["fresh"]);
    expect(await ids("r1", "s1")).toContain("same1");
    expect(await ids("r2", "s3")).toEqual(["same1", "fresh"]);
  });

  test("SC9: removing a run's sessions clears every table for it, leaves another run alone, and a save after removal stores nothing", async () => {
    const home = freshHome();
    const store = openSessionStore(home);
    await link(store, "s1", "r1");
    await link(store, "s2", "r1");
    await link(store, "s3", "r2");
    await store.save("s1", sessionRows("a"), "C");
    await store.save("s2", sessionRows("b"), "C");
    await store.save("s3", sessionRows("c"), "C");
    const before = await store.readLog("r2", "s3");

    await store.removeForRun("r1");
    expect(await store.listForRun("r1")).toEqual([]);
    expect(await store.readLog("r2", "s3")).toEqual(before);
    await store.save("s1", sessionRows("a"), "D");
    expect(await store.listForRun("r1")).toEqual([]);
    await store.close();

    const db = new Database(join(home, "sessions.db"), { readonly: true });
    const count = (table: string): number =>
      db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0;
    const logs = db.query<{ id: string }, []>("SELECT id FROM session_logs").all();
    expect(logs).toEqual([{ id: "s3" }]);
    expect(count("session_entries")).toBe(5);
    expect(count("session_raw")).toBe(5);
    expect(count("tool_calls")).toBe(2);
    expect(count("tool_results")).toBe(1);
    expect(count("token_usage")).toBe(1);
    expect(count("subagents")).toBe(1);
    db.close();
  });
});

describe("sessions.db", () => {
  test("SC10: it opens owner-only with its own migrations, refuses a newer file naming it, and yok.db's open never creates it", async () => {
    const home = freshHome();
    const store = openSessionStore(home);
    await store.close();
    expect(statSync(join(home, "sessions.db")).mode & 0o777).toBe(0o600);
    const db = new Database(join(home, "sessions.db"), { readonly: true });
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(
      SESSION_MIGRATIONS.length,
    );
    db.close();

    const other = freshHome();
    mkdirSync(other, { recursive: true });
    const newer = new Database(join(other, "sessions.db"), { create: true });
    newer.run(`PRAGMA user_version = ${SESSION_MIGRATIONS.length + 1}`);
    newer.close();
    expect(() => openSessionStore(other)).toThrow("sessions.db was written by a newer yok");

    const third = freshHome();
    const storage = openStorage(third);
    await storage.close();
    expect(await Bun.file(join(third, "sessions.db")).exists()).toBe(false);
  });

  test("SC10: the schema refuses an unknown agent, status or entry type", async () => {
    const home = freshHome();
    await openSessionStore(home).close();
    const db = new Database(join(home, "sessions.db"));
    const insertLog = (agent: string, status: string) =>
      db.run(
        "INSERT INTO session_logs (id, run_id, agent, status, created_at) VALUES (?, 'r', ?, ?, 'x')",
        [`l-${agent}-${status}`, agent, status],
      );
    expect(() => insertLog("pi", "live")).toThrow("session_logs_agent");
    expect(() => insertLog("claude", "open")).toThrow("session_logs_status");
    insertLog("claude", "live");
    expect(() =>
      db.run(
        "INSERT INTO session_entries (id, log_id, line_uuid, sub_index, track_id, line_number, msg_type, source_schema_version) VALUES ('e', 'l-claude-live', 'u', 0, 'main', 1, 'x', 1)",
      ),
    ).toThrow("session_entries_type");
    db.close();
  });
});
