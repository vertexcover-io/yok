import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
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
import { DoctorJsonSchema } from "@yok/core";
import { loadConfigFile, type State, StateSchema, type WorkflowRun } from "@yok/sdk";
import { VERSION } from "@yok/sdk/internal";
import { readPort } from "@yok/server";
import { savedRun, savedRuns, savedState, seedRuns } from "./test-runs.ts";

const TIMEOUT_MS = 40_000;
// Bun would load the repo's .env into the CLI, and from there the server and tmux, by itself.
const NO_DOTENV = "--env-file=/dev/null";

const CLI = join(import.meta.dir, "index.ts");
const FAKE_AGENT = join(
  import.meta.dir,
  "..",
  "..",
  "core",
  "src",
  "agents",
  "fixtures",
  "fake-agent.ts",
);
const ORCHESTRATE = [CLI, "orchestrate"] as const;

const OK_WORKFLOW = [
  "name: ok",
  "inputs:",
  "  prompt: { type: string }",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "",
].join("\n");

// One exec node that exits 1, so the run fails on it.
const FAIL_WORKFLOW = [
  "name: fail",
  "inputs:",
  "  prompt: { type: string }",
  "nodes:",
  "  - id: two",
  "    type: exec",
  "    runtime: sh",
  '    script: "exit 1"',
  "    input: null",
  "",
].join("\n");

const STALE_WORKFLOW = [
  "name: bad",
  "nodes:",
  "  - id: a",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "  - id: b",
  "    type: exec",
  "    runtime: sh",
  '    script: "true"',
  "    input: null",
  "    dependsOn: [a]",
  "",
].join("\n");

// The binary as packages/cli's build script makes it, written to a temp folder. Only its compile
// step runs: the bundle step rewrites src/generated/ while viewer.test.ts reads those files.
const buildBinary = (): string => {
  const cliDir = join(import.meta.dir, "..");
  const { scripts } = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
    scripts: { build: string };
  };
  const compile = scripts.build.split(" && ").at(-1) ?? scripts.build;
  const binary = join(mkdtempSync(join(tmpdir(), "yok-bin-")), "yok");
  const built = spawnSync("sh", ["-c", compile.replace("dist/yok", binary)], {
    cwd: cliDir,
    encoding: "utf8",
  });
  if (built.status !== 0) throw new Error(built.stderr);
  return binary;
};

const makeRepo = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-e2e-repo-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".yok/\n");
  writeFileSync(join(dir, "orchestrate.config.json"), '{ "version": 2 }\n');
  writeFileSync(join(dir, "ok.yaml"), OK_WORKFLOW);
  writeFileSync(join(dir, "bad.yaml"), STALE_WORKFLOW);
  writeFileSync(join(dir, "fail.yaml"), FAIL_WORKFLOW);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

// A server started by ensureServer runs with its cwd set to YOK_HOME.
const serverPids = (home: string): readonly number[] =>
  spawnSync("lsof", ["-t", "-a", "-d", "cwd", "+d", home], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line !== "")
    .map(Number)
    .filter((pid) =>
      spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(
        "server start",
      ),
    );

type TestEnv = Readonly<{ home: string; socket: string; fakeOut: string; env: NodeJS.ProcessEnv }>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const makeEnv = (owner: Array<() => void> = cleanups): TestEnv => {
  const home = mkdtempSync(join(tmpdir(), "yok-run-e2e-home-"));
  const socket = `yok-e2e-${randomUUID()}`;
  const fakeOut = join(mkdtempSync(join(tmpdir(), "yok-run-e2e-out-")), "out.jsonl");
  owner.push(() => {
    for (const pid of serverPids(home)) process.kill(pid, "SIGKILL");
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    socket,
    fakeOut,
    env: {
      ...process.env,
      YOK_HOME: home,
      YOK_TMUX_SOCKET: socket,
      YOK_CLAUDE_BIN: FAKE_AGENT,
      FAKE_AGENT_OUT: fakeOut,
    },
  };
};

const yok = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
): { code: number; stdout: string; stderr: string } => {
  const run = spawnSync("bun", [NO_DOTENV, CLI, ...args], { cwd, env, encoding: "utf8" });
  return { code: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
};

const spawnHarness = (
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolvePromise) => {
    const child = spawn("bun", [NO_DOTENV, CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });

const stopServer = (cwd: string, env: NodeJS.ProcessEnv): void => {
  yok(cwd, env, "server", "stop");
};

// A record still being written has no newline yet, so the text after the last one is left out.
const readLines = (path: string): Array<Record<string, unknown>> =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .slice(0, -1)
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

// The doctor runs the fake agent with --version; the launch is the call that carries the hooks.
const isLaunch = (record: Record<string, unknown>): boolean =>
  Array.isArray(record.argv) && record.argv.includes("--settings");

const waitFor = (predicate: () => boolean, timeoutMs = 5000): void => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    Bun.sleepSync(50);
  }
};

