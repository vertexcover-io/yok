import type { JsonValue, Result } from "@yok/sdk";
import { messageText, type SessionDetail } from "@yok/sdk/internal";

// The main agent's id in session_entries; a sub-agent's is its own id.
const MAIN = "main";

// A message longer than this is printed as numbered parts, each one item, so a page never drops
// any of it.
export const PART_CHARS = 4000;

export type HistoryAgent = Readonly<{
  id: string;
  type: string | null;
  description: string | null;
  // the agent that started it; null for main and for a sub-agent main started
  parent: string | null;
  messages: number;
}>;

export type HistoryItem = Readonly<{
  at: string | null;
  agent: string;
  role: string;
  text?: string;
  // a tool call: the tool's name, and the file, pattern and command it was given, when it was
  tool?: string;
  file?: string;
  pattern?: string;
  command?: string;
  // a part of a long message: part 1 of parts
  part?: number;
  parts?: number;
}>;

export type Page<T> = Readonly<{ total: number; from: number; more: boolean; items: readonly T[] }>;

type Entry = SessionDetail["entries"][number];
type ToolCall = SessionDetail["toolCalls"][number];

const isMessage = (entry: Entry): boolean => messageText(entry.content ?? null) !== null;

// main first, then each sub-agent in the order the store lists them.
export const listAgents = (log: SessionDetail): readonly HistoryAgent[] => {
  const count = (id: string) =>
    log.entries.filter((entry) => entry.agentId === id && isMessage(entry)).length;
  return [
    { id: MAIN, type: null, description: null, parent: null, messages: count(MAIN) },
    ...log.subagents.map((agent) => ({
      id: agent.agentId,
      type: agent.agentType,
      description: agent.description,
      parent: agent.parentAgentId,
      messages: count(agent.agentId),
    })),
  ];
};

// REF is an agent's id, else its description or type, in any case. Two agents with that
// description or type are refused, naming their ids.
export const findAgent = (log: SessionDetail, ref: string): Result<string> => {
  const agents = listAgents(log);
  if (agents.some((agent) => agent.id === ref)) return { ok: true, value: ref };
  const wanted = ref.toLowerCase();
  const named = agents.filter(
    (agent) => agent.description?.toLowerCase() === wanted || agent.type?.toLowerCase() === wanted,
  );
  const [only, ...others] = named;
  if (only !== undefined && others.length === 0) return { ok: true, value: only.id };
  if (only === undefined) {
    return {
      ok: false,
      error: `no agent ${ref} in session ${log.session.id}; yok orchestrate history agents lists them`,
    };
  }
  const ids = named.map((agent) => agent.id).join(", ");
  return { ok: false, error: `${ref} names more than one agent (${ids}); pass one of their ids` };
};

const stringAt = (value: JsonValue | undefined, key: string): string | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const found = value[key];
  return typeof found === "string" ? found : undefined;
};

// Codex's fileChange names its files in changes[].path.
const changedPaths = (input: JsonValue): string | undefined => {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const changes = input.changes;
  if (!Array.isArray(changes)) return undefined;
  const paths = changes.flatMap((change) => stringAt(change, "path") ?? []);
  return paths.length === 0 ? undefined : paths.join(", ");
};

// Claude names a file file_path, notebook_path or path; Bash's command is also in metadata.
const toolItem = (call: ToolCall, entry: Entry): HistoryItem => {
  const input = call.toolInput;
  const file =
    stringAt(input, "file_path") ??
    stringAt(input, "notebook_path") ??
    stringAt(input, "path") ??
    changedPaths(input);
  const pattern = stringAt(input, "pattern");
  const command = stringAt(input, "command") ?? stringAt(call.metadata, "command");
  return {
    at: entry.timestamp,
    agent: entry.agentId,
    role: "tool",
    tool: call.toolName,
    ...(file === undefined ? {} : { file }),
    ...(pattern === undefined ? {} : { pattern }),
    ...(command === undefined ? {} : { command }),
  };
};

// The store orders entries by agent; a reader wants them as they happened.
const byTime = (a: Entry, b: Entry): number =>
  (a.timestamp ?? "").localeCompare(b.timestamp ?? "") ||
  a.agentId.localeCompare(b.agentId) ||
  a.lineNumber - b.lineNumber ||
  a.subIndex - b.subIndex;

export type ItemFilter = Readonly<{ agent?: string; tools: boolean }>;

// Every message of the session, or of one agent, oldest first; with tools, each tool call too,
// where its entry sits.
export const listItems = (log: SessionDetail, filter: ItemFilter): readonly HistoryItem[] => {
  const calls = Map.groupBy(log.toolCalls, (call) => call.entryId);
  return log.entries
    .filter((entry) => filter.agent === undefined || entry.agentId === filter.agent)
    .toSorted(byTime)
    .flatMap((entry): HistoryItem[] => {
      const text = messageText(entry.content ?? null);
      const message =
        text === null
          ? []
          : [{ at: entry.timestamp, agent: entry.agentId, role: entry.role, text }];
      const tools = filter.tools
        ? (calls.get(entry.id) ?? []).map((call) => toolItem(call, entry))
        : [];
      return [...message, ...tools];
    });
};

// A message over PART_CHARS characters becomes parts 1..n of it; nothing is left out, and a
// part never ends in half of a character that takes two UTF-16 units.
export const splitLong = (items: readonly HistoryItem[]): readonly HistoryItem[] =>
  items.flatMap((item) => {
    const { text } = item;
    if (text === undefined || text.length <= PART_CHARS) return [item];
    const chars = [...text];
    const parts = Math.ceil(chars.length / PART_CHARS);
    return Array.from({ length: parts }, (_, index) => ({
      ...item,
      text: chars.slice(index * PART_CHARS, (index + 1) * PART_CHARS).join(""),
      part: index + 1,
      parts,
    }));
  });

export const pageOf = <T>(items: readonly T[], from: number, limit: number): Page<T> => ({
  total: items.length,
  from,
  more: from + limit < items.length,
  items: items.slice(from, from + limit),
});
