import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { completeLines, parseJsonLines } from "./jsonl.ts";

// How much of a log's end to read for its last messages. One line, such as a picture the agent read,
// can be longer than a part, so the next part is read when one holds no message.
const TAIL_BYTES = [256 * 1024, 2 * 1024 * 1024, 16 * 1024 * 1024];

const AssistantLineSchema = z.object({
  type: z.literal("message"),
  message: z.object({ role: z.literal("assistant"), content: z.array(z.unknown()) }),
});
const TextSchema = z.object({ type: z.literal("text"), text: z.string() });

// Where pi keeps its sessions, as its own environment settings say.
const sessionsDir = (): string =>
  process.env.PI_CODING_AGENT_SESSION_DIR ??
  join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions");

// A caller asks every second, so a log found once is not looked for again.
const logPaths = new Map<string, string>();

// pi names a log TIMESTAMP_SESSION-ID.jsonl, in a folder for the working directory or, with a
// session folder of the user's own, straight in it.
const findLog = async (sessionId: string, dir: string): Promise<string | undefined> => {
  const known = logPaths.get(sessionId);
  if (known !== undefined) return known;
  const names = await readdir(dir, { recursive: true }).catch((): string[] => []);
  const name = names.find((path) => path.endsWith(`_${sessionId}.jsonl`));
  if (name === undefined) return undefined;
  logPaths.set(sessionId, join(dir, name));
  return join(dir, name);
};

const readTail = async (path: string, length: number): Promise<string> => {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - length);
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(size - start),
      0,
      size - start,
      start,
    );
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
};

const readMessages = (log: string): readonly string[] =>
  parseJsonLines(completeLines(log))
    .flatMap(({ data }) => {
      const blocks = AssistantLineSchema.safeParse(data).data?.message.content ?? [];
      const said = blocks.flatMap((block) => TextSchema.safeParse(block).data?.text.trim() || []);
      return said.length === 0 ? [] : [said.join("\n\n")];
    })
    .reverse();

// The last messages of a pi session, newest first. pi's shell tool takes no description, so its log
// cannot say what a running command does.
export const readPiMessages = async (
  sessionId: string,
  dir: string = sessionsDir(),
): Promise<readonly string[]> => {
  const path = await findLog(sessionId, dir);
  if (path === undefined) return [];
  for (const length of TAIL_BYTES) {
    const tail = await readTail(path, length).catch(() => "");
    const messages = readMessages(tail);
    if (messages.length > 0 || Buffer.byteLength(tail) < length) return messages;
  }
  return [];
};
