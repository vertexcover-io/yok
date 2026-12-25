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
      `hooks.SessionStart=[{hooks = [{type = "command", command = "'/b' '/o.ts' 'hook' 'session-start' '--agent' 'codex' '--handler' 'link-session'", timeout = 30}]}]`,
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

  test("every launch bypasses Codex's approvals and sandbox, so a run can reach the network, .git and the yok home", () => {
    expect(codexArgs({}).slice(0, 2)).toEqual([
      "--dangerously-bypass-hook-trust",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(codexArgs({ orchestrateArgv: ARGV, model: "gpt-5", prompt: "go" })).toContain(
      "--dangerously-bypass-approvals-and-sandbox",
    );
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

describe("codexProvider.promptWhenReady", () => {
  const cases: readonly (readonly [string, string, boolean, "sent" | "not-ready"])[] = [
    ["an empty input marker", "header\n›\nfooter", false, "sent"],
    ["a box showing only Codex's dim hint", HINT_BOX, false, "sent"],
    ["a box holding typed text", "\x1b[1m›\x1b[0m half typed", false, "not-ready"],
    ["undimmed text after the marker", "› Ask Codex to do anything", false, "not-ready"],
    ["an empty marker while Codex works", `${WORKING}\n${HINT_BOX}`, false, "not-ready"],
    ["an empty marker while Codex works, sent while busy", `${WORKING}\n${HINT_BOX}`, true, "sent"],
    ["typed text while Codex works, sent while busy", `${WORKING}\n› half`, true, "not-ready"],
    ["no input marker at all", "Select an option\n1. Yes", false, "not-ready"],
  ];
  for (const [name, screen, whileBusy, expected] of cases) {
    test(`${name} is ${expected}`, async () => {
      const { pane, calls } = screenPane(screen);
      const result = await codexProvider({ host: fakeHost({}) }).promptWhenReady(pane, "continue", {
        whileBusy,
      });

      expect(result).toEqual({ ok: true, value: expected });
      expect(calls.length > 0).toBe(expected === "sent");
    });
  }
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

  test("trusts the folder it respawns in through a -c override", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-codex-cwd-")));
    const provider = codexProvider({ host: fakeHost({}) });
    const { pane, calls } = screenPane("");

    await provider.relaunch(pane, "s1", { cwd });

    const spec = calls.find(([name]) => name === "respawn")?.[1] as TerminalSpec | undefined;
    expect(spec?.argv).toContain(`projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`);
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

    test("a failed write leaves no temp file behind", async () => {
      const text = uniqueText();
      const path = promptPath(text);
      mkdirSync(path, { recursive: true });
      try {
        await start(kind, { mode: "replace", text });

        expect(
          readdirSync(dirname(path)).filter((name) => name.startsWith(basename(path))),
        ).toEqual([basename(path)]);
      } finally {
        rmSync(path, { recursive: true, force: true });
      }
    });

    test("append passes the text in the argv and writes no file", async () => {
      const text = uniqueText();
      const { argv } = await start(kind, { mode: "append", text });

      expect(argv).toContain(`developer_instructions=${JSON.stringify(text)}`);
      expect(argv?.join(" ")).not.toContain("model_instructions_file");
      expect(existsSync(promptPath(text))).toBe(false);
    });

    test("a file that cannot be written is an error naming its path, and no Codex starts", async () => {
      const text = uniqueText();
      const path = promptPath(text);
      mkdirSync(path, { recursive: true });
      try {
        const { result, argv } = await start(kind, { mode: "replace", text });

        expect(result.ok === false && result.error).toContain(path);
        expect(argv).toBeUndefined();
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
