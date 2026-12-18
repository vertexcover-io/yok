import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDirOf, type State } from "@yok/sdk";
import { createState, migrateHome, type RunDraft, withStorage } from "@yok/sdk/internal";

const CLI = join(import.meta.dir, "../../../packages/cli/src/index.ts");
const WORKSPACE = [
  "--no-env-file",
  CLI,
  "orchestrate",
  "skill",
  "run",
  "create-workspace.workspace",
];

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "workspace-")));
const migratedHome = (): string => {
  const home = tempDir();
  migrateHome(home);
  return home;
};

const makeRepo = (dir: string, ignored: string): string => {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ignored);
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
};

const tempRepo = (): string => makeRepo(tempDir(), ".worktrees/\n.yok/\n");

const makeMulti = (): string => {
  const root = makeRepo(tempDir(), ".workspaces/\n.yok/\napi/\nweb/\n");
  makeRepo(join(root, "api"), "");
  makeRepo(join(root, "web"), "");
  writeFileSync(
    join(root, "orchestrate.config.json"),
    JSON.stringify({
      version: 2,
      workspace: { layout: "multi" },
      packages: { api: { path: "api", description: "HTTP API" }, web: { path: "web" } },
    }),
  );
  return root;
};

const WORKFLOW =
  'name: ok\nnodes:\n  - { id: a, type: exec, input: null, runtime: sh, script: "true" }\n';

// A run named feat-x in cwd, before init's first event: no state, unless config is given, when
// init stored a state recording that config file.
const initializedRun = async (
  home: string,
  cwd: string,
  config?: State["config"],
): Promise<void> => {
  const workflowPath = join(cwd, "ok.yaml");
  writeFileSync(workflowPath, "name: ok\nnodes: []\n");
  const runDir = runDirOf(cwd, "feat-x");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "workflow.yaml"), WORKFLOW);
  const run: RunDraft = {
    id: "r-1",
    project: "repo",
    workflow: "ok",
    workflowPath,
    inputs: { prompt: "hi" },
    sessions: [],
    name: config === undefined ? "feat-x" : null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: new Date().toISOString(),
  };
  const state =
    config === undefined
      ? undefined
      : await createState({ runId: "r-1", runDir, version: "1.0.0", eventHandlers: {}, config });
  await withStorage(home, async (storage) => {
    const project = { path: cwd, addedBy: { channel: "cli" }, addedAt: run.createdAt };
    const added = await storage.projects.add("repo", project);
    if (!added.ok) throw new Error(added.error);
    await storage.runs.addRun(run);
    if (state === undefined) return;
    const named = await storage.runs.initRun("r-1", "feat-x", state);
    if (!named.ok) throw new Error(named.error);
  });
};

const eventsOf = (home: string) => withStorage(home, (storage) => storage.runs.readEvents("r-1"));

// A run id or yok home from the shell running the tests must never reach a real registry.
const workspace = (
  cwd: string,
  home: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
) => {
  const run = spawnSync("bun", [...WORKSPACE, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, YOK_RUN_ID: undefined, YOK_HOME: home, ...env },
  });
  return { code: run.status, stdout: run.stdout, stderr: run.stderr };
};

