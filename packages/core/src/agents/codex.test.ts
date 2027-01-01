import { describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type ILogger,
  type ITerminal,
  type ITerminalHost,
  jsonLogger,
  noopLogger,
  type SystemPrompt,
  type TerminalSpec,
} from "@yok/sdk";
import * as z from "zod";
import { codexArgs, codexProvider, codexRunArgs, redactCodexRunArgs } from "./codex.ts";

const ARGV = ["/b", "/o.ts"];

describe("codexArgs", () => {
  test("SC7: launch argv has the bypass flag, the three hook overrides for codex, and the prompt last", () => {
    const args = codexArgs({ orchestrateArgv: ARGV, prompt: "go" });

    expect(args[0]).toBe("--dangerously-bypass-hook-trust");
    expect(args.at(-1)).toBe("go");
    const overrides = args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
    expect(overrides.map((o) => o.split("=")[0])).toEqual([
      "hooks.SessionStart",
      "hooks.Stop",
      "hooks.PreToolUse",
    ]);
    for (const override of overrides) expect(override).toContain("--agent");
    expect(overrides.join("\n")).toContain("'codex'");
    expect(overrides[0]).toBe(
      `hooks.SessionStart=[{hooks = [{type = "command", command = "'/b' '/o.ts' 'hook' 'session-start' '--agent' 'codex' '--handler' 'link-session'", timeout = 30}, {type = "command", command = "'/b' '/o.ts' 'hook' 'session-start' '--agent' 'codex' '--handler' 'remind-progress'", timeout = 30}]}]`,
    );
    expect(overrides[2]).toContain(`matcher = "Bash|shell|exec_command|local_shell|apply_patch"`);
    expect(overrides[2]).toContain("'record-guard'");
    expect(overrides[2]).toContain("'record-resumed'");
    expect(overrides[2]).not.toContain("bash-antipatterns");
  });

  test("a trusted folder becomes a projects override before the prompt, its path quoted", () => {
    const args = codexArgs({ trustedFolder: "/home/a/.yok/projects/web", prompt: "go" });

    expect(args.slice(-3)).toEqual([
      "-c",
      'projects={"/home/a/.yok/projects/web"={trust_level="trusted"}}',
      "go",
    ]);
  });

  test("SC7: model, effort and developer instructions appear only when given", () => {
    expect(codexArgs({ prompt: "go" })).toEqual([
      "--dangerously-bypass-hook-trust",
      "--dangerously-bypass-approvals-and-sandbox",
      "go",
    ]);
    expect(
      codexArgs({
        model: "gpt-5",
        effort: "high",
        systemPrompt: { mode: "append", text: 'be "terse"' },
        prompt: "go",
      }),
    ).toEqual([
      "--dangerously-bypass-hook-trust",
      "--dangerously-bypass-approvals-and-sandbox",
      "-m",
      "gpt-5",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      'developer_instructions="be \\"terse\\""',
      "go",
    ]);
  });

  test("a replaced system prompt goes out as the instructions file's path, never as its text", () => {
    expect(
      codexArgs({
        systemPrompt: { mode: "replace", text: "be a clerk" },
        instructionsFile: "/tmp/a b.md",
        prompt: "go",
      }),
    ).toEqual([
      "--dangerously-bypass-hook-trust",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      'model_instructions_file="/tmp/a b.md"',
      "go",
    ]);
  });

  test("each MCP server goes out as one mcp_servers.NAME table, the token as bearer_token_env_var and the env as env_vars, with args and env_vars always set", () => {
    expect(
      codexArgs({
        mcpServers: {
          linear: { url: "https://mcp.linear.app/mcp", tokenEnv: "LINEAR_TOKEN" },
          docs: { url: "http://127.0.0.1:8080/mcp" },
          mytool: { command: "npx", args: ["-y", "my-mcp-server"], env: ["MYTOOL_KEY"] },
          bare: { command: "bare-server" },
        },
        prompt: "go",
      }),
    ).toEqual([
      "--dangerously-bypass-hook-trust",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      'mcp_servers.linear={url="https://mcp.linear.app/mcp",bearer_token_env_var="LINEAR_TOKEN"}',
      "-c",
      'mcp_servers.docs={url="http://127.0.0.1:8080/mcp"}',
      "-c",
      'mcp_servers.mytool={command="npx",args=["-y","my-mcp-server"],env_vars=["MYTOOL_KEY"]}',
      "-c",
      'mcp_servers.bare={command="bare-server",args=[],env_vars=[]}',
      "go",
    ]);
  });
});

