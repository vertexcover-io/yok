import { describe, expect, test } from "bun:test";
import type { SessionDetail } from "@yok/sdk/internal";
import {
  findAgent,
  type HistoryItem,
  listAgents,
  listItems,
  pageOf,
  splitLong,
} from "./history.ts";

type Entry = SessionDetail["entries"][number];
type Call = SessionDetail["toolCalls"][number];

const entry = (id: string, agentId: string, time: string, content: Entry["content"]): Entry => ({
  id,
  lineUuid: id,
  subIndex: 0,
  agentId,
  lineNumber: 1,
  timestamp: `2026-12-01T10:00:${time}.000Z`,
  msgType: "message",
  subType: null,
  role: "agent",
  responseId: null,
  parentUuid: null,
  model: null,
  content,
  details: null,
  sourceSchemaVersion: 1,
});
const text = (value: string) => ({ type: "text", value });

const call = (
  entryId: string,
  toolName: string,
  toolInput: Call["toolInput"],
  metadata: Call["metadata"] = null,
): Call => ({
  toolId: `${entryId}-${toolName}`,
  entryId,
  toolName,
  toolInput,
  metadata,
  result: null,
  status: null,
  resultAt: null,
  resultMetadata: null,
});

const subagent = (agentId: string, description: string) => ({
  agentId,
  agentType: "general-purpose",
  description,
  spawnToolUseId: null,
  parentAgentId: null,
  spawnDepth: null,
  sourcePath: null,
});

const log = (over: Partial<SessionDetail> = {}): SessionDetail => ({
  session: { id: "s1" } as SessionDetail["session"],
  entries: [],
  responses: [],
  toolCalls: [],
  subagents: [subagent("a1", "Defects reviewer"), subagent("a2", "Spec reviewer")],
  ...over,
});

describe("history", () => {
  test("SC9801: agents are listed main first with message counts, and found by id, description or type", () => {
    const detail = log({
      entries: [
        entry("m1", "main", "01", text("one")),
        entry("m2", "main", "02", text("two")),
        entry("m3", "main", "03", { type: "reasoning", value: "hmm" }),
        entry("x1", "a1", "04", text("a")),
        entry("x2", "a1", "05", text("b")),
        entry("x3", "a1", "06", text("c")),
        entry("y1", "a2", "07", text("d")),
      ],
    });

    expect(
      listAgents(detail).map((a) => [a.id, a.messages, a.description, a.type, a.parent]),
    ).toEqual([
      ["main", 2, null, null, null],
      ["a1", 3, "Defects reviewer", "general-purpose", null],
      ["a2", 1, "Spec reviewer", "general-purpose", null],
    ]);
    expect(findAgent(detail, "a1")).toEqual({ ok: true, value: "a1" });
    expect(findAgent(detail, "defects REVIEWER")).toEqual({ ok: true, value: "a1" });
    const both = findAgent(detail, "general-purpose");
    expect(both).toMatchObject({ ok: false });
    expect(!both.ok && both.error).toContain("a1, a2");
    const none = findAgent(detail, "nobody");
    expect(!none.ok && none.error).toContain("session s1");
    expect(!none.ok && none.error).toContain("history agents");
  });

  test("SC9802: items come in time order, one agent alone when asked, with each tool call's tool, file, pattern and command", () => {
    const detail = log({
      entries: [
        entry("x1", "a1", "05", text("sub says")),
        entry("t1", "a1", "06", null),
        entry("m1", "main", "01", text("main says")),
      ],
      toolCalls: [
        call("t1", "Read", { file_path: "src/a.ts" }),
        call("t1", "Grep", { pattern: "foo", path: "src" }),
        call("t1", "Bash", {}, { command: "git diff" }),
        call("t1", "fileChange", { changes: [{ path: "a.ts" }, { path: "b.ts" }] }),
      ],
    });

    expect(listItems(detail, { tools: false }).map((i) => i.text)).toEqual([
      "main says",
      "sub says",
    ]);

    const withTools = listItems(detail, { tools: true });
    expect(withTools.map((i) => i.role)).toEqual([
      "agent",
      "agent",
      "tool",
      "tool",
      "tool",
      "tool",
    ]);
    const tools = withTools.filter((i) => i.role === "tool");
    expect(tools[0]).toMatchObject({ tool: "Read", file: "src/a.ts" });
    expect(tools[1]).toMatchObject({ tool: "Grep", file: "src", pattern: "foo" });
    expect(tools[2]).toMatchObject({ tool: "Bash", command: "git diff" });
    expect(tools[3]).toMatchObject({ tool: "fileChange", file: "a.ts, b.ts" });

    const only = listItems(detail, { agent: "a1", tools: true });
    expect(only.every((i) => i.agent === "a1")).toBe(true);
    expect(only).toHaveLength(5);
  });

  test("SC9803: a long message is split into numbered parts and a page says whether more follow", () => {
    const long = "x".repeat(9000);
    const items: HistoryItem[] = [
      { at: null, agent: "main", role: "agent", text: long },
      { at: null, agent: "main", role: "agent", text: "y".repeat(4000) },
      { at: null, agent: "main", role: "agent", text: "short" },
    ];

    const split = splitLong(items);

    expect(split).toHaveLength(5);
    expect(split.slice(0, 3).map((i) => [i.part, i.parts])).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(
      split
        .slice(0, 3)
        .map((i) => i.text)
        .join(""),
    ).toBe(long);
    expect(split[3]?.part).toBeUndefined();
    expect(pageOf(split, 0, 2)).toMatchObject({ total: 5, more: true });
    expect(pageOf(split, 3, 2)).toMatchObject({ total: 5, more: false });
    expect(pageOf(split, 9, 2)).toEqual({ total: 5, from: 9, more: false, items: [] });
  });

  test("SC9804: a part never ends in half a character, and the parts join back to the message", () => {
    const edge = `${"x".repeat(3999)}😀${"y".repeat(10)}`;
    const over = "z".repeat(4001);
    const items: HistoryItem[] = [
      { at: null, agent: "main", role: "agent", text: edge },
      { at: null, agent: "main", role: "agent", text: over },
    ];

    const split = splitLong(items);

    expect(split.map((i) => [i.part, i.parts])).toEqual([
      [1, 2],
      [2, 2],
      [1, 2],
      [2, 2],
    ]);
    expect(
      split
        .slice(0, 2)
        .map((i) => i.text)
        .join(""),
    ).toBe(edge);
    expect(
      split
        .slice(2)
        .map((i) => i.text)
        .join(""),
    ).toBe(over);
    for (const part of split) expect(part.text?.isWellFormed()).toBe(true);
  });
});
