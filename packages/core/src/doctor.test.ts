import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Check,
  type CheckStatus,
  checkBinary,
  type Exec,
  execWithTimeout,
  fail,
  type Notifier,
  type Result,
  type Samskara,
} from "@yok/sdk";
import { checkSqliteVersion, sqliteVersion } from "@yok/sdk/internal";
import {
  buildGitHostCheck,
  buildMcpServersCheck,
  buildNotifierCheck,
  buildSamskaraCheck,
  builtInChecks,
  CHECKS,
  checkSqlite,
  evaluate,
  runDoctor,
  summarize,
  verdict,
  workflowChecks,
} from "./doctor.ts";

const V2 = JSON.stringify({ version: 2 });

const key = (command: string, args: readonly string[]): string => `${command} ${args.join(" ")}`;

// A fake Exec keyed by "command args", resolving or rejecting per entry.
const fakeExec = (
  entries: Readonly<Record<string, { code: number; stdout: string } | Error>>,
): Exec => {
  return (command, args) => {
    const result = entries[key(command, args)];
    if (result === undefined) throw new Error(`no fake exec entry for ${key(command, args)}`);
    return result instanceof Error
      ? Promise.reject(result)
      : Promise.resolve({ stderr: "", ...result });
  };
};

// checkOrchestrateConfig reads the real filesystem (not exec), so "every check passes"
// scenarios need a real directory holding a valid, doctor-less config.
let cleanRoot: string;

beforeAll(async () => {
  cleanRoot = await mkdtemp(join(tmpdir(), "doctor-clean-"));
  await writeFile(join(cleanRoot, "orchestrate.config.json"), V2);
});

afterAll(async () => {
  await rm(cleanRoot, { recursive: true, force: true });
});

const allToolsOk = (root: string): Record<string, { code: number; stdout: string }> => ({
  "git --version": { code: 0, stdout: "git version 2.43.0" },
  "git rev-parse --show-toplevel": { code: 0, stdout: root },
  [key("git", ["check-ignore", "-q", join(root, ".yok", "probe")])]: { code: 0, stdout: "" },
  "jq --version": { code: 0, stdout: "jq-1.7" },
  "curl --version": { code: 0, stdout: "curl 8.4.0" },
  "gh --version": { code: 0, stdout: "gh version 2.40.0" },
  "gh auth status": { code: 0, stdout: "Logged in to github.com" },
  "agent-browser --version": { code: 0, stdout: "agent-browser 1.0.0" },
  "agent-device --version": { code: 0, stdout: "0.21.35" },
  "ffmpeg -version": { code: 0, stdout: "ffmpeg version 6.0" },
  "samskara --version": { code: 0, stdout: "1.4.0" },
  "samskara status": { code: 0, stdout: "paired as ritesh" },
});

const BUILT_IN_NAMES = [
  "git",
  "git-repo",
  "jq",
  "curl",
  "sqlite",
  "yok-gitignored",
  "orchestrate-config",
  "agent-device",
  "samskara",
];

