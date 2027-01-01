import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "./contracts.ts";
import { openDatabase, SESSION_MIGRATIONS } from "./db.ts";
import type { ISessionStore, SessionRowsInput } from "./session-store.ts";
import {
  memorySessionStore,
  openSessionStore,
  openSessionStoreReadOnly,
  openStorage,
} from "./storage.ts";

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

const entry = (lineNumber: number, lineUuid: string, agentId = "main") => ({
  id: `${lineUuid}-${lineNumber}-0`,
  lineUuid,
  subIndex: 0,
  agentId,
  lineNumber,
  timestamp: at(lineNumber),
  msgType: "message" as const,
  role: "user" as const,
  content: [{ type: "text", value: `line ${lineNumber}` }],
  sourceSchemaVersion: 1,
});
const tokens = (output: number, input = 2) => ({
  input,
  output,
  cacheRead: 4,
  cacheWrite: 5,
  thinking: 0,
});

// A reply on line 2 whose call is on line 2 and result on line 3, a second call with no result yet
// on line 4, and a subagent's line.
const sessionRows = (uuid = "u"): SessionRowsInput => {
  const t = (id: string): string => `${uuid}-${id}`;
  const response = t("resp");
  const entries = [
    entry(1, `${uuid}1`),
    {
      ...entry(2, `${uuid}2`),
      msgType: "toolCall" as const,
      role: "agent" as const,
      responseId: response,
    },
    {
      ...entry(3, `${uuid}3`),
      msgType: "toolResult" as const,
      role: "tool" as const,
      details: {
        callId: t("t1"),
        metadata: { type: "answers", answers: { "Q?": { answer: "A" } } },
      },
    },
    {
      ...entry(4, `${uuid}4`),
      msgType: "toolCall" as const,
      role: "agent" as const,
      responseId: response,
    },
    entry(1, `${uuid}5`, "a1"),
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
    raw: entries.map((e) => ({ lineUuid: e.lineUuid, data: new Uint8Array([1, 2, 3]) })),
    toolCalls: [
      { toolId: t("t1"), entryId: call?.id ?? "", toolName: "Bash", toolInput: { command: "ls" } },
      { toolId: t("t2"), entryId: open?.id ?? "", toolName: "Read", toolInput: null },
    ],
    toolResults: [{ toolId: t("t1"), entryId: result?.id ?? "", result: "ok", status: "success" }],
    responses: [
      {
        id: response,
        agentId: "main",
        nativeId: `msg_${uuid}`,
        model: "opus",
        startedAt: at(2),
        endedAt: at(4),
        tokens: tokens(3),
      },
    ],
    subagents: [{ agentId: "a1", agentType: "general-purpose", description: "first" }],
  };
};
const nothing = {
  entries: [],
  raw: [],
  toolCalls: [],
  toolResults: [],
  responses: [],
  subagents: [],
} as const;

const link = async (store: ISessionStore, id = "s1", runId = "r1"): Promise<void> =>
  store.linkLog({ id, runId, agent: "claude" });