describe("codexRunArgs", () => {
  test("SC8: resume and fork put the subcommand first and the thread id before the prompt, and every call lifts the sandbox as a launched session does", () => {
    const base = { prompt: "next", cwd: "/r" };
    expect(codexRunArgs({ ...base, session: { mode: "resume", id: "t1" } })).toEqual([
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "t1",
      "next",
    ]);
    expect(codexRunArgs({ ...base, session: { mode: "fork", id: "t1" } }).slice(0, 2)).toEqual([
      "exec",
      "fork",
    ]);
    expect(codexRunArgs({ ...base, model: "m" }, "/s.json")).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-m",
      "m",
      "--output-schema",
      "/s.json",
      "next",
    ]);
  });

  test("a headless system prompt is a plain string that goes out as developer instructions", () => {
    expect(codexRunArgs({ prompt: "next", cwd: "/r", systemPrompt: "be terse" })).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      'developer_instructions="be terse"',
      "next",
    ]);
  });

  test.each([
    {
      name: "a model-only call runs in the read-only sandbox, keeps no session, and has the person's config, hooks, tools, web search and the folder's AGENTS.md off",
      modelOnly: true,
      flags: [
        "--sandbox",
        "read-only",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "hooks",
        "--disable",
        "apps",
        "--disable",
        "plugins",
        "--disable",
        "shell_tool",
        "--disable",
        "unified_exec",
        "-c",
        'web_search="disabled"',
        "-c",
        "project_doc_max_bytes=0",
      ],
    },
    {
      name: "a normal call bypasses the sandbox and keeps all of those",
      modelOnly: false,
      flags: ["--dangerously-bypass-approvals-and-sandbox"],
    },
  ])("SC9750: $name", ({ modelOnly, flags }) => {
    const request = { prompt: "next", cwd: "/r", ...(modelOnly ? { modelOnly } : {}) };
    expect(codexRunArgs(request)).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      ...flags,
      "next",
    ]);
  });
});

type Created = { spec?: TerminalSpec };

const fakeHost = (created: Created): ITerminalHost => {
  const pane = { isAlive: () => Promise.resolve(true) } as unknown as ITerminal;
  return {
    checks: [],
    create: (spec) => {
      created.spec = spec;
      return Promise.resolve({ ok: true, value: pane });
    },
    find: () => pane,
    list: () => Promise.resolve([]),
  };
};

// A stand-in codex binary: prints fixed stdout, exits with a fixed code, and records its argv and
// the schema file's text (which is removed once the run ends).
const fakeCodex = (options: { stdout: string; stderr?: string; exitCode?: number }) => {
  const dir = mkdtempSync(join(tmpdir(), "fake-codex-"));
  const path = join(dir, "codex");
  const record = join(dir, "record.json");
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const i = args.indexOf("--output-schema");
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, schemaFile: args[i + 1], schema: i < 0 ? null : readFileSync(args[i + 1], "utf8") }));
process.stdout.write(${JSON.stringify(options.stdout)});
process.stderr.write(${JSON.stringify(options.stderr ?? "")});
process.exit(${options.exitCode ?? 0});
`,
  );
  chmodSync(path, 0o755);
  return { path, record: () => JSON.parse(readFileSync(record, "utf8")) };
};

const jsonl = (...events: unknown[]): string =>
  `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
const started = { type: "thread.started", thread_id: "th-1" };
const message = (text: string) => ({
  type: "item.completed",
  item: { type: "agent_message", text },
});