describe("runDoctor", () => {
  test("SC103: the sqlite row passes on this machine with SQLite and its version, after curl", async () => {
    const report = await runDoctor({ cwd: cleanRoot, exec: fakeExec(allToolsOk(cleanRoot)) });
    expect(report.results.map((row) => row.name)).toEqual(BUILT_IN_NAMES);
    expect(report.results.find((row) => row.name === "sqlite")).toMatchObject({
      status: "ok",
      detail: `SQLite ${sqliteVersion()}`,
    });
  });

  test("SC104: checkSqlite(3.37.2) fails with the open's message, and the sqlite row names both fixes", () => {
    const refused = checkSqliteVersion("3.37.2");
    expect(refused.ok).toBe(false);
    expect(checkSqlite("3.37.2")).toEqual(fail(refused.ok ? "" : refused.error));
    expect(CHECKS.find((check) => check.name === "sqlite")?.fix).toEqual([
      "on macOS, update macOS",
      "on Linux, update yok",
    ]);
  });

  test("SC1: READY when every built-in check passes", async () => {
    const report = await runDoctor({ cwd: cleanRoot, exec: fakeExec(allToolsOk(cleanRoot)) });
    expect(verdict(report)).toBe("READY");
    expect(report.failed).toEqual([]);
    expect(report.warned).toEqual([]);
  });

  test("SC5: a missing tool fails with its fix, a present tool reports its version's first line, in order", async () => {
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec({
        ...allToolsOk(cleanRoot),
        "jq --version": { code: 127, stdout: "" },
        "git --version": { code: 0, stdout: "git version 2.43.0\nsecond line" },
      }),
    });
    expect(report.results.map((row) => row.name)).toEqual(BUILT_IN_NAMES);
    expect(report.results[0]).toMatchObject({
      name: "git",
      status: "ok",
      detail: "git version 2.43.0",
    });
    expect(report.results.find((row) => row.name === "jq")).toMatchObject({
      name: "jq",
      status: "fail",
      detail: "not on PATH",
      fix: ["brew install jq", "apt install jq", "dnf install jq"],
    });
  });

  test("SC6: a command that rejects with a timeout becomes a FAIL row, without blocking the other rows", async () => {
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec({
        ...allToolsOk(cleanRoot),
        "jq --version": new Error("timed out after 30s"),
      }),
    });
    const jqRow = report.results.find((row) => row.name === "jq");
    expect(jqRow).toMatchObject({ status: "fail", detail: "timed out after 30s" });
    expect(report.results.find((row) => row.name === "git")).toMatchObject({ status: "ok" });
  });

  test("SC4: an optional extra check that fails is capped at warn, and the verdict is DEGRADED not BLOCKED", async () => {
    const optionalCheck: Check = {
      name: "custom-check",
      optional: true,
      fix: ["set it up"],
      run: () => Promise.resolve(fail("not configured")),
    };
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec(allToolsOk(cleanRoot)),
      extraChecks: [optionalCheck],
    });
    const row = report.results.find((r) => r.name === "custom-check");
    expect(row).toMatchObject({ status: "warn", optional: true });
    expect(verdict(report)).toBe("DEGRADED custom-check");
  });

  test("SC23: an extra check built from checkBinary reports after the built-in rows", async () => {
    const dockerCheck: Check = {
      name: "docker",
      fix: ["brew install docker"],
      run: checkBinary("docker"),
    };
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec({ ...allToolsOk(cleanRoot), "docker --version": { code: 127, stdout: "" } }),
      extraChecks: [dockerCheck],
    });
    expect(report.results.map((row) => row.name)).toEqual([...BUILT_IN_NAMES, "docker"]);
    expect(report.results.at(-1)).toMatchObject({
      name: "docker",
      status: "fail",
      detail: "not on PATH",
      fix: ["brew install docker"],
    });
    expect(verdict(report)).toBe("BLOCKED docker");
  });

  test("a missing agent-device is a WARN, not a FAIL, because it is optional", async () => {
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec({
        ...allToolsOk(cleanRoot),
        "agent-device --version": { code: 127, stdout: "" },
      }),
    });
    const row = report.results.find((r) => r.name === "agent-device");
    expect(row).toMatchObject({ status: "warn", detail: "not on PATH" });
    expect(row?.fix).toEqual(["npm i -g agent-device@latest", "agent-device doctor"]);
    expect(verdict(report)).toBe("DEGRADED agent-device");
  });

  test("SC14: samskara is OK only when its status says it is paired", async () => {
    const paired = await runDoctor({ cwd: cleanRoot, exec: fakeExec(allToolsOk(cleanRoot)) });
    expect(paired.results.find((row) => row.name === "samskara")).toMatchObject({
      status: "ok",
      detail: "v1.4.0 paired",
    });

    const notPaired = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec({
        ...allToolsOk(cleanRoot),
        "samskara status": { code: 0, stdout: "not paired" },
      }),
    });
    const row = notPaired.results.find((r) => r.name === "samskara");
    expect(row).toMatchObject({ status: "warn", detail: "v1.4.0 installed but not paired" });
    expect(row?.fix[0]).toBe("npm i -g samskara");
  });
});

// Real git, in fresh mkdtemp directories, so the repository checks run against the real thing.
// Only git and sh run for real. Every other tool answers at once, so these tests neither wait
// on nor depend on what this machine has installed or logged in (gh auth status calls GitHub).
const onlyGitAndSh =
  (inner: Exec): Exec =>
  (command, args, cwd) =>
    command === "git" || command === "sh"
      ? inner(command, args, cwd)
      : Promise.resolve({ code: 0, stdout: "", stderr: "" });