describe("session store", () => {
  test("a log read for a screen ends long texts, leaves out a picture's data and the entry's copy of a result, and keeps the rest", async () => {
    const store = memorySessionStore();
    await link(store);
    const rows = sessionRows();
    const picture = { type: "image", source: { type: "base64", data: "A".repeat(500) } };
    const result = [
      { type: "text", text: "x".repeat(30) },
      { type: "text", text: "short" },
      picture,
    ];
    const toolResults = rows.toolResults.map((row) => ({
      ...row,
      result: [...result, "plain", 7],
    }));
    await store.save("s1", { ...rows, toolResults }, "C");

    const whole = await store.readLog("r1", "s1");
    const cut = await store.readLog("r1", "s1", 10);
    expect(whole?.toolCalls[0]?.result).toEqual([...result, "plain", 7]);
    expect(cut?.toolCalls[0]?.result).toEqual([
      { type: "text", text: `${"x".repeat(10)}\n… (20 more characters)` },
      { type: "text", text: "short" },
      { type: "image" },
      "plain",
      7,
    ]);
    const others = (detail: typeof cut) => detail?.toolCalls.map(({ result: _, ...call }) => call);
    expect(others(cut)).toEqual(others(whole));
    const withoutDetails = whole?.entries.map((entry) =>
      entry.msgType === "toolResult" ? { ...entry, details: null } : entry,
    );
    expect(cut?.entries).toEqual(withoutDetails);

    const cutOf = async (stored: JsonValue): Promise<unknown> => {
      const other = memorySessionStore();
      await link(other);
      const toolResults = rows.toolResults.map((row) => ({ ...row, result: stored }));
      await other.save("s1", { ...rows, toolResults }, "C");
      return (await other.readLog("r1", "s1", 60))?.toolCalls[0]?.result;
    };
    expect(await cutOf("y".repeat(62))).toBe(`${"y".repeat(60)}\n… (2 more characters)`);
    // Codex wraps an MCP server's answer in an object
    const shot = { type: "image", data: "A".repeat(500), mimeType: "image/png" };
    expect(await cutOf({ content: [shot], isError: false })).toEqual({
      content: [{ type: "image" }],
      isError: false,
    });
    expect(await cutOf([{ type: "inputImage", imageUrl: "data:image/png;base64,AAAA" }])).toEqual([
      { type: "image" },
    ]);
    const long = await cutOf({ structured: "z".repeat(500) });
    expect(long).toStartWith('{"structured":"zzz');
    expect(String(long).length).toBeLessThan(100);
  });

  describe("what a session says and runs now", () => {
    const says = (line: number, value: string, from: Readonly<Record<string, string>> = {}) => ({
      ...entry(line, `m${line}`, from.agentId),
      role: from.role === "user" ? ("user" as const) : ("agent" as const),
      content: { type: from.type ?? "text", value },
    });
    const calls = (line: number, agentId = "main") => ({
      ...entry(line, `c${line}`, agentId),
      msgType: "toolCall" as const,
      role: "agent" as const,
      content: null,
    });
    const shell = (line: number, input: JsonValue, type = "shell") => ({
      toolId: `t${line}`,
      entryId: `c${line}-${line}-0`,
      toolName: "Bash",
      toolInput: input,
      metadata: { type, command: "bun test" },
    });
    const described = { command: "bun test", description: "Run the tests" };
    const readLatest = async (rows: Partial<SessionRowsInput>) => {
      const store = memorySessionStore();
      await link(store);
      await store.save("s1", { ...nothing, log: {}, ...rows }, "C");
      return store.readLatest("s1");
    };

    test("the main agent's messages come newest first, without its reasoning, its subagents' or the person's words", async () => {
      const entries = [
        says(1, "Reading the code"),
        says(2, "Running the tests"),
        says(3, "hm", { type: "reasoning" }),
        says(4, "Go on", { role: "user" }),
        says(5, "I am the helper", { agentId: "a1" }),
      ];
      expect((await readLatest({ entries })).messages).toEqual([
        "Running the tests",
        "Reading the code",
      ]);
    });

    test.each([
      [
        "a described command with no result yet",
        described,
        [],
        { description: "Run the tests", startedAt: at(2) },
      ],
      ["one with no description", { command: "bun test" }, [], null],
      [
        "one the agent has written past, as its session was closed",
        described,
        [says(3, "Back again")],
        null,
      ],
      ["one the person has written past", described, [says(3, "Go on", { role: "user" })], null],
      [
        "one a subagent writes beside",
        described,
        [says(3, "Hi", { agentId: "a1" })],
        { description: "Run the tests", startedAt: at(2) },
      ],
    ] as const)("%s", async (_label, input, after, command) => {
      const entries = [says(1, "Running"), calls(2), ...after];
      const latest = await readLatest({ entries, toolCalls: [shell(2, input)] });
      expect(latest.command).toEqual(command);
    });

    test("a command that has ended, a subagent's command and a tool that is no command are not running", async () => {
      const ended = {
        entries: [calls(2), { ...calls(3), msgType: "toolResult" as const, role: "tool" as const }],
        toolCalls: [shell(2, described)],
        toolResults: [
          { toolId: "t2", entryId: "c3-3-0", result: "ok", status: "success" as const },
        ],
      };
      expect((await readLatest(ended)).command).toBeNull();
      const helper = { entries: [calls(2, "a1")], toolCalls: [shell(2, described)] };
      expect((await readLatest(helper)).command).toBeNull();
      const task = { entries: [calls(2)], toolCalls: [shell(2, described, "other")] };
      expect((await readLatest(task)).command).toBeNull();
    });

    test("a session with no log yet says and runs nothing", async () => {
      expect(await memorySessionStore().readLatest("s9")).toEqual({ messages: [], command: null });
    });
  });

  test("SC7: a saved session reads back whole, saving twice stores nothing twice, and the first start stands", async () => {
    const store = memorySessionStore();
    await link(store);
    await link(store);
    expect((await store.liveLogs()).map((log) => log.id)).toEqual(["s1"]);

    const rows = sessionRows();
    await store.save("s1", rows, "C");
    await store.save("s1", rows, "C");
    await store.save(
      "s1",
      {
        ...nothing,
        log: { lastMessageAt: at(9) },
        subagents: [{ agentId: "a1", description: "changed" }],
      },
      "C2",
    );
    const listed = await store.listForRun("r1");
    expect(listed[0]?.startedAt).toBe(at(1));
    expect(listed[0]?.lastMessageAt).toBe(at(9));
    expect(listed[0]?.title).toBe("Fixture");
    expect(listed[0]).not.toHaveProperty("cursor");

    const detail = await store.readLog("r1", "s1");
    expect(detail?.entries.map((e) => `${e.agentId}:${e.lineNumber}:${e.role}`)).toEqual([
      "a1:1:user",
      "main:1:user",
      "main:2:agent",
      "main:3:tool",
      "main:4:agent",
    ]);
    expect(detail?.entries.filter((e) => e.responseId === "u-resp")).toHaveLength(2);
    expect(detail?.responses).toEqual([
      {
        id: "u-resp",
        agentId: "main",
        nativeId: "msg_u",
        model: "opus",
        startedAt: at(2),
        endedAt: at(4),
        tokens: tokens(3),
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
      resultMetadata: { type: "answers", answers: { "Q?": { answer: "A" } } },
    });
    expect(open).toMatchObject({
      toolId: "u-t2",
      result: null,
      status: null,
      resultAt: null,
      resultMetadata: null,
    });
    expect(JSON.stringify(detail)).not.toContain('"data"');
    expect(JSON.stringify(detail)).not.toContain("cursor");
  });

  test("SC7: a later report of a call keeps the larger output count, fills the agent's id, and widens the span; a call with no count reads back null", async () => {
    const store = memorySessionStore();
    await link(store);
    const report = (over: object) => ({
      ...nothing,
      log: {},
      responses: [{ id: "r", agentId: "main", ...over }],
    });
    await store.save("s1", report({ startedAt: at(5), endedAt: at(5) }), "C1");
    expect((await store.readLog("r1", "s1"))?.responses[0]?.tokens).toBeNull();
    await store.save(
      "s1",
      report({ startedAt: at(6), endedAt: at(6), nativeId: "resp_1", tokens: tokens(9) }),
      "C2",
    );
    await store.save("s1", report({ startedAt: at(3), endedAt: at(4), tokens: tokens(1) }), "C3");
    expect((await store.readLog("r1", "s1"))?.responses).toEqual([
      {
        id: "r",
        agentId: "main",
        nativeId: "resp_1",
        model: null,
        startedAt: at(3),
        endedAt: at(6),
        tokens: tokens(9),
      },
    ]);
  });

  test("SC1: each save raises the session's revision by one, a save that only adds a call's token count included, while end and reopen leave it", async () => {
    const store = memorySessionStore();
    await link(store);
    const revision = async () => (await store.listForRun("r1"))[0]?.revision;
    expect(await revision()).toBe(0);

    const rows = sessionRows();
    const uncounted = { ...rows, responses: rows.responses.map(({ tokens: _, ...r }) => r) };
    await store.save("s1", uncounted, "C1");
    expect(await revision()).toBe(1);
    await store.save("s1", rows, "C2");
    expect(await revision()).toBe(2);
    expect((await store.readLog("r1", "s1"))?.responses[0]?.tokens).toEqual(tokens(3));

    await store.end("s1");
    await store.reopen("s1");
    expect(await revision()).toBe(2);
  });

  test("SC7: 500 entries saved at once all read back, and a batch with one bad row stores none of its rows and keeps the cursor", async () => {
    const store = memorySessionStore();
    await link(store);
    const many = Array.from({ length: 500 }, (_, index) => entry(index + 1, `m${index}`));
    await store.save("s1", { ...sessionRows(), ...nothing, entries: many }, "C");
    expect((await store.readLog("r1", "s1"))?.entries).toHaveLength(500);

    const bad: SessionRowsInput = {
      ...sessionRows("b"),
      responses: [{ id: "b-resp", agentId: "main", tokens: { ...tokens(1), input: -1 } }],
    };
    await expect(store.save("s1", bad, "D")).rejects.toThrow();
    expect((await store.readLog("r1", "s1"))?.entries).toHaveLength(500);
    expect((await store.liveLogs())[0]?.cursor).toBe("C");
  });

  test("SC8: a line another session of the same run holds is stored once, with the call only it points at; another run stores it", async () => {
    const store = memorySessionStore();
    await link(store, "s1", "r1");
    await link(store, "s2", "r1");
    await link(store, "s3", "r2");
    const first = sessionRows("same");
    await store.save("s1", first, "C");
    const copied = first.entries[1];
    const copy: SessionRowsInput = {
      ...sessionRows("same"),
      ...nothing,
      entries: [
        ...(copied === undefined ? [] : [{ ...copied, id: `${copied.id}-copy` }]),
        { ...entry(9, "fresh"), id: "fresh-id" },
      ],
      raw: [
        { lineUuid: "same2", data: new Uint8Array([1]) },
        { lineUuid: "fresh", data: new Uint8Array([1]) },
      ],
      responses: first.responses,
    };
    await store.save("s2", copy, "C");
    await store.save(
      "s3",
      { ...copy, entries: copy.entries.map((e) => ({ ...e, id: `s3-${e.id}` })) },
      "C",
    );
    const lines = async (run: string, session: string) =>
      (await store.readLog(run, session))?.entries.map((e) => e.lineUuid);
    expect(await lines("r1", "s2")).toEqual(["fresh"]);
    expect((await store.readLog("r1", "s2"))?.responses).toEqual([]);
    expect(await lines("r1", "s1")).toContain("same2");
    expect(await lines("r2", "s3")).toEqual(["same2", "fresh"]);
  });

  test("SC8: a line read again replaces its raw copy, and a tool result of another session is never joined to this one's call", async () => {
    const home = freshHome();
    const store = openSessionStore(home);
    await link(store, "s1", "r1");
    await link(store, "s2", "r1");
    await store.save("s1", sessionRows("a"), "C");
    await store.save(
      "s1",
      { ...nothing, log: {}, raw: [{ lineUuid: "a1", data: new Uint8Array([9]) }] },
      "C2",
    );
    // s2 reuses s1's tool id for its own result
    const other = sessionRows("b");
    await store.save(
      "s2",
      {
        ...other,
        toolResults: [
          {
            ...(other.toolResults[0] ?? { entryId: "", status: "success", result: null }),
            toolId: "a-t2",
          },
        ],
      },
      "C",
    );
    expect(
      (await store.readLog("r1", "s1"))?.toolCalls.find((c) => c.toolId === "a-t2")?.status,
    ).toBeNull();
    await store.close();
    const db = new Database(join(home, "sessions.db"), { readonly: true });
    const data = db
      .query<{ data: Uint8Array }, []>(
        "SELECT data FROM session_raw WHERE session_id = 's1' AND line_uuid = 'a1'",
      )
      .get()?.data;
    expect([...(data ?? [])]).toEqual([9]);
    db.close();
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
    const left = db.query<{ session_id: string }, []>("SELECT session_id FROM sessions").all();
    expect(left).toEqual([{ session_id: "s3" }]);
    expect(count("session_entries")).toBe(5);
    expect(count("session_raw")).toBe(5);
    expect(count("tool_calls")).toBe(2);
    expect(count("tool_results")).toBe(1);
    expect(count("agent_responses")).toBe(1);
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
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM sync_from").get()?.n).toBe(1);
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

  test("SC2: a sessions.db written before the revision column opens with its session at revision 0 and every other field kept", async () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    const old = openDatabase(join(home, "sessions.db"), SESSION_MIGRATIONS.slice(0, 1));
    old.run(
      "INSERT INTO sessions (session_id, run_id, agent, status, title, last_message_at, created_at) VALUES ('s1', 'r1', 'claude', 'ended', 'Old', ?, ?)",
      [at(4), at(1)],
    );
    old.close();

    const store = openSessionStore(home);
    const [session] = await store.listForRun("r1");
    await store.close();
    expect(session).toMatchObject({
      id: "s1",
      agent: "claude",
      status: "ended",
      title: "Old",
      lastMessageAt: at(4),
      createdAt: at(1),
      revision: 0,
    });
  });

  test("SC10: the schema refuses an unknown agent, status, entry type or role", async () => {
    const home = freshHome();
    await openSessionStore(home).close();
    const db = new Database(join(home, "sessions.db"));
    const insertSession = (agent: string, status: string) =>
      db.run(
        "INSERT INTO sessions (session_id, run_id, agent, status, created_at) VALUES (?, 'r', ?, ?, 'x')",
        [`l-${agent}-${status}`, agent, status],
      );
    expect(() => insertSession("pi", "live")).toThrow("sessions_agent");
    expect(() => insertSession("claude", "open")).toThrow("sessions_status");
    insertSession("claude", "live");
    const insertEntry = (type: string, role: string) =>
      db.run(
        "INSERT INTO session_entries (id, session_id, line_uuid, sub_index, agent_id, line_number, msg_type, role, source_schema_version) VALUES (?, 'l-claude-live', ?, 0, 'main', 1, ?, ?, 1)",
        [`e-${type}-${role}`, `u-${type}-${role}`, type, role],
      );
    expect(() => insertEntry("x", "user")).toThrow("session_entries_type");
    expect(() => insertEntry("message", "assistant")).toThrow("session_entries_role");
    insertEntry("message", "harness");
    db.close();
  });
});

describe("read-only sessions.db", () => {
  const message = (n: number, value: string) => ({
    ...entry(n, `m${n}`),
    content: { type: "text", value },
  });
  const say = (entries: readonly ReturnType<typeof message>[]): SessionRowsInput => ({
    ...nothing,
    log: {},
    entries,
  });

  test("SC9505: a missing sessions.db opens as null and stays missing", () => {
    const home = freshHome();
    mkdirSync(home, { recursive: true });
    expect(openSessionStoreReadOnly(home)).toBeNull();
    expect(existsSync(join(home, "sessions.db"))).toBe(false);
  });

  test("SC9505: search finds the run's literal words only, honours its limit after skipping reasoning and the JSON wrapper; the store refuses writes and changes nothing", async () => {
    const home = freshHome();
    const writer = openSessionStore(home);
    await link(writer, "s1", "r-7");
    await writer.save(
      "s1",
      say([
        message(1, "50%_off price"),
        message(2, "50Xoff"),
        message(3, "intro\na Value here"),
        { ...message(4, ""), content: { type: "reasoning", value: "the text it thought" } },
        message(5, "the text it wrote"),
      ]),
      "C",
    );
    await link(writer, "s9", "r-8");
    await writer.save("s9", say([{ ...message(1, "50%_off"), id: "other" }]), "C");
    await writer.close();
    const pragmas = () => {
      const db = new Database(join(home, "sessions.db"), { readonly: true });
      const values = ["user_version", "journal_mode"].map((name) =>
        db.query(`PRAGMA ${name}`).get(),
      );
      db.close();
      return values;
    };
    const before = pragmas();

    const store = openSessionStoreReadOnly(home);
    if (store === null) throw new Error("expected a store");
    expect(await store.search("r-7", "50%_off", 10)).toEqual([
      { sessionId: "s1", at: at(1), role: "user", line: "50%_off price" },
    ]);
    expect(await store.search("r-7", "value", 10)).toEqual([
      { sessionId: "s1", at: at(3), role: "user", line: "a Value here" },
    ]);
    expect(await store.search("r-7", "50", 1)).toHaveLength(1);
    expect(await store.search("r-7", "text", 1)).toEqual([
      { sessionId: "s1", at: at(5), role: "user", line: "the text it wrote" },
    ]);
    await expect(store.linkLog({ id: "s2", runId: "r-7", agent: "claude" })).rejects.toThrow(
      "readonly",
    );
    await store.close();
    expect(pragmas()).toEqual(before);
  });
});
