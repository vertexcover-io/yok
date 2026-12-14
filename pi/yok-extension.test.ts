import { describe, expect, test } from "bun:test";
import { lastAssistantText } from "./yok-extension.ts";

describe("lastAssistantText", () => {
  const user = (text: string) => ({ type: "message", message: { role: "user", content: text } });
  const assistant = (content: unknown) => ({ type: "message", message: { role: "assistant", content } });

  test("SC6: the last assistant message with text is returned, skipping tool-only messages", () => {
    const asked = [
      user("set up the store"),
      assistant([{ type: "text", text: "Which database should this use?" }]),
      assistant([{ type: "toolCall", name: "bash", arguments: { command: "ls" } }]),
    ];
    expect(lastAssistantText(asked)).toBe("Which database should this use?");
    expect(lastAssistantText([user("hi"), user("again")])).toBeUndefined();
    expect(lastAssistantText([assistant("done")])).toBe("done");
  });

  test("defects-4: a turn whose assistant messages have no text gives no message, never an earlier turn's", () => {
    const stale = [
      assistant([{ type: "text", text: "old answer" }]),
      user("new prompt"),
      assistant([{ type: "toolCall", name: "bash", arguments: { command: "ls" } }]),
    ];
    expect(lastAssistantText(stale)).toBeUndefined();
  });
});