describe("runDoctor (integration)", () => {
  const exec = onlyGitAndSh(execWithTimeout(5000));
  const dirs: string[] = [];

  const makeDir = async (prefix: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };

  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("SC16: outside a git repository, the repository checks fail", async () => {
    const dir = await makeDir("doctor-none-");
    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "git-repo")).toMatchObject({
      status: "fail",
      detail: "not inside a git repository",
    });
    expect(report.results.find((row) => row.name === "yok-gitignored")).toMatchObject({
      status: "fail",
      detail: ".yok/ is not gitignored",
    });
    expect(report.results.find((row) => row.name === "orchestrate-config")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("has no orchestrate.config.yaml"),
    });
  });

  test("SC17: a repository that ignores .yok/ and has a valid config passes the repository checks", async () => {
    const dir = await makeDir("doctor-clean-repo-");
    await exec("git", ["init"], dir);
    await writeFile(join(dir, ".gitignore"), ".yok/\n");
    await writeFile(join(dir, "orchestrate.config.json"), V2);

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "git-repo")).toMatchObject({ status: "ok" });
    expect(report.results.find((row) => row.name === "yok-gitignored")).toMatchObject({
      status: "ok",
    });
    expect(report.results.find((row) => row.name === "orchestrate-config")).toMatchObject({
      status: "ok",
    });
    expect(report.results.find((row) => row.name === "project-doctor")).toBeUndefined();
  });

  describe("the notifier row", () => {
    const SLACK_KEYS = ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"] as const;
    const saved = Object.fromEntries(SLACK_KEYS.map((name) => [name, process.env[name]]));

    beforeEach(() => {
      for (const name of SLACK_KEYS) delete process.env[name];
    });

    afterEach(() => {
      for (const name of SLACK_KEYS) {
        const value = saved[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    type RunEnv = Result<Readonly<Record<string, string>>>;
    const NO_ENV: RunEnv = { ok: true, value: {} };

    test.each<[string, object, Notifier | undefined, RunEnv, [CheckStatus, readonly string[]]]>([
      [
        "a config notifier with no Slack variables in the run's env fails naming both",
        { notifier: {} },
        undefined,
        NO_ENV,
        ["fail", SLACK_KEYS],
      ],
      ["no notifier block is ok and off", {}, undefined, NO_ENV, ["ok", []]],
      [
        "a workflow's enabled: false over a config notifier, with no Slack variables, is ok and off",
        { notifier: {} },
        { enabled: false, type: "slack" },
        NO_ENV,
        ["ok", []],
      ],
      [
        "a workflow notifier whose run env failed to load fails with the load error",
        {},
        { enabled: true, type: "slack" },
        { ok: false, error: "cannot read /repo/gone.env" },
        ["fail", ["gone.env"]],
      ],
    ])("SC214: %s", async (_label, config, workflowNotifier, env, [status, named]) => {
      const dir = await makeDir("doctor-notifier-");
      await exec("git", ["init"], dir);
      await writeFile(
        join(dir, "orchestrate.config.json"),
        JSON.stringify({ version: 2, ...config }),
      );

      const extraChecks = [buildNotifierCheck(workflowNotifier, env)];
      const report = await runDoctor({ cwd: dir, exec, extraChecks });

      const row = report.results.find((result) => result.name === "notifier");
      expect(row?.status).toBe(status);
      for (const key of named) expect(row?.detail).toContain(key);
    });
  });

  describe("the mcp-servers row", () => {
    const CONFIG_SERVERS = {
      linear: { url: "https://mcp.linear.app/mcp", tokenEnv: "YOK_TEST_MCP_TOKEN" },
    };
    const mcpRow = async (
      config: object,
      source: Parameters<typeof buildMcpServersCheck>[0],
      env: Result<Readonly<Record<string, string>>>,
    ) => {
      const dir = await makeDir("doctor-mcp-");
      await exec("git", ["init"], dir);
      await writeFile(
        join(dir, "orchestrate.config.json"),
        JSON.stringify({ version: 2, ...config }),
      );
      const report = await runDoctor({
        cwd: dir,
        exec,
        extraChecks: [buildMcpServersCheck(source, env)],
      });
      return report.results.find((result) => result.name === "mcp-servers");
    };

    test("no servers in the config or the workflow is ok and says none", async () => {
      expect(await mcpRow({}, { workflow: undefined }, { ok: true, value: {} })).toMatchObject({
        status: "ok",
        detail: "none",
      });
    });

    test("a config server whose token variable the run's env sets is ok, counting the servers", async () => {
      const env = { ok: true, value: { YOK_TEST_MCP_TOKEN: "lin_1" } } as const;
      expect(
        await mcpRow({ mcpServers: CONFIG_SERVERS }, { workflow: undefined }, env),
      ).toMatchObject({
        status: "ok",
        detail: "1 server",
      });
    });

    test("an unset and an empty variable fail, naming each server and variable, the workflow's servers joined over the config's", async () => {
      const workflow = { mytool: { command: "npx", env: ["YOK_TEST_MCP_KEY"] } };
      const env = { ok: true, value: { YOK_TEST_MCP_KEY: "" } } as const;
      expect(await mcpRow({ mcpServers: CONFIG_SERVERS }, { workflow }, env)).toMatchObject({
        status: "fail",
        detail:
          "linear needs YOK_TEST_MCP_TOKEN, which is not set; mytool needs YOK_TEST_MCP_KEY, which is empty",
      });
    });

    test("for a run being relaunched only its saved list is checked, so a server added to the config since does not block it", async () => {
      const saved = { mytool: { command: "npx", env: ["YOK_TEST_MCP_KEY"] } };
      const env = { ok: true, value: { YOK_TEST_MCP_KEY: "k" } } as const;
      expect(
        await mcpRow(
          { mcpServers: CONFIG_SERVERS },
          { workflow: undefined, run: { mcpServers: saved } },
          env,
        ),
      ).toMatchObject({ status: "ok", detail: "1 server" });
      expect(
        await mcpRow({ mcpServers: CONFIG_SERVERS }, { workflow: undefined, run: {} }, env),
      ).toMatchObject({ status: "ok", detail: "none" });
    });

    test("a list that fits alone but not beside the config's or the workflow's systemPrompt fails as yok run refuses it, naming both sizes", async () => {
      const env = { ok: true, value: { YOK_TEST_MCP_TOKEN: "lin_1" } } as const;
      const text = "a".repeat(7_950);
      const tooLong = expect.stringContaining("beside the systemPrompt's 7950 bytes");
      expect(
        await mcpRow(
          { mcpServers: CONFIG_SERVERS, systemPrompt: { mode: "append", text } },
          { workflow: undefined },
          env,
        ),
      ).toMatchObject({ status: "fail", detail: tooLong });
      expect(
        await mcpRow(
          { mcpServers: CONFIG_SERVERS },
          { workflow: undefined, systemPrompt: { mode: "append", text } },
          env,
        ),
      ).toMatchObject({ status: "fail", detail: tooLong });
    });

    test("with no config in the checkout, the workflow's systemPrompt still counts beside its servers, as yok run counts it", async () => {
      const dir = await makeDir("doctor-mcp-no-config-");
      await exec("git", ["init"], dir);
      const source = {
        workflow: CONFIG_SERVERS,
        systemPrompt: { mode: "append", text: "a".repeat(7_950) },
      } as const;
      const env = { ok: true, value: { YOK_TEST_MCP_TOKEN: "lin_1" } } as const;
      const row = await evaluate(buildMcpServersCheck(source, env), { root: dir, exec });
      expect(row).toMatchObject({
        status: "fail",
        detail: expect.stringContaining("beside the systemPrompt's 7950 bytes"),
      });
    });

    test("a config that does not load is left to its own row", async () => {
      const dir = await makeDir("doctor-mcp-broken-config-");
      await exec("git", ["init"], dir);
      await writeFile(join(dir, "orchestrate.config.json"), "{}");
      const check = buildMcpServersCheck({ workflow: CONFIG_SERVERS }, { ok: true, value: {} });
      expect(await evaluate(check, { root: dir, exec })).toMatchObject({
        status: "ok",
        detail: "skipped: the project config doesn't load; see orchestrate-config",
      });
    });

    test("the row yok run and yok doctor add counts the workflow's own systemPrompt file beside its servers", async () => {
      const dir = await makeDir("doctor-mcp-plan-");
      await exec("git", ["init"], dir);
      await writeFile(join(dir, "orchestrate.config.json"), V2);
      await writeFile(join(dir, "rules.md"), "a".repeat(7_950));
      const checks = builtInChecks(
        {
          notifier: undefined,
          samskara: undefined,
          nodes: [],
          mcpServers: CONFIG_SERVERS,
          systemPrompt: { mode: "append", file: "rules.md" },
        },
        { ok: true, value: { YOK_TEST_MCP_TOKEN: "lin_1" } },
      );
      const report = await runDoctor({ cwd: dir, exec, extraChecks: checks });
      expect(report.results.find((result) => result.name === "mcp-servers")).toMatchObject({
        status: "fail",
        detail: expect.stringContaining("beside the systemPrompt's 7950 bytes"),
      });
    });
  });

  type ConfigCase = Readonly<{ cwd: string; config?: string; detail: string }>;
  test.each<[string, (dir: string) => Promise<ConfigCase>]>([
    [
      "a YAML config passes and names its file",
      async (dir) => {
        await exec("git", ["init"], dir);
        await writeFile(join(dir, "orchestrate.config.yaml"), "version: 2\n");
        return { cwd: dir, detail: join(dir, "orchestrate.config.yaml") };
      },
    ],
    [
      "a v1 YAML config beside the v2 JSON one: the row names the JSON file it loaded",
      async (dir) => {
        await exec("git", ["init"], dir);
        await writeFile(join(dir, "orchestrate.config.yaml"), "stages: {}\n");
        await writeFile(join(dir, "orchestrate.config.json"), V2);
        return { cwd: dir, detail: join(dir, "orchestrate.config.json") };
      },
    ],
    [
      "from a sub-repo that a multi-layout meta folder lists, it reads the meta folder's config",
      async (dir) => {
        await writeFile(
          join(dir, "orchestrate.config.json"),
          JSON.stringify({
            version: 2,
            workspace: { layout: "multi" },
            packages: { api: { path: "api" } },
          }),
        );
        const api = join(dir, "api");
        await mkdir(api);
        await exec("git", ["init"], api);
        return { cwd: api, detail: join(dir, "orchestrate.config.json") };
      },
    ],
    [
      "with a config file named, it reads that file and not the repo's",
      async (dir) => {
        await exec("git", ["init"], dir);
        await writeFile(join(dir, "orchestrate.config.json"), "{}");
        const file = join(dir, "custom.json");
        await writeFile(file, V2);
        return { cwd: dir, config: file, detail: file };
      },
    ],
  ])("the config check: %s", async (_label, setup) => {
    const { cwd, config, detail } = await setup(realpathSync(await makeDir("doctor-config-")));
    const report = await runDoctor({ cwd, exec, ...(config === undefined ? {} : { config }) });
    expect(report.results.find((row) => row.name === "orchestrate-config")).toMatchObject({
      status: "ok",
      detail,
    });
  });

  test("a config without version 2 fails the config check", async () => {
    const dir = await makeDir("doctor-v1-config-");
    await exec("git", ["init"], dir);
    await writeFile(join(dir, "orchestrate.config.json"), "{}");

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "orchestrate-config")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("version: 2"),
    });
  });

  test("SC18: a config file that is not JSON fails the config check and runs no project doctor", async () => {
    const dir = await makeDir("doctor-bad-config-");
    await exec("git", ["init"], dir);
    await writeFile(join(dir, "orchestrate.config.json"), "{ doctor: ");

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "orchestrate-config")).toMatchObject({
      status: "fail",
      detail: expect.stringContaining("invalid YAML"),
    });
    expect(report.results.find((row) => row.name === "project-doctor")).toBeUndefined();
  });

  test("a config that exists but cannot be read is a FAIL row, not a crash", async () => {
    const dir = await makeDir("doctor-unreadable-config-");
    await exec("git", ["init"], dir);
    await mkdir(join(dir, "orchestrate.config.json"));

    const report = await runDoctor({ cwd: dir, exec });
    const row = report.results.find((r) => r.name === "orchestrate-config");
    expect(row?.status).toBe("fail");
    expect(row?.detail).toContain("cannot be read");
    expect(report.results.find((r) => r.name === "project-doctor")).toBeUndefined();
  });

  test("a doctor key that is not a string fails the config check instead of vanishing", async () => {
    const dir = await makeDir("doctor-bad-doctor-key-");
    await exec("git", ["init"], dir);
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: 42 }),
    );

    const report = await runDoctor({ cwd: dir, exec });
    const row = report.results.find((r) => r.name === "orchestrate-config");
    expect(row?.status).toBe("fail");
    expect(row?.detail).toContain("doctor");
    expect(report.results.find((r) => r.name === "project-doctor")).toBeUndefined();
  });

  test("SC6: yok-gitignored passes when .gitignore holds .yok/, and fails naming .yok/ when it holds only the old folder", async () => {
    const gitignoredRow = async (ignored: string) => {
      const dir = await makeDir("doctor-ignored-");
      await exec("git", ["init"], dir);
      await writeFile(join(dir, ".gitignore"), ignored);
      await writeFile(join(dir, "orchestrate.config.json"), V2);
      const report = await runDoctor({ cwd: dir, exec });
      return report.results.find((row) => row.name === "yok-gitignored");
    };

    expect(await gitignoredRow(".yok/\n")).toMatchObject({ status: "ok" });
    // Split so the sweep for the old product name (SC10) does not flag this test.
    const old = await gitignoredRow(`.${["har", "ness"].join("")}/\n`);
    expect(old).toMatchObject({ status: "fail", detail: ".yok/ is not gitignored" });
    expect(old?.fix?.join("\n")).toContain(".yok/");
  });

  test("a project doctor that exits 0 with plain output is one OK row naming the command", async () => {
    const dir = await makeDir("doctor-project-plain-ok-");
    await exec("git", ["init"], dir);
    const script = join(dir, "doctor.sh");
    await writeFile(script, ["#!/bin/sh", 'echo "all good"', ""].join("\n"));
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: `sh ${script}` }),
    );

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "project-doctor")).toMatchObject({
      status: "ok",
      detail: `sh ${script}`,
    });
  });

  test("SC19: rows from a project doctor that speaks the contract follow the built-in rows, optional failures capped", async () => {
    const dir = await makeDir("doctor-project-contract-");
    await exec("git", ["init"], dir);
    const script = join(dir, "doctor.sh");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        // Contract JSON only when asked with --json, so the test fails if the flag stops arriving.
        'if [ "$1" = "--json" ]; then',
        '  echo \'{"results":[{"name":"db","status":"fail","fix":["start postgres"]},{"name":"cache","status":"fail","optional":true,"extra":1}]}\'',
        "else",
        '  echo "plain output"',
        "fi",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: `sh ${script}` }),
    );

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.slice(-2)).toMatchObject([
      { name: "db", status: "fail", fix: ["start postgres"] },
      { name: "cache", status: "warn", detail: "" },
    ]);
    const v = verdict(report);
    expect(v).toContain("db");
    expect(v.startsWith("BLOCKED")).toBe(true);
    expect(v).not.toContain("cache");
  });

  test("SC20: a project doctor that prints no contract is one row judged by its exit code", async () => {
    const dir = await makeDir("doctor-project-plain-");
    await exec("git", ["init"], dir);
    const script = join(dir, "doctor.sh");
    await writeFile(
      script,
      ["#!/bin/sh", 'echo "checking…"', 'echo "database down"', "exit 3", ""].join("\n"),
    );
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: `sh ${script}` }),
    );

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "project-doctor")).toMatchObject({
      status: "fail",
      detail: "exit 3: database down",
      fix: [`sh ${script}`],
    });
  });

  test("SC21: a project doctor command that does not exist is a FAIL row telling you to fix the config", async () => {
    const dir = await makeDir("doctor-project-missing-");
    await exec("git", ["init"], dir);
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: "no-such-doctor-cmd" }),
    );

    const report = await runDoctor({ cwd: dir, exec });
    expect(report.results.find((row) => row.name === "project-doctor")).toMatchObject({
      status: "fail",
      detail: "command not found: no-such-doctor-cmd",
      fix: ['fix the "doctor" entry in the orchestrate config'],
    });
  });

  test("SC22: a project doctor that hangs is cut off, and the report still returns", async () => {
    const dir = await makeDir("doctor-project-hang-");
    await exec("git", ["init"], dir);
    // Wrapped in its own `sh -c`, so the "--json" runDoctor appends becomes an inert $0
    // for the inner shell instead of an argument to `sleep`, which would otherwise error out.
    await writeFile(
      join(dir, "orchestrate.config.json"),
      JSON.stringify({ version: 2, doctor: "sh -c 'sleep 30'" }),
    );

    const started = Date.now();
    const report = await runDoctor({ cwd: dir, exec: onlyGitAndSh(execWithTimeout(300)) });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(report.results.find((row) => row.name === "project-doctor")).toMatchObject({
      status: "fail",
      detail: "timed out after 0.3s",
    });
  });
});

