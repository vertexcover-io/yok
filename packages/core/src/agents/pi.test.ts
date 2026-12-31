import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CheckContext,
  ITerminal,
  ITerminalHost,
  Result,
  RunRequest,
  TerminalSpec,
} from "@yok/sdk";
import * as sdkInternal from "@yok/sdk/internal";
import { VERSION } from "@yok/sdk/internal";
import * as z from "zod";
import { writeToInbox } from "./common.ts";
import { installedPiPluginArgs, piArgs, piPluginRoot, piProvider, readPiScreen } from "./pi.ts";

afterEach(() => mock.restore());

const screen = (name: string): string =>
  readFileSync(join(import.meta.dir, "fixtures", `pi-screen-${name}.txt`), "utf8");

const IDLE = screen("idle");
const DRAFT = screen("draft");
const DIALOG = screen("dialog");
const BUSY = screen("busy.synthetic");

describe("piArgs", () => {
  test("SC2: a workflow pane's pi loads only yok's extension and the npm question and subagent packages, never the person's own", () => {
    expect(piArgs({ pluginDir: "/p", model: "m" })).toEqual([
      "--approve",
      "--no-extensions",
      "--extension",
      "npm:pi-subagents",
      "--extension",
      "npm:@juicesharp/rpiv-ask-user-question",
      "--extension",
      "/p/pi/yok-extension.ts",
      "--skill",
      "/p/skills",
      "--model",
      "m",
    ]);
  });

  test.each([
    ["append", "--append-system-prompt"],
    ["replace", "--system-prompt"],
  ] as const)("a system prompt in %s mode adds only %s", (mode, flag) => {
    const base = { pluginDir: "/p", model: "m" };
    expect(piArgs({ ...base, systemPrompt: { mode, text: "be terse" } })).toEqual([
      ...piArgs(base),
      flag,
      "be terse",
    ]);
  });
});

describe("a run's mcpServers on pi", () => {
  const SERVERS = {
    linear: { url: "https://mcp.linear.app/mcp", tokenEnv: "LINEAR_TOKEN" },
    mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] },
  } as const;
  const base = { pluginDir: "/p", model: "m" };

  test("turn on pi's built-in MCP and codemode extensions, which --no-extensions turns off, and add nothing without them", () => {
    const plain = piArgs(base);
    const skills = plain.indexOf("/p/skills") + 1;
    expect(piArgs({ ...base, mcpServers: SERVERS })).toEqual([
      ...plain.slice(0, skills),
      "--extension",
      "builtin:mcp",
      "--extension",
      "builtin:codemode",
      ...plain.slice(skills),
    ]);
  });

  test("reach yok's extension as YOK_MCP_SERVERS, the list as saved, on a launch and a relaunch alike, and set nothing without them", async () => {
    const specs: TerminalSpec[] = [];
    const respawned: Omit<TerminalSpec, "name">[] = [];
    const { terminal } = fakeTerminal({ ok: true, value: "" });
    const host: ITerminalHost = {
      ...UNUSED_HOST,
      create: async (spec) => {
        specs.push(spec);
        return { ok: true, value: terminal };
      },
    };
    const respawning: ITerminal = {
      ...terminal,
      respawn: async (spec) => {
        respawned.push(spec);
        return { ok: true, value: undefined };
      },
    };
    const provider = piProvider({ host, binary: "pi", newId: () => "s-1" });
    const options = { cwd: "/repo", env: { A: "1" }, pluginDir: "/p" };

    await provider.launch({ ...options, mcpServers: SERVERS });
    await provider.relaunch(respawning, "s-2", { ...options, mcpServers: SERVERS });
    await provider.launch(options);

    const saved = JSON.stringify(SERVERS);
    expect(specs[0]?.env).toEqual({ A: "1", YOK_MCP_SERVERS: saved });
    expect(respawned[0]?.env).toEqual({ A: "1", YOK_MCP_SERVERS: saved });
    expect(specs[1]?.env).toEqual({ A: "1" });
  });
});

describe("piPluginRoot", () => {
  test("testing-1: a release build, with no source checkout, takes yok's pi plugin from this version's folder in pi's cache", () => {
    spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      PI_CODING_AGENT_DIR: "/pi-agent",
    });
    expect(piPluginRoot(undefined)).toBe(`/pi-agent/plugins/cache/yok/yok/${VERSION}`);
    expect(piPluginRoot("/repo")).toBe("/repo");
  });
});

