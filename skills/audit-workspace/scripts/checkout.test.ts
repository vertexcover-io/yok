import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AuditWorkspaceOutputSchema, checkOutRepos, removeCheckouts } from "./checkout.ts";

const SCRIPT = join(import.meta.dir, "checkout.ts");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => {
  const ran = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
};

const CONFIG = `version: 2
workspace:
  layout: mono
  path: .worktrees/{{ branch }}
  baseBranch: main
  setup: touch setup-marker
packages:
  app:
    path: .
    runner: bun
`;

// A bare origin with main, a clone, and branch feat two commits past main in its own worktree.
const setUp = () => {
  const root = mkdtempSync(join(tmpdir(), "yok-audit-ws-"));
  dirs.push(root);
  const origin = join(root, "origin.git");
  const clone = join(root, "clone");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, clone);
  git(clone, "checkout", "-b", "main");
  writeFileSync(join(clone, "orchestrate.config.yaml"), CONFIG);
  git(clone, "add", ".");
  git(clone, "commit", "-m", "main");
  git(clone, "push", "origin", "main");
  git(clone, "remote", "set-head", "origin", "main");
  const mainCommit = git(clone, "rev-parse", "HEAD");
  const worktree = join(root, "feat-tree");
  git(clone, "worktree", "add", "-b", "feat", worktree);
  for (const name of ["one", "two"]) {
    writeFileSync(join(worktree, name), name);
    git(worktree, "add", ".");
    git(worktree, "commit", "-m", name);
  }
  return { root, origin, clone, worktree, mainCommit, head: git(worktree, "rev-parse", "HEAD") };
};

