import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { ZodError } from "zod";
import { readSession } from "./index.ts";
import { toRows } from "./rows.ts";

const FIXTURE = join(import.meta.dir, "fixtures/claude");
const SESSION_ID = "f147591e-1ac3-448d-9c41-e5b581e62bfa";
const SESSION = { agent: "claude", sessionId: SESSION_ID } as const;
const MAIN = `projects/-fixture/${SESSION_ID}.jsonl`;
const SUBAGENTS = `projects/-fixture/${SESSION_ID}/subagents`;
const AGENT_ID = "aplan-server-run-861b73159f005a63";

const folders: string[] = [];
const copyFixture = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agent-sessions-"));
  folders.push(dir);
  cpSync(FIXTURE, dir, { recursive: true });
  return dir;
};
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const mainLines = (dir: string): string[] =>
  readFileSync(join(dir, MAIN), "utf8").split("\n").slice(0, -1);
const entryLine = (lineNumber: number, uuid: string): string =>
  JSON.stringify({
    type: "user",
    uuid,
    sessionId: SESSION_ID,
    timestamp: "2026-11-24T12:00:00.000Z",
    message: { role: "user", content: `line ${lineNumber}` },
  });

describe("readSession on a Claude log", () => {
  test("SC1: a first read returns every uuid line as entries, tool calls paired with results, subagents, redacted secrets, compaction and the session's cost and title", async () => {
    const dir = copyFixture();
    const { rows } = await readSession(SESSION, undefined, { claudeDir: dir });
    const fileLines = mainLines(dir).map((line) => JSON.parse(line) as Record<string, unknown>);

    const withUuid = fileLines.filter((line) => typeof line.uuid === "string").length;
    const mainEntryLines = new Set(
      rows.entries.filter((e) => e.agentId === "main").map((e) => e.lineNumber),
    );
    expect(mainEntryLines.size).toBe(withUuid);
    expect(rows.entries.map((e) => e.subType)).not.toContain("api-request");
    expect(rows.entries.map((e) => e.subType)).not.toContain("queue-operation");

    const calls = rows.toolCalls.map((call) => call.toolId);
    expect(new Set(calls).size).toBe(calls.length);
    expect(rows.toolResults.map((r) => r.toolId).sort()).toEqual([...calls].sort());
    expect(rows.toolResults.filter((r) => r.status === "failure")).toHaveLength(1);

    const agentEntries = rows.entries.filter((e) => e.agentId === AGENT_ID);
    expect(agentEntries.length).toBeGreaterThan(0);
    expect(agentEntries.every((e) => e.agentId === AGENT_ID)).toBe(true);
    expect(rows.subagents).toHaveLength(1);
    expect(rows.subagents[0]).toMatchObject({
      agentId: AGENT_ID,
      description: "Plan test matrix: server-run",
    });

    const everything = JSON.stringify([
      rows.entries,
      rows.toolCalls,
      rows.raw.map((raw) => zstdDecompressSync(raw.data).toString("utf8")),
    ]);
    expect(everything).not.toContain("sk-fixture-not-real");
    expect(everything).not.toContain("fixture-token");
    expect(everything).toContain("[Redacted]");

    expect(rows.entries.filter((e) => e.msgType === "compaction")).toHaveLength(1);
    // every stored line has its raw copy, matched by line uuid
    const rawUuids = new Set(rows.raw.map((raw) => raw.lineUuid));
    expect(rows.entries.every((e) => rawUuids.has(e.lineUuid))).toBe(true);

    const reply = rows.entries.filter((e) => e.agentId === "main" && e.lineNumber >= 10);
    const replyLines = new Set(reply.filter((e) => e.lineNumber <= 14).map((e) => e.lineNumber));
    expect(replyLines.size).toBeGreaterThan(2);
    const line10 = reply.find((e) => e.lineNumber === 10)?.lineUuid;
    expect(rows.raw.filter((r) => r.lineUuid === line10)).toHaveLength(1);

    expect(rows.log.cost).toEqual({ totalUsd: 1.25, byModel: { "claude-opus-5-5": 1.25 } });
    expect(rows.log.title).toBe("Fixture session");
    const instructions = rows.entries.find((e) => e.subType === "instructions");
    expect(instructions?.msgType).toBe("custom");
    expect(instructions?.details).toBeDefined();
  });

  test("SC2: no change returns empty rows and the same cursor; appended lines come back alone", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    const same = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(same.rows.entries).toEqual([]);
    expect(same.cursor === first.cursor).toBe(true);

    const next = mainLines(dir).length + 1;
    appendFileSync(
      join(dir, MAIN),
      `${entryLine(next, "11111111-1111-4111-8111-111111111111")}\n${entryLine(next + 1, "22222222-2222-4222-8222-222222222222")}\n`,
    );
    const more = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(more.rows.entries.map((e) => e.lineNumber)).toEqual([next, next + 1]);
    expect(more.rows.raw).toHaveLength(2);
    expect(more.cursor).not.toBe(first.cursor);
  });

  test("a picture in a tool's answer is stored in the raw copy of its line alone, with the words beside it kept", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    const data = "iVBOR".repeat(200);
    const source = { type: "base64", media_type: "image/png", data };
    const line = {
      type: "user",
      uuid: "33333333-3333-4333-8333-333333333333",
      sessionId: SESSION_ID,
      timestamp: "2026-11-24T12:00:00.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t-shot",
            content: [
              { type: "text", text: "a shot" },
              { type: "image", source },
            ],
          },
        ],
      },
    };
    appendFileSync(join(dir, MAIN), `${JSON.stringify(line)}\n`);
    const { rows } = await readSession(SESSION, first.cursor, { claudeDir: dir });

    expect(rows.toolResults.map((row) => row.result)).toEqual([
      [
        { type: "text", text: "a shot" },
        { type: "image", source: { type: "base64", media_type: "image/png" } },
      ],
    ]);
    expect(JSON.stringify(rows.entries)).not.toContain("iVBOR");
    // the shapes Codex stores: an MCP server's answer in an object, and a dynamic tool's items
    const resultOf = (output: unknown) => {
      const record = {
        lineUuid: "44444444-4444-4444-8444-444444444444",
        lineNumber: 1,
        raw: {},
        messages: [
          {
            sessionId: SESSION_ID,
            source: "codex",
            trackId: "main",
            sourceSchemaVersion: 1,
            subIndex: 0,
            msgType: "toolResult",
            details: { callId: "c1", output, status: "success" },
          },
        ],
      } as const;
      return toRows(SESSION_ID, [record]).toolResults[0]?.result;
    };
    const mcp = { type: "image", data, mimeType: "image/png" };
    expect(resultOf({ content: [mcp], isError: false })).toEqual({
      content: [{ type: "image", mimeType: "image/png" }],
      isError: false,
    });
    expect(resultOf([{ type: "inputImage", imageUrl: `data:image/png;base64,${data}` }])).toEqual([
      { type: "inputImage" },
    ]);
    const [raw] = rows.raw.map((row) => zstdDecompressSync(row.data).toString("utf8"));
    expect(raw).toContain(data);
  });

  test("SC2: a file cut shorter than before is read again from its first line with the same entry ids", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    writeFileSync(join(dir, MAIN), `${mainLines(dir).slice(0, 10).join("\n")}\n`);
    const again = await readSession(SESSION, first.cursor, { claudeDir: dir });
    const mainIds = (rows: typeof first.rows) =>
      rows.entries.filter((e) => e.agentId === "main" && e.lineNumber <= 10).map((e) => e.id);
    expect(again.rows.entries.filter((e) => e.agentId === "main").length).toBeGreaterThan(0);
    expect(mainIds(again.rows)).toEqual(mainIds(first.rows));
  });

  test("SC2: a session with no file returns empty rows, no cursor and no change", async () => {
    const dir = copyFixture();
    const missing = { agent: "claude", sessionId: "no-such-session" } as const;
    const none = await readSession(missing, undefined, { claudeDir: dir });
    expect(none.rows.entries).toEqual([]);
    expect(none.cursor).toBeUndefined();
    expect(none.changed).toBe(false);
  });

  test("SC2: a session id that climbs out of the projects folder is refused, and its file is never read", async () => {
    const dir = copyFixture();
    writeFileSync(
      join(dir, "outside.jsonl"),
      `${entryLine(1, "11111111-1111-4111-8111-111111111111")}\n`,
    );
    const traversal = { agent: "claude", sessionId: "../../outside" } as const;
    // The session id is refused before any folder is listed; had the file been read, the call
    // would have resolved with its row.
    const refusal = await readSession(traversal, undefined, { claudeDir: dir }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ZodError);
    expect((refusal as ZodError).issues.map((issue) => issue.path)).toEqual([["sessionId"]]);
  });

  test("SC2: a line still being written is left for the next read, and bad lines are skipped", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    const next = mainLines(dir).length + 1;
    const half = entryLine(next, "33333333-3333-4333-8333-333333333333");
    appendFileSync(join(dir, MAIN), half);
    const partial = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(partial.rows.entries).toEqual([]);
    appendFileSync(join(dir, MAIN), "\n");
    const whole = await readSession(SESSION, partial.cursor, { claudeDir: dir });
    expect(whole.rows.entries.map((e) => e.lineNumber)).toEqual([next]);

    appendFileSync(
      join(dir, MAIN),
      `not json\n\n${entryLine(next + 3, "44444444-4444-4444-8444-444444444444")}\n`,
    );
    const skipped = await readSession(SESSION, whole.cursor, { claudeDir: dir });
    expect(skipped.rows.entries.map((e) => e.lineNumber)).toEqual([next + 3]);
  });

  test("SC2: a touched file with no new bytes returns empty rows and a new cursor; an unreadable cursor reads again from line 1", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    expect(first.changed).toBe(true);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, MAIN), later, later);
    const touched = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(touched.rows.entries).toEqual([]);
    expect(touched.cursor).not.toBe(first.cursor);
    expect(touched.changed).toBe(true);
    const unchanged = await readSession(SESSION, touched.cursor, { claudeDir: dir });
    expect(unchanged.changed).toBe(false);

    for (const bad of ["{oops", JSON.stringify({ agent: "claude", path: 1 })]) {
      const again = await readSession(SESSION, bad, { claudeDir: dir });
      expect(again.rows.entries.map((e) => e.id)).toEqual(first.rows.entries.map((e) => e.id));
      expect(again.changed).toBe(true);
    }
  });

  test("SC5: a sidecar written after the subagent's last line is still read, with no line read twice", async () => {
    const dir = copyFixture();
    const meta = join(dir, SUBAGENTS, `agent-${AGENT_ID}.meta.json`);
    const saved = readFileSync(meta, "utf8");
    rmSync(meta);
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    expect(first.rows.subagents[0]?.description).toBeUndefined();

    writeFileSync(meta, saved);
    const later = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(later.rows.subagents).toEqual([
      expect.objectContaining({ agentId: AGENT_ID, description: "Plan test matrix: server-run" }),
    ]);
    expect(later.rows.entries).toEqual([]);
    const again = await readSession(SESSION, later.cursor, { claudeDir: dir });
    expect(again.changed).toBe(false);
  });

  test("SC2: a later read starts at the byte after the last complete line, so an earlier line is never parsed again", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    const bytes = Buffer.byteLength(readFileSync(join(dir, MAIN), "utf8"));
    expect(JSON.parse(first.cursor ?? "{}").tracks.main.offset).toBe(bytes);

    // the bytes before the cursor are not read again: garbage there, an extra line break
    // included, changes nothing; a reader starting from line 1 would see every line shift
    const before = mainLines(dir).length;
    const content = readFileSync(join(dir, MAIN));
    content.fill(0x20, 0, 40);
    content[20] = 0x0a;
    writeFileSync(join(dir, MAIN), content);
    appendFileSync(join(dir, MAIN), `${entryLine(99, "66666666-6666-4666-8666-666666666666")}\n`);
    const next = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(next.rows.entries.map((e) => e.lineUuid)).toEqual([
      "66666666-6666-4666-8666-666666666666",
    ]);
    expect(next.rows.entries[0]?.lineNumber).toBe(before + 1);
  });

  test("SC3: a reply written over several lines is one response, with its tokens once and cache reads and writes apart, across reads", async () => {
    const dir = copyFixture();
    const whole = await readSession(SESSION, undefined, { claudeDir: dir });
    const lines = mainLines(dir);
    const reply = whole.rows.responses.filter((r) => r.tokens?.output === 1344);
    expect(reply).toEqual([
      expect.objectContaining({
        agentId: "main",
        nativeId: expect.stringMatching(/GQUYWx$/),
        tokens: expect.objectContaining({ input: 2, cacheRead: 198019, cacheWrite: 1610 }),
      }),
    ]);
    const blocks = whole.rows.entries.filter((e) => e.responseId === reply[0]?.id);
    expect(blocks.map((e) => e.lineNumber)).toEqual([10, 11, 12, 13, 14]);
    expect(blocks.every((e) => e.role === "agent")).toBe(true);
    const results = whole.rows.entries.filter((e) => e.msgType === "toolResult");
    expect(results.every((e) => e.role === "tool" && e.responseId === undefined)).toBe(true);

    writeFileSync(join(dir, MAIN), `${lines.slice(0, 10).join("\n")}\n`);
    const head = await readSession(SESSION, undefined, { claudeDir: dir });
    writeFileSync(join(dir, MAIN), `${lines.join("\n")}\n`);
    const tail = await readSession(SESSION, head.cursor, { claudeDir: dir });
    const across = [...head.rows.responses, ...tail.rows.responses].filter(
      (r) => r.tokens?.output === 1344,
    );
    expect(new Set(across.map((r) => r.id))).toEqual(new Set([reply[0]?.id ?? ""]));
    expect(tail.rows.entries.filter((e) => e.responseId === reply[0]?.id)).toHaveLength(4);
  });

  test("SC5: a subagent reads whatever its sidecar holds, a new subagent file is picked up, and a workflow journal is skipped", async () => {
    const dir = copyFixture();
    const meta = join(dir, SUBAGENTS, `agent-${AGENT_ID}.meta.json`);
    rmSync(meta);
    const noMeta = await readSession(SESSION, undefined, { claudeDir: dir });
    expect(noMeta.rows.entries.some((e) => e.agentId === AGENT_ID)).toBe(true);
    expect(noMeta.rows.subagents[0]?.description).toBeUndefined();
    expect(noMeta.rows.subagents[0]?.agentType).toBeUndefined();

    writeFileSync(meta, "not json");
    const badMeta = await readSession(SESSION, undefined, { claudeDir: dir });
    expect(badMeta.rows.subagents[0]?.agentType).toBeUndefined();

    const added = join(dir, SUBAGENTS, "agent-y.jsonl");
    writeFileSync(added, `${entryLine(1, "55555555-5555-4555-8555-555555555555")}\n`);
    mkdirSync(join(dir, SUBAGENTS, "workflows/w1"), { recursive: true });
    cpSync(added, join(dir, SUBAGENTS, "workflows/w1/journal.jsonl"));
    const next = await readSession(SESSION, noMeta.cursor, { claudeDir: dir });
    // the known subagent comes again because its sidecar appeared since; y is new
    expect(next.rows.subagents.map((s) => s.agentId)).toEqual([AGENT_ID, "y"]);
    expect(next.rows.entries.map((e) => e.agentId)).toEqual(["y"]);
  });
});

