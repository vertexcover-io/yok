import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOut } from "./checkout.ts";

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

test("SC16: the run's branch is checked out detached at its head with main's commit as base, nothing pushed, and a second call reuses it", async () => {
  const { root, origin, worktree, mainCommit, head } = setUp();
  const dir = join(root, "checkout");
  mkdirSync(dir);

  const repo = { name: "app", worktreeDir: worktree };
  const result = await checkOut({ dir, branch: "feat", repo, projectDir: root });

  expect(result).toEqual({ name: "app", path: join(dir, "app"), base: mainCommit, head });
  expect(git(join(dir, "app"), "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
  expect(existsSync(join(dir, "app", "setup-marker"))).toBe(true);
  expect(git(origin, "branch", "--list")).not.toContain("feat");
  expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat");
  expect(git(worktree, "rev-parse", "HEAD")).toBe(head);

  expect(await checkOut({ dir, branch: "feat", repo, projectDir: root })).toEqual(result);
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
    mkdirSync(dir);

    const result = await checkOut({
      dir,
      branch: "feat",
      repo: { name: "app", worktreeDir: worktree },
      projectDir: clone,
    });

    expect(result).toEqual({ name: "app", path: join(dir, "app"), base: mainCommit, head });
  },
);

test("a repo whose worktree and project folders are both missing fails naming the folder and the branch", async () => {
  const { root, worktree } = setUp();
  const missing = join(root, "no-project");

  const checking = checkOut({
    dir: join(root, "checkout"),
    branch: "feat",
    repo: { name: "app", worktreeDir: join(worktree, "gone") },
    projectDir: missing,
  });

  await expect(checking).rejects.toThrow(`could not run in ${missing}`);
  await expect(checking).rejects.toThrow("feat");
});
