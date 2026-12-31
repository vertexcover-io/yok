import { afterEach, describe, expect, test } from "bun:test";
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
import { dirname, join } from "node:path";
import { loadConfigFile, type State, StateSchema, type WorkflowRun } from "@yok/sdk";
import { VERSION } from "@yok/sdk/internal";
import { readPort } from "@yok/server";
import {
  CLI,
  cleanups,
  FAKE_AGENT,
  isLaunch,
  makeEnv,
  makeRepo,
  NO_DOTENV,
  OK_WORKFLOW,
  ORCHESTRATE,
  readLines,
  runCleanups,
  savedRun,
  savedRuns,
  seedRuns,
  serverPids,
  spawnHarness,
  stopServer,
  waitFor,
  yok,
} from "./test-runs.ts";

const TIMEOUT_MS = 40_000;

afterEach(runCleanups);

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
    async () => {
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
      await waitFor(() => launches().length === 1);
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
      await waitFor(() => launches().length === 2);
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
const argvOfLaunch = async (fakeOut: string, launch = 0): Promise<readonly string[]> => {
  const launches = () => readLines(fakeOut).filter((record) => typeof record.runId === "string");
  await waitFor(() => launches().length > launch);
  return launches()[launch]?.argv as string[];
};

const promptArgs = (argv: readonly string[]): readonly string[] =>
  argv.flatMap((arg, i) =>
    arg === "--append-system-prompt" || arg === "--system-prompt" ? [arg, argv[i + 1] ?? ""] : [],
  );

describe("yok run with a systemPrompt", () => {
  const _config = (mode: string): string =>
    `version: 2\nsystemPrompt: { mode: ${mode}, file: default.md }\n`;
  const workflow = (setting: string): string => `systemPrompt: ${setting}\n${OK_WORKFLOW}`;

  test(
    "append launches the agent with --append-system-prompt and the file's text, quotes, $ and line breaks intact",
    async () => {
      const text = 'Answer in one line.\nSay "it\'s $HOME"; never `guess`.\n';
      const { start, fakeOut } = setUp({
        "flow.yaml": workflow("{ mode: append, file: rules.md }"),
        "rules.md": text,
      });

      expect(start("flow.yaml").code).toBe(0);

      expect(promptArgs(await argvOfLaunch(fakeOut))).toEqual(["--append-system-prompt", text]);
    },
    TIMEOUT_MS,
  );

  test(
    "replace on Codex passes model_instructions_file, a file holding the file's text",
    async () => {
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
      const setting = (await argvOfLaunch(fakeOut)).find((arg) => arg.startsWith(key)) ?? "";
      const path: string = JSON.parse(setting.slice(key.length));
      cleanups.push(() => rmSync(path, { force: true }));
      expect(readFileSync(path, "utf8")).toBe(text);
    },
    TIMEOUT_MS,
  );
});

describe("yok run with mcpServers", () => {
  const LINEAR = "  linear: { url: https://mcp.linear.app/mcp, tokenEnv: LINEAR_TOKEN }\n";
  const TOOL = "  mytool: { command: npx, args: [-y, my-mcp-server], env: [MYTOOL_KEY] }\n";
  const _OTHER = "  mytool: { command: other-server }\n";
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
    async () => {
      const { start, fakeOut } = setUp({
        "orchestrate.config.yaml": config(LINEAR),
        ".env": ENV_FILE,
      });

      expect(start("ok.yaml").code).toBe(0);

      expect(mcpConfigOf(await argvOfLaunch(fakeOut))).toEqual({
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
    async () => {
      const { start, fakeOut } = setUp({
        "flow.yaml": `systemPrompt: { mode: append, text: "Answer in French." }\n${workflow(TOOL)}`,
        ".env": ENV_FILE,
      });

      expect(start("flow.yaml").code).toBe(0);

      const argv = await argvOfLaunch(fakeOut);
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
      const argv = await argvOfLaunch(fakeOut);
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
  const startGoneRun = async () => {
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
    await waitFor(() => launches().length === 1);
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
    async () => {
      const { repo, env, runId, launches, orchestrate } = await startGoneRun();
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
      await waitFor(() => launches().length === 2);
      const argv = (launches()[1]?.argv ?? []) as string[];
      expect(argv.slice(0, 2)).toEqual(["--resume", "s-1"]);
      expect(argv.at(-1)).toBe("/yok:orchestrate --resume demo");
      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC18: yok retry demo on a run that never failed is refused, and yok resume demo still relaunches it",
    async () => {
      const { repo, env, launches } = await startGoneRun();

      const refused = yok(repo, env, "retry", "demo", "--no-attach", "--no-open");
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("retry brings back only a failed run");
      expect(launches()).toHaveLength(1);

      const resumed = yok(repo, env, "resume", "demo", "--no-attach", "--no-open");
      expect(resumed.code).toBe(0);
      await waitFor(() => launches().length === 2);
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
  test.each([
    ["--interaction", "maybe", "must be true or false"],
    ["--question-timeout", "soon", "must be a whole number of minutes from 0 to 1440"],
  ])(
    "SC509, SC606: yok run %s %s exits 1 naming the flag and the allowed values, and starts no server",
    async (flag, text, allowed) => {
      const { env, home } = makeEnv();
      const args = ["run", "task", "--project", "demo", "--prompt", "x", flag, text];

      const run = await spawnHarness(makeRepo(), env, args);

      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`${flag} ${text}: ${allowed}`);
      expect(existsSync(join(home, "server.pid"))).toBe(false);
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

  test.each([
    {
      sc: "SC4011",
      command: "run",
      args: ["run", "task", "--project", "web", "--prompt", "x"],
      route: "POST /api/runs",
      body: {
        project: "web",
        workflow: "task",
        inputs: { prompt: "x" },
        policies: { interaction: false },
      },
    },
    {
      sc: "SC7114",
      command: "resume",
      args: ["resume", "--run-id", "r-1"],
      route: "POST /api/runs/resume",
      body: { run: { id: "r-1" } },
    },
  ])(
    "$sc: a remote $command the server's doctor refuses prints the failing checks and their fixes",
    async ({ args, route, body }) => {
      const refused = { code: "bad-request", message: "BLOCKED: 1 check failed" };
      const server = fakeRemote({
        [route]: () =>
          Response.json({ error: { ...refused, details: LINEAR_REPORT } }, { status: 400 }),
      });

      const result = await remoteYok(server.url, args);

      expect(routeCalls(server.seen)).toEqual([{ request: route, body }]);
      expect(result.stderr).toContain("BLOCKED: 1 check failed");
      expect(result.stderr).toContain("LINEAR_API_KEY: not set");
      expect(result.stderr).toContain("  fix: add LINEAR_API_KEY to .env");
      expect(result.code).toBe(1);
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
      sc: "SC4012",
      args: ["project", "list"],
      answers: {
        "GET /api/projects": () =>
          Response.json({ projects: [{ ...WEB, addedBy: { channel: "cli" } }] }),
      },
      request: { request: "GET /api/projects", body: null },
      stdout: /^NAME\s+STATUS\s+PATH\s+ADDED BY\nweb\s+ready\s+\/srv\/yok\/projects\/web\s+cli\n$/,
    },
    {
      sc: "SC4012",
      args: ["project", "add", "web", "--git", "git@github.com:acme/web.git"],
      answers: { "POST /api/projects": () => Response.json({ project: WEB }, { status: 201 }) },
      request: {
        request: "POST /api/projects",
        body: { name: "web", git: "git@github.com:acme/web.git", addedBy: { channel: "cli" } },
      },
      stdout: /^added web {2}\/srv\/yok\/projects\/web\n$/,
    },
    {
      sc: "SC4012",
      args: ["project", "add", "web", "--path", "repos/web"],
      answers: { "POST /api/projects": () => Response.json({ project: WEB }, { status: 201 }) },
      request: {
        request: "POST /api/projects",
        body: { name: "web", path: "repos/web", addedBy: { channel: "cli" } },
      },
      stdout: /^added web {2}\/srv\/yok\/projects\/web\n$/,
    },
    {
      sc: "SC4012",
      args: ["project", "remove", "web"],
      answers: {
        "DELETE /api/projects/web": () =>
          Response.json({ removed: "web", runs: [], purged: false, note: null }),
      },
      request: { request: "DELETE /api/projects/web?force=false", body: null },
      stdout: /^removed web\n$/,
    },
    {
      sc: "SC619",
      args: ["project", "rm", "web", "--force"],
      answers: {
        "DELETE /api/projects/web": () =>
          Response.json({ removed: "web", runs: ["r-1", "r-2"], purged: false, note: null }),
      },
      request: { request: "DELETE /api/projects/web?force=true", body: null },
      stdout: /^removed web and its runs r-1, r-2\n$/,
    },
  ])(
    "$sc: yok --remote $args.0 $args.1 calls the project route and prints what the local command prints",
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
        values: { interaction: false, learning: true, questionTimeout: 0 },
        sources: { interaction: "cli", learning: "default", questionTimeout: "default" },
      });
      expect(hasNoServer(remote.home)).toBe(true);

      stopServer(repo, server.env);
    },
    TIMEOUT_MS,
  );

  test(
    "a server yok starts holds neither the shell's remote login token, its URL, the old shared password, nor the inbox of the Claude session it was started from (security-6) in its own process environment",
    () => {
      const repo = makeRepo();
      const { home, env } = makeEnv();
      const shell = {
        ...env,
        YOK_SERVER_URL: "https://yok.example.com",
        YOK_SERVER_TOKEN: "yok_secret_in_shell",
        YOK_SERVER_USER: "team",
        YOK_SERVER_PASSWORD: "shared_password_in_shell",
        CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/cc-socks/1.sock",
      };

      expect(yok(repo, shell, "project", "add", "web", "--path", repo).code).toBe(0);

      const [pid = 0] = serverPids(home);
      const serverEnv = processEnvironment(pid);
      expect(serverEnv).toContain(`YOK_HOME=${home}`);
      expect(serverEnv).not.toContain("yok_secret_in_shell");
      expect(serverEnv).not.toContain("YOK_SERVER_URL");
      expect(serverEnv).not.toContain("shared_password_in_shell");
      expect(serverEnv).not.toContain("YOK_SERVER_USER");
      expect(serverEnv).not.toContain("CLAUDE_CODE_MESSAGING_SOCKET");

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "SC33, SC4020: a server yok starts gives no remote login URL and an empty token to a run's agent session",
    async () => {
      const repo = makeRepo();
      const { env, fakeOut } = makeEnv();
      const shell = {
        ...env,
        YOK_SERVER_URL: "https://yok.example.com",
        YOK_SERVER_TOKEN: "yok_secret",
      };

      const run = yok(repo, shell, "run", "ok.yaml", "--prompt", "x", "--no-attach", "--no-open");

      expect(run.code).toBe(0);
      await waitFor(() => readLines(fakeOut).some(isLaunch));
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
