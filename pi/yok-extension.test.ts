import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeToInbox } from "../packages/core/src/agents/common.ts";
import yokExtension, { lastAssistantText, openInbox } from "./yok-extension.ts";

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

describe("openInbox", () => {
  const open = (idle: boolean) => {
    const submitted: unknown[][] = [];
    const pi = { sendUserMessage: (...args: unknown[]) => void submitted.push(args) };
    return { inbox: openInbox(pi, () => idle), submitted };
  };

  const writeRaw = (path: string, line: string) =>
    new Promise<void>((resolve, reject) => {
      const socket = connect(path, () => socket.end(line));
      socket.on("error", reject);
      socket.on("close", () => resolve());
      socket.resume();
    });

  test.each([
    {
      name: "a message of two lines reaches an idle pi once, whole",
      idle: true,
      write: (path: string) => writeToInbox(path, "Rename this\nto Save"),
      expected: [["Rename this\nto Save", undefined]],
    },
    {
      name: "a message that comes while pi works is steered in after the running tool call",
      idle: false,
      write: (path: string) => writeToInbox(path, "Stop"),
      expected: [["Stop", { deliverAs: "steer" }]],
    },
    {
      name: "a line that is not JSON gives pi nothing",
      idle: true,
      write: (path: string) => writeRaw(path, "rm -rf\n"),
      expected: [],
    },
  ])("SC9741: $name, on a socket whose folder is its owner's alone", async ({ idle, write, expected }) => {
    const { inbox, submitted } = open(idle);
    try {
      expect(statSync(dirname(inbox.path)).mode & 0o777).toBe(0o700);
      await write(inbox.path);
      for (let i = 0; i < 50 && submitted.length < expected.length; i++) await Bun.sleep(10);
      expect(submitted).toEqual(expected);
    } finally {
      inbox.close();
    }
  });

  test("SC9741: once closed, the inbox takes nothing and its folder is gone", async () => {
    const { inbox, submitted } = open(true);
    inbox.close();

    expect((await writeToInbox(inbox.path, "too late")).ok).toBe(false);
    expect(submitted).toEqual([]);
    expect(existsSync(dirname(inbox.path))).toBe(false);
  });
});

describe("the extension in a yok run", () => {
  type Handler = (event: object, ctx: object) => unknown;

  // The extension as `yok run` loads it, with a stand-in `yok` that keeps each hook call it gets.
  const load = async (reply = "") => {
    const log = join(mkdtempSync(join(tmpdir(), "yok-hooks-")), "calls");
    process.env.YOK_ORCHESTRATE_ARGV = JSON.stringify([
      ...["/bin/sh", "-c", 'cat >> "$0"; echo >> "$0"; case "$*" in *remind-progress*) printf %s "$YOK_TEST_REPLY";; esac', log],
    ]);
    process.env.YOK_TEST_REPLY = reply;
    process.env.YOK_RUN_ID = "r-1";
    const { default: extension } = await import(`./yok-extension.ts?${log}`);
    const handlers = new Map<string, Handler>();
    const submitted: string[] = [];
    const told: unknown[] = [];
    extension({
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      sendUserMessage: (text: string) => submitted.push(text),
      sendMessage: (message: unknown) => told.push(message),
    });
    const ctx = { isIdle: () => true, sessionManager: { getSessionId: () => "s1" } };
    const emit = (type: string, event: object) => handlers.get(type)?.({ type, ...event }, ctx);
    const readHooks = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { emit, submitted, told, readHooks };
  };

  const ENV = ["YOK_ORCHESTRATE_ARGV", "YOK_RUN_ID", "YOK_TEST_REPLY"] as const;
  const outside = ENV.map((name) => [name, process.env[name]] as const);
  afterEach(() => {
    for (const [name, value] of outside) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  test.each(["session_compact", "session_compact_failed"])(
    "defects-3: comments that come during a /compact are held, and reach pi once %s has been handled",
    async (ended) => {
      const { emit, submitted, readHooks } = await load();
      emit("session_start", { reason: "startup" });
      const { inbox } = readHooks()[0];

      emit("session_before_compact", { reason: "manual" });
      await writeToInbox(inbox, "Stop");
      await writeToInbox(inbox, "Use green");
      await Bun.sleep(50);
      expect(submitted).toEqual([]);

      emit(ended, { reason: "manual" });
      // pi refuses a message until its handlers for the event have returned
      expect(submitted).toEqual([]);
      await Bun.sleep(20);
      expect(submitted).toEqual(["Stop\n\nUse green"]);

      await writeToInbox(inbox, "Thanks");
      await Bun.sleep(50);
      expect(submitted).toEqual(["Stop\n\nUse green", "Thanks"]);
      emit("session_shutdown", {});
    },
  );

  // only a typed /compact also runs link-session, which ends a context step
  test.each([
    ["manual", 2],
    ["threshold", 1],
    ["overflow", 1],
  ])(
    "after a %s compaction pi is told the rule on reporting progress, as a message that starts no turn, with %i hook calls",
    async (reason, calls) => {
      const { emit, told, submitted, readHooks } = await load('{"context":"Report progress"}');

      emit("session_compact", { reason });

      expect(readHooks()).toHaveLength(calls);
      expect(told).toEqual([{ customType: "yok", content: "Report progress", display: true }]);
      expect(submitted).toEqual([]);
    },
  );

  test("defects-5: after /reload, pi reports a new inbox for its session, and comments reach it", async () => {
    const { emit, submitted, readHooks } = await load();
    emit("session_start", { reason: "startup" });
    emit("session_shutdown", { reason: "reload" });
    emit("session_start", { reason: "reload" });

    const [started, reloaded] = readHooks();
    expect(reloaded).toEqual({ session_id: "s1", source: "reload", inbox: expect.any(String) });
    expect(reloaded.inbox).not.toBe(started.inbox);
    expect((await writeToInbox(reloaded.inbox, "Stop")).ok).toBe(true);
    await Bun.sleep(50);
    expect(submitted).toEqual(["Stop"]);
    emit("session_shutdown", {});
  });
});