const runWith = (
  binary: string,
  request: Partial<Parameters<ReturnType<typeof codexProvider>["run"]>[0]> = {},
) =>
  codexProvider({ host: fakeHost({}), binary }).run({
    prompt: "hi",
    cwd: process.cwd(),
    ...request,
  });

describe("codexProvider.run", () => {
  test("SC8: the last agent message is the output and the thread id the session", async () => {
    const fake = fakeCodex({
      stdout: jsonl(started, message("draft"), message("done"), { type: "turn.completed" }),
    });

    expect(await runWith(fake.path)).toEqual({ ok: true, output: "done", sessionId: "th-1" });
    expect(fake.record().args).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "hi",
    ]);
  });

  test("SC8: an answer is parsed against outputFormat, through a schema file removed afterwards", async () => {
    const fake = fakeCodex({ stdout: jsonl(started, message('{"a":1}')) });
    const outputFormat = z.object({ a: z.number() });

    const result = await runWith(fake.path, { outputFormat });

    expect(result).toEqual({ ok: true, output: { a: 1 }, sessionId: "th-1" });
    const { schema, schemaFile } = fake.record();
    expect(JSON.parse(schema)).toMatchObject({ properties: { a: { type: "number" } } });
    expect(existsSync(schemaFile)).toBe(false);

    const bad = fakeCodex({ stdout: jsonl(started, message('{"a":"x"}')) });
    const failed = await runWith(bad.path, { outputFormat });
    expect(failed.ok === false && failed.error.message).toContain("codex result failed schema");
    expect(failed.sessionId).toBe("th-1");
  });

  test("SC8: turn.failed, error events, invalid JSONL and a non-zero exit are errors", async () => {
    const failed = await runWith(
      fakeCodex({ stdout: jsonl(started, { type: "turn.failed", error: { message: "no quota" } }) })
        .path,
    );
    expect(failed.ok === false && failed.error.message).toBe("no quota");
    expect(failed.sessionId).toBe("th-1");

    const errored = await runWith(
      fakeCodex({ stdout: jsonl({ type: "error", message: "bad" }) }).path,
    );
    expect(errored.ok === false && errored.error.message).toBe("bad");

    const invalid = await runWith(fakeCodex({ stdout: "not json\n" }).path);
    expect(invalid.ok === false && invalid.error.message).toContain("invalid JSONL");

    const stderr = `${"x".repeat(500)}SECRET_TAIL`;
    const exited = await runWith(fakeCodex({ stdout: jsonl(started), stderr, exitCode: 2 }).path);
    expect(exited.ok === false && exited.error.message).toContain("exited with code 2");
    expect(exited.ok === false && exited.error.message).not.toContain("SECRET_TAIL");
    expect(exited.sessionId).toBe("th-1");
  });
});

