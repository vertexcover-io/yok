import { afterEach, describe, expect, test } from "bun:test";
import yokExtension, { lastAssistantText } from "./yok-extension.ts";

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

describe("the run's MCP servers", () => {
  afterEach(() => {
    delete process.env.YOK_MCP_SERVERS;
  });

  // The calls the extension makes on pi as it loads.
  const load = () => {
    const registered: [string, unknown][] = [];
    const pi = {
      on: () => undefined,
      registerMcpServer: (name: string, config: unknown) => registered.push([name, config]),
    };
    yokExtension(pi as never);
    return registered;
  };

  test("each server in YOK_MCP_SERVERS is registered as it loads, its variables as ${NAME} and its tools direct", () => {
    process.env.YOK_MCP_SERVERS = JSON.stringify({
      linear: { url: "https://mcp.linear.app/mcp", tokenEnv: "LINEAR_TOKEN" },
      docs: { url: "http://127.0.0.1:8080/mcp" },
      mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] },
      bare: { command: "bare-server" },
    });

    expect(load()).toEqual([
      [
        "linear",
        {
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer ${LINEAR_TOKEN}" },
          exposure: "direct",
        },
      ],
      ["docs", { url: "http://127.0.0.1:8080/mcp", exposure: "direct" }],
      [
        "mytool",
        {
          command: "npx",
          args: ["-y", "my-mcp-server"],
          env: { MYTOOL_KEY: "${MYTOOL_KEY}" },
          exposure: "direct",
        },
      ],
      ["bare", { command: "bare-server", exposure: "direct" }],
    ]);
  });

  test("a server pi refuses is skipped: the next is still registered and the hooks still load", () => {
    process.env.YOK_MCP_SERVERS = JSON.stringify({
      bad: { url: "ws://x.dev/mcp" },
      good: { command: "good-server" },
    });
    const registered: string[] = [];
    const hooks: string[] = [];
    const pi = {
      on: (event: string) => hooks.push(event),
      registerMcpServer: (name: string) => {
        if (name === "bad") throw new Error("url must be an http or https URL");
        registered.push(name);
      },
    };
    yokExtension(pi as never);
    expect(registered).toEqual(["good"]);
    expect(hooks).toContain("session_start");
  });

  test("without YOK_MCP_SERVERS, or with one that is not JSON, nothing is registered", () => {
    expect(load()).toEqual([]);
    process.env.YOK_MCP_SERVERS = "{not json";
    expect(load()).toEqual([]);
  });
});
