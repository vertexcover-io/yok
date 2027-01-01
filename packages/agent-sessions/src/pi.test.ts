import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPiMessages } from "./index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const message = (role: string, ...content: readonly object[]) => ({
  type: "message",
  message: { role, content },
});
const text = (value: string) => ({ type: "text", text: value });

const writeLog = (sessionId: string, lines: readonly (object | string)[], folder = "--repo--") => {
  const dir = mkdtempSync(join(tmpdir(), "pi-sessions-"));
  dirs.push(dir);
  mkdirSync(join(dir, folder), { recursive: true });
  const written = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line)));
  const name = `2026-12-31T09-25-52-942Z_${sessionId}.jsonl`;
  writeFileSync(join(dir, folder, name), `${written.join("\n")}\n`);
  return dir;
};

describe("readPiMessages", () => {
  test("pi's messages come newest first, without its thinking, its tool calls, the person's words or a broken line", async () => {
    const dir = writeLog("s-1", [
      { type: "session", id: "s-1" },
      message("user", text("Build it")),
      message("assistant", { type: "thinking", thinking: "hm" }, text("Reading the code")),
      "{ half a line",
      message("assistant", { type: "toolCall", name: "bash", arguments: { command: "ls" } }),
      message("toolResult", text("a.ts")),
      message("assistant", text("Found it."), text("Now the tests.")),
    ]);

    expect(await readPiMessages("s-1", dir)).toEqual([
      "Found it.\n\nNow the tests.",
      "Reading the code",
    ]);
  });

  test("a long log is read from its end, and a file straight in the sessions folder is found", async () => {
    const lines = Array.from({ length: 4000 }, (_, i) =>
      message("assistant", text(`Message ${i} ${"x".repeat(200)}`)),
    );
    const messages = await readPiMessages("s-2", writeLog("s-2", lines, "."));
    expect(messages[0]).toStartWith("Message 3999 ");
    expect(messages.length).toBeLessThan(lines.length);
  });

  test("a message is found behind a picture longer than the part read first", async () => {
    const picture = { type: "image", data: "x".repeat(300_000), mimeType: "image/png" };
    const dir = writeLog("s-4", [
      message("assistant", text("Looking at the page")),
      message("toolResult", picture),
    ]);
    expect(await readPiMessages("s-4", dir)).toEqual(["Looking at the page"]);
  });

  test("a session with no log has no messages", async () => {
    expect(await readPiMessages("s-3", "/nowhere")).toEqual([]);
  });
});