describe("readSession on the line shapes Claude Code writes", () => {
  const ID = "c0ffee00-0000-4000-8000-000000000001";
  const uuid = (n: number): string => `c0ffee00-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const at = "2026-11-24T12:00:00.000Z";
  const line = (n: number, fields: Record<string, unknown>): string =>
    JSON.stringify({ uuid: uuid(n), sessionId: ID, timestamp: at, ...fields });
  const said = (n: number, role: string, content: unknown, extra = {}): string =>
    line(n, { type: role, message: { role, content }, ...extra });

  const logOf = (lines: readonly string[], meta?: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "agent-sessions-shapes-"));
    folders.push(dir);
    mkdirSync(join(dir, "projects/-p"), { recursive: true });
    writeFileSync(join(dir, `projects/-p/${ID}.jsonl`), `${lines.join("\n")}\n`);
    if (meta !== undefined) {
      const subs = join(dir, `projects/-p/${ID}/subagents`);
      mkdirSync(subs, { recursive: true });
      writeFileSync(join(subs, "agent-s1.jsonl"), `${said(90, "user", "sub prompt")}\n`);
      writeFileSync(join(subs, "agent-s1.meta.json"), JSON.stringify(meta));
    }
    return readSession({ agent: "claude", sessionId: ID }, undefined, { claudeDir: dir });
  };

  test("each row says who wrote it: a person, the model, a tool, or the program running the model", async () => {
    const { rows } = await logOf([
      said(1, "user", "fix the bug"),
      said(2, "assistant", [{ type: "text", text: "on it" }], {}),
      said(3, "user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
      said(4, "user", "<system-reminder>be careful</system-reminder>", { isMeta: true }),
      said(5, "user", "report", { isMeta: true, origin: { kind: "peer", from: "a1" } }),
      line(6, { type: "attachment", attachment: { type: "date", date: "2026-11-24" } }),
    ]);
    expect(rows.entries.map((e) => [e.lineNumber, e.role, e.subType])).toEqual([
      [1, "user", undefined],
      [2, "agent", undefined],
      [3, "tool", undefined],
      [4, "harness", "systemReminder"],
      [5, "harness", "peer"],
      [6, "harness", "date"],
    ]);
  });

  test("another agent's message is never a person's, whatever its wording, and a subagent's prompt is its parent's", async () => {
    const { rows } = await logOf(
      [
        said(1, "user", "Another Claude session sent a message: done"),
        said(2, "user", [{ type: "text", text: '<agent-message from="a1"> report' }]),
        said(3, "user", '<teammate-message teammate_id="lead">go</teammate-message>'),
        line(4, {
          type: "attachment",
          attachment: { type: "queued_command", prompt: "report", origin: { kind: "peer" } },
        }),
      ],
      { agentType: "Explore" },
    );
    expect(rows.entries.map((e) => [e.agentId, e.role, e.subType])).toEqual([
      ["main", "harness", "peer"],
      ["main", "harness", "peer"],
      ["main", "harness", "peer"],
      ["main", "harness", "peer"],
      ["s1", "harness", "agentPrompt"],
    ]);
  });

  test("a tool result with no is_error is a success, and is_error true a failure", async () => {
    const { rows } = await logOf([
      said(1, "user", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
      said(2, "user", [{ type: "tool_result", tool_use_id: "t2", content: "x", is_error: true }]),
    ]);
    expect(rows.toolResults.map((r) => [r.toolId, r.status])).toEqual([
      ["t1", "success"],
      ["t2", "failure"],
    ]);
  });

  test("a question's result keeps the person's answers by question, with their notes; another result keeps none", async () => {
    const questions = [
      { question: "Which parts?", options: [{ label: "Server" }, { label: "Viewer" }] },
      { question: "How tested?", options: [{ label: "E2E" }] },
    ];
    const asked = said(1, "user", [{ type: "tool_result", tool_use_id: "t1", content: "text" }], {
      toolUseResult: {
        questions,
        answers: { "Which parts?": ["Server", "Viewer"], "How tested?": "In Chromium, please" },
        annotations: { "How tested?": { notes: "headless", preview: "x" }, "Which parts?": {} },
      },
    });
    const refused = said(2, "user", [{ type: "tool_result", tool_use_id: "t2", content: "no" }], {
      toolUseResult: "User rejected tool use",
    });
    const { rows } = await logOf([asked, refused]);
    const [answered, other] = rows.entries
      .filter((e) => e.msgType === "toolResult")
      .map((e) => e.details);
    expect(answered).toMatchObject({
      callId: "t1",
      metadata: {
        type: "answers",
        answers: {
          "Which parts?": { answer: ["Server", "Viewer"] },
          "How tested?": { answer: "In Chromium, please", notes: "headless" },
        },
      },
    });
    expect(other).toMatchObject({ callId: "t2" });
    expect(other).not.toHaveProperty("metadata");
  });

  test("the title is the person's custom title, else the latest AI title", async () => {
    const ai = (aiTitle: string) => JSON.stringify({ type: "ai-title", aiTitle, sessionId: ID });
    const onlyAi = await logOf([ai("first"), said(2, "user", "hi"), ai("second")]);
    expect(onlyAi.rows.log.title).toBe("second");
    const named = await logOf([
      JSON.stringify({ type: "custom-title", customTitle: "mine", sessionId: ID }),
      ai("generated"),
    ]);
    expect(named.rows.log.title).toBe("mine");
  });

  test("a blocking hook is a failed hook result with its reason and command", async () => {
    const { rows } = await logOf([
      line(1, {
        type: "attachment",
        attachment: {
          type: "hook_blocking_error",
          hookName: "Stop",
          hookEvent: "Stop",
          blockingError: { blockingError: "node design is still open", command: "yok hook stop" },
        },
      }),
    ]);
    expect(rows.entries[0]).toMatchObject({
      msgType: "hookCall",
      role: "harness",
      details: {
        phase: "result",
        status: "failure",
        reason: "node design is still open",
        command: "yok hook stop",
      },
    });
  });

  test("a ! command and its output are shell commands the person ran, not prompts", async () => {
    const { rows } = await logOf([
      said(1, "user", "<bash-input>git status</bash-input>"),
      said(2, "user", "<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>"),
    ]);
    expect(rows.entries.map((e) => [e.msgType, e.role, e.details])).toEqual([
      ["localCommand", "user", { command: "git status", commandType: "shell", status: "unknown" }],
      [
        "localCommand",
        "user",
        { commandType: "shell", status: "unknown", stdout: "clean", stderr: "" },
      ],
    ]);
  });

  test("thinking tokens come from usage.output_tokens_details", async () => {
    const { rows } = await logOf([
      said(1, "assistant", [{ type: "thinking", thinking: "hm" }], {
        message: {
          role: "assistant",
          id: "msg_1",
          model: "claude-opus-5-5",
          content: [{ type: "thinking", thinking: "hm" }],
          usage: {
            input_tokens: 2,
            output_tokens: 156,
            output_tokens_details: { thinking_tokens: 29 },
          },
        },
      }),
    ]);
    expect(rows.responses).toEqual([
      expect.objectContaining({
        nativeId: "msg_1",
        model: "claude-opus-5-5",
        tokens: { input: 2, output: 156, cacheRead: 0, cacheWrite: 0, thinking: 29 },
      }),
    ]);
  });

  test("a compaction keeps its parent link, dropped tokens and preserved messages", async () => {
    const { rows } = await logOf([
      line(1, {
        type: "system",
        subtype: "compact_boundary",
        logicalParentUuid: uuid(7),
        compactMetadata: {
          trigger: "manual",
          preTokens: 100,
          cumulativeDroppedTokens: 80,
          preservedMessages: { uuids: [uuid(8), uuid(9)] },
        },
      }),
    ]);
    expect(rows.entries[0]?.details).toMatchObject({
      logicalParentUuid: uuid(7),
      droppedTokens: 80,
      preservedMessageUuids: [uuid(8), uuid(9)],
    });
  });

  test("an event row does not copy its whole line into details; the line is in raw", async () => {
    const { rows } = await logOf([
      line(1, { type: "system", subtype: "informational", content: "x".repeat(5000) }),
      line(2, {
        type: "attachment",
        attachment: { type: "skill_listing", content: "y".repeat(5000) },
      }),
    ]);
    expect(rows.entries.map((e) => [e.msgType, e.details])).toEqual([
      ["systemEvent", undefined],
      ["custom", undefined],
    ]);
    expect(zstdDecompressSync(rows.raw[1]?.data ?? new Uint8Array()).toString()).toContain("yyy");
  });

  test("one bad field in a subagent's .meta.json drops only that field", async () => {
    const { rows } = await logOf([said(1, "user", "go")], {
      agentType: "Explore",
      description: "scout",
      spawnDepth: "deep",
    });
    expect(rows.subagents[0]).toMatchObject({ agentType: "Explore", description: "scout" });
    expect(rows.subagents[0]?.spawnDepth).toBeUndefined();
  });
});