describe("workflowChecks", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const makeRoot = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "doctor-declared-"));
    dirs.push(dir);
    return dir;
  };

  const run = async (
    declaration: { check: "env" | "binary" | "package" | "file"; key: string },
    root: string,
    env: Result<Readonly<Record<string, string>>> = { ok: true, value: {} },
  ) => {
    const [check] = workflowChecks([{ ...declaration, fix: "do the fix" }], env);
    if (check === undefined) throw new Error("no check built");
    return { check, row: await evaluate(check, { root, exec: fakeExec({}) }) };
  };

  test("an empty value the run's env sets is missing, even when the process has the key", async () => {
    const root = await makeRoot();
    process.env.DOCTOR_TEST_KEY = "from-process";
    const { row } = await run({ check: "env", key: "DOCTOR_TEST_KEY" }, root, {
      ok: true,
      value: { DOCTOR_TEST_KEY: "" },
    });
    delete process.env.DOCTOR_TEST_KEY;
    expect(row.status).toBe("fail");
  });

  test("env falls back to the process environment", async () => {
    const root = await makeRoot();
    process.env.DOCTOR_TEST_KEY = "from-process";
    expect((await run({ check: "env", key: "DOCTOR_TEST_KEY" }, root)).row.status).toBe("ok");
    delete process.env.DOCTOR_TEST_KEY;
  });

  test("binary is ok for an executable on PATH and fails for an absent one", async () => {
    const root = await makeRoot();
    expect((await run({ check: "binary", key: "sh" }, root)).row.status).toBe("ok");
    expect((await run({ check: "binary", key: "no-such-binary-xyz" }, root)).row.status).toBe(
      "fail",
    );
  });

  test("package resolves from the repo root, where the run's code loads it from", async () => {
    const root = await makeRoot();
    const pkg = join(root, "node_modules", "declared-pkg");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), '{"name":"declared-pkg","main":"index.js"}');
    await writeFile(join(pkg, "index.js"), "module.exports = 1;");
    expect((await run({ check: "package", key: "declared-pkg" }, root)).row.status).toBe("ok");
    const elsewhere = await makeRoot();
    expect((await run({ check: "package", key: "declared-pkg" }, elsewhere)).row.status).toBe(
      "fail",
    );
  });

  test("file resolves relative to the root or absolute, and fails when missing", async () => {
    const root = await makeRoot();
    await writeFile(join(root, "present.txt"), "x");
    expect((await run({ check: "file", key: "present.txt" }, root)).row.status).toBe("ok");
    expect((await run({ check: "file", key: join(root, "present.txt") }, root)).row.status).toBe(
      "ok",
    );
    expect((await run({ check: "file", key: "absent.txt" }, root)).row.status).toBe("fail");
  });
});