describe("codexProvider.launch", () => {
  test("a run names yok's own plugin skill, $yok:orchestrate, so a person's skill named orchestrate cannot take it", () => {
    const provider = codexProvider({ host: fakeHost({}) });

    expect(`${provider.skillPrefix}orchestrate`).toBe("$yok:orchestrate");
  });

  test("trusts the folder's real path through a -c override and writes no codex config", async () => {
    const home = mkdtempSync(join(tmpdir(), "yok-codex-home-"));
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-codex-cwd-")));
    const link = join(mkdtempSync(join(tmpdir(), "yok-codex-link-")), "link");
    symlinkSync(cwd, link);
    const created: Created = {};
    const provider = codexProvider({ host: fakeHost(created), newId: () => "u1" });

    await provider.launch({ cwd: link, env: { CODEX_HOME: home } });

    expect(created.spec?.argv).toContain(
      `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
    );
    expect(existsSync(join(home, "config.toml"))).toBe(false);
  });

  test("names the tmux session by a fresh id and runs the codex binary with the launch argv", async () => {
    const created: Created = {};
    const provider = codexProvider({
      host: fakeHost(created),
      binary: "codex-x",
      newId: () => "u1",
    });

    const launched = await provider.launch({ cwd: "/repo", prompt: "go" });

    expect(launched.ok && launched.value.terminalName).toBe("u1");
    expect(created.spec).toMatchObject({
      name: "u1",
      cwd: "/repo",
      argv: [
        "codex-x",
        "--dangerously-bypass-hook-trust",
        "--dangerously-bypass-approvals-and-sandbox",
        "-c",
        'projects={"/repo"={trust_level="trusted"}}',
        "go",
      ],
    });
  });

  test("SC13: the status bar runs the orchestrate script's statusline for the run in the launch env", async () => {
    const created: Created = {};
    const provider = codexProvider({ host: fakeHost(created), newId: () => "u1" });

    await provider.launch({
      cwd: "/repo",
      env: { YOK_RUN_ID: "r-9" },
      orchestrateArgv: ["bun", "/o/orchestrate.ts"],
    });

    expect(created.spec?.statusLine).toEqual([
      "bun",
      "/o/orchestrate.ts",
      "statusline",
      "--run-id",
      "r-9",
    ]);
  });

  test("SC13: without orchestrateArgv or a run id there is no status bar", async () => {
    const created: Created = {};
    const provider = codexProvider({ host: fakeHost(created), newId: () => "u1" });

    await provider.launch({ cwd: "/repo", env: { YOK_RUN_ID: "r-9" } });

    expect(created.spec?.statusLine).toBeUndefined();
  });

  test("SC620: with a session to continue it runs codex-x resume t-1 under the given terminal name, the prompt last and the status bar kept", async () => {
    const created: Created = {};
    const provider = codexProvider({
      host: fakeHost(created),
      binary: "codex-x",
      newId: () => "fresh",
    });

    const launched = await provider.launch({
      cwd: "/repo",
      model: "gpt-x",
      prompt: "$yok:orchestrate --resume demo",
      env: { YOK_RUN_ID: "r-9" },
      orchestrateArgv: ARGV,
      continueSession: { id: "t-1", terminalName: "codex-demo-3c4d" },
    });

    expect(launched.ok && launched.value.terminalName).toBe("codex-demo-3c4d");
    const argv = created.spec?.argv ?? [];
    expect(created.spec?.name).toBe("codex-demo-3c4d");
    expect(argv.slice(0, 4)).toEqual([
      "codex-x",
      "resume",
      "t-1",
      "--dangerously-bypass-hook-trust",
    ]);
    expect(argv.slice(argv.indexOf("-m"), argv.indexOf("-m") + 2)).toEqual(["-m", "gpt-x"]);
    expect(argv.at(-1)).toBe("$yok:orchestrate --resume demo");
    expect(created.spec?.statusLine).toEqual([...ARGV, "statusline", "--run-id", "r-9"]);
  });
});

type PaneCall = readonly [string, unknown];

const screenPane = (screen: string) => {
  const calls: PaneCall[] = [];
  const ok = (call: PaneCall) => {
    calls.push(call);
    return Promise.resolve({ ok: true as const, value: undefined });
  };
  const pane = {
    sendText: (text: string) => ok(["sendText", text]),
    sendKeys: (keys: readonly string[]) => ok(["sendKeys", keys]),
    capture: () => Promise.resolve({ ok: true as const, value: screen }),
    isAlive: () => Promise.resolve(true),
    kill: () => ok(["kill", null]),
    respawn: (spec: unknown) => ok(["respawn", spec]),
  } as unknown as ITerminal;
  return { pane, calls };
};

// What Codex 0.164 draws for its input box, colors kept: a bold ›, then a dim hint when it is empty.
const HINT_BOX = "\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m";
const WORKING = "• Working (3s • esc to interrupt)";

// Real captures of Codex 0.172 and 0.180, trimmed.
const APPROVAL = `› Run this command and ask me to approve it, since it writes outside the sandbox: touch cx2.txt


• I’ll request approval to create cx2.txt outside the read-only sandbox.

• Running touch cx2.txt


  Would you like to run the following command?

  Environment: local

  Reason: Do you approve running \`touch cx2.txt\` to create the file outside the read-only sandbox?

  $ touch cx2.txt


› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`touch cx2.txt\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`;
const TRANSCRIPT = `› Run this command and ask me to approve it, since it writes outside the sandbox: touch cx2.txt


✗ You canceled the request to run touch cx2.txt

• Ran touch cx2.txt
  └ (no output)

■ Conversation interrupted - use /feedback if something went wrong
`;
const FOOTER_172 = "  GPT-6.1-Sol high · /repo · Approve external file write";
const BOX_RULE = "─".repeat(120);
const NOTICE_CARD = `  Your 2026 Codex Recap

› Watch now
  Don’t ask again for 2026

  ↑↓ choose · enter select · esc dismiss · type to continue`;

describe("codexProvider.sendMessage", () => {
  test("SC9725: a comment for Codex is typed into its empty input box once, a socket gets nothing", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "in-")), "s");
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const { pane, calls } = screenPane(HINT_BOX);
    const provider = codexProvider({ host: fakeHost({}) });

    const result = await provider.sendMessage(pane, "a comment", path);
    server.close();

    expect(result).toEqual({ ok: true, value: "typed" });
    expect(calls).toEqual([
      ["sendText", "a comment"],
      ["sendKeys", ["Enter"]],
    ]);
    expect(connections).toBe(0);
  });

  // The hint of 0.180 as yok captures it: the grey ends on the next line, before the rule under it.
  const IDLE_180 = [
    `\x1b[38;2;128;128;128m${BOX_RULE}`,
    "\x1b[1m\x1b[39m›\x1b[0m \x1b[2mAsk Codex to do anything",
    `\x1b[0m\x1b[38;2;128;128;128m${BOX_RULE}`,
    "\x1b[39m  \x1b[38;2;246;226;183mGPT-6.1 Sol high\x1b[39m · \x1b[38;2;171;223;167m/repo\x1b[39m",
    "  \x1b[1m←\x1b[0m for agents · \x1b[1m?\x1b[0m for shortcuts",
  ].join("\n");
  const DRAFT_180 = IDLE_180.replace("\x1b[2mAsk Codex to do anything", "codex draft");
  const IDLE_172 = `${TRANSCRIPT}\n\n${HINT_BOX}\n\n${FOOTER_172}`;
  const DRAFT_172 = IDLE_172.replace(HINT_BOX, "\x1b[1m›\x1b[0m half typed words\n  on two lines");
  const OLD_MESSAGE = `\x1b[1m›\x1b[0m Rename the button\n\n• I renamed it.\n`;
  const TYPED: readonly PaneCall[] = [
    ["sendText", "a comment"],
    ["sendKeys", ["Enter"]],
  ];
  const CLEAR_ONE: PaneCall = ["sendKeys", ["C-k", "C-u"]];
  const CLEAR_TWO: PaneCall = ["sendKeys", ["C-k", "C-k", "C-k", "C-u", "C-u", "C-u"]];

  // Ctrl+K and Ctrl+U empty the box, as Codex does with a draft.
  const draftPane = (screen: string, cleared: string) => {
    const { pane, calls } = screenPane(screen);
    const isCleared = () =>
      calls.some(([name, keys]) => name === "sendKeys" && String(keys).includes("C-u"));
    const capture = async () => ({ ok: true as const, value: isCleared() ? cleared : screen });
    return { pane: { ...pane, capture }, calls };
  };

  test.each<{
    name: string;
    screen: string;
    cleared?: string;
    value: "typed" | "not-ready";
    pressed: readonly PaneCall[];
  }>([
    {
      name: "0.172's empty input box is typed into",
      screen: IDLE_172,
      value: "typed",
      pressed: TYPED,
    },
    {
      name: "0.180's empty input box is typed into",
      screen: IDLE_180,
      value: "typed",
      pressed: TYPED,
    },
    {
      name: "a draft is cleared, and the comment typed once",
      screen: DRAFT_180,
      cleared: IDLE_180,
      value: "typed",
      pressed: [CLEAR_ONE, ...TYPED],
    },
    {
      name: "a draft of two lines is cleared the same way while Codex works",
      screen: `${WORKING}\n${DRAFT_172}`,
      cleared: `${WORKING}\n${IDLE_172}`,
      value: "typed",
      pressed: [CLEAR_TWO, ...TYPED],
    },
    {
      name: "a draft that does not go is never sent with the comment",
      screen: DRAFT_180,
      value: "not-ready",
      pressed: [CLEAR_ONE],
    },
    {
      name: "an empty box under a notice card is typed into",
      screen: `${NOTICE_CARD}\n${IDLE_180}`,
      value: "typed",
      pressed: TYPED,
    },
    {
      name: "an open menu gets no key",
      screen: APPROVAL.replace("› 1. Yes, proceed (y)", "\x1b[1;7m› 1. Yes, proceed (y)\x1b[0m"),
      value: "not-ready",
      pressed: [],
    },
    {
      name: "an old message with the agent's answer and the footer under it gets no key",
      screen: `${OLD_MESSAGE}\n${FOOTER_172}`,
      value: "not-ready",
      pressed: [],
    },
    {
      name: "an old message at the end of a screen with no footer gets no key",
      screen: "\x1b[1m›\x1b[0m Rename the button",
      value: "not-ready",
      pressed: [],
    },
  ])("SC9748: $name", async ({ screen, cleared = screen, value, pressed }) => {
    const { pane, calls } = draftPane(screen, cleared);

    const result = await codexProvider({ host: fakeHost({}) }).sendMessage(
      pane,
      "a comment",
      undefined,
    );

    expect(result).toEqual({ ok: true, value });
    expect(calls).toEqual([...pressed]);
  });
});

describe("codexProvider pane control", () => {
  test("stop kills the pane, and relaunch respawns codex in it with the launch argv", async () => {
    const provider = codexProvider({ host: fakeHost({}), binary: "codex-x" });
    const { pane, calls } = screenPane("");

    await provider.stop(pane);
    await provider.relaunch(pane, "s1", { cwd: "/repo", prompt: "go" });

    expect(calls).toEqual([
      ["kill", null],
      [
        "respawn",
        {
          cwd: "/repo",
          argv: [
            "codex-x",
            "--dangerously-bypass-hook-trust",
            "--dangerously-bypass-approvals-and-sandbox",
            "-c",
            'projects={"/repo"={trust_level="trusted"}}',
            "go",
          ],
          env: {},
        },
      ],
    ]);
  });

  test("SC29: a relaunch with resume is refused and respawns nothing", async () => {
    const provider = codexProvider({ host: fakeHost({}), binary: "codex-x" });
    const { pane, calls } = screenPane("");

    const result = await provider.relaunch(pane, "s-1", { cwd: "/repo", resume: true });

    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test("an aborted run is an error", async () => {
    const fake = fakeCodex({ stdout: jsonl(started, message("done")) });
    const controller = new AbortController();
    controller.abort();

    const result = await runWith(fake.path, { abortSignal: controller.signal });

    expect(result.ok === false && result.error.message).toBe("run aborted");
  });
});

describe("codexProvider system prompt", () => {
  const start = async (
    kind: "launch" | "relaunch",
    systemPrompt: SystemPrompt,
    log: ILogger = noopLogger,
  ) => {
    const created: Created = {};
    const { pane, calls } = screenPane("");
    const provider = codexProvider({ host: fakeHost(created), log });
    const options = { cwd: "/repo", prompt: "go", systemPrompt };
    const result =
      kind === "launch"
        ? await provider.launch(options)
        : await provider.relaunch(pane, "s1", options);
    const respawned = calls.find(([name]) => name === "respawn")?.[1] as TerminalSpec | undefined;
    return { result, argv: (created.spec ?? respawned)?.argv };
  };

  const promptPath = (text: string): string =>
    join(tmpdir(), "yok-system-prompts", `${createHash("sha256").update(text).digest("hex")}.md`);

  const uniqueText = (): string => `Be a clerk — "${randomUUID()}"\n`;

  describe.each(["launch", "relaunch"] as const)("%s", (kind) => {
    test("replace points Codex at a file holding the exact text, written again after it is deleted", async () => {
      const text = uniqueText();
      const path = promptPath(text);
      try {
        const first = await start(kind, { mode: "replace", text });
        expect(first.result.ok).toBe(true);
        expect(first.argv).toContain(`model_instructions_file=${JSON.stringify(path)}`);
        expect(readFileSync(path, "utf8")).toBe(text);

        rmSync(path);
        await start(kind, { mode: "replace", text });
        expect(readFileSync(path, "utf8")).toBe(text);
      } finally {
        rmSync(path, { force: true });
      }
    });

    test("the file is private to its owner, and a folder left looser by an older build is tightened", async () => {
      const text = uniqueText();
      const path = promptPath(text);
      mkdirSync(dirname(path), { recursive: true });
      chmodSync(dirname(path), 0o755);
      try {
        const { result } = await start(kind, { mode: "replace", text });

        expect(result.ok).toBe(true);
        expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
        expect(statSync(path).mode & 0o777).toBe(0o600);
      } finally {
        rmSync(path, { force: true });
      }
    });

    test("append passes the text in the argv and writes no file", async () => {
      const text = uniqueText();
      const { argv } = await start(kind, { mode: "append", text });

      expect(argv).toContain(`developer_instructions=${JSON.stringify(text)}`);
      expect(argv?.join(" ")).not.toContain("model_instructions_file");
      expect(existsSync(promptPath(text))).toBe(false);
    });

    test("a file that cannot be written is an error naming its path, no Codex starts, and no temp file is left behind", async () => {
      const text = uniqueText();
      const path = promptPath(text);
      mkdirSync(path, { recursive: true });
      try {
        const { result, argv } = await start(kind, { mode: "replace", text });

        expect(result.ok === false && result.error).toContain(path);
        expect(argv).toBeUndefined();
        expect(
          readdirSync(dirname(path)).filter((name) => name.startsWith(basename(path))),
        ).toEqual([basename(path)]);
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    });

    test.each([
      { folder: "cannot be searched", uid: undefined, cause: "EACCES" },
      { folder: "belongs to another user", uid: 0, cause: "is not a folder owned by this user" },
    ])(
      "a prompt folder that $folder is an error naming the file and its cause",
      async ({ uid, cause }) => {
        const savedTmp = process.env.TMPDIR;
        const tmp = mkdtempSync(join(tmpdir(), "yok-codex-tmp-"));
        const folder = join(tmp, "yok-system-prompts");
        mkdirSync(folder);
        chmodSync(folder, 0o000);
        process.env.TMPDIR = tmp;
        const getuid =
          uid === undefined ? undefined : spyOn(process, "getuid").mockReturnValue(uid);
        try {
          const text = uniqueText();
          const { result, argv } = await start(kind, { mode: "replace", text });

          expect(result.ok).toBe(false);
          expect(result.ok === false && result.error).toContain(
            `system prompt file ${promptPath(text)} cannot be written`,
          );
          expect(result.ok === false && result.error).toContain(cause);
          expect(argv).toBeUndefined();
        } finally {
          getuid?.mockRestore();
          process.env.TMPDIR = savedTmp;
          chmodSync(folder, 0o700);
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    );

    test.each(["append", "replace"] as const)(
      "no log line holds the text in %s mode",
      async (mode) => {
        const lines: string[] = [];
        const log = jsonLogger({ level: "debug", write: (line) => lines.push(line) });
        const text = `SECRET_SYS ${randomUUID()}`;
        try {
          await start(kind, { mode, text }, log);
          expect(lines.join("\n")).not.toContain("SECRET_SYS");
        } finally {
          rmSync(promptPath(text), { force: true });
        }
      },
    );
  });
});

describe("redactCodexRunArgs", () => {
  test("the prompt and developer instructions are hidden, every other argument kept", () => {
    const args = codexRunArgs({
      prompt: "my secret task",
      cwd: "/repo",
      model: "gpt-5",
      systemPrompt: "secret rules",
    });

    const redacted = redactCodexRunArgs(args);

    expect(redacted.join(" ")).not.toContain("secret");
    expect(redacted.at(-1)).toBe("[redacted]");
    expect(redacted.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    expect(redacted).toContain("gpt-5");
  });
});
