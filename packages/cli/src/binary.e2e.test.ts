import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DoctorJsonSchema } from "@yok/core";
import type { WorkflowRun } from "@yok/sdk";
import { MIGRATIONS, migrateDatabase, migrateHome, schemaOf, VERSION } from "@yok/sdk/internal";
import { chromium } from "playwright";
import { savedEvents, savedState, seedRuns } from "./test-runs.ts";

const ENTRY = join(import.meta.dir, "index.ts");
const TOOLS = ["git", "jq", "sh", "tmux"] as const;
const dirs: string[] = [];
let BIN = "";

const temp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

// The tools this test runs next to the yok binary, which is on it too; never bun or node.
const cleanPath = (): string => {
  const bin = temp("yok-bin-");
  for (const tool of TOOLS) {
    const found = Bun.which(tool);
    if (found !== null) symlinkSync(found, join(bin, tool));
  }
  symlinkSync(BIN, join(bin, "yok"));
  return `${bin}:/usr/bin:/bin`;
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
};

export const pluginHome = (stages: Readonly<Record<string, Record<string, string>>>): string => {
  const home = temp("yok-claude-");
  for (const [stage, files] of Object.entries(stages)) {
    writeFiles(join(home, "plugins", "cache", "yok", "yok", VERSION, "skills", stage), files);
  }
  return home;
};

// The parent's Slack keys or BUN_BE_BUN must not reach the binary: each would change what it does.
const baseEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).flatMap(([key, value]) =>
      value === undefined || key === "BUN_BE_BUN" || key.startsWith("SLACK_") ? [] : [[key, value]],
    ),
  );

export const runBinary = (
  args: readonly string[],
  opts: Readonly<{ cwd: string; env?: Readonly<Record<string, string>>; input?: string }>,
) => {
  const result = spawnSync(BIN, args, {
    cwd: opts.cwd,
    encoding: "utf8",
    input: opts.input ?? "",
    timeout: 60000,
    env: {
      ...baseEnv(),
      FORCE_COLOR: "0",
      PATH: cleanPath(),
      YOK_HOME: temp("yok-home-"),
      CODEX_HOME: temp("yok-codex-"),
      ...opts.env,
    },
  });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
};