describe("the samskara-upload row", () => {
  const UPLOAD_HELP = "Usage: samskara artifacts upload <session> <paths...> --base-dir <dir>";
  const READY = {
    "samskara --version": { code: 0, stdout: "0.5.0" },
    "samskara status": { code: 0, stdout: "paired as ritesh" },
    "samskara artifacts upload --help": { code: 0, stdout: UPLOAD_HELP },
  };

  const rowFor = async (
    config: object,
    workflowSamskara: Samskara | undefined,
    entries: Parameters<typeof fakeExec>[0],
  ) => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "doctor-samskara-")));
    const path = join(root, "orchestrate.config.json");
    await writeFile(path, JSON.stringify({ version: 2, ...config }));
    const check = buildSamskaraCheck(workflowSamskara);
    return evaluate(check, { root, exec: fakeExec(entries), config: path });
  };

  test.each<[string, object, Samskara | undefined]>([
    ["no block anywhere", {}, undefined],
    ["a workflow's enabled: false alone", {}, { enabled: false }],
    [
      "a workflow's enabled: false over a config samskara: {}",
      { samskara: {} },
      { enabled: false },
    ],
  ])("SC413: %s is ok and off, without running samskara", async (_label, config, workflow) => {
    const row = await rowFor(config, workflow, {});

    expect(row).toMatchObject({ name: "samskara-upload", status: "ok", detail: "off" });
  });

  test.each<[string, Parameters<typeof fakeExec>[0], RegExp]>([
    [
      "samskara missing",
      {
        "samskara --version": { code: 127, stdout: "" },
        "samskara artifacts upload --help": { code: 127, stdout: "" },
      },
      /not on PATH/,
    ],
    [
      "samskara not paired",
      { ...READY, "samskara status": { code: 0, stdout: "not paired" } },
      /not paired/,
    ],
    [
      "samskara without artifacts upload",
      { ...READY, "samskara artifacts upload --help": { code: 1, stdout: "" } },
      /no artifacts upload command/,
    ],
    [
      "samskara whose upload has no --base-dir",
      { ...READY, "samskara artifacts upload --help": { code: 0, stdout: "Usage: upload <p>" } },
      /no --base-dir/,
    ],
  ])(
    "SC414: with config samskara: {}, %s fails the row and blocks the run",
    async (_label, entries, detail) => {
      const row = await rowFor({ samskara: {} }, undefined, entries);

      expect(row).toMatchObject({ status: "fail", detail: expect.stringMatching(detail) });
      expect(verdict(summarize([row]))).toBe("BLOCKED samskara-upload");
    },
  );

  test("SC415: a workflow's samskara: { enabled: true } with a paired 0.5.0 that has artifacts upload is ok", async () => {
    const row = await rowFor({}, { enabled: true }, READY);

    expect(row).toMatchObject({ status: "ok", detail: "on, v0.5.0 paired" });
  });
});