describe("installedPiPluginArgs", () => {
  test("defects-1: a release yok pi gets yok's extension and skills from this version's cache folder only once that folder holds the extension", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "yok-pi-agent-"));
    spyOn(sdkInternal, "processEnv").mockReturnValue({
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    });
    const root = piPluginRoot(undefined);
    expect(installedPiPluginArgs(root)).toBeUndefined();

    mkdirSync(join(root, "pi"), { recursive: true });
    writeFileSync(join(root, "pi", "yok-extension.ts"), "");
    expect(installedPiPluginArgs(root)).toEqual([
      "--extension",
      join(root, "pi", "yok-extension.ts"),
      "--skill",
      join(root, "skills"),
    ]);
  });
});

describe("readPiScreen", () => {
  test("SC9: pi 1.4.0's pane reads as idle, busy, or holding a draft or dialog in its input box", () => {
    const lines = IDLE.split("\n");
    // The empty box is one line between its two rules; the rules above them frame pi's update notice.
    const boxTop = lines.findLastIndex((line) => line.startsWith("──────────")) - 2;
    // Chat text or a widget just above the box can quote pi's working message.
    const quoted = lines.with(boxTop - 1, "output quoting (escape to interrupt)").join("\n");
    const widgetAboveBusy = BUSY.split("\n")
      .toSpliced(boxTop, 0, "widget line 1", "widget line 2")
      .join("\n");
    // A box scrolled past its first lines draws "↑ N more" in its top border, with or without
    // pi's working status before it.
    const border = (label: string): string => `${label}${"─".repeat(120 - label.length)}`;
    const scrolled = lines.with(boxTop, border(`${"─".repeat(54)} ↑ 3 more `)).join("\n");
    const busyScrolled = lines
      .with(boxTop, border(`── ⠋ Working ${"─".repeat(40)} ↑ 3 more `))
      .join("\n");

    expect(readPiScreen(IDLE)).toEqual({ busy: false, emptyInput: true });
    expect(readPiScreen(DRAFT)).toEqual({ busy: false, emptyInput: false });
    expect(readPiScreen(DIALOG)).toEqual({ busy: false, emptyInput: false });
    expect(readPiScreen(BUSY)).toEqual({ busy: true, emptyInput: true });
    expect(readPiScreen("no rules here\n/repo")).toEqual({ busy: false, emptyInput: false });
    expect(readPiScreen(quoted)).toEqual({ busy: false, emptyInput: true });
    expect(readPiScreen(widgetAboveBusy)).toEqual({ busy: true, emptyInput: true });
    expect(readPiScreen(scrolled)).toEqual({ busy: false, emptyInput: false });
    expect(readPiScreen(busyScrolled)).toEqual({ busy: true, emptyInput: false });
  });

  test("qa-07: a titled rule another extension draws below the box is not taken for the box's bottom edge", () => {
    const withTasks = (screen: string): string => {
      const lines = screen.split("\n");
      const boxBottom = lines.findLastIndex((line) => line.startsWith("──────────"));
      const tasks = `── Tasks ${"─".repeat(120 - 9)}`;
      return lines.toSpliced(boxBottom + 1, 0, tasks, "  [ ] write the migration").join("\n");
    };
    expect(readPiScreen(withTasks(DRAFT))).toEqual({ busy: false, emptyInput: false });
    expect(readPiScreen(withTasks(IDLE))).toEqual({ busy: false, emptyInput: true });
    expect(readPiScreen(withTasks(BUSY))).toEqual({ busy: true, emptyInput: true });
  });

  test("qa-08: a draft that is a line of dashes, narrower than pi's rules, is input and not a border", () => {
    const lines = IDLE.split("\n");
    const boxBottom = lines.findLastIndex((line) => line.startsWith("──────────"));
    const dashes = lines.with(boxBottom - 1, "─".repeat(60)).join("\n");
    expect(readPiScreen(dashes)).toEqual({ busy: false, emptyInput: false });
  });
});

type Sent = string | readonly string[];

const fakeTerminal = (captured: Result<string>, cleared = captured) => {
  const sent: Sent[] = [];
  const done = async () => ({ ok: true as const, value: undefined });
  const terminal: ITerminal = {
    sendText: async (text) => {
      sent.push(text);
      return done();
    },
    sendKeys: async (keys) => {
      sent.push(keys);
      return done();
    },
    capture: async () => (sent.flat().includes("C-u") ? cleared : captured),
    isAlive: async () => true,
    kill: done,
    rename: done,
    respawn: done,
    attachCommand: () => [],
  };
  return { terminal, sent };
};

