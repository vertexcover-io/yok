import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readPort } from "@yok/server";
import { killTmuxServer } from "../../../scripts/tmux-socket.ts";
import {
  cleanups,
  isLaunch,
  makeEnv,
  makeRepo,
  OK_WORKFLOW,
  ORCHESTRATE,
  readLines,
  runCleanups,
  savedRun,
  savedRuns,
  serverPids,
  spawnHarness,
  stopServer,
  type TestEnv,
  waitFor,
  yok,
} from "./test-runs.ts";

const TIMEOUT_MS = 40_000;

afterEach(runCleanups);

describe("yok run", () => {
  test(
    "a bare name runs the project's workflow from the config's workflowPath, and without --prompt the run has no inputs",
    async () => {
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
      await waitFor(() => readLines(fakeOut).some(isLaunch));
      const argv = readLines(fakeOut).find(isLaunch)?.argv;
      const prompt = Array.isArray(argv) ? argv.at(-1) : undefined;
      expect(prompt).toContain(`--workflow ${join(repo, "flows", "nightly.yaml")} --inputs {}`);

      stopServer(repo, env);
    },
    TIMEOUT_MS,
  );

  test(
    "the agent session starts with the .env, config env and workflow env and envFile values",
    async () => {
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
      await waitFor(() => readLines(fakeOut).some(isLaunch));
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

  describe("one default run", () => {
    const sharedCleanups: Array<() => void> = [];
    let repo = "";
    let testEnv: TestEnv = { home: "", socket: "", fakeOut: "", env: {} };
    let run = { code: 1, stdout: "", stderr: "" };
    let launch: Record<string, unknown> | undefined;

    beforeAll(async () => {
      repo = makeRepo();
      testEnv = makeEnv(sharedCleanups);
      run = yok(repo, testEnv.env, "run", "ok.yaml", "--prompt", "hi");
      await waitFor(() => readLines(testEnv.fakeOut).some(isLaunch));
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
    "SC1012: in an empty home, yok run and yok view use the one port in server.port, with no viewer.port and no key, and stop stops the server",
    async () => {
      const repo = makeRepo();
      const { env, home } = makeEnv();

      const run = yok(repo, env, "run", "ok.yaml", "--prompt", "x", "--no-attach", "--no-open");
      expect(run.code).toBe(0);
      const port = readPort(home);
      const lines = run.stdout.trim().split("\n");
      const runId = lines[0] ?? "";
      expect(runId).toMatch(/^r-[0-9a-f]{8}$/);
      const view = `view: http://localhost:${port}/runs/${runId}`;
      expect(lines).toEqual([runId, `yok-dev attach --run-id ${runId}`, view]);
      const page = await fetch(view.slice("view: ".length));
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toContain("text/html");

      const printed = yok(repo, env, "view", "--print");
      expect([printed.code, printed.stdout.trim()]).toEqual([0, `http://localhost:${port}/runs`]);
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
        killTmuxServer(`${base.socket}-release`);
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
        await waitFor(() => readLines(side.fakeOut).some(isLaunch));
        const launched = readLines(side.fakeOut).find(isLaunch)?.env as Record<string, string>;
        const [shimDir = ""] = (launched.PATH ?? "").split(":");
        expect(dirname(shimDir)).toBe(join(side.home, "shims"));
      }
      expect(readPort(devHome)).not.toBe(readPort(releaseHome));

      for (const { env } of sides) stopServer(repo, env);
    },
    TIMEOUT_MS,
  );
});