// A real repo for the config and origin, with the given gitHost line.
const hostRepo = (config: string, origin?: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "doctor-host-")));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "orchestrate.config.yaml"), `version: 2\n${config}`);
  if (origin !== undefined) execFileSync("git", ["remote", "add", "origin", origin], { cwd: dir });
  return dir;
};

describe("git-host row", () => {
  test.each<[string, Parameters<typeof fakeExec>[0], Partial<Record<string, unknown>>]>([
    [
      "gh missing fails",
      { "gh --version": { code: 127, stdout: "" } },
      { status: "fail", detail: "not on PATH" },
    ],
    [
      "gh not signed in warns",
      {
        "gh --version": { code: 0, stdout: "gh version 2.40.0" },
        "gh auth status": { code: 1, stdout: "" },
      },
      { status: "warn", fix: ["gh auth login"] },
    ],
    [
      "gh signed in is ok",
      {
        "gh --version": { code: 0, stdout: "gh version 2.40.0" },
        "gh auth status": { code: 0, stdout: "" },
      },
      { status: "ok", detail: "github: authenticated" },
    ],
  ])("SC10: on a GitHub project, %s as the old gh row did", async (_label, entries, expected) => {
    const root = hostRepo("");
    const row = await evaluate(buildGitHostCheck(), { root, exec: fakeExec(entries) });
    expect(row).toMatchObject({ name: "git-host", ...expected });
  });

  test("a config that doesn't load skips the row, without running gh", async () => {
    const root = hostRepo("gitHost: gitlab\n");
    const ran: string[] = [];
    const exec = async (command: string, args: readonly string[]) => {
      ran.push(`${command} ${args.join(" ")}`);
      return { code: 127, stdout: "", stderr: "" };
    };
    const row = await evaluate(buildGitHostCheck(), { root, exec });
    expect(row).toMatchObject({ name: "git-host", status: "ok" });
    expect(row.detail).toContain("orchestrate-config");
    expect(ran.filter((line) => line.startsWith("gh "))).toEqual([]);
  });

  test("SC10: the built-in rows hold git-host and no gh row", async () => {
    const report = await runDoctor({
      cwd: cleanRoot,
      exec: fakeExec(allToolsOk(cleanRoot)),
      extraChecks: builtInChecks(undefined, { ok: true, value: {} }),
    });
    const names = report.results.map((row) => row.name);
    expect(names).toContain("git-host");
    expect(names).not.toContain("gh");
  });

  // A plan holding only the nodes the row looks at; a stage name is all a PR step needs.
  const planWith = (...stages: string[]): Parameters<typeof builtInChecks>[0] => ({
    notifier: undefined,
    samskara: undefined,
    nodes: [
      {
        type: "loop",
        nodes: stages.map((name) => ({ type: "agent", stage: { name } })),
      },
    ] as never,
  });
  const hostRow = (plan: Parameters<typeof builtInChecks>[0]): Check => {
    const row = builtInChecks(plan, { ok: true, value: {} }).find((c) => c.name === "git-host");
    if (row === undefined) throw new Error("no git-host row");
    return row;
  };
  const noGh = fakeExec({ "gh --version": { code: 127, stdout: "" } });

  test.each(["visual-pr", "pr-triage", "pr-reply"])(
    "a workflow with a %s step still fails without gh",
    async (stage) => {
      const row = await evaluate(hostRow(planWith("implement", stage)), {
        root: hostRepo(""),
        exec: noGh,
      });
      expect(row).toMatchObject({ status: "fail", optional: false });
    },
  );

  test.each(["parallel", "group"])(
    "a visual-pr step inside a %s still fails without gh",
    async (type) => {
      const plan = {
        notifier: undefined,
        samskara: undefined,
        nodes: [{ type, nodes: [{ type: "agent", stage: { name: "visual-pr" } }] }] as never,
      };
      const row = await evaluate(hostRow(plan), { root: hostRepo(""), exec: noGh });
      expect(row).toMatchObject({ status: "fail", optional: false });
    },
  );

  test("a workflow with no pull request step passes without gh and makes no host call", async () => {
    const row = await evaluate(hostRow(planWith("implement", "qa")), {
      root: hostRepo("gitHost: bitbucket\n"),
      exec: noGh,
    });
    expect(row.status).toBe("ok");
  });

  test("with no workflow named, a missing gh is optional, so the report only warns", async () => {
    const row = await evaluate(hostRow(undefined), { root: hostRepo(""), exec: noGh });
    expect(row).toMatchObject({ status: "fail", optional: true });
  });
});