test("SC16, SC9712: run from the project root, the branch is checked out detached at its head with main's commit as base, nothing pushed, and a second run reuses it", () => {
  const { root, origin, clone, worktree, mainCommit, head } = setUp();
  const dir = join(root, "checkout");
  const run = () => {
    const ran = spawnSync(
      "bun",
      [SCRIPT, `--dir=${dir}`, "--branch=feat", `--repo=app=${worktree}`],
      { cwd: clone, encoding: "utf8" },
    );
    expect(ran.stderr).toBe("");
    return AuditWorkspaceOutputSchema.parse(JSON.parse(ran.stdout));
  };

  const result = run();

  expect(result.repos).toEqual([{ name: "app", path: join(dir, "app"), base: mainCommit, head }]);
  expect(git(join(dir, "app"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  expect(existsSync(join(dir, "app", "setup-marker"))).toBe(true);
  expect(git(origin, "branch", "--list")).not.toContain("feat");
  expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
  expect(git(worktree, "rev-parse", "HEAD")).toBe(head);

  expect(run()).toEqual(result);
});

test.each<[string, (clone: string) => void]>([
  ["its branch kept", () => {}],
  [
    "its branch gone here but on origin",
    (clone) => {
      git(clone, "push", "origin", "feat");
      git(clone, "branch", "-D", "feat");
    },
  ],
])(
  "a run whose worktree folder was removed, %s, is checked out from the project checkout",
  async (_label, removeBranch) => {
    const { root, clone, worktree, mainCommit, head } = setUp();
    git(clone, "worktree", "remove", "--force", worktree);
    removeBranch(clone);
    const dir = join(root, "checkout");

    const result = await checkOutRepos(
      { dir, branch: "feat", repos: [{ name: "app", worktreeDir: worktree }] },
      { cwd: clone },
    );

    expect(result.repos).toEqual([{ name: "app", path: join(dir, "app"), base: mainCommit, head }]);
  },
);

// The project's config of a multi-repo project: api and web, web with its own setup.
const META_CONFIG = `version: 2
workspace:
  layout: multi
  path: .worktrees/{{ branch }}
  setup: touch set-up
packages:
  api:
    path: api
  web:
    path: web
    commands:
      workspaceSetup: touch set-up-web
`;

// A meta repo holding the config, with repos api and web inside it, each on main from its own
// bare origin and with branch feat one commit past main. api's run worktree is kept; web's is gone.
const setUpMeta = () => {
  const root = mkdtempSync(join(tmpdir(), "yok-audit-meta-"));
  dirs.push(root);
  const meta = join(root, "meta");
  mkdirSync(meta);
  git(meta, "init", "-q", "-b", "main");
  writeFileSync(join(meta, "orchestrate.config.yaml"), META_CONFIG);
  writeFileSync(join(meta, ".gitignore"), "api/\nweb/\n");
  git(meta, "add", ".");
  git(meta, "commit", "-m", "meta");
  const repos = Object.fromEntries(
    ["api", "web"].map((name) => {
      const origin = join(root, `${name}.git`);
      const repo = join(meta, name);
      git(root, "init", "--bare", "-b", "main", origin);
      git(root, "clone", origin, repo);
      git(repo, "checkout", "-b", "main");
      writeFileSync(join(repo, "README"), name);
      git(repo, "add", ".");
      git(repo, "commit", "-m", "main");
      git(repo, "push", "origin", "main");
      git(repo, "remote", "set-head", "origin", "main");
      const worktree = join(root, `${name}-feat`);
      git(repo, "worktree", "add", "-b", "feat", worktree);
      writeFileSync(join(worktree, "feature"), name);
      git(worktree, "add", ".");
      git(worktree, "commit", "-m", "feat");
      return [name, { repo, worktree, head: git(worktree, "rev-parse", "HEAD") }];
    }),
  );
  return { root, meta, repos };
};

// The repo a checkout was made from: the folder holding its common git dir.
const sourceOf = (checkout: string): string =>
  resolve(checkout, git(checkout, "rev-parse", "--git-common-dir"), "..");

test("SC9710: a multi-repo checkout takes each package's setup from the meta config, and a gone worktree is checked out from its repo inside the project", async () => {
  const { root, meta, repos } = setUpMeta();
  const web = repos.web;
  const api = repos.api;
  if (web === undefined || api === undefined) throw new Error("setup made no repos");
  git(web.repo, "worktree", "remove", "--force", web.worktree);
  const dir = join(root, "checkout");

  const result = await checkOutRepos(
    {
      dir,
      branch: "feat",
      repos: [
        { name: "api", worktreeDir: api.worktree },
        { name: "web", worktreeDir: web.worktree },
      ],
    },
    { cwd: meta },
  );

  expect(result.repos.map(({ name, head }) => ({ name, head }))).toEqual([
    { name: "api", head: api.head },
    { name: "web", head: web.head },
  ]);
  for (const name of ["api", "web"]) {
    expect(git(join(dir, name), "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  }
  expect(sourceOf(join(dir, "web"))).toBe(realpathSync(web.repo));
  expect(existsSync(join(dir, "web", "set-up-web"))).toBe(true);
  expect(existsSync(join(dir, "web", "set-up"))).toBe(false);
  expect(existsSync(join(dir, "api", "set-up"))).toBe(true);
});

test("SC9710: a cwd outside any project fails naming it and checks nothing out", async () => {
  const { root, worktree } = setUp();
  const outside = mkdtempSync(join(tmpdir(), "yok-no-project-"));
  dirs.push(outside);
  const dir = join(root, "checkout");

  const checking = checkOutRepos(
    { dir, branch: "feat", repos: [{ name: "app", worktreeDir: worktree }] },
    { cwd: outside },
  );

  await expect(checking).rejects.toThrow(`no project config at ${outside}`);
  expect(existsSync(dir)).toBe(false);
});

test("SC9711: removeCheckouts removes every checkout and its entry in the repo it came from", async () => {
  const { root, meta, repos } = setUpMeta();
  const dir = join(root, "checkout");
  await checkOutRepos(
    {
      dir,
      branch: "feat",
      repos: Object.entries(repos).map(([name, each]) => ({ name, worktreeDir: each.worktree })),
    },
    { cwd: meta },
  );

  expect(removeCheckouts({ dir }).removed.toSorted()).toEqual(["api", "web"]);

  expect(readdirSync(dir)).toEqual([]);
  for (const each of Object.values(repos)) {
    expect(git(each.repo, "worktree", "list")).not.toContain(dir);
  }
  expect(removeCheckouts({ dir: join(root, "never-made") })).toEqual({ removed: [] });
});