// As runBinary, but the test process keeps serving while the binary runs.
const runBinaryAsync = async (
  args: readonly string[],
  opts: Readonly<{ cwd: string; env: Readonly<Record<string, string>> }>,
) => {
  const proc = Bun.spawn([BIN, ...args], {
    cwd: opts.cwd,
    env: { ...baseEnv(), FORCE_COLOR: "0", PATH: cleanPath(), ...opts.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

const tempRepo = (files: Readonly<Record<string, string>> = {}): string => {
  const dir = temp("yok-proj-");
  writeFiles(dir, { ".gitignore": ".yok/\n", ...files });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const savedRun = (cwd: string, workflowPath: string): WorkflowRun => ({
  id: "r-1",
  project: "repo",
  workflow: "alone",
  workflowPath,
  inputs: { prompt: "hi" },
  cwd,
  sessions: [],
  name: null,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: new Date().toISOString(),
});

const stageFiles = (outModule: string): Record<string, string> => ({
  "SKILL.md": [
    "---",
    "name: alone-stage",
    "description: a stage only the plugin folder holds",
    "mode: inline",
    "allowed-tools: [Bash]",
    "tier: fast",
    "outputs: { description: out, schema: alone.output.v1, module: scripts/out.ts }",
    "protocols: []",
    "scopes: []",
    "---",
    "# alone-stage",
  ].join("\n"),
  "scripts/out.ts": outModule,
});

const OUT_MODULE = `import { NonEmptyStringSchema } from "@yok/sdk";
import { z } from "zod";
export const schemas = {
  "alone.output.v1": z.object({
    title: NonEmptyStringSchema.refine((value) => value.startsWith("t"), "alone-stage wants a title starting with t"),
  }),
};
`;

const BUN_NODE = `  - id: count
    type: exec
    runtime: bun
    output: { zodSchema: Json }
    input: {}
    script: |
      import { NonEmptyStringSchema } from "@yok/sdk";
      process.stdout.write(JSON.stringify({ n: NonEmptyStringSchema.parse("abc").length }));
`;

const AGENT_NODE = (dependsOn: string) => `  - id: write
    type: agent
    stage: alone-stage
    input: {}${dependsOn}
`;

const workflow = (nodes: string): string =>
  `name: alone\ninputs:\n  prompt: { type: string, required: true }\nnodes:\n${nodes}`;

const SUBSCRIBER_MODULE = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { NonEmptyStringSchema } from "@yok/sdk";
import { z } from "zod";
export const record = ({ run }) => {
  writeFileSync(join(run.cwd, "subscriber.json"), JSON.stringify({
    self: process.env.YOK_SELF,
    parsed: z.string().parse(NonEmptyStringSchema.parse("x")),
  }));
};
`;

type RunOptions = Readonly<{
  nodes: string;
  outModule?: string;
  files?: Record<string, string>;
  // a checkout to run in, instead of a new repository
  repo?: string;
}>;

// A registered run named feat-x whose stage comes only from the plugin folder.
const registerRun = async (options: RunOptions) => {
  const files = { "alone.yaml": workflow(options.nodes), ...options.files };
  const repo = options.repo ?? tempRepo(files);
  if (options.repo !== undefined) writeFiles(repo, { ".gitignore": ".yok/\n", ...files });
  const home = temp("yok-home-");
  migrateHome(home);
  await seedRuns(home, [savedRun(repo, join(repo, "alone.yaml"))]);
  const env = {
    YOK_HOME: home,
    YOK_RUN_ID: "",
    CLAUDE_CONFIG_DIR: pluginHome({ "alone-stage": stageFiles(options.outModule ?? OUT_MODULE) }),
  };
  const step = (args: readonly string[]) =>
    runBinary(["orchestrate", ...args, ...(args[0] === "init" ? [] : ["--run", "feat-x"])], {
      cwd: repo,
      env,
    });
  return { repo, home, env, step };
};

const startRun = async (options: RunOptions) => {
  const run = await registerRun(options);
  const init = run.step(["init", "feat-x", "--run-id", "r-1"]);
  if (init.code !== 0) throw new Error(`init failed: ${init.stderr}`);
  return run;
};

beforeAll(() => {
  if (process.env.YOK_BIN) {
    BIN = process.env.YOK_BIN;
    return;
  }
  BIN = join(temp("yok-build-"), "yok");
  const built = spawnSync(
    "bun",
    [
      "build",
      ENTRY,
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      BIN,
    ],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(`compile failed: ${built.stderr}`);
}, 120_000);

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the compiled yok binary", () => {
  test("SC90: prints its version and runs doctor with no bun or node on PATH", () => {
    const path = cleanPath();
    const found = spawnSync("sh", ["-c", "command -v bun || command -v node"], {
      env: { PATH: path },
    });
    expect(found.status).not.toBe(0);
    const cwd = tempRepo();

    expect(runBinary(["--version"], { cwd })).toMatchObject({ code: 0, stdout: `${VERSION}\n` });
    const doctor = DoctorJsonSchema.parse(
      JSON.parse(runBinary(["doctor", "--json"], { cwd }).stdout),
    );
    expect(doctor.results.map((row) => row.name)).toContain("git");
  }, 60_000);

  test("never runs a preload from the project's bunfig.toml", () => {
    const cwd = tempRepo({
      "bunfig.toml": 'preload = ["./pre.ts"]\n',
      "pre.ts": 'require("node:fs").writeFileSync("preloaded", "");\n',
    });

    expect(runBinary(["--version"], { cwd }).code).toBe(0);
    expect(existsSync(join(cwd, "preloaded"))).toBe(false);
  }, 60_000);

  test("verifies a workflow of project stages with no plugin installed", () => {
    const stage = Object.fromEntries(
      Object.entries(stageFiles(OUT_MODULE)).map(([name, text]) => [
        `stages/alone-stage/${name}`,
        text,
      ]),
    );
    const nodes =
      "  - id: write\n    type: agent\n    stage: ./stages/alone-stage\n    input: {}\n";
    const cwd = tempRepo({ "alone.yaml": workflow(nodes), ...stage });

    const verified = runBinary(["verify", "alone.yaml"], {
      cwd,
      env: { CLAUDE_CONFIG_DIR: temp("yok-claude-") },
    });

    expect([verified.code, verified.stderr]).toEqual([0, ""]);
  }, 60_000);

  test("verifies a workflow by bare name from the installed plugin's workflows folder", () => {
    const claudeHome = pluginHome({ "alone-stage": stageFiles(OUT_MODULE) });
    const shipped = join(claudeHome, "plugins", "cache", "yok", "yok", VERSION, "workflows");
    writeFiles(shipped, { "shipped.yaml": workflow(AGENT_NODE("")) });

    const verified = runBinary(["verify", "shipped"], {
      cwd: tempRepo(),
      env: { CLAUDE_CONFIG_DIR: claudeHome },
    });

    expect([verified.code, verified.stderr]).toEqual([0, ""]);
  }, 60_000);

  test("SC91: drives a workflow whose stage comes from the plugin folder and whose schema module imports the SDK", async () => {
    const { home, step } = await startRun({
      nodes: `${BUN_NODE}${AGENT_NODE("\n    dependsOn: [count]")}`,
    });

    const first = JSON.parse(step(["next"]).stdout);
    expect(first).toMatchObject({ kind: "steps", steps: [{ kind: "exec", nodeId: "count" }] });
    const [count] = first.steps;
    const exec = step(["exec", count.nodeRunId]);
    expect(exec.stderr).toBe("");
    expect((await savedState(home, "r-1"))?.nodeRuns.count?.output).toEqual({ n: 3 });

    const next = step(["next"]);
    expect(next.stderr).toBe("");
    const second = JSON.parse(next.stdout);
    expect(second).toMatchObject({
      kind: "steps",
      steps: [{ nodeId: "write", stage: "alone-stage" }],
    });
    const [agent] = second.steps;

    const refused = step([
      "done",
      agent.nodeRunId,
      "--summary",
      "Did the work.",
      "--output",
      '{"title":"x"}',
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("alone-stage wants a title starting with t");

    const done = step([
      "done",
      agent.nodeRunId,
      "--summary",
      "Did the work.",
      "--output",
      '{"title":"tea"}',
    ]);
    expect([done.code, done.stderr]).toEqual([0, ""]);
    expect(JSON.parse(step(["next"]).stdout)).toEqual({ kind: "finished", status: "completed" });
  }, 60_000);

  test("SC92: runs a module subscriber and loads yok:notifier", async () => {
    const config = {
      version: 2,
      subscribers: {
        "workflow.node.completed": [
          { name: "probe", module: "subscribers/probe.ts", handler: "record", blocking: true },
        ],
      },
      notifier: { enabled: true, type: "slack" },
    };
    const { repo, home, step } = await startRun({
      nodes: AGENT_NODE(""),
      files: {
        "subscribers/probe.ts": SUBSCRIBER_MODULE,
        "orchestrate.config.json": JSON.stringify(config),
      },
    });
    const [agent] = JSON.parse(step(["next"]).stdout).steps;

    const done = step([
      "done",
      agent.nodeRunId,
      "--summary",
      "Did the work.",
      "--output",
      '{"title":"tea"}',
    ]);

    expect([done.code, done.stderr]).toEqual([0, ""]);
    const subscriber = JSON.parse(readFileSync(join(repo, "subscriber.json"), "utf8"));
    expect(subscriber.parsed).toBe("x");
    expect(JSON.parse(subscriber.self)).toEqual([realpathSync(BIN)]);
    const notifierCall = async () =>
      (await savedEvents(home, "r-1")).find(
        (event) =>
          event.type === "subscriber.called" &&
          JSON.stringify(event.payload).includes('"subscriber":"notifier"'),
      );
    const deadline = Date.now() + 5000;
    let call = await notifierCall();
    while (call === undefined && Date.now() < deadline) {
      await Bun.sleep(100);
      call = await notifierCall();
    }
    expect(call?.payload).toMatchObject({
      subscriber: "notifier",
      status: "failed",
      error: { message: expect.stringContaining("SLACK_BOT_TOKEN") },
    });
    expect(JSON.stringify(call?.payload)).not.toContain("module not found");
  }, 60_000);

  test("SC93: refuses a module importing @yok/sdk/internal", async () => {
    const { step } = await registerRun({
      nodes: AGENT_NODE(""),
      outModule: `import { VERSION } from "@yok/sdk/internal";\nexport const schemas = { "alone.output.v1": VERSION };\n`,
    });

    const init = step(["init", "feat-x", "--run-id", "r-1"]);

    expect(init.code).toBe(1);
    expect(init.stderr).toContain("scripts/out.ts");
    expect(init.stderr).toContain("failed to load");
  }, 60_000);

  test("SC94: yok view serves the run page and its script", async () => {
    const { repo, env } = await startRun({ nodes: AGENT_NODE("") });
    try {
      const view = runBinary(["view", "feat-x", "--print"], { cwd: repo, env });
      expect([view.code, view.stderr]).toEqual([0, ""]);
      const url = view.stdout.trim();
      expect(url).toMatch(/^http:\/\/localhost:\d+\/runs\/r-1$/);

      const page = await fetch(url);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("<html");
      const script = await fetch(new URL("/assets/anchor.js", url));
      expect(script.status).toBe(200);
      expect(script.headers.get("content-type")).toContain("javascript");
    } finally {
      expect(runBinary(["server", "stop"], { cwd: repo, env }).code).toBe(0);
    }
  }, 60_000);

  test("SC9116: the binary's run page draws a pull request's diff from its own bundle, with no CDN request", async () => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
        cwd,
        encoding: "utf8",
      }).trim();
    const source = temp("yok-pr-source-");
    git(source, "init", "-q", "-b", "main");
    writeFiles(source, {
      "src/app.ts": "export const greeting = 'hi';\n",
      "lib/tool.rb": "puts 'hi'\n",
    });
    git(source, "add", ".");
    git(source, "commit", "-qm", "first");
    git(source, "checkout", "-q", "-b", "feat");
    writeFiles(source, {
      "src/app.ts": "export const greeting = 'hello';\n",
      "lib/tool.rb": "puts 'hello'\n",
    });
    git(source, "commit", "-qam", "feat");
    const head = git(source, "rev-parse", "HEAD");
    git(source, "checkout", "-q", "main");
    const bare = join(temp("yok-pr-origin-"), "app.git");
    execFileSync("git", ["clone", "-q", "--bare", source, bare]);
    const checkout = join(temp("yok-pr-"), "app");
    execFileSync("git", ["clone", "-q", bare, checkout]);

    const shim = temp("yok-gh-");
    const pr = {
      number: 7,
      url: "https://github.com/o/r/pull/7",
      state: "OPEN",
      title: "Say hello",
      body: "Greets better.",
      headRefName: "feat",
      baseRefName: "main",
      headRefOid: head,
      isDraft: false,
      isCrossRepository: false,
      author: { login: "ann" },
    };
    writeFileSync(join(shim, "gh"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(pr)}\nEOF\n`);
    chmodSync(join(shim, "gh"), 0o755);

    const { repo, env: runEnv, step } = await startRun({ nodes: AGENT_NODE(""), repo: checkout });
    const [write] = JSON.parse(step(["next"]).stdout).steps;
    const done = step([
      "done",
      write.nodeRunId,
      "--summary",
      "Opened the pull request.",
      "--output",
      '{"title":"tea"}',
      "--artifact",
      JSON.stringify({ type: "pull-request", name: "app", url: pr.url }),
    ]);
    expect([done.code, done.stderr]).toEqual([0, ""]);
    const env = { ...runEnv, PATH: `${shim}:${cleanPath()}` };
    const browser = await chromium.launch();
    try {
      const view = runBinary(["view", "feat-x", "--print"], { cwd: repo, env });
      expect([view.code, view.stderr]).toEqual([0, ""]);
      const url = view.stdout.trim();
      const bundle = await fetch(new URL("/assets/pr-page.js", url));
      expect(bundle.status).toBe(200);
      expect(bundle.headers.get("content-type")).toContain("javascript");

      const page = await browser.newPage();
      const leaving: string[] = [];
      page.on("request", (request) => {
        if (!request.url().startsWith(new URL(url).origin)) leaving.push(request.url());
      });
      await page.goto(url);
      await page.locator("#tabPr").click();
      const box = (path: string) =>
        page
          .locator(".diffbox")
          .filter({ has: page.locator(`[data-title] bdi:text-is("${path}")`) });
      const added = '[data-line][data-line-type="change-addition"]';
      const token = 'span[style*="--diffs-token"]';
      await box("src/app.ts").locator(added).first().waitFor();
      expect(await box("src/app.ts").locator(`${added} ${token}`).count()).toBeGreaterThan(0);
      await box("lib/tool.rb").locator(added).first().waitFor();
      expect(await box("lib/tool.rb").locator(`[data-line] ${token}`).count()).toBe(0);
      // the run page's own web fonts come from Google; nothing else leaves the binary's origin
      expect(
        leaving.filter((at) => !/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(at)),
      ).toEqual([]);
    } finally {
      await browser.close();
      expect(runBinary(["server", "stop"], { cwd: repo, env }).code).toBe(0);
    }
  }, 120_000);

  test("SC95: yok orchestrate script runs a file outside any project", () => {
    const dir = temp("yok-script-");
    writeFileSync(
      join(dir, "x.ts"),
      `import { NonEmptyStringSchema } from "@yok/sdk";
import { z } from "zod";
export const main = (argv) => {
  console.log(z.string().parse(NonEmptyStringSchema.parse(argv[0])));
};
`,
    );
    expect(existsSync(join(dir, "node_modules"))).toBe(false);

    expect(
      runBinary(["orchestrate", "script", join(dir, "x.ts"), "hi"], { cwd: dir }),
    ).toMatchObject({
      code: 0,
      stdout: "hi\n",
    });
  }, 60_000);

  test("SC145: yok run stops before launching when Claude has yok 0.0.0-other turned on", () => {
    const bin = temp("yok-fake-claude-");
    const log = join(bin, "calls.log");
    const claude = join(bin, "claude");
    writeFileSync(
      claude,
      `#!/bin/sh
case "$1" in
  plugin) echo '[{"id":"yok@yok","version":"0.0.0-other","scope":"user","enabled":true}]' ;;
  --version) echo "2.1.288 (Claude Code)" ;;
  *) echo "$*" >> "${log}" ;;
esac
`,
    );
    chmodSync(claude, 0o755);
    const cwd = tempRepo({
      "orchestrate.config.json": '{ "version": 2 }\n',
      "ok.yaml":
        'name: ok\ninputs:\n  prompt: { type: string }\nnodes:\n  - id: a\n    type: exec\n    runtime: sh\n    script: "true"\n    input: null\n',
    });

    // yok run starts the server before it is blocked, so the same home is used to stop it
    const home = temp("yok-home-");
    migrateHome(home);
    const env = { YOK_CLAUDE_BIN: claude, YOK_HOME: home };
    try {
      const run = runBinary(["run", "ok.yaml", "--prompt", "hi", "--no-open"], { cwd, env });

      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain("BLOCKED");
      expect(run.stderr).toContain("claude-plugin: claude has yok 0.0.0-other");
      expect(run.stderr).toContain("yok plugin install --agent claude");
      expect(existsSync(log)).toBe(false);
    } finally {
      expect(runBinary(["server", "stop"], { cwd, env }).code).toBe(0);
    }
  }, 60_000);

  describe("SC22: yok update", () => {
    const servers: { stop: (force?: boolean) => void }[] = [];
    afterAll(() => {
      for (const server of servers.splice(0)) server.stop(true);
    });

    // A release list naming this version as the newest, counting the requests it gets.
    const serveNewest = () => {
      const asset = `yok-${process.platform}-${process.arch}`;
      const requests: string[] = [];
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          const { origin, pathname } = new URL(request.url);
          requests.push(pathname);
          const assets = [asset, "checksums.txt"].map((name) => ({
            name,
            url: `${origin}/assets/${name}`,
          }));
          return Response.json([
            { tag_name: `v${VERSION}`, draft: false, prerelease: false, assets },
          ]);
        },
      });
      servers.push(server);
      return { url: `${server.url}releases`, requests };
    };

    // A claude that already has this version's plugin.
    const fakeClaude = (): string => {
      const claude = join(temp("yok-fake-claude-"), "claude");
      const listed = JSON.stringify([
        { id: "yok@yok", version: VERSION, scope: "user", enabled: true },
      ]);
      writeFileSync(claude, `#!/bin/sh\necho '${listed}'\n`);
      chmodSync(claude, 0o755);
      return claude;
    };

    const updateEnv = (home: string, releasesUrl: string): Record<string, string> => ({
      YOK_HOME: home,
      YOK_RELEASES_URL: releasesUrl,
      GH_TOKEN: "t0k",
      YOK_CLAUDE_BIN: fakeClaude(),
      CLAUDE_CONFIG_DIR: temp("yok-claude-"),
    });

    test("(a) refuses while the home's server runs, and lists no release", async () => {
      const home = temp("yok-home-");
      migrateHome(home);
      const health = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => Response.json({ pid: process.pid, version: VERSION, startedAt: 1 }),
      });
      servers.push(health);
      writeFileSync(join(home, "server.pid"), String(process.pid));
      writeFileSync(join(home, "server.port"), String(health.port));
      const releases = serveNewest();

      const result = await runBinaryAsync(["update", "--agent", "claude"], {
        cwd: home,
        env: updateEnv(home, releases.url),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `the yok server is running (pid ${process.pid}); stop it first (yok server stop), then run yok update again`,
      );
      expect(releases.requests).toEqual([]);
    }, 60_000);

    test("(b) on the newest release with no server, exits 0 and ends with the start line", async () => {
      const home = temp("yok-home-");
      migrateHome(home);
      const releases = serveNewest();

      const result = await runBinaryAsync(["update", "--agent", "claude"], {
        cwd: home,
        env: updateEnv(home, releases.url),
      });

      expect([result.code, result.stderr]).toEqual([0, ""]);
      expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("Start the server: yok server start");
    }, 60_000);

    test("(c) from source, --migrate-only refuses, names bun run db:migrate, and leaves yok.db unchanged", () => {
      const home = temp("yok-home-");
      migrateDatabase(join(home, "yok.db"), MIGRATIONS.slice(0, -1)).close();
      const before = readFileSync(join(home, "yok.db"));

      const result = spawnSync("bun", ["--no-env-file", ENTRY, "update", "--migrate-only"], {
        encoding: "utf8",
        env: { ...baseEnv(), YOK_HOME: home },
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain("from source, migrate with: bun run db:migrate");
      expect(readFileSync(join(home, "yok.db"))).toEqual(before);
      expect(schemaOf(join(home, "yok.db"))).toBe(MIGRATIONS.length - 1);
    }, 60_000);
  });

  test("uninstall deletes ~/.yok and leaves a YOK_HOME pointing elsewhere alone", () => {
    const user = temp("yok-user-");
    const installed = join(user, ".yok", "bin", "yok");
    mkdirSync(dirname(installed), { recursive: true });
    copyFileSync(BIN, installed);
    const precious = join(user, "precious");
    writeFiles(precious, { "keep.txt": "mine" });

    const result = spawnSync(installed, ["uninstall", "--no-plugin"], {
      cwd: user,
      encoding: "utf8",
      env: { ...baseEnv(), PATH: cleanPath(), HOME: user, YOK_HOME: precious },
    });

    expect(result.status).toBe(0);
    expect(existsSync(join(user, ".yok"))).toBe(false);
    expect(readFileSync(join(precious, "keep.txt"), "utf8")).toBe("mine");
  }, 60_000);
});