const UNUSED_HOST: ITerminalHost = {
  checks: [],
  create: async () => ({ ok: false, error: "unused" }),
  find: () => fakeTerminal({ ok: true, value: "" }).terminal,
  list: async () => [],
};

describe("pi check", () => {
  const context = (result: { code: number; stdout: string }): CheckContext => ({
    root: "/repo",
    exec: () => Promise.resolve({ ...result, stderr: "" }),
  });
  const piCheck = piProvider({ host: UNUSED_HOST, binary: "pi" }).checks.find(
    (check) => check.name === "pi",
  );
  if (!piCheck) throw new Error("pi check missing");

  test.each([
    [0, "1.3.0\n", "fail"],
    [0, "1.4.0\n", "ok"],
    [0, "1.9.1\n", "ok"],
    [0, "0.85.0\n", "fail"],
    [0, "pi\n", "fail"],
    [1, "", "fail"],
  ] as const)(
    "doctor-pi-version: pi --version exiting %p with %p gives %s",
    async (code, stdout, status) => {
      expect((await piCheck.run(context({ code, stdout }))).status).toBe(status);
    },
  );

  test("doctor-pi-version: an old pi fails with the update command as its fix", async () => {
    const outcome = await piCheck.run(context({ code: 0, stdout: "1.3.0\n" }));
    expect(outcome.detail).toBe("pi 1.3.0 is older than 1.4.0");
    expect(outcome.fix).toEqual(["npm i -g @earendil-works/pi-coding-agent@latest"]);
  });
});

describe("piProvider.sendMessage", () => {
  // allowHalfOpen: like a busy pi, it reads the line and leaves the connection open
  const listen = async (allowHalfOpen: boolean) => {
    const path = join(mkdtempSync(join(tmpdir(), "in-")), "s");
    const lines: string[] = [];
    const server = createServer({ allowHalfOpen }, (socket) => {
      socket.on("data", (part) => lines.push(part.toString()));
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    return { path, lines, [Symbol.dispose]: () => void server.close() };
  };

  const cases: Readonly<{
    name: string;
    inbox: "live" | "busy" | "dead" | "none";
    screen: string;
    cleared?: string;
    value: "sent" | "typed" | "not-ready";
    typed: Sent[];
    received: string[];
  }>[] = [
    {
      name: "a live inbox takes the comment past a draft, and nothing is typed",
      inbox: "live",
      screen: DRAFT,
      value: "sent",
      typed: [],
      received: ["a comment"],
    },
    {
      name: "an inbox that leaves the connection open has the comment, so it is not typed too",
      inbox: "busy",
      screen: IDLE,
      value: "sent",
      typed: [],
      received: ["a comment"],
    },
    {
      name: "a dead inbox gets the comment typed once into the empty input box",
      inbox: "dead",
      screen: IDLE,
      value: "typed",
      typed: ["a comment", ["Enter"]],
      received: [],
    },
    {
      name: "with no inbox, a draft is cleared and the comment typed, also while pi works",
      inbox: "none",
      screen: DRAFT,
      cleared: BUSY,
      value: "typed",
      typed: [["C-k", "C-u"], "a comment", ["Enter"]],
      received: [],
    },
    {
      name: "with no inbox, text that does not go is never sent with the comment",
      inbox: "none",
      screen: DRAFT,
      value: "not-ready",
      typed: [["C-k", "C-u"]],
      received: [],
    },
    {
      name: "with no inbox, a dialog of pi's own gets no key",
      inbox: "none",
      screen: DIALOG,
      value: "not-ready",
      typed: [],
      received: [],
    },
  ];

  test.each(cases)(
    "SC9743: $name",
    async ({ inbox, screen, cleared = screen, value, typed, received }) => {
      using live = await listen(inbox === "busy");
      const paths = {
        live: live.path,
        busy: live.path,
        dead: `${live.path}-gone`,
        none: undefined,
      };
      const { terminal, sent } = fakeTerminal(
        { ok: true, value: screen },
        { ok: true, value: cleared },
      );

      const provider = piProvider({ host: UNUSED_HOST, binary: "pi" });
      const result = await provider.sendMessage(terminal, "a comment", paths[inbox]);

      expect(result).toEqual({ ok: true, value });
      expect(sent).toEqual(typed);
      for (let i = 0; i < 50 && live.lines.length < received.length; i++) await Bun.sleep(10);
      expect(live.lines.map((line) => JSON.parse(line).message.content)).toEqual(received);
    },
  );
});

describe("writeToInbox", () => {
  test("security-1: escape codes and other control characters are left out of the message, and its lines and tabs stay", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "in-")), "s");
    const read = new Promise<string>((resolve) => {
      const server = createServer((socket) => {
        socket.on("data", (part) => resolve(part.toString()));
        socket.on("close", () => server.close());
      });
      server.listen(path);
    });

    await writeToInbox(path, "one\x1b]52;c;aGk=\x07\r\n\ttwo\x9b31m\x7f");

    expect(JSON.parse(await read).message.content).toBe("one]52;c;aGk=\n\ttwo31m");
  });
});