describe("SC49: yok orchestrate skill run create-workspace.workspace, as workspace.ts did", () => {
  test("WS1 — create then remove in a mono repo both exit 0, the worktree comes and goes, and the run records both", async () => {
    const root = tempRepo();
    const home = migratedHome();
    await initializedRun(home, root);

    const created = workspace(root, home, ["create", "feat-x", "--run", "feat-x"]);
    expect(created.code).toBe(0);
    expect(existsSync(join(root, ".worktrees/feat-x"))).toBe(true);
    const removed = workspace(root, home, ["remove", "feat-x", "--run", "feat-x"]);
    expect(removed.code).toBe(0);
    expect(existsSync(join(root, ".worktrees/feat-x"))).toBe(false);

    const events = await eventsOf(home);
    expect(events.map((event) => [event.type, event.runId, event.source])).toEqual([
      ["workspace.created", "r-1", "orchestrate"],
      ["workspace.removed", "r-1", "orchestrate"],
    ]);
  });

  test("WS15 — info prints the layout and packages, and a repo with no config counts as mono", () => {
    const multi = workspace(makeMulti(), tempDir(), ["info"]);
    expect(multi.code).toBe(0);
    expect(JSON.parse(multi.stdout)).toEqual({
      layout: "multi",
      packages: [
        { name: "api", path: "api", description: "HTTP API" },
        { name: "web", path: "web" },
      ],
    });
    const mono = workspace(tempRepo(), tempDir(), ["info"]);
    expect(mono.code).toBe(0);
    expect(JSON.parse(mono.stdout)).toEqual({ layout: "mono", packages: [] });
  });

  test("info with no run reads the config of the linked worktree it runs in, not main's", () => {
    const root = tempRepo();
    const worktree = join(root, ".worktrees/dev");
    execFileSync("git", ["worktree", "add", "-q", "-b", "dev", worktree], { cwd: root });
    writeFileSync(
      join(worktree, "orchestrate.config.json"),
      JSON.stringify({ version: 2, packages: { app: { path: ".", description: "the app" } } }),
    );

    const fromWorktree = workspace(worktree, tempDir(), ["info"]);
    const fromMain = workspace(root, tempDir(), ["info"]);

    expect(JSON.parse(fromWorktree.stdout).packages).toEqual([
      { name: "app", path: ".", description: "the app" },
    ]);
    expect(JSON.parse(fromMain.stdout).packages).toEqual([]);
  });

  test("--run-id picks the run from outside the repo, and worktrees still go under its main checkout", async () => {
    const root = tempRepo();
    const home = migratedHome();
    await initializedRun(home, root);

    const created = workspace(tempDir(), home, ["create", "b", "--run-id", "r-1"]);

    expect(created.code).toBe(0);
    expect(existsSync(join(root, ".worktrees/b"))).toBe(true);
    expect((await eventsOf(home)).map((event) => event.type)).toEqual(["workspace.created"]);
  });

  test("a run whose state records a config file runs that file's setup, not the repo's", async () => {
    const root = tempRepo();
    const home = migratedHome();
    writeFileSync(
      join(root, "orchestrate.config.json"),
      JSON.stringify({ version: 2, workspace: { setup: "echo from-repo-config" } }),
    );
    const elsewhere = tempDir();
    const file = join(elsewhere, "custom.json");
    writeFileSync(
      file,
      JSON.stringify({ version: 2, workspace: { setup: "echo from-run-config" } }),
    );
    await initializedRun(home, root, { path: file, root: elsewhere });

    const created = workspace(root, home, ["create", "b", "--run", "feat-x"]);

    expect(created.code).toBe(0);
    expect(created.stderr).toContain("from-run-config");
    expect(created.stderr).not.toContain("from-repo-config");
  });

  test("create prints the report as JSON and sends setup output to stderr", async () => {
    const root = tempRepo();
    const home = migratedHome();
    await initializedRun(home, root);
    writeFileSync(
      join(root, "orchestrate.config.json"),
      JSON.stringify({ version: 2, workspace: { setup: "echo installing" } }),
    );

    const run = workspace(root, home, ["create", "feat/a", "--run", "feat-x"]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      layout: "mono",
      branch: "feat/a",
      repos: [{ worktreeDir: join(root, ".worktrees/feat-a"), status: "ready" }],
    });
    expect(run.stderr).toContain("installing");
  });

  test("SC22 — create takes --upstream, add refuses it, and a bad name is refused", () => {
    const root = tempRepo();
    const origin = join(tempDir(), "origin.git");
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd });
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "remote", "add", "origin", origin);
    git(root, "push", "-q", "origin", "main");
    git(root, "checkout", "-q", "-b", "feat-sync");
    git(root, "commit", "-q", "--allow-empty", "-m", "pr work");
    git(root, "push", "-q", "origin", "feat-sync");
    git(root, "checkout", "-q", "main");
    git(root, "branch", "-q", "-D", "feat-sync");

    const created = workspace(root, tempDir(), ["create", "run-a", "--upstream", "feat-sync"]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout).repos[0].status).toBe("ready");
    const tracked = execFileSync("git", ["rev-parse", "--abbrev-ref", "run-a@{upstream}"], {
      cwd: root,
      encoding: "utf8",
    });
    expect(tracked.trim()).toBe("origin/feat-sync");

    const added = workspace(root, tempDir(), ["add", "run-a", "--repos", "x", "--upstream", "y"]);
    expect(added.code).toBe(1);
    expect(added.stderr).toContain("add does not take --upstream");

    const bad = workspace(root, tempDir(), ["create", "run-b", "--upstream", "bad..name"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('invalid upstream "bad..name"');
  });

  test("a failed setup exits 1 and still prints the report", async () => {
    const root = tempRepo();
    const home = migratedHome();
    await initializedRun(home, root);
    writeFileSync(
      join(root, "orchestrate.config.json"),
      JSON.stringify({ version: 2, workspace: { setup: "exit 2" } }),
    );

    const run = workspace(root, home, ["create", "b", "--run", "feat-x"]);

    expect(run.code).toBe(1);
    expect(JSON.parse(run.stdout).repos[0].status).toBe("failed");
  });

  test("a config error exits 1 with the reason and no report", async () => {
    const root = tempRepo();
    const home = migratedHome();
    await initializedRun(home, root);

    const run = workspace(root, home, ["create", "b", "--repos", "api", "--run", "feat-x"]);

    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("mono");
  });

  test("create with no --run makes the worktree and records no event", () => {
    const root = tempRepo();

    const run = workspace(root, tempDir(), ["create", "b"]);

    expect(run.code).toBe(0);
    expect(existsSync(join(root, ".worktrees/b"))).toBe(true);
    expect(existsSync(join(root, ".yok"))).toBe(false);
  });

  test("run from inside a multi workspace repo, remove finds the meta repo and its run", async () => {
    const root = makeMulti();
    const home = migratedHome();
    await initializedRun(home, root);
    workspace(root, home, ["create", "b", "--repos", "api,web", "--run", "feat-x"]);
    expect(existsSync(join(root, ".workspaces/b/web"))).toBe(true);

    const run = workspace(join(root, ".workspaces/b/api"), home, [
      "remove",
      "b",
      "--run",
      "feat-x",
    ]);

    expect(run.code).toBe(0);
    expect(existsSync(join(root, ".workspaces/b"))).toBe(false);
    expect((await eventsOf(home)).map((event) => event.type)).toEqual([
      "workspace.created",
      "workspace.removed",
    ]);
  });

  test("add puts a repo into an existing multi workspace and records it", async () => {
    const root = makeMulti();
    const home = migratedHome();
    await initializedRun(home, root);
    workspace(root, home, ["create", "b", "--repos", "api", "--run", "feat-x"]);

    const run = workspace(root, home, ["add", "b", "--repos", "web", "--run", "feat-x"]);

    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).repos).toMatchObject([{ name: "web", status: "ready" }]);
    expect(existsSync(join(root, ".workspaces/b/web"))).toBe(true);
    expect((await eventsOf(home)).at(-1)?.type).toBe("workspace.repository.added");
  });

  test.each([
    ["add with no --repos", ["add", "b"], "--repos"],
    ["a flag no subcommand takes", ["info", "--nope"], "--nope"],
    ["a flag the subcommand does not take", ["create", "b", "--force"], "--force"],
    ["an unknown subcommand", ["make", "b"], "make"],
    ["a missing branch", ["create"], "branch"],
  ])("%s exits 1 naming it and changes nothing", (_label, args, named) => {
    const root = makeMulti();

    const run = workspace(root, tempDir(), args);

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(named);
    expect(existsSync(join(root, ".workspaces"))).toBe(false);
  });
});
