// A stand-in for `codex app-server --listen stdio://` in tests. It answers from the JSON file at
// $FAKE_CODEX_HISTORY, read again on every request:
// { threads: { [id]: { thread, turns: [...], items: [{ turnId, item, startedAtMs?, completedAtMs? }] } } }
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

type Fixture = {
  threads: Record<
    string,
    { thread: unknown; turns: { id: string }[]; items: { turnId: string }[] }
  >;
};

const load = (): Fixture =>
  JSON.parse(readFileSync(process.env.FAKE_CODEX_HISTORY ?? "", "utf8")) as Fixture;

const answer = (method: string, params: Record<string, unknown>): unknown => {
  if (method === "initialize") return { userAgent: "fake" };
  if (method === process.env.FAKE_CODEX_UNSUPPORTED)
    throw Object.assign(new Error("method not found"), { code: -32601 });
  const found = load().threads[String(params.threadId)];
  if (found === undefined) throw new Error(`no thread ${String(params.threadId)}`);
  if (method === "thread/read") return { thread: found.thread };
  if (method === "thread/turns/list") {
    const turns = params.sortDirection === "desc" ? found.turns.toReversed() : found.turns;
    return { data: turns.map((turn) => ({ ...turn, items: [] })), nextCursor: null };
  }
  if (method === "thread/items/list") {
    const items = found.items.filter(
      (entry) => params.turnId === undefined || entry.turnId === params.turnId,
    );
    return { data: items, nextCursor: null };
  }
  throw Object.assign(new Error("method not found"), { code: -32601 });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line) as {
    id?: number;
    method: string;
    params?: Record<string, unknown>;
  };
  if (request.id === undefined) return;
  try {
    process.stdout.write(
      `${JSON.stringify({ id: request.id, result: answer(request.method, request.params ?? {}) })}\n`,
    );
  } catch (error) {
    const code = (error as { code?: number }).code ?? -32000;
    process.stdout.write(
      `${JSON.stringify({ id: request.id, error: { code, message: String(error) } })}\n`,
    );
  }
});