describe("piProvider.run", () => {
  // Stands in for pi: writes one argument per line to $ARGS_FILE and prints `answer`.
  const fakePi = (dir: string, answer: string): string => {
    const file = join(dir, "pi.sh");
    writeFileSync(join(dir, "answer"), answer);
    writeFileSync(
      file,
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$ARGS_FILE"\ncat "$(dirname "$0")/answer"\n',
    );
    chmodSync(file, 0o755);
    return file;
  };

  const runPi = async <T>(
    request: Omit<RunRequest<T>, "cwd" | "env">,
    answer = '{"answer":42}\n',
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-run-"));
    const argsFile = join(dir, "args");
    const binary = fakePi(dir, answer);
    const provider = piProvider({ host: UNUSED_HOST, binary, newId: () => "n1" });
    const result = await provider.run({
      ...request,
      cwd: dir,
      env: { ARGS_FILE: argsFile, PATH: process.env.PATH ?? "" },
    });
    return { result, args: readFileSync(argsFile, "utf8").trimEnd().split("\n") };
  };

  const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];

  test("SC15: a headless pi run resumes or forks the session it was asked for and asks for the schema's JSON", async () => {
    const resumed = await runPi({ prompt: "go", session: { mode: "resume", id: "old" } });
    expect(after(resumed.args, "--session-id")).toBe("old");
    expect(resumed.args).not.toContain("n1");
    expect(resumed.result).toMatchObject({ ok: true, sessionId: "old" });

    const forked = await runPi({ prompt: "go", session: { mode: "fork", id: "old" } });
    expect(after(forked.args, "--fork")).toBe("old");
    expect(after(forked.args, "--session-id")).toBe("n1");
    expect(forked.result).toMatchObject({ ok: true, sessionId: "n1" });

    for (const fresh of [
      await runPi({ prompt: "-x" }),
      await runPi({ prompt: "go", session: { mode: "new" } }),
    ]) {
      expect(after(fresh.args, "--session-id")).toBe("n1");
      expect(fresh.args).not.toContain("--fork");
    }
    expect((await runPi({ prompt: "-x" })).args.slice(-2)).toEqual(["--", "-x"]);

    const schema = await runPi({ prompt: "go", outputFormat: z.object({ answer: z.number() }) });
    // The prompt is the last argument, and it spans several lines of the args file.
    const prompt = schema.args.slice(schema.args.indexOf("--") + 1).join("\n");
    expect(prompt).toStartWith("go");
    expect(prompt).toContain('"answer"');
    expect(schema.result).toEqual({ ok: true, output: { answer: 42 }, sessionId: "n1" });
  });

  test.each([
    {
      name: "a model-only call replaces the system prompt and loads no tools, extensions, skills, project files or session",
      modelOnly: true,
      flags: [
        "--no-approve",
        "--no-session",
        "--no-tools",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--session-id",
        "n1",
        "--system-prompt",
        "decide",
      ],
    },
    {
      name: "a normal call appends the system prompt and keeps all of those",
      modelOnly: false,
      flags: ["--approve", "--session-id", "n1", "--append-system-prompt", "decide"],
    },
  ])("SC9745: $name", async ({ modelOnly, flags }) => {
    const { args } = await runPi({
      prompt: "hi",
      systemPrompt: "decide",
      ...(modelOnly ? { modelOnly } : {}),
    });
    expect(args).toEqual(["--print", ...flags, "--", "hi"]);
  });

  test("qa-06: a JSON answer pi wraps in a code fence is still read as the schema's value", async () => {
    const outputFormat = z.object({ legs: z.number() });
    for (const answer of ['```json\n{"legs": 8}\n```\n', '```\n{"legs": 8}\n```\n']) {
      const fenced = await runPi({ prompt: "go", outputFormat }, answer);
      expect(fenced.result).toEqual({ ok: true, output: { legs: 8 }, sessionId: "n1" });
    }
  });
});
