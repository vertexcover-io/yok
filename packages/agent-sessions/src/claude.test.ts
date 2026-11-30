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
import { readSession } from "./index.ts";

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
      rows.entries.filter((e) => e.trackId === "main").map((e) => e.lineNumber),
    );
    expect(mainEntryLines.size).toBe(withUuid);
    expect(rows.entries.map((e) => e.subType)).not.toContain("api-request");
    expect(rows.entries.map((e) => e.subType)).not.toContain("queue-operation");

    const calls = rows.toolCalls.map((call) => call.toolId);
    expect(new Set(calls).size).toBe(calls.length);
    expect(rows.toolResults.map((r) => r.toolId).sort()).toEqual([...calls].sort());
    expect(rows.toolResults.filter((r) => r.status === "failure")).toHaveLength(1);

    const agentEntries = rows.entries.filter((e) => e.trackId === `agent:${AGENT_ID}`);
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
    for (const raw of rows.raw) {
      expect(zstdDecompressSync(raw.data).byteLength).toBe(raw.size);
    }

    const reply = rows.entries.filter((e) => e.trackId === "main" && e.lineNumber >= 10);
    const replyLines = new Set(reply.filter((e) => e.lineNumber <= 14).map((e) => e.lineNumber));
    expect(replyLines.size).toBeGreaterThan(2);
    const replyRaw = rows.raw.filter((r) => r.trackId === "main" && r.lineNumber === 10);
    expect(replyRaw).toHaveLength(1);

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

  test("SC2: a file cut shorter than before is read again from its first line with the same entry ids", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    writeFileSync(join(dir, MAIN), `${mainLines(dir).slice(0, 10).join("\n")}\n`);
    const again = await readSession(SESSION, first.cursor, { claudeDir: dir });
    const mainIds = (rows: typeof first.rows) =>
      rows.entries.filter((e) => e.trackId === "main" && e.lineNumber <= 10).map((e) => e.id);
    expect(again.rows.entries.filter((e) => e.trackId === "main").length).toBeGreaterThan(0);
    expect(mainIds(again.rows)).toEqual(mainIds(first.rows));
  });

  test("SC2: a session with no file returns empty rows and the cursor passed in", async () => {
    const dir = copyFixture();
    const missing = { agent: "claude", sessionId: "no-such-session" } as const;
    const none = await readSession(missing, undefined, { claudeDir: dir });
    expect(none.rows.entries).toEqual([]);
    expect(none.cursor).toBe("");
  });

  test("SC2: a session id that climbs out of the projects folder is refused, and its file is never read", async () => {
    const dir = copyFixture();
    writeFileSync(
      join(dir, "outside.jsonl"),
      `${entryLine(1, "11111111-1111-4111-8111-111111111111")}\n`,
    );
    const traversal = { agent: "claude", sessionId: "../../outside" } as const;
    await expect(readSession(traversal, undefined, { claudeDir: dir })).rejects.toThrow();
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

  test("SC2: a touched file with no new bytes returns empty rows and a new cursor; a corrupt cursor is refused", async () => {
    const dir = copyFixture();
    const first = await readSession(SESSION, undefined, { claudeDir: dir });
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(dir, MAIN), later, later);
    const touched = await readSession(SESSION, first.cursor, { claudeDir: dir });
    expect(touched.rows.entries).toEqual([]);
    expect(touched.cursor).not.toBe(first.cursor);
    await expect(readSession(SESSION, "{oops", { claudeDir: dir })).rejects.toThrow();
  });

  test("SC3: a reply written over several lines counts its tokens once, with cache reads and writes apart, across reads", async () => {
    const dir = copyFixture();
    const whole = await readSession(SESSION, undefined, { claudeDir: dir });
    const lines = mainLines(dir);
    const replyRows = whole.rows.tokenUsage.filter((u) => u.output === 1344);
    expect(replyRows).toEqual([
      expect.objectContaining({ input: 2, cacheRead: 198019, cacheWrite: 1610 }),
    ]);

    writeFileSync(join(dir, MAIN), `${lines.slice(0, 10).join("\n")}\n`);
    const head = await readSession(SESSION, undefined, { claudeDir: dir });
    writeFileSync(join(dir, MAIN), `${lines.join("\n")}\n`);
    const tail = await readSession(SESSION, head.cursor, { claudeDir: dir });
    const across = [...head.rows.tokenUsage, ...tail.rows.tokenUsage].filter(
      (u) => u.output === 1344,
    );
    expect(across).toHaveLength(1);
  });

  test("SC5: a subagent reads whatever its sidecar holds, a new subagent file is picked up, and a workflow journal is skipped", async () => {
    const dir = copyFixture();
    const meta = join(dir, SUBAGENTS, `agent-${AGENT_ID}.meta.json`);
    rmSync(meta);
    const noMeta = await readSession(SESSION, undefined, { claudeDir: dir });
    expect(noMeta.rows.entries.some((e) => e.trackId === `agent:${AGENT_ID}`)).toBe(true);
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
    expect(next.rows.subagents.map((s) => s.agentId)).toEqual(["y"]);
    expect(next.rows.entries.map((e) => e.trackId)).toEqual(["agent:y"]);
  });
});