describe("yok run", () => {
  test(
    "a bare name runs the project's workflow from the config's workflowPath",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(
        join(repo, "orchestrate.config.json"),
        JSON.stringify({ version: 2, workflowPath: "flows" }),
      );
      mkdirSync(join(repo, "flows"));
      writeFileSync(
        join(repo, "flows", "nightly.yaml"),
        OK_WORKFLOW.replace("name: ok", "name: nightly"),
      );

      expect(yok(repo, env, "run", "nightly", "--no-open").code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test("a bare name neither shipped nor in workflowPath fails naming the files it looked for", () => {
    const repo = makeRepo();
    const { env } = makeEnv();

    const result = yok(repo, env, "run", "ghost", "--no-open");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no workflow ghost; looked for ");
  });

  test(
    "a workflow that declares no required prompt runs without --prompt",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();

      const result = yok(repo, env, "run", "ok.yaml", "--no-open");
      expect(result.code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const argv = readLines(fakeOut).find(isLaunch)?.argv;
      const prompt = Array.isArray(argv) ? argv.at(-1) : undefined;
      expect(prompt).toContain("--inputs {}");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "a supplied --name reaches the launched agent without replacing the prompt input",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();

      const result = yok(
        repo,
        env,
        "run",
        "ok.yaml",
        "--prompt",
        "different",
        "--name",
        "fix-login",
      );
      expect(result.code).toBe(0);
      const isSession = (record: Record<string, unknown>) => isLaunch(record);
      waitFor(() => readLines(fakeOut).some(isSession));
      const launch = readLines(fakeOut).find(isSession);
      const argv = launch?.argv;
      const prompt = Array.isArray(argv) ? argv.at(-1) : undefined;
      expect(prompt).toContain('--inputs {"prompt":"different"} --name fix-login');

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC24: yok run sends the workflow's tiers, so the default deep tier launches on the workflow's opus-y over the config's opus-x",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(
        join(repo, "orchestrate.config.json"),
        JSON.stringify({
          version: 2,
          agents: { claude: { tiers: { models: { deep: { model: "opus-x" } } } } },
        }),
      );
      writeFileSync(
        join(repo, "deep.yaml"),
        `tiers:\n  models:\n    deep: { model: opus-y }\n${OK_WORKFLOW}`,
      );

      expect(yok(repo, env, "run", "deep.yaml", "--prompt", "hi", "--no-open").code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const argv = readLines(fakeOut).find(isLaunch)?.argv;
      const args = Array.isArray(argv) ? argv.map(String) : [];

      expect(args[args.indexOf("--model") + 1]).toBe("opus-y");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "the agent session starts with the .env, config env and workflow env and envFile values",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(join(repo, ".env"), "E2E_DOTENV=dotenv\nE2E_SHARED=dotenv\n");
      writeFileSync(
        join(repo, "orchestrate.config.json"),
        JSON.stringify({ version: 2, env: { E2E_CONFIG: "config", E2E_SHARED: "config" } }),
      );
      writeFileSync(join(repo, "flow.env"), "E2E_FLOW_FILE=file\n");
      writeFileSync(
        join(repo, "env.yaml"),
        `envFile: flow.env\nenv:\n  E2E_SHARED: workflow\n${OK_WORKFLOW}`,
      );

      expect(yok(repo, env, "run", "env.yaml", "--prompt", "hi", "--no-open").code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const launched = readLines(fakeOut).find(isLaunch)?.env as Record<string, string>;

      expect(launched).toMatchObject({
        E2E_DOTENV: "dotenv",
        E2E_CONFIG: "config",
        E2E_FLOW_FILE: "file",
        E2E_SHARED: "workflow",
      });

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "the built yok binary loads no .env, so a repo's agent variables never reach the pane",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(join(repo, ".env"), "ANTHROPIC_BASE_URL=http://app-gateway\n");
      const binary = buildBinary();

      const result = spawnSync(binary, ["run", "ok.yaml", "--prompt", "hi", "--no-open"], {
        cwd: repo,
        env,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const launched = readLines(fakeOut).find(isLaunch)?.env as Record<string, string>;

      expect(launched.ANTHROPIC_BASE_URL).toBeUndefined();

      spawnSync(binary, ["server", "stop"], { cwd: repo, env });
    },
    TIMEOUT_MS,
  );

  test(
    "a workflow whose required topic input is not given fails the run before any session starts",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(
        join(repo, "topic.yaml"),
        OK_WORKFLOW.replace("nodes:", "  topic: { type: string, required: true }\nnodes:"),
      );

      const result = yok(repo, env, "run", "topic.yaml", "--prompt", "hi", "--no-open");

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("inputs.topic");
      expect(readLines(fakeOut).some(isLaunch)).toBe(false);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "a workflow whose default tier no layer maps fails the run before any session starts",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(join(repo, "turbo.yaml"), `tiers: { default: turbo }\n${OK_WORKFLOW}`);

      const result = yok(repo, env, "run", "turbo.yaml", "--prompt", "hi", "--no-open");

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('default tier "turbo"');
      expect(readLines(fakeOut).some(isLaunch)).toBe(false);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC308: a run in a checkout whose config is invalid is refused with the config's error, though adding never loads the config, so the checkout stays a project",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      writeFileSync(
        join(repo, "orchestrate.config.json"),
        JSON.stringify({ version: 2, tiers: { deep: { agent: "claude", model: "opus" } } }),
      );

      const result = yok(repo, env, "run", "ok.yaml", "--prompt", "hi", "--no-open");

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('Unrecognized key: "tiers"');
      expect(readLines(fakeOut).some(isLaunch)).toBe(false);
      const listed = JSON.parse(yok(repo, env, "project", "list", "--json").stdout);
      expect(listed.projects).toEqual([expect.objectContaining({ path: repo, status: "ready" })]);
    },
    TIMEOUT_MS,
  );

  test(
    "SC306: yok run in an unregistered checkout adds it under its folder's name and starts the run; a second run adds nothing",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();
      const start = () =>
        yok(repo, env, "run", "ok.yaml", "--prompt", "x", "--no-attach", "--no-open");

      const first = start();
      const second = start();

      expect(first.code).toBe(0);
      expect(first.stdout.split("\n")[0]).toMatch(/^r-[0-9a-f]+$/);
      expect(second.code).toBe(0);
      const listed = JSON.parse(yok(repo, env, "project", "list", "--json").stdout);
      expect(listed.projects).toEqual([
        expect.objectContaining({ name: basename(repo).toLowerCase(), path: repo }),
      ]);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC16: yok run --skip nope is refused before any run starts, and --skip b reaches the run, whose next ends b user-skipped",
    async () => {
      const repo = makeRepo();
      const { env, home, fakeOut } = makeEnv();
      writeFileSync(
        join(repo, "two.yaml"),
        OK_WORKFLOW.replace("name: ok", "name: two").concat(
          '  - { id: b, type: exec, runtime: sh, script: "true", input: null }\n',
        ),
      );
      const start = (workflow: string, skip: string) =>
        yok(
          repo,
          env,
          "run",
          workflow,
          "--prompt",
          "x",
          "--skip",
          skip,
          "--name",
          "demo",
          "--no-attach",
          "--no-open",
        );

      const refused = start("ok.yaml", "nope");
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain('ok has no stage "nope"');
      expect(await savedRuns(home)).toEqual([]);

      expect(start("two.yaml", "b").code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const sessionEnv = readLines(fakeOut).find(isLaunch)?.env as NodeJS.ProcessEnv;
      const orchestrate = (...args: string[]) =>
        spawnSync("bun", [NO_DOTENV, ...ORCHESTRATE, ...args], {
          cwd: repo,
          env: sessionEnv,
          encoding: "utf8",
        });
      expect(orchestrate("init", "demo").status).toBe(0);
      const handed = JSON.parse(orchestrate("next", "--run", "demo").stdout);
      expect(handed.steps.map((step: { nodeId: string }) => step.nodeId)).toEqual(["a"]);
      expect(orchestrate("exec", handed.steps[0].nodeRunId, "--run", "demo").status).toBe(0);
      expect(JSON.parse(orchestrate("next", "--run", "demo").stdout)).toEqual({
        kind: "finished",
        status: "completed",
      });
      expect(JSON.parse(orchestrate("get", "nodeRuns.b", "--run", "demo").stdout)).toMatchObject({
        status: "skipped",
        output: { reason: "user-skipped", proof: { path: "b" } },
      });

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC307: a folder name another checkout already holds is refused with the way out, and no run starts",
    async () => {
      const inFolder = (): string => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-e2e-clash-")));
        const dir = join(parent, "repo");
        mkdirSync(dir);
        execFileSync("git", ["init", "-q"], { cwd: dir });
        writeFileSync(join(dir, "ok.yaml"), OK_WORKFLOW);
        return dir;
      };
      const [held, clashing] = [inFolder(), inFolder()];
      const { env, home, fakeOut } = makeEnv();
      expect(yok(held, env, "project", "add").stdout).toContain("added repo");

      const run = yok(clashing, env, "run", "ok.yaml", "--prompt", "x", "--no-open");

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("conflict: a project named repo already exists");
      expect(run.stderr).toContain(
        "add this checkout under another name with yok project add NAME, then pass --project NAME",
      );
      expect(readLines(fakeOut).some(isLaunch)).toBe(false);
      expect(await savedRuns(home)).toEqual([]);

      stopServer(held, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC106: a run in a repo whose .yok/types is from yok 0.0.0-0 starts and leaves the CLI's types there",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      const types = join(repo, ".yok", "types");
      mkdirSync(types, { recursive: true });
      writeFileSync(join(types, "VERSION"), "0.0.0-0\n");

      expect(yok(repo, env, "run", "ok.yaml", "--prompt", "hi", "--no-open").code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));

      expect(readFileSync(join(types, "VERSION"), "utf8").trim()).toBe(VERSION);
      expect(existsSync(join(types, "index.d.ts"))).toBe(true);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  describe("one default run", () => {
    const sharedCleanups: Array<() => void> = [];
    let repo = "";
    let testEnv: TestEnv = { home: "", socket: "", fakeOut: "", env: {} };
    let run = { code: 1, stdout: "", stderr: "" };
    let launch: Record<string, unknown> | undefined;

    beforeAll(() => {
      repo = makeRepo();
      testEnv = makeEnv(sharedCleanups);
      run = yok(repo, testEnv.env, "run", "ok.yaml", "--prompt", "hi");
      waitFor(() => readLines(testEnv.fakeOut).some(isLaunch));
      launch = readLines(testEnv.fakeOut).find(isLaunch);
    }, TIMEOUT_MS);

    afterAll(() => {
      stopServer(repo, testEnv.env);
      for (const cleanup of sharedCleanups.splice(0)) cleanup();
    });

    test("SC12: starts a server, launches the fake agent, and server status shows its pid and port", () => {
      expect(run.code).toBe(0);
      const [runId, attach] = run.stdout.trim().split("\n");
      expect(runId).toMatch(/^r-[0-9a-f]{8}$/);
      // From source the hint names yok-dev: a plain `yok` is the release binary, whose home has no such run.
      expect(attach).toBe(`yok-dev attach --run-id ${runId}`);

      const status = yok(repo, testEnv.env, "server", "status");
      expect(status.code).toBe(0);
      expect(status.stdout).toMatch(
        new RegExp(`^pid \\d+, version .+, port ${readPort(testEnv.home)}\\n$`),
      );

      const argv = launch?.argv as string[] | undefined;
      expect(argv?.at(-1)).toContain(`/yok:orchestrate --workflow ${join(repo, "ok.yaml")}`);
      expect(launch?.runId).toBe(runId);
    });

    test(
      "SC6: the run starts with no session, its terminal is the launched tmux name, and a SessionStart hook call links the session",
      async () => {
        const runId = run.stdout.trim().split("\n")[0] ?? "";
        expect(launch?.argv).not.toContain("--session-id");

        const saved = () => savedRun(testEnv.home, runId);
        expect((await saved())?.sessions).toEqual([]);
        const tmuxNames = spawnSync(
          "tmux",
          ["-L", testEnv.socket, "list-sessions", "-F", "#{session_name}"],
          { encoding: "utf8" },
        ).stdout.split("\n");
        expect(tmuxNames).toContain((await saved())?.terminal ?? "");

        const hook = spawnSync(
          "bun",
          [
            ...ORCHESTRATE,
            "hook",
            "session-start",
            "--agent",
            "claude",
            "--handler",
            "link-session",
          ],
          {
            cwd: String(launch?.cwd),
            env: launch?.env as NodeJS.ProcessEnv,
            input: JSON.stringify({
              session_id: "claude-chose-this",
              source: "startup",
              cwd: repo,
            }),
            encoding: "utf8",
          },
        );
        expect(hook.status).toBe(0);
        expect((await saved())?.sessions).toEqual([
          { agent: "claude", sessionId: "claude-chose-this" },
        ]);
      },
      TIMEOUT_MS,
    );
  });

  test(
    "at LOG_LEVEL=debug, run logs its run id, and each request's reqId matches server.log",
    () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();

      const run = yok(repo, { ...env, LOG_LEVEL: "debug" }, "run", "ok.yaml", "--prompt", "hi");
      expect(run.code).toBe(0);
      const runId = run.stdout.trim().split("\n")[0];
      const cliLines = run.stderr
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>);

      expect(cliLines).toContainEqual(
        expect.objectContaining({ component: "cli", command: "run", msg: "run started", runId }),
      );
      const post = cliLines.find(
        (line) => line.msg === "server request finished" && line.path === "/api/runs",
      );
      expect(typeof post?.reqId).toBe("string");
      expect(readFileSync(join(home, "server.log"), "utf8")).toContain(`"reqId":"${post?.reqId}"`);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC309: a workflow's env check for an unset key blocks the run before any agent launches",
    async () => {
      const repo = makeRepo();
      const { env, home, fakeOut } = makeEnv();
      const doctor = [
        "doctor:",
        "  - check: env",
        "    key: YOK_E2E_UNSET_KEY",
        "    fix: Set YOK_E2E_UNSET_KEY in .env",
      ];
      writeFileSync(join(repo, "needs-key.yaml"), [...doctor, OK_WORKFLOW].join("\n"));
      const { YOK_E2E_UNSET_KEY: _, ...withoutKey } = env;

      const run = yok(repo, withoutKey, "run", "needs-key.yaml", "--prompt", "x");
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("BLOCKED env:YOK_E2E_UNSET_KEY");
      const launches = readLines(fakeOut).filter((record) => isLaunch(record));
      expect(launches).toEqual([]);
      expect(await savedRuns(home)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a notifier without the Slack keys blocks the run; the same keys in the workflow's env let it start",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();
      const { SLACK_BOT_TOKEN: _token, SLACK_CHANNEL_ID: _channel, ...withoutKeys } = env;
      const notifierWorkflow = `notifier: {}\n${OK_WORKFLOW}`;
      writeFileSync(join(repo, "bare.yaml"), notifierWorkflow);
      writeFileSync(
        join(repo, "keyed.yaml"),
        `env:\n  SLACK_BOT_TOKEN: xoxb-e2e\n  SLACK_CHANNEL_ID: C1\n${notifierWorkflow}`,
      );

      const blocked = yok(repo, withoutKeys, "run", "bare.yaml", "--prompt", "x");
      expect(blocked.code).toBe(1);
      expect(blocked.stderr).toContain("BLOCKED notifier");

      const started = yok(repo, withoutKeys, "run", "keyed.yaml", "--prompt", "x", "--no-open");
      expect(started.stderr).not.toContain("BLOCKED");
      expect(started.code).toBe(0);

      stopServer(repo, withoutKeys);
    },
    TIMEOUT_MS,
  );

  test(
    "--config FILE, resolved against the current folder, is saved on the run and recorded by init, even with no config in the repo",
    async () => {
      const repo = makeRepo();
      rmSync(join(repo, "orchestrate.config.json"));
      mkdirSync(join(repo, "configs"));
      const file = join(repo, "configs", "custom.json");
      writeFileSync(file, '{ "version": 2 }\n');
      const { env, home, fakeOut } = makeEnv();

      const run = yok(
        join(repo, "configs"),
        env,
        "run",
        "../ok.yaml",
        "--prompt",
        "hi",
        "--config",
        "custom.json",
      );
      expect(run.stderr).not.toContain("BLOCKED");
      expect(run.code).toBe(0);
      const runId = run.stdout.trim().split("\n")[0] ?? "";
      expect((await savedRun(home, runId))?.config).toBe(file);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const launch = readLines(fakeOut).find(isLaunch);
      const init = spawnSync("bun", [...ORCHESTRATE, "init", "fix-login"], {
        cwd: String(launch?.cwd),
        env: launch?.env as NodeJS.ProcessEnv,
        encoding: "utf8",
      });
      expect(init.status).toBe(0);
      const state = await savedState(home, runId);
      expect(state?.config).toEqual({ path: file, root: join(repo, "configs") });

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test.each([
    ["--interaction false", ["ok.yaml", "--interaction", "false"], "cli"],
    ["a workflow file with interaction: false", ["unattended.yaml"], "workflow"],
  ] as const)(
    "SC510: %s is saved on the run as interaction false, with where it came from",
    async (_case, args, source) => {
      const repo = makeRepo();
      writeFileSync(
        join(repo, "unattended.yaml"),
        OK_WORKFLOW.replace("name: ok", "name: ok\npolicies:\n  interaction: false"),
      );
      const { env, home } = makeEnv();

      const run = yok(repo, env, "run", ...args, "--prompt", "x");

      expect(run.stderr).not.toContain("BLOCKED");
      expect(run.code).toBe(0);
      const runId = run.stdout.trim().split("\n")[0] ?? "";
      expect((await savedRun(home, runId))?.policies).toEqual({
        values: { interaction: false, learning: true },
        sources: { interaction: source, learning: "default" },
      });

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "--config naming a missing file stops yok run before any run or session starts",
    async () => {
      const repo = makeRepo();
      const file = join(repo, "custom.json");
      const { env, home, fakeOut } = makeEnv();

      const run = yok(repo, env, "run", "ok.yaml", "--prompt", "x", "--config", "custom.json");

      expect(run.code).toBe(1);
      expect(run.stderr).toContain(file);
      expect(readLines(fakeOut).some(isLaunch)).toBe(false);
      expect(await savedRuns(home)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "SC13: a workflow that names dependsOn fails to compile on the server and records no run",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();

      const run = yok(repo, { ...env, LOG_LEVEL: "" }, "run", "bad.yaml", "--prompt", "x");
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("schema: nodes.1.dependsOn: dependsOn is gone");
      expect(run.stderr).not.toContain("    at ");
      expect(await savedRuns(home)).toEqual([]);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC1012: in an empty home, yok run and yok view use the one port in server.port, with no viewer.port and no key, and stop stops the server",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();

      const run = yok(repo, env, "run", "ok.yaml", "--prompt", "x", "--no-attach", "--no-open");
      expect(run.code).toBe(0);
      const port = readPort(home);
      const [runId = "", , view = ""] = run.stdout.trim().split("\n");
      expect(view).toBe(`view: http://localhost:${port}/runs/${runId}`);
      const page = await fetch(view.slice("view: ".length));
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");

      const printed = yok(repo, env, "view", "--print");
      expect([printed.code, printed.stdout.trim()]).toEqual([0, `http://localhost:${port}/`]);
      expect(existsSync(join(home, "viewer.port"))).toBe(false);
      expect(existsSync(join(home, ".env"))).toBe(false);

      const pid = Number(readFileSync(join(home, "server.pid"), "utf8"));
      expect(yok(repo, env, "server", "stop").code).toBe(0);
      expect(existsSync(join(home, "server.pid"))).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
    },
    TIMEOUT_MS,
  );

  test(
    "SC15: two runs started together succeed with different ids and one server",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();

      const [a, b] = await Promise.all([
        spawnHarness(repo, env, ["run", "ok.yaml", "--prompt", "x"]),
        spawnHarness(repo, env, ["run", "ok.yaml", "--prompt", "x"]),
      ]);
      expect(a.code).toBe(0);
      expect(b.code).toBe(0);
      const idA = a.stdout.trim().split("\n")[0];
      const idB = b.stdout.trim().split("\n")[0];
      expect(idA).not.toBe(idB);

      expect((await savedRuns(home)).map((saved) => saved.id).sort()).toEqual(
        [idA, idB].filter((id) => id !== undefined).sort(),
      );
      expect(serverPids(home)).toHaveLength(1);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "from source, a run replaces the server an earlier command started, so it runs the new code",
    () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();
      const pid = (): string => yok(repo, env, "server", "status").stdout.split(",")[0] ?? "";

      expect(yok(repo, env, "run", "ok.yaml", "--prompt", "x").code).toBe(0);
      const first = pid();
      expect(yok(repo, env, "run", "ok.yaml", "--prompt", "x").code).toBe(0);
      const second = pid();

      expect(first).toMatch(/^pid \d+$/);
      expect(second).toMatch(/^pid \d+$/);
      expect(second).not.toBe(first);
      expect(serverPids(home)).toHaveLength(1);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "server restart starts a stopped server, replaces a running one, and leaves the run's tmux session alive",
    () => {
      const repo = makeRepo();
      const { env, home, socket } = makeEnv();
      const status = () => yok(repo, env, "server", "status").stdout.trim();

      const started = yok(repo, env, "server", "restart");
      expect(started.code).toBe(0);
      expect(started.stdout).toMatch(
        /^restarted the yok server \(pid \d+, version .+\); its tmux sessions keep running\n$/,
      );

      expect(yok(repo, env, "run", "ok.yaml", "--prompt", "x").code).toBe(0);
      const before = status();
      expect(yok(repo, env, "server", "restart").code).toBe(0);
      const after = status();

      expect(before).toMatch(/^pid \d+, version /);
      expect(after).toMatch(/^pid \d+, version /);
      expect(after).not.toBe(before);
      expect(serverPids(home)).toHaveLength(1);
      const sessions = spawnSync("tmux", ["-L", socket, "list-sessions", "-F", "#{session_name}"], {
        encoding: "utf8",
      });
      expect(sessions.stdout.trim().length).toBeGreaterThan(0);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC16: server stop removes the pid file but the run's tmux session stays alive",
    () => {
      const repo = makeRepo();
      const { env, home, socket } = makeEnv();

      const run = yok(repo, env, "run", "ok.yaml", "--prompt", "x");
      expect(run.code).toBe(0);

      const stop = yok(repo, env, "server", "stop");
      expect(stop.code).toBe(0);
      expect(existsSync(join(home, "server.pid"))).toBe(false);

      const sessions = spawnSync("tmux", ["-L", socket, "list-sessions", "-F", "#{session_name}"], {
        encoding: "utf8",
      });
      expect(sessions.stdout.trim().length).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );

  test(
    "SC17: doctor --json rows include tmux and claude",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();

      const result = yok(repo, env, "doctor", "--json");
      const json = DoctorJsonSchema.parse(JSON.parse(result.stdout));
      const names = json.results.map((row) => row.name);
      expect(names).toContain("tmux");
      expect(names).toContain("claude");
    },
    TIMEOUT_MS,
  );

  test(
    "SC72, SC108: a dev server in HOME/.yok-dev and a release-home server in YOK_HOME answer on their own ports, list only their own run, and shim it under their own home",
    async () => {
      const repo = makeRepo();
      const base = makeEnv();
      const { YOK_HOME: _home, ...withoutHome } = base.env;
      const userHome = realpathSync(mkdtempSync(join(tmpdir(), "yok-user-home-")));
      const devHome = join(userHome, ".yok-dev");
      const releaseHome = join(userHome, ".yok");
      const out = (name: string) => join(base.home, `${name}.jsonl`);
      const sides = [
        { home: devHome, fakeOut: out("dev"), env: { ...withoutHome, HOME: userHome } },
        {
          home: releaseHome,
          fakeOut: out("release"),
          env: {
            ...base.env,
            YOK_HOME: releaseHome,
            YOK_TMUX_SOCKET: `${base.socket}-release`,
          },
        },
      ].map((side) => ({ ...side, env: { ...side.env, FAKE_AGENT_OUT: side.fakeOut } }));
      cleanups.push(() => {
        for (const { home } of sides)
          for (const pid of serverPids(home)) process.kill(pid, "SIGKILL");
        spawnSync("tmux", ["-L", `${base.socket}-release`, "kill-server"]);
      });
      const ask = (home: string, path: string) =>
        fetch(`http://127.0.0.1:${readPort(home)}${path}`);

      const runIds = sides.map(({ env }) => {
        const run = yok(repo, env, "run", "ok.yaml", "--prompt", "x");
        expect(run.code).toBe(0);
        return run.stdout.trim().split("\n")[0] ?? "";
      });

      for (const [index, side] of sides.entries()) {
        const other = sides[1 - index]?.home ?? "";
        expect((await ask(side.home, "/api/health")).status).toBe(200);
        expect((await savedRuns(side.home)).map((saved) => saved.id)).toEqual([
          runIds[index] ?? "",
        ]);
        expect((await ask(other, `/api/runs/${runIds[index]}/view`)).status).toBe(404);
        waitFor(() => readLines(side.fakeOut).some(isLaunch));
        const launched = readLines(side.fakeOut).find(isLaunch)?.env as Record<string, string>;
        const [shimDir = ""] = (launched.PATH ?? "").split(":");
        expect(dirname(shimDir)).toBe(join(side.home, "shims"));
      }
      expect(readPort(devHome)).not.toBe(readPort(releaseHome));

      for (const { env } of sides) stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC611: yok run --no-attach --no-open prints three lines: the run id, yok-dev attach --run-id ID, and view: URL",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();

      const run = yok(repo, env, "run", "ok.yaml", "--prompt", "go", "--no-attach", "--no-open");

      expect(run.code).toBe(0);
      const [runId = "", ...rest] = run.stdout.trim().split("\n");
      expect(runId).toMatch(/^r-[0-9a-f]{8}$/);
      expect(rest).toEqual([
        `yok-dev attach --run-id ${runId}`,
        expect.stringMatching(/^view: http/),
      ]);
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});

describe("yok resume", () => {
  test(
    "yok resume --run-id for a run that never ran orchestrate init tells the person to start it again with yok run",
    () => {
      const repo = makeRepo();
      const { env } = makeEnv();
      const started = yok(
        repo,
        env,
        "run",
        "ok.yaml",
        "--prompt",
        "go",
        "--no-attach",
        "--no-open",
      );
      expect(started.code).toBe(0);
      const runId = started.stdout.trim().split("\n")[0] ?? "";

      const resumed = yok(repo, env, "resume", "--run-id", runId, "--no-attach", "--no-open");

      expect(resumed.code).toBe(1);
      expect(resumed.stderr).toContain(
        `run ${runId} never started its agent session; start it again with yok run`,
      );
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC610: after its tmux server is killed, yok resume other --run-id ID is refused as naming different runs, yok resume demo relaunches claude --resume s-1 with the resume prompt, and a second resume is told to attach",
    () => {
      const repo = makeRepo();
      const { env, fakeOut, socket } = makeEnv();
      const launches = () => readLines(fakeOut).filter(isLaunch);
      const started = yok(
        repo,
        env,
        "run",
        "ok.yaml",
        "--name",
        "demo",
        "--prompt",
        "go",
        "--no-attach",
        "--no-open",
      );
      expect(started.code).toBe(0);
      const runId = started.stdout.trim().split("\n")[0] ?? "";
      waitFor(() => launches().length === 1);
      // what the agent would run inside its session: init names the run, the hook links s-1
      const sessionEnv = launches()[0]?.env as NodeJS.ProcessEnv;
      const orchestrate = (...args: string[]) =>
        spawnSync("bun", [NO_DOTENV, ...ORCHESTRATE, ...args], {
          cwd: repo,
          env: sessionEnv,
          encoding: "utf8",
        });
      expect(orchestrate("init", "demo").status).toBe(0);
      expect(orchestrate("link-session", "--agent", "claude", "--session-id", "s-1").status).toBe(
        0,
      );
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      const args = ["--no-attach", "--no-open"];
      const mismatched = yok(repo, env, "resume", "other", "--run-id", runId, ...args);
      expect(mismatched.code).toBe(1);
      expect(mismatched.stderr).toContain("name different runs");
      expect(launches()).toHaveLength(1);

      const resumed = yok(repo, env, "resume", "demo", "--no-attach", "--no-open");

      expect(resumed.code).toBe(0);
      expect(resumed.stdout.trim().split("\n")).toEqual([
        runId,
        `yok-dev attach --run-id ${runId}`,
        expect.stringMatching(/^view: http/),
      ]);
      waitFor(() => launches().length === 2);
      const argv = (launches()[1]?.argv ?? []) as string[];
      expect(argv.slice(0, 2)).toEqual(["--resume", "s-1"]);
      expect(argv.at(-1)).toBe("/yok:orchestrate --resume demo");

      const again = yok(repo, env, "resume", "demo", "--no-attach", "--no-open");
      expect(again.code).toBe(1);
      expect(again.stderr).toContain("use yok attach demo");
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});

// A repo holding these files too, in a home of its own. A files entry named
// orchestrate.config.yaml takes the place of makeRepo's config.
const setUp = (files: Readonly<Record<string, string>>, agentEnv: NodeJS.ProcessEnv = {}) => {
  const repo = makeRepo();
  if (files["orchestrate.config.yaml"] !== undefined) {
    rmSync(join(repo, "orchestrate.config.json"));
  }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  const testEnv = makeEnv();
  const env = { ...testEnv.env, ...agentEnv };
  cleanups.unshift(() => stopServer(repo, env));
  const start = (file: string, ...args: string[]) =>
    yok(repo, env, "run", file, "--prompt", "hi", ...args, "--no-attach", "--no-open");
  return { ...testEnv, env, repo, start };
};

// The arguments of the agent launch-th yok started, whichever agent it was: only a launch
// carries a run id.
const argvOfLaunch = (fakeOut: string, launch = 0): readonly string[] => {
  const launches = () => readLines(fakeOut).filter((record) => typeof record.runId === "string");
  waitFor(() => launches().length > launch);
  return launches()[launch]?.argv as string[];
};

const promptArgs = (argv: readonly string[]): readonly string[] =>
  argv.flatMap((arg, i) =>
    arg === "--append-system-prompt" || arg === "--system-prompt" ? [arg, argv[i + 1] ?? ""] : [],
  );

describe("yok run with a systemPrompt", () => {
  const config = (mode: string): string =>
    `version: 2\nsystemPrompt: { mode: ${mode}, file: default.md }\n`;
  const workflow = (setting: string): string => `systemPrompt: ${setting}\n${OK_WORKFLOW}`;

  test(
    "append launches the agent with --append-system-prompt and the file's text, quotes, $ and line breaks intact",
    () => {
      const text = 'Answer in one line.\nSay "it\'s $HOME"; never `guess`.\n';
      const { start, fakeOut } = setUp({
        "flow.yaml": workflow("{ mode: append, file: rules.md }"),
        "rules.md": text,
      });

      expect(start("flow.yaml").code).toBe(0);

      expect(promptArgs(argvOfLaunch(fakeOut))).toEqual(["--append-system-prompt", text]);
    },
    TIMEOUT_MS,
  );

  test(
    "a setting's own text, written in the workflow in place of a file, reaches the agent as written",
    () => {
      const { start, fakeOut } = setUp({
        "flow.yaml": workflow('{ mode: replace, text: "You plan trips." }'),
      });

      expect(start("flow.yaml").code).toBe(0);

      expect(promptArgs(argvOfLaunch(fakeOut))).toEqual(["--system-prompt", "You plan trips."]);
    },
    TIMEOUT_MS,
  );

  test(
    "replace launches the agent with --system-prompt and the file's text alone",
    () => {
      const { start, fakeOut } = setUp({
        "flow.yaml": workflow("{ mode: replace, file: rules.md }"),
        "rules.md": "You plan trips.\n",
      });

      expect(start("flow.yaml").code).toBe(0);

      expect(promptArgs(argvOfLaunch(fakeOut))).toEqual(["--system-prompt", "You plan trips.\n"]);
    },
    TIMEOUT_MS,
  );

  test(
    "replace on Codex passes model_instructions_file, a file holding the file's text",
    () => {
      // unique, so a file an earlier run wrote cannot stand in for this one's
      const text = `You plan trips. ${randomUUID()}\n`;
      const { start, fakeOut } = setUp(
        {
          "flow.yaml": `agent: codex\n${workflow("{ mode: replace, file: rules.md }")}`,
          "rules.md": text,
        },
        { YOK_CODEX_BIN: FAKE_AGENT },
      );

      expect(start("flow.yaml").code).toBe(0);

      const key = "model_instructions_file=";
      const setting = argvOfLaunch(fakeOut).find((arg) => arg.startsWith(key)) ?? "";
      const path: string = JSON.parse(setting.slice(key.length));
      cleanups.push(() => rmSync(path, { force: true }));
      expect(readFileSync(path, "utf8")).toBe(text);
    },
    TIMEOUT_MS,
  );

  test(
    "the config's default reaches a workflow that sets nothing, and a workflow's own setting beats it whole",
    () => {
      const { start, fakeOut } = setUp({
        "orchestrate.config.yaml": config("replace"),
        "default.md": "The default.\n",
        "own.yaml": workflow("{ mode: append, file: own.md }"),
        "own.md": "The workflow's own.\n",
      });

      expect(start("ok.yaml").code).toBe(0);
      expect(promptArgs(argvOfLaunch(fakeOut))).toEqual(["--system-prompt", "The default.\n"]);

      expect(start("own.yaml").code).toBe(0);
      expect(promptArgs(argvOfLaunch(fakeOut, 1))).toEqual([
        "--append-system-prompt",
        "The workflow's own.\n",
      ]);
    },
    TIMEOUT_MS,
  );

  test(
    "systemPrompt: none in a workflow skips the config's default, so the agent gets neither flag",
    () => {
      const { start, fakeOut } = setUp({
        "orchestrate.config.yaml": config("append"),
        "default.md": "The default.\n",
        "flow.yaml": workflow("none"),
      });

      expect(start("flow.yaml").code).toBe(0);

      expect(promptArgs(argvOfLaunch(fakeOut))).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "a missing file, an empty one and one over 8000 bytes each refuse the start, naming the file, and leave no run",
    async () => {
      const { start, repo, home } = setUp({
        "missing.yaml": workflow("{ mode: append, file: gone.md }"),
        "empty.yaml": workflow("{ mode: append, file: empty.md }"),
        "empty.md": "\n",
        "long.yaml": workflow("{ mode: append, file: long.md }"),
        "long.md": "a".repeat(8_001),
      });

      const missing = start("missing.yaml");
      const empty = start("empty.yaml");
      const long = start("long.yaml");

      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain(`${join(repo, "gone.md")} does not exist`);
      expect(empty.code).toBe(1);
      expect(empty.stderr).toContain(`${join(repo, "empty.md")} is empty`);
      expect(long.code).toBe(1);
      expect(long.stderr).toContain(`${join(repo, "long.md")} is too long: 8001 bytes`);
      expect(await savedRuns(home)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "after the file is edited mid-run, yok resume relaunches the agent with the original text",
    () => {
      const { start, repo, env, socket, fakeOut } = setUp({
        "flow.yaml": workflow("{ mode: append, file: rules.md }"),
        "rules.md": "The original.\n",
      });
      expect(start("flow.yaml", "--name", "demo").code).toBe(0);
      argvOfLaunch(fakeOut);
      // what the agent would run inside its session: init names the run, the hook links s-1
      const sessionEnv = readLines(fakeOut).find(isLaunch)?.env as NodeJS.ProcessEnv;
      const orchestrate = (...args: string[]) =>
        spawnSync("bun", [NO_DOTENV, ...ORCHESTRATE, ...args], { cwd: repo, env: sessionEnv });
      expect(orchestrate("init", "demo").status).toBe(0);
      expect(orchestrate("link-session", "--agent", "claude", "--session-id", "s-1").status).toBe(
        0,
      );
      spawnSync("tmux", ["-L", socket, "kill-server"]);
      writeFileSync(join(repo, "rules.md"), "Edited.\n");

      expect(yok(repo, env, "resume", "demo", "--no-attach", "--no-open").code).toBe(0);

      const resumed = argvOfLaunch(fakeOut, 1);
      expect(resumed.slice(0, 2)).toEqual(["--resume", "s-1"]);
      expect(promptArgs(resumed)).toEqual(["--append-system-prompt", "The original.\n"]);
    },
    TIMEOUT_MS,
  );
});

describe("yok run with mcpServers", () => {
  const LINEAR = "  linear: { url: https://mcp.linear.app/mcp, tokenEnv: LINEAR_TOKEN }\n";
  const TOOL = "  mytool: { command: npx, args: [-y, my-mcp-server], env: [MYTOOL_KEY] }\n";
  const OTHER = "  mytool: { command: other-server }\n";
  const config = (servers: string): string => `version: 2\nmcpServers:\n${servers}`;
  const workflow = (servers: string): string => `mcpServers:\n${servers}${OK_WORKFLOW}`;
  const ENV_FILE = "LINEAR_TOKEN=lin_e2e\nMYTOOL_KEY=key_e2e\n";

  // The servers Claude was given, by name, with what each one names.
  const mcpConfigOf = (argv: readonly string[]): Record<string, unknown> => {
    const flag = argv.find((arg) => arg.startsWith("--mcp-config=")) ?? "--mcp-config={}";
    return JSON.parse(flag.slice("--mcp-config=".length)).mcpServers ?? {};
  };

  test(
    "the config's servers alone reach the agent, a variable by its name and never its value",
    () => {
      const { start, fakeOut } = setUp({
        "orchestrate.config.yaml": config(LINEAR),
        ".env": ENV_FILE,
      });

      expect(start("ok.yaml").code).toBe(0);

      expect(mcpConfigOf(argvOfLaunch(fakeOut))).toEqual({
        linear: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude expands the ${NAME} itself
          headers: { Authorization: "Bearer ${LINEAR_TOKEN}" },
        },
      });
    },
    TIMEOUT_MS,
  );

  test(
    "the workflow's servers alone reach the agent, and its session env holds the value the agent expands",
    () => {
      const { start, fakeOut } = setUp({ "flow.yaml": workflow(TOOL), ".env": ENV_FILE });

      expect(start("flow.yaml").code).toBe(0);

      expect(Object.keys(mcpConfigOf(argvOfLaunch(fakeOut)))).toEqual(["mytool"]);
      const launch = readLines(fakeOut).find((record) => typeof record.runId === "string");
      expect((launch?.env as NodeJS.ProcessEnv | undefined)?.MYTOOL_KEY).toBe("key_e2e");
    },
    TIMEOUT_MS,
  );

  test(
    "with both, the two are joined by name and the workflow's entry replaces the config's whole",
    () => {
      const { start, fakeOut } = setUp({
        "orchestrate.config.yaml": config(LINEAR + TOOL),
        "flow.yaml": workflow(OTHER),
        ".env": ENV_FILE,
      });

      expect(start("flow.yaml").code).toBe(0);

      const servers = mcpConfigOf(argvOfLaunch(fakeOut));
      expect(Object.keys(servers).sort()).toEqual(["linear", "mytool"]);
      expect(servers.mytool).toEqual({ type: "stdio", command: "other-server" });
    },
    TIMEOUT_MS,
  );

  test(
    "a variable the run's env leaves unset refuses the start naming the server and the variable, and leaves no run",
    async () => {
      // Node leaves an undefined variable out of the child's env, even one this process has.
      const { start, home, fakeOut } = setUp(
        { "flow.yaml": workflow(LINEAR) },
        { LINEAR_TOKEN: undefined },
      );

      const refused = start("flow.yaml");

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("BLOCKED mcp-servers");
      expect(refused.stderr).toContain("linear needs LINEAR_TOKEN, which is not set");
      expect(readLines(fakeOut).filter((record) => typeof record.runId === "string")).toEqual([]);
      expect(await savedRuns(home)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "mcpServers and a systemPrompt set together both reach the agent",
    () => {
      const { start, fakeOut } = setUp({
        "flow.yaml": `systemPrompt: { mode: append, text: "Answer in French." }\n${workflow(TOOL)}`,
        ".env": ENV_FILE,
      });

      expect(start("flow.yaml").code).toBe(0);

      const argv = argvOfLaunch(fakeOut);
      expect(promptArgs(argv)).toEqual(["--append-system-prompt", "Answer in French."]);
      expect(Object.keys(mcpConfigOf(argv))).toEqual(["mytool"]);
    },
    TIMEOUT_MS,
  );

  test(
    "a secret value in .env is in none of the agent's arguments, yok.db, the run's events or yok's logs",
    async () => {
      const secret = `s3cret-${randomUUID()}`;
      // bun test sets NODE_ENV=test, which silences the log unless a level is set
      const { start, fakeOut, home, repo, env } = setUp(
        {
          "orchestrate.config.yaml": config(LINEAR + TOOL),
          ".env": `LINEAR_TOKEN=${secret}\nMYTOOL_KEY=${secret}\n`,
        },
        { LOG_LEVEL: "debug" },
      );

      expect(start("ok.yaml").code).toBe(0);
      const argv = argvOfLaunch(fakeOut);
      const [run] = await savedRuns(home);
      stopServer(repo, env);

      expect(readFileSync(join(home, "server.log"), "utf8")).not.toBe("");
      expect(argv.join("\n")).not.toContain(secret);
      expect(JSON.stringify(run)).not.toContain(secret);
      const files = (dir: string): string[] =>
        readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name));
      const holding = [...files(home), ...files(join(repo, ".yok"))].filter((file) =>
        readFileSync(file).includes(secret),
      );
      expect(holding).toEqual([]);
    },
    TIMEOUT_MS,
  );
});

describe("yok retry", () => {
  // A demo run of fail.yaml whose agent ran init and linked session s-1, with its tmux server
  // killed so the session is gone; orchestrate runs what the agent would inside that session.
  const startGoneRun = () => {
    const repo = makeRepo();
    const { env, fakeOut, socket } = makeEnv();
    const launches = () => readLines(fakeOut).filter(isLaunch);
    const started = yok(
      repo,
      env,
      "run",
      "fail.yaml",
      "--name",
      "demo",
      "--prompt",
      "go",
      "--no-attach",
      "--no-open",
    );
    expect(started.code).toBe(0);
    const runId = started.stdout.trim().split("\n")[0] ?? "";
    waitFor(() => launches().length === 1);
    const sessionEnv = launches()[0]?.env as NodeJS.ProcessEnv;
    const orchestrate = (...args: string[]) =>
      spawnSync("bun", [NO_DOTENV, ...ORCHESTRATE, ...args], {
        cwd: repo,
        env: sessionEnv,
        encoding: "utf8",
      });
    expect(orchestrate("init", "demo").status).toBe(0);
    expect(orchestrate("link-session", "--agent", "claude", "--session-id", "s-1").status).toBe(0);
    spawnSync("tmux", ["-L", socket, "kill-server"]);
    return { repo, env, runId, launches, orchestrate };
  };

  test(
    "SC17: yok retry demo on a run failed at two relaunches claude --resume s-1 with the resume prompt",
    () => {
      const { repo, env, runId, launches, orchestrate } = startGoneRun();
      const two = JSON.parse(orchestrate("next", "--run", "demo").stdout);
      orchestrate("exec", two.steps[0].nodeRunId, "--run", "demo");
      expect(JSON.parse(orchestrate("next", "--run", "demo").stdout)).toEqual({
        kind: "finished",
        status: "failed",
      });

      const retried = yok(repo, env, "retry", "demo", "--no-attach", "--no-open");

      expect(retried.code).toBe(0);
      expect(retried.stdout.trim().split("\n")).toEqual([
        runId,
        `yok-dev attach --run-id ${runId}`,
        expect.stringMatching(/^view: http/),
      ]);
      waitFor(() => launches().length === 2);
      const argv = (launches()[1]?.argv ?? []) as string[];
      expect(argv.slice(0, 2)).toEqual(["--resume", "s-1"]);
      expect(argv.at(-1)).toBe("/yok:orchestrate --resume demo");
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC18: yok retry demo on a run that never failed is refused, and yok resume demo still relaunches it",
    () => {
      const { repo, env, launches } = startGoneRun();

      const refused = yok(repo, env, "retry", "demo", "--no-attach", "--no-open");
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("retry brings back only a failed run");
      expect(launches()).toHaveLength(1);

      const resumed = yok(repo, env, "resume", "demo", "--no-attach", "--no-open");
      expect(resumed.code).toBe(0);
      waitFor(() => launches().length === 2);
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});

type SeededRun = Readonly<{
  id: string;
  name: string;
  status: State["status"];
  cwd: string;
  project: string;
}>;

// The runs as yok run and init leave them, each one minute older than the one before it, so the
// first is the newest. A running run has no terminal, so the server reports it gone.
const seedListedRuns = (home: string, runs: readonly SeededRun[]): Promise<void> => {
  const newest = Date.now();
  const stored = runs.map((run, index) => {
    const at = new Date(newest - index * 60_000).toISOString();
    const record: WorkflowRun = {
      id: run.id,
      project: run.project,
      workflow: "ok",
      workflowPath: join(run.cwd, "ok.yaml"),
      inputs: {},
      cwd: run.cwd,
      sessions: [],
      name: run.name,
      terminal: null,
      config: null,
      tiers: null,
      createdAt: at,
    };
    const state = StateSchema.parse({
      schemaVersion: 1,
      lastEventSeq: 0,
      runId: run.id,
      runName: run.name,
      runDir: join(run.cwd, ".yok", run.name),
      version: "1",
      workflow: { name: "ok", path: "artifacts/ok.yaml" },
      input: {},
      scope: null,
      startedAt: at,
      completedAt: run.status === "running" ? null : at,
      status: run.status,
      workspace: {
        type: "mono",
        path: run.cwd,
        repositories: {
          r: { path: run.cwd, git: { branch: "b", baseBranch: "main", startSha: "s" } },
        },
      },
      nodeRuns: {},
      activeSessions: [],
      tiers: null,
      eventHandlers: {},
      subscribers: {},
    });
    return { record, state };
  });
  return seedRuns(
    home,
    stored.map(({ record }) => record),
    Object.fromEntries(stored.map(({ record, state }) => [record.id, state])),
  );
};

// Repo A with a completed, a cancelled, a gone and 9 failed runs; a linked worktree of A, its own
// project, with a failed run newer than all of A's; repo B with a failed run newer than all of them.
const seedCheckouts = async () => {
  const a = makeRepo();
  const b = makeRepo();
  const worktree = join(realpathSync(mkdtempSync(join(tmpdir(), "yok-run-e2e-wt-"))), "a-wt");
  execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: a });
  const base = makeEnv();
  const { YOK_RUN_ID: _session, ...env } = base.env;
  const inA = (id: string, name: string, status: State["status"]): SeededRun => ({
    id,
    name,
    status,
    cwd: a,
    project: "a",
  });
  const failedInA = Array.from({ length: 9 }, (_, index) =>
    inA(`r-failed-${index + 1}`, `failed-${index + 1}`, "failed"),
  );
  await seedListedRuns(base.home, [
    { id: "r-b-failed", name: "b-failed", status: "failed", cwd: b, project: "b" },
    { id: "r-wt-failed", name: "wt-failed", status: "failed", cwd: worktree, project: "a-wt" },
    inA("r-completed", "done", "completed"),
    inA("r-cancelled", "stopped", "cancelled"),
    inA("r-gone", "lost", "running"),
    ...failedInA,
  ]);
  return { a, env, home: base.home, fakeOut: base.fakeOut };
};

// The lines between the header row and the hint's blank line, each row's cells split apart.
const listedRows = (stderr: string): readonly (readonly string[])[] =>
  stderr
    .split("\n")
    .slice(3, -3)
    .map((line) => line.trim().split(/\s{2,}/));

describe("yok resume and yok retry with no run", () => {
  test(
    "SC6: yok resume with no run lists, id first under a header row, this checkout's 10 newest completed, cancelled, gone and failed runs, worktree included, on stderr with exit 1 and no launch",
    async () => {
      const { a, env, fakeOut } = await seedCheckouts();

      const listed = yok(a, env, "resume");

      expect(listed.stdout).toBe("");
      expect(listed.code).toBe(1);
      expect(listedRows(listed.stderr).map((row) => row.slice(0, 3))).toEqual([
        ["r-wt-failed", "wt-failed", "failed"],
        ["r-completed", "done", "completed"],
        ["r-cancelled", "stopped", "cancelled"],
        ["r-gone", "lost", "gone"],
        ...[1, 2, 3, 4, 5, 6].map((n) => [`r-failed-${n}`, `failed-${n}`, "failed"]),
      ]);
      expect(listed.stderr).not.toContain("b-failed");
      expect(readLines(fakeOut).filter(isLaunch)).toEqual([]);
      stopServer(a, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC7: yok retry with no run lists only this checkout's failed runs, id first and each reading failed, ends with the --run-id hint, and in a repo with none prints only that there are none",
    async () => {
      const { a, env } = await seedCheckouts();
      const c = makeRepo();

      const listed = yok(a, env, "retry");

      expect(listed.code).toBe(1);
      expect(
        listed.stderr
          .split("\n")[2]
          ?.trim()
          .split(/\s{2,}/),
      ).toEqual(["ID", "NAME", "STATUS", "WORKFLOW", "STARTED"]);
      expect(listedRows(listed.stderr).map((row) => row.slice(0, 3))).toEqual([
        ["r-wt-failed", "wt-failed", "failed"],
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => [`r-failed-${n}`, `failed-${n}`, "failed"]),
      ]);
      expect(listed.stderr).not.toContain("b-failed");
      expect(listed.stderr.trimEnd().split("\n").at(-1)).toBe(
        "Retry one with: yok-dev retry --run-id ID  (or: yok-dev retry NAME)",
      );

      const none = yok(c, env, "retry");

      expect(none.code).toBe(1);
      expect(none.stderr).toBe("no failed runs to retry in this repo\n");
      stopServer(a, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC8: outside a git repo, yok resume with no run says it needs one and starts no server",
    () => {
      const folder = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-e2e-nogit-")));
      const base = makeEnv();
      const { YOK_RUN_ID: _session, ...env } = base.env;

      const refused = yok(folder, env, "resume");

      expect(refused.stderr).toContain("not inside a git repo; run from one");
      expect(refused.code).toBe(1);
      expect(existsSync(join(base.home, "server.pid"))).toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe("server ownership", () => {
  // Stands in for another local user's process on the port in server.port, while this home's
  // server is down. It claims to be a current yok server with the given pid.
  const squat = (home: string, pid: number) => {
    const seen: Array<string | null> = [];
    const squatter = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        seen.push(request.headers.get("authorization"));
        return Response.json({ pid, version: VERSION, startedAt: Date.now() + 3_600_000 });
      },
    });
    cleanups.push(() => void squatter.stop(true));
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "server.port"), String(squatter.port));
    return { seen, port: squatter.port };
  };

  test(
    "a process on the saved port whose pid is not this home's server.pid gets no key, and this home starts its own server on another port",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();
      const { seen, port } = squat(home, 1);

      const listed = await spawnHarness(repo, env, ["project", "list"]);

      expect(listed.code).toBe(0);
      expect(listed.stdout).toBe("no projects; add one with yok project add\n");
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((authorization) => authorization !== null)).toEqual([]);
      expect(readPort(home)).not.toBe(port);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "a process on the saved port that replays a server.pid naming a dead process gets no key, and this home starts its own server",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();
      const dead = spawnSync("true").pid;
      const { seen, port } = squat(home, dead);
      writeFileSync(join(home, "server.pid"), String(dead));

      const listed = await spawnHarness(repo, env, ["project", "list"]);

      expect(listed.code).toBe(0);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.filter((authorization) => authorization !== null)).toEqual([]);
      expect(readPort(home)).not.toBe(port);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "server stop signals no pid that only a reply on the port vouches for",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();
      const bystander = spawn("sleep", ["30"]);
      cleanups.push(() => bystander.kill("SIGKILL"));
      squat(home, bystander.pid ?? 0);

      const stop = await spawnHarness(repo, env, ["server", "stop"]);

      expect(stop.code).toBe(1);
      expect(stop.stderr).toContain("not running");
      expect(bystander.signalCode).toBeNull();
      expect(bystander.exitCode).toBeNull();
    },
    TIMEOUT_MS,
  );
});

describe("yok project", () => {
  test(
    "SC209: yok project add in a checkout, list and remove round-trip from the CLI",
    () => {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "yok-project-e2e-")));
      const checkout = join(parent, "Demo_Repo");
      mkdirSync(checkout);
      execFileSync("git", ["init", "-q"], { cwd: checkout });
      const { env } = makeEnv();

      const added = yok(checkout, env, "project", "add");
      expect(added.code).toBe(0);
      expect(added.stdout).toBe(`added demo-repo  ${checkout}\n`);

      const listed = yok(checkout, env, "project", "list");
      expect(listed.code).toBe(0);
      expect(listed.stdout).toMatch(new RegExp(`^demo-repo +\\w+ +${checkout} +cli$`, "m"));

      const removed = yok(checkout, env, "project", "remove", "demo-repo");
      expect(removed.code).toBe(0);
      expect(removed.stdout).toBe("removed demo-repo\n");
      expect(yok(checkout, env, "project", "list").stdout).toBe(
        "no projects; add one with yok project add\n",
      );

      stopServer(checkout, env);
    },
    TIMEOUT_MS,
  );

  test(
    "yok project list under umask 002 creates a missing YOK_HOME as 700, not the 775 the start lock left",
    () => {
      const { env } = makeEnv();
      const home = join(env.YOK_HOME ?? "", "fresh");
      const freshEnv = { ...env, YOK_HOME: home };

      const listed = spawnSync(
        "sh",
        ["-c", 'umask 002; exec bun "$@"', "sh", NO_DOTENV, CLI, "project", "list"],
        {
          cwd: tmpdir(),
          env: freshEnv,
          encoding: "utf8",
        },
      );

      expect(listed.status).toBe(0);
      expect(statSync(home).mode & 0o777).toBe(0o700);
      stopServer(tmpdir(), freshEnv);
    },
    TIMEOUT_MS,
  );

  test.each([
    [["Bad_Name"], '"Bad_Name" is not a valid project name'],
    [[], 'cannot name the project from "1checkout"; pass a NAME'],
  ])("yok project add %p in the checkout 1checkout refuses with %p", (args, message) => {
    const checkout = join(
      realpathSync(mkdtempSync(join(tmpdir(), "yok-project-e2e-"))),
      "1checkout",
    );
    mkdirSync(checkout);
    execFileSync("git", ["init", "-q"], { cwd: checkout });

    const added = yok(checkout, makeEnv().env, "project", "add", ...args);

    expect(added.code).toBe(1);
    expect(added.stderr).toContain(message);
  });
});

describe("yok run flag checks", () => {
  test(
    "SC509, SC606: yok run --interaction maybe exits 1 naming the flag and the allowed values, and starts no server",
    async () => {
      const { env, home } = makeEnv();
      const args = ["run", "task", "--project", "demo", "--prompt", "x", "--interaction", "maybe"];

      const run = await spawnHarness(makeRepo(), env, args);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain("--interaction maybe: must be true or false");
      expect(existsSync(join(home, "server.pid"))).toBe(false);
    },
    TIMEOUT_MS,
  );
});

describe("remote settings", () => {
  test(
    "SC1013: yok ignores YOK_SERVER_URL and YOK_API_KEY in the shell and in .env, and uses the server on this machine",
    () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();
      const remote = "YOK_SERVER_URL=https://yok.example.com\nYOK_API_KEY=k\n";
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, ".env"), remote);
      const shell = { ...env, YOK_SERVER_URL: "https://yok.example.com", YOK_API_KEY: "k" };

      const listed = yok(repo, shell, "project", "list");
      expect(listed.code).toBe(0);
      expect(listed.stdout).not.toContain("yok.example.com");
      const pid = readFileSync(join(home, "server.pid"), "utf8");
      const status = yok(repo, shell, "server", "status");
      expect(status.stdout).toContain(`pid ${pid}`);
      expect(status.stdout + status.stderr).not.toContain("yok.example.com");
      const use = yok(repo, shell, "server", "use");
      expect(use.code).toBe(1);
      expect(use.stderr).toContain("unknown command 'use'");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});

const REMOTE_TOKEN = "yok_cmVtb3RlLXRva2Vu";
const REMOTE_BEARER = `Bearer ${REMOTE_TOKEN}`;
const STARTED_AT = Date.parse("2026-10-27T08:00:00.000Z");

type SeenRequest = Readonly<{ request: string; body: unknown }>;

// A gated yok server, as yok remote sees it: 401 without ritesh's token.
const fakeRemote = (
  answers: Readonly<Record<string, () => Response>> = {},
  version: string = VERSION,
): { url: string; seen: SeenRequest[] } => {
  const seen: SeenRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const url = new URL(request.url);
      const text = await request.text();
      const body: unknown = text === "" ? null : JSON.parse(text);
      seen.push({ request: `${request.method} ${url.pathname}${url.search}`, body });
      if (request.headers.get("authorization") !== REMOTE_BEARER) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.pathname === "/api/health") {
        return Response.json({ pid: 4242, version, startedAt: STARTED_AT });
      }
      const answer = answers[`${request.method} ${url.pathname}`];
      return answer === undefined ? new Response("no route", { status: 404 }) : answer();
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
};

// `yok --remote ARGS` with the login in the shell and an empty YOK_HOME of its own.
const remoteYok = async (
  url: string,
  args: readonly string[],
  token: string = REMOTE_TOKEN,
): Promise<{ code: number; stdout: string; stderr: string; home: string }> => {
  const home = mkdtempSync(join(tmpdir(), "yok-remote-e2e-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    ...process.env,
    YOK_HOME: home,
    YOK_SERVER_URL: url,
    YOK_SERVER_TOKEN: token,
  };
  return { ...(await spawnHarness(home, env, ["--remote", ...args])), home };
};

const hasNoServer = (home: string): boolean =>
  !existsSync(join(home, "server.pid")) && !existsSync(join(home, "server.port"));

const routeCalls = (seen: readonly SeenRequest[]): readonly SeenRequest[] =>
  seen.filter((call) => call.request !== "GET /api/health");

const LINEAR_REPORT = {
  results: [
    {
      name: "LINEAR_API_KEY",
      status: "fail",
      optional: false,
      detail: "not set",
      fix: ["add LINEAR_API_KEY to .env"],
    },
  ],
  failed: ["LINEAR_API_KEY"],
  warned: [],
};

const DIGEST = {
  name: "digest",
  project: "web",
  cron: "0 9 * * *",
  timezone: "UTC",
  nextFireAt: "2026-10-28T09:00:00.000Z",
};

const DIGEST_FIRE = {
  triggerId: "t-1",
  slot: "2026-10-27T09:00:00.000Z",
  status: "started",
  runId: "r-9",
  runName: "digest-1",
  at: "2026-10-27T09:00:01.000Z",
};

describe("yok --remote", () => {
  test.each([
    ["a closed port", true],
    ["a proxy answering 502", false],
  ] as const)(
    "SC4006: with %s, a remote command stops with HOST is not answering and starts no local server",
    async (_case, closed) => {
      const proxy = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response("bad gateway", { status: 502 }),
      });
      const host = `127.0.0.1:${proxy.port}`;
      if (closed) proxy.stop(true);
      else cleanups.push(() => proxy.stop(true));

      const listed = await remoteYok(`http://${host}`, ["project", "list"]);

      expect(listed.stderr).toContain(`${host} is not answering`);
      expect(listed.code).toBe(1);
      expect(hasNoServer(listed.home)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "SC4007: a token the server rejects stops a remote command with the advice to log in again",
    async () => {
      const server = fakeRemote();

      const listed = await remoteYok(server.url, ["project", "list"], "wrong");

      expect(listed.stderr).toContain(`run yok login --server ${server.url}`);
      expect(listed.code).toBe(1);
      expect(server.seen.map((call) => call.request)).toEqual(["GET /api/health"]);
    },
    TIMEOUT_MS,
  );

  test.each([
    ["the same version", VERSION, ""],
    ["another version", "9.9.9", `warning: this CLI is ${VERSION}, the server is 9.9.9`],
  ])(
    "SC4008: server status --remote against a server on %s prints both versions, the pid and the start time, and warns only on a mismatch",
    async (_case, version, warning) => {
      const server = fakeRemote({}, version);

      const status = await remoteYok(server.url, ["server", "status"]);

      expect(status.code).toBe(0);
      expect(status.stdout).toBe(
        [
          `server   ${server.url}`,
          `cli      ${VERSION}`,
          `version  ${version}`,
          "pid      4242",
          "started  2026-10-27T08:00:00.000Z",
          "",
        ].join("\n"),
      );
      expect(status.stderr.trim()).toBe(warning);
    },
    TIMEOUT_MS,
  );

  test.each([
    ["by default", false, []],
    ["with --interaction true", true, ["--interaction", "true"]],
  ] as const)(
    "SC4009: a remote run %s sends interaction %p, sends the paths as typed, and prints the server's link",
    async (_case, interaction, flags) => {
      const server = fakeRemote({
        "POST /api/runs": () =>
          Response.json(
            { run: { id: "r-1" }, view: "https://yok.example.com/runs/r-1", attach: [] },
            { status: 201 },
          ),
      });
      const args = [
        ...["run", "task", "--project", "web", "--prompt", "fix login"],
        ...["--input", "ticket=ENG-1", "--name", "fix-login", "--config", "cfg/ci.yaml"],
        ...flags,
      ];

      const run = await remoteYok(server.url, args);

      expect(run.stderr).toBe("");
      expect(run.code).toBe(0);
      expect(routeCalls(server.seen)).toEqual([
        {
          request: "POST /api/runs",
          body: {
            project: "web",
            workflow: "task",
            inputs: { prompt: "fix login", ticket: "ENG-1" },
            policies: { interaction },
            name: "fix-login",
            config: "cfg/ci.yaml",
          },
        },
      ]);
      expect(run.stdout).toBe("r-1\nview: https://yok.example.com/runs/r-1\n");
      expect(hasNoServer(run.home)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "SC4010: a remote run without --project is refused before any request",
    async () => {
      const server = fakeRemote();

      const run = await remoteYok(server.url, ["run", "task", "--prompt", "x"]);

      expect(run.stderr).toContain("--project");
      expect(run.code).not.toBe(0);
      expect(server.seen).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "SC4011: a remote run the server's doctor refuses prints the failing checks and their fixes",
    async () => {
      const refused = { code: "bad-request", message: "BLOCKED: 1 check failed" };
      const server = fakeRemote({
        "POST /api/runs": () =>
          Response.json({ error: { ...refused, details: LINEAR_REPORT } }, { status: 400 }),
      });

      const run = await remoteYok(server.url, ["run", "task", "--project", "web", "--prompt", "x"]);

      expect(run.stderr).toContain("BLOCKED: 1 check failed");
      expect(run.stderr).toContain("LINEAR_API_KEY: not set");
      expect(run.stderr).toContain("  fix: add LINEAR_API_KEY to .env");
      expect(run.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    "SC7113: yok --remote retry demo --project web --answered sends one retry naming the run and prints its id and link",
    async () => {
      const server = fakeRemote({
        "POST /api/runs/retry": () =>
          Response.json({
            run: { id: "r-1", terminal: null },
            attach: [],
            view: "https://yok.example.com/runs/r-1",
          }),
      });

      const retried = await remoteYok(server.url, [
        ...["retry", "demo", "--project", "web", "--answered"],
      ]);

      expect(retried.stderr).toBe("");
      expect(retried.code).toBe(0);
      expect(routeCalls(server.seen)).toEqual([
        {
          request: "POST /api/runs/retry",
          body: { run: { project: "web", name: "demo" }, answered: true },
        },
      ]);
      expect(retried.stdout).toBe("r-1\nview: https://yok.example.com/runs/r-1\n");
      expect(hasNoServer(retried.home)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "SC7114: a remote resume the server's doctor refuses prints the failing checks and their fixes",
    async () => {
      const refused = { code: "bad-request", message: "BLOCKED: 1 check failed" };
      const server = fakeRemote({
        "POST /api/runs/resume": () =>
          Response.json({ error: { ...refused, details: LINEAR_REPORT } }, { status: 400 }),
      });

      const resumed = await remoteYok(server.url, ["resume", "--run-id", "r-1"]);

      expect(routeCalls(server.seen)).toEqual([
        { request: "POST /api/runs/resume", body: { run: { id: "r-1" } } },
      ]);
      expect(resumed.stderr).toContain("BLOCKED: 1 check failed");
      expect(resumed.stderr).toContain("LINEAR_API_KEY: not set");
      expect(resumed.stderr).toContain("  fix: add LINEAR_API_KEY to .env");
      expect(resumed.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  // The query of the one GET /api/runs the CLI sent, as key and value pairs.
  const runsQuery = (seen: readonly SeenRequest[]): Readonly<Record<string, string>> => {
    const listed = routeCalls(seen)
      .map(({ request }) => request)
      .filter((request) => request !== "GET /api/me");
    expect(listed).toEqual([expect.stringMatching(/^GET \/api\/runs\?/)]);
    const search = (listed[0] ?? "").split("?")[1] ?? "";
    return Object.fromEntries(new URLSearchParams(search));
  };

  test(
    "SC9: with --remote and no run, yok resume and yok retry list the remote server's GET /runs on stderr, and an unknown project prints the server's error",
    async () => {
      const startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const listedRun = (id: string, name: string, status: string, project: string) => ({
        id,
        name,
        workflow: "task",
        status,
        startedAt,
        cwd: `/srv/yok/projects/${project}`,
        project,
      });
      const answers = {
        "GET /api/me": () => Response.json({ user: null }),
        "GET /api/runs": () =>
          Response.json({
            runs: [
              listedRun("r-3f2a91c0", "add-rate-limiting", "failed", "web"),
              listedRun("r-bb4bc8f8", "hello", "completed", "api"),
            ],
            total: 2,
          }),
      };

      const everyServer = fakeRemote(answers);
      const every = await remoteYok(everyServer.url, ["resume"]);
      expect(runsQuery(everyServer.seen)).toEqual({
        status: "completed,failed,cancelled,gone",
        limit: "10",
      });
      expect(every.stderr).toContain(
        "  r-3f2a91c0  add-rate-limiting  failed     web      task      2 hours ago",
      );
      expect(every.stderr).toContain(
        "  r-bb4bc8f8  hello              completed  api      task      2 hours ago",
      );
      expect(every.stderr.trimEnd().split("\n").at(-1)).toBe(
        "Resume one with: yok-dev resume --remote --run-id ID  (or: yok-dev resume --remote --project PROJECT NAME)",
      );
      expect(every.code).toBe(1);

      const webServer = fakeRemote(answers);
      const web = await remoteYok(webServer.url, ["retry", "--project", "web"]);
      expect(runsQuery(webServer.seen)).toEqual({ status: "failed", limit: "10", project: "web" });
      expect(web.stderr.trimEnd().split("\n").at(-1)).toBe(
        "Retry one with: yok-dev retry --remote --run-id ID  (or: yok-dev retry --remote --project web NAME)",
      );
      expect(web.code).toBe(1);

      const unknownServer = fakeRemote({
        "GET /api/me": () => Response.json({ user: null }),
        "GET /api/runs": () =>
          Response.json(
            { error: { code: "not-found", message: "no project named nope" } },
            { status: 404 },
          ),
      });
      const unknown = await remoteYok(unknownServer.url, ["resume", "--project", "nope"]);
      expect(unknown.stderr).toContain("no project named nope");
      expect(unknown.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    "SC9: on a gated remote server, yok retry with no run lists only the caller's runs and runs with no owner, the newest 10 of every match",
    async () => {
      const startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const failedRun = (id: string, name: string, user: string | null) => ({
        id,
        name,
        workflow: "task",
        status: "failed",
        startedAt,
        cwd: "/srv/yok/projects/web",
        project: "web",
        startedBy:
          user === null ? null : { user, name: user, login: user, githubId: null, email: null },
      });
      const theirs = Array.from({ length: 10 }, (_, index) =>
        failedRun(`r-theirs-${index}`, `theirs-${index}`, "u-anita"),
      );
      const server = fakeRemote({
        "GET /api/me": () =>
          Response.json({
            user: { id: "u-ritesh", name: "Ritesh", email: "ritesh@example.com", login: "ritesh" },
          }),
        "GET /api/runs": () =>
          Response.json({
            runs: [
              ...theirs,
              failedRun("r-mine", "mine", "u-ritesh"),
              failedRun("r-unowned", "unowned", null),
            ],
            total: 12,
          }),
      });

      const listed = await remoteYok(server.url, ["retry"]);

      expect(runsQuery(server.seen)).toEqual({ status: "failed", all: "true" });
      expect(listed.stderr).toContain(
        "  r-mine     mine     failed  web      task      2 hours ago",
      );
      expect(listed.stderr).toContain(
        "  r-unowned  unowned  failed  web      task      2 hours ago",
      );
      expect(listed.stderr).not.toContain("theirs-");
      expect(listed.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  const WEB = { name: "web", status: "ready", path: "/srv/yok/projects/web" };
  test.each([
    {
      args: ["project", "list"],
      answers: {
        "GET /api/projects": () =>
          Response.json({ projects: [{ ...WEB, addedBy: { channel: "cli" } }] }),
      },
      request: { request: "GET /api/projects", body: null },
      stdout: /^NAME\s+STATUS\s+PATH\s+ADDED BY\nweb\s+ready\s+\/srv\/yok\/projects\/web\s+cli\n$/,
    },
    {
      args: ["project", "add", "web", "--git", "git@github.com:acme/web.git"],
      answers: { "POST /api/projects": () => Response.json({ project: WEB }, { status: 201 }) },
      request: {
        request: "POST /api/projects",
        body: { name: "web", git: "git@github.com:acme/web.git", addedBy: { channel: "cli" } },
      },
      stdout: /^added web {2}\/srv\/yok\/projects\/web\n$/,
    },
    {
      args: ["project", "add", "web", "--path", "repos/web"],
      answers: { "POST /api/projects": () => Response.json({ project: WEB }, { status: 201 }) },
      request: {
        request: "POST /api/projects",
        body: { name: "web", path: "repos/web", addedBy: { channel: "cli" } },
      },
      stdout: /^added web {2}\/srv\/yok\/projects\/web\n$/,
    },
    {
      args: ["project", "remove", "web"],
      answers: {
        "DELETE /api/projects/web": () =>
          Response.json({ removed: "web", runs: [], purged: false, note: null }),
      },
      request: { request: "DELETE /api/projects/web?force=false", body: null },
      stdout: /^removed web\n$/,
    },
  ])(
    "SC4012: yok --remote $args.0 $args.1 calls the project route and prints what the local command prints",
    async ({ args, answers, request, stdout }) => {
      const server = fakeRemote(answers);

      const result = await remoteYok(server.url, args);

      expect(result.stderr).toBe("");
      expect(routeCalls(server.seen)).toEqual([request]);
      expect(result.stdout).toMatch(stdout);
    },
    TIMEOUT_MS,
  );

  test(
    "SC619: yok --remote project rm web --force asks for the forced removal and prints removed web and its runs r-1, r-2",
    async () => {
      const server = fakeRemote({
        "DELETE /api/projects/web": () =>
          Response.json({ removed: "web", runs: ["r-1", "r-2"], purged: false, note: null }),
      });

      const result = await remoteYok(server.url, ["project", "rm", "web", "--force"]);

      expect(result.stderr).toBe("");
      expect(routeCalls(server.seen)).toEqual([
        { request: "DELETE /api/projects/web?force=true", body: null },
      ]);
      expect(result.stdout).toBe("removed web and its runs r-1, r-2\n");
    },
    TIMEOUT_MS,
  );

  test(
    "SC4013: remote doctor sends the project and workflow, prints the report, and exits 1 on a failed check",
    async () => {
      const server = fakeRemote({
        "POST /api/doctor": () => Response.json({ report: LINEAR_REPORT }),
      });

      const doctor = await remoteYok(server.url, [
        ...["doctor", "--project", "web", "--workflow", "task"],
      ]);

      expect(routeCalls(server.seen)).toEqual([
        { request: "POST /api/doctor", body: { project: "web", workflow: "task" } },
      ]);
      expect(doctor.stdout).toContain("ENVIRONMENT");
      expect(doctor.stdout).toContain("VERDICT");
      expect(doctor.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  test.each([
    {
      args: ["trigger", "add", "digest.yaml", "--project", "web", "--config", "cfg/ci.yaml"],
      answers: { "POST /api/triggers": () => Response.json({ trigger: DIGEST }, { status: 201 }) },
      request: {
        request: "POST /api/triggers",
        body: { project: "web", workflow: "digest.yaml", config: "cfg/ci.yaml" },
      },
      stdout: "digest in web: 0 9 * * * (UTC), next fire 2026-10-28T09:00:00.000Z\n",
    },
    {
      args: ["trigger", "list"],
      answers: {
        "GET /api/triggers": () => Response.json({ triggers: [{ ...DIGEST, lastFire: null }] }),
      },
      request: { request: "GET /api/triggers", body: null },
      stdout: "digest  web  0 9 * * * (UTC)  next 2026-10-28T09:00:00.000Z  never fired\n",
    },
    {
      args: ["trigger", "fire", "digest", "--project", "web"],
      answers: { "POST /api/triggers/fire": () => Response.json({ fire: DIGEST_FIRE }) },
      request: { request: "POST /api/triggers/fire", body: { project: "web", name: "digest" } },
      stdout:
        "2026-10-27T09:00:01.000Z  started  slot 2026-10-27T09:00:00.000Z  run r-9 (digest-1)\n",
    },
    {
      args: ["trigger", "log", "digest", "--project", "web"],
      answers: { "GET /api/triggers/log": () => Response.json({ fires: [DIGEST_FIRE] }) },
      request: { request: "GET /api/triggers/log?project=web&name=digest", body: null },
      stdout:
        "2026-10-27T09:00:01.000Z  started  slot 2026-10-27T09:00:00.000Z  run r-9 (digest-1)\n",
    },
    {
      args: ["trigger", "rm", "digest", "--project", "web"],
      answers: { "DELETE /api/triggers": () => Response.json({ trigger: DIGEST }) },
      request: { request: "DELETE /api/triggers?project=web&name=digest", body: null },
      stdout: "removed digest from web\n",
    },
  ])(
    "SC4014: yok --remote trigger $args.1 names the project on its route",
    async ({ args, answers, request, stdout }) => {
      const server = fakeRemote(answers);

      const result = await remoteYok(server.url, args);

      expect(result.stderr).toBe("");
      expect(routeCalls(server.seen)).toEqual([request]);
      expect(result.stdout).toBe(stdout);
    },
    TIMEOUT_MS,
  );

  test.each([
    [["attach"], "yok attach works only on this machine: run it as yok attach, without --remote"],
    [
      ["server", "start"],
      "yok server start works only on the server's machine: run it there, without --remote",
    ],
    [["trigger", "fire", "digest"], "--project NAME is required with --remote"],
    [["trigger", "log", "digest"], "--project NAME is required with --remote"],
    [["trigger", "rm", "digest"], "--project NAME is required with --remote"],
    [["doctor"], "--project NAME is required with --remote"],
  ])(
    "SC4021: --remote %j is refused with the command's own line, before any request",
    async (args, message) => {
      const server = fakeRemote();

      const refused = await remoteYok(server.url, args);

      expect(refused.stderr.trim()).toBe(message);
      expect(refused.code).toBe(1);
      expect(server.seen).toEqual([]);
      expect(hasNoServer(refused.home)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test.each([
    [
      ["attach", "--remote"],
      "yok attach works only on this machine: run it as yok attach, without --remote",
    ],
    [["run", "task", "--prompt", "x", "--remote"], "--project NAME is required with --remote"],
    [["server", "status", "--remote"], `server   `],
  ])(
    "SC4027: --remote anywhere on the line, %j, answers as the flag-first form does",
    async (args, expected) => {
      const server = fakeRemote();
      const home = mkdtempSync(join(tmpdir(), "yok-remote-e2e-home-"));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      const env = {
        ...process.env,
        YOK_HOME: home,
        YOK_SERVER_URL: server.url,
        YOK_SERVER_TOKEN: REMOTE_TOKEN,
      };

      const later = await spawnHarness(home, env, args);

      expect(`${later.stdout}${later.stderr}`).toContain(expected);
      expect(later.stderr).not.toContain("unknown option");
      expect(hasNoServer(home)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "SC4028: doctor --project without --remote is refused, since the local doctor checks this checkout",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "yok-remote-e2e-home-"));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));

      const refused = await spawnHarness(home, { ...process.env, YOK_HOME: home }, [
        ...["doctor", "--project", "web"],
      ]);

      expect(refused.stderr.trim()).toBe(
        "--project needs --remote: yok doctor checks this checkout",
      );
      expect(refused.code).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    "SC4023: without --remote, a saved login in HOME/.env is never read: server status answers for this machine",
    async () => {
      const server = fakeRemote();
      const home = mkdtempSync(join(tmpdir(), "yok-remote-e2e-home-"));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      writeFileSync(
        join(home, ".env"),
        `YOK_SERVER_URL=${server.url}\nYOK_SERVER_TOKEN=${REMOTE_TOKEN}\n`,
      );

      const status = await spawnHarness(home, { ...process.env, YOK_HOME: home }, [
        ...["server", "status"],
      ]);

      expect(status.stdout.trim()).toBe("not running");
      expect(server.seen).toEqual([]);
    },
    TIMEOUT_MS,
  );
});

// A proxy in front of a gated server: 401 without ritesh's token, else the request goes to the
// yok server at 127.0.0.1:PORT, with that address as its Host, as Caddy's upstream would get it.
const bearerProxy = (port: number): string => {
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      if (request.headers.get("authorization") !== REMOTE_BEARER) {
        return new Response("unauthorized", { status: 401 });
      }
      const { pathname, search } = new URL(request.url);
      const body = request.method === "GET" ? null : await request.text();
      const contentType = request.headers.get("content-type");
      return fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
        method: request.method,
        headers: contentType === null ? {} : { "content-type": contentType },
        body,
      });
    },
  });
  cleanups.push(() => proxy.stop(true));
  return `http://127.0.0.1:${proxy.port}`;
};

// What the process was started with, from ps: `ps eww` appends the environment to the command.
const processEnvironment = (pid: number): string =>
  spawnSync("ps", ["eww", "-p", String(pid), "-o", "command="], { encoding: "utf8" }).stdout;

describe("yok --remote beside a local server", () => {
  test(
    "SC4019: a run started through a token-checking proxy saves interaction false from cli, and the laptop side starts no server",
    async () => {
      const repo = makeRepo();
      const server = makeEnv();
      expect(yok(repo, server.env, "project", "add", "web", "--path", repo).code).toBe(0);
      const proxy = bearerProxy(readPort(server.home) ?? 0);

      const remote = await remoteYok(proxy, [
        "run",
        "ok.yaml",
        "--project",
        "web",
        "--prompt",
        "x",
      ]);

      // A real server's doctor warns about whatever this machine lacks, so stderr is not checked.
      expect(remote.code).toBe(0);
      const [runId = "", view = ""] = remote.stdout.trim().split("\n");
      expect(view).toStartWith("view: http://localhost:");
      expect((await savedRun(server.home, runId))?.policies).toEqual({
        values: { interaction: false, learning: true },
        sources: { interaction: "cli", learning: "default" },
      });
      expect(hasNoServer(remote.home)).toBe(true);

      stopServer(repo, server.env);
    },
    TIMEOUT_MS,
  );

  test(
    "a server yok starts holds neither the shell's remote login token, its URL, nor the old shared password in its own process environment",
    () => {
      const repo = makeRepo();
      const { home, env } = makeEnv();
      const shell = {
        ...env,
        YOK_SERVER_URL: "https://yok.example.com",
        YOK_SERVER_TOKEN: "yok_secret_in_shell",
        YOK_SERVER_USER: "team",
        YOK_SERVER_PASSWORD: "shared_password_in_shell",
      };

      expect(yok(repo, shell, "project", "add", "web", "--path", repo).code).toBe(0);

      const [pid = 0] = serverPids(home);
      const serverEnv = processEnvironment(pid);
      expect(serverEnv).toContain(`YOK_HOME=${home}`);
      expect(serverEnv).not.toContain("yok_secret_in_shell");
      expect(serverEnv).not.toContain("YOK_SERVER_URL");
      expect(serverEnv).not.toContain("shared_password_in_shell");
      expect(serverEnv).not.toContain("YOK_SERVER_USER");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC33, SC4020: a server yok starts gives no remote login URL and an empty token to a run's agent session",
    () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      const shell = {
        ...env,
        YOK_SERVER_URL: "https://yok.example.com",
        YOK_SERVER_TOKEN: "yok_secret",
      };

      const run = yok(repo, shell, "run", "ok.yaml", "--prompt", "x", "--no-attach", "--no-open");

      expect(run.code).toBe(0);
      waitFor(() => readLines(fakeOut).some(isLaunch));
      const launched = readLines(fakeOut).find(isLaunch)?.env as Record<string, string>;
      expect(Object.keys(launched)).not.toContain("YOK_SERVER_URL");
      expect(launched.YOK_SERVER_TOKEN).toBe("");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});

describe("yok init", () => {
  const INIT = ["init", "--no-open", "--no-attach"] as const;

  // A git repo holding only the given files, committed on main when there are any.
  const makeInitRepo = (files: Readonly<Record<string, string>>): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "yok-init-e2e-repo-")));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q", "-b", "main");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    if (Object.keys(files).length === 0) return dir;
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    return dir;
  };

  const startedRunId = (stdout: string): string => stdout.trim().split("\n")[0] ?? "";

  test(
    "SC5: outside a git repository init says to run git init and leaves the folder empty",
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "yok-init-e2e-nogit-")));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const { env } = makeEnv();

      const result = yok(dir, env, ...INIT);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("run git init");
      expect(readdirSync(dir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "SC6: with the claude binary missing, init prints the claude row and its fix and writes no file",
    () => {
      const repo = makeInitRepo({});
      const { env } = makeEnv();
      const missing = { ...env, YOK_CLAUDE_BIN: join(repo, "no-such-claude") };

      const result = yok(repo, missing, ...INIT);

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/^claude: /m);
      expect(result.stderr).toMatch(/^ {2}fix: /m);
      expect(result.stderr).toContain("stopped before writing anything");
      expect(existsSync(join(repo, "orchestrate.config.yaml"))).toBe(false);
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "with --agent codex and the codex binary missing, init prints the codex row and its fix and writes no file",
    () => {
      const repo = makeInitRepo({});
      const { env } = makeEnv();
      const missing = { ...env, YOK_CODEX_BIN: join(repo, "no-such-codex") };

      const result = yok(repo, missing, ...INIT, "--agent", "codex");

      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/^codex: /m);
      expect(result.stderr).not.toMatch(/^claude: /m);
      expect(existsSync(join(repo, "orchestrate.config.yaml"))).toBe(false);
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "an --agent yok cannot run a workflow on is refused before any file is written",
    () => {
      const repo = makeInitRepo({});
      const { env } = makeEnv();

      const result = yok(repo, env, ...INIT, "--agent", "pi");

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("claude, codex");
      expect(existsSync(join(repo, "orchestrate.config.yaml"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "with --agent codex, init starts the setup-codex run",
    async () => {
      const repo = makeInitRepo({});
      const { env, home } = makeEnv();

      const result = yok(repo, { ...env, YOK_CODEX_BIN: FAKE_AGENT }, ...INIT, "--agent", "codex");

      // A machine without an optional tool gets its warning; anything else is an error.
      const errors = result.stderr
        .split("\n")
        .filter((line) => line !== "" && !/^(warning: | {2}fix: )/.test(line));
      expect(errors).toEqual([]);
      expect(result.code).toBe(0);
      expect((await savedRun(home, startedRunId(result.stdout)))?.workflow).toBe("setup-codex");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "in a folder whose name cannot name a project, init says to pass --project and writes no file",
    () => {
      const parent = realpathSync(mkdtempSync(join(tmpdir(), "yok-init-e2e-name-")));
      cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
      const repo = join(parent, "123-app");
      mkdirSync(repo);
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      const { env } = makeEnv();

      const result = yok(repo, env, ...INIT);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("--project NAME");
      expect(result.stderr).toContain("no file was changed");
      expect(existsSync(join(repo, "orchestrate.config.yaml"))).toBe(false);
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "a config file that is a symbolic link stops init before it writes through the link",
    () => {
      const repo = makeInitRepo({});
      const outside = join(
        realpathSync(mkdtempSync(join(tmpdir(), "yok-init-e2e-out-"))),
        "x.yaml",
      );
      cleanups.push(() => rmSync(dirname(outside), { recursive: true, force: true }));
      symlinkSync(outside, join(repo, "orchestrate.config.yaml"));
      const { env } = makeEnv();

      const result = yok(repo, env, ...INIT);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("orchestrate.config.yaml: a symbolic link");
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "SC7: a config that does not load, with no terminal to answer, stops init and changes no file",
    () => {
      const repo = makeInitRepo({ "orchestrate.config.yaml": "version: 3\n" });
      const { env } = makeEnv();

      const result = yok(repo, env, ...INIT);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("orchestrate.config.yaml does not load");
      expect(result.stderr).toContain("no file was changed");
      expect(readFileSync(join(repo, "orchestrate.config.yaml"), "utf8")).toBe("version: 3\n");
      expect(existsSync(join(repo, ".gitignore"))).toBe(false);
    },
    TIMEOUT_MS,
  );

  test(
    "in a new repo with no commit and no .gitignore, init creates .gitignore holding .yok/ and starts a setup run",
    async () => {
      const repo = makeInitRepo({});
      const { env, home } = makeEnv();

      const result = yok(repo, env, ...INIT);

      expect(result.code).toBe(0);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe(".yok/\n.worktrees/\n");
      const loaded = await loadConfigFile(repo);
      expect(loaded.ok && loaded.value.config.workspace).toEqual({ layout: "mono" });
      expect((await savedRun(home, startedRunId(result.stdout)))?.workflow).toBe("setup");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC9: a config that loads starts the setup run with no question and is left byte for byte",
    async () => {
      const config = "version: 2\npackages:\n  app:\n    path: .\n";
      const ignored = ".yok/\n.worktrees/\n";
      const repo = makeInitRepo({ "orchestrate.config.yaml": config, ".gitignore": ignored });
      const { env, home } = makeEnv();

      const result = yok(repo, env, ...INIT);

      expect(result.code).toBe(0);
      expect(result.stderr).not.toContain("does not load");
      expect((await savedRun(home, startedRunId(result.stdout)))?.workflow).toBe("setup");
      expect(readFileSync(join(repo, "orchestrate.config.yaml"), "utf8")).toBe(config);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe(ignored);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC8: run from src/ in a new project, init writes the starter files at the root and starts a setup run",
    async () => {
      const repo = makeInitRepo({ ".gitignore": "node_modules" });
      mkdirSync(join(repo, "src"));
      const { env, home } = makeEnv();

      const result = yok(join(repo, "src"), env, ...INIT);

      expect(result.code).toBe(0);
      const loaded = await loadConfigFile(repo);
      expect(loaded.ok && loaded.value.config.workspace.baseBranch).toBe("main");
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe(
        "node_modules\n.yok/\n.worktrees/\n",
      );
      expect(spawnSync("git", ["check-ignore", "-q", ".yok/x"], { cwd: repo }).status).toBe(0);
      expect(spawnSync("git", ["check-ignore", "-q", ".worktrees/x"], { cwd: repo }).status).toBe(
        0,
      );
      expect(readdirSync(join(repo, "src"))).toEqual([]);
      const runId = startedRunId(result.stdout);
      expect(runId).toMatch(/^r-[0-9a-f]{8}$/);
      expect(result.stdout).toContain("view: http");
      expect((await savedRun(home, runId))?.workflow).toBe("setup");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});
