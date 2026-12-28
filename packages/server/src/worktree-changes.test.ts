import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IStorage, WorkflowRun } from "@yok/sdk";
import { noopLogger } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import { git, gitOrigin, seedPullRequestRun, writeTree } from "./fake-host.ts";
import { changesRoutes, type RepoChanges } from "./worktree-changes.ts";

const tempDir = (prefix: string): string =>
  realpathSync(mkdtempSync(join(tmpdir(), `yok-${prefix}-`)));

const TEN_LINES = Array.from({ length: 10 }, (_, i) => `const n${i} = ${i};`).join("\n");
const FILES = {
  "src/committed.ts": "export const a = 1;\n",
  "src/edited.ts": "export const b = 1;\n",
  "src/staged.ts": "export const c = 1;\n",
  "src/old-name.ts": `${TEN_LINES}\n`,
  "gone.md": "# Gone\n",
  ".gitignore": "*.log\n",
};

// NAME's checkout, cloned from its own origin, with a linked worktree on branch feat inside it, as
// create-workspace leaves one.
const checkoutWithWorktree = (name: string) => {
  const { clone } = gitOrigin(name, FILES, { "unrelated.md": "on another branch\n" });
  const worktree = join(clone, ".worktrees", "r-1");
  git(clone, "worktree", "add", "-q", "-b", "work", worktree, "origin/main");
  return { clone, worktree };
};

const runRecord = (id: string, cwd: string): WorkflowRun => ({
  id,
  cwd,
  project: "demo",
  workflow: "w",
  workflowPath: "/w.yaml",
  inputs: {},
  sessions: [],
  name: id,
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});

type RunOptions = Readonly<{ repos?: Record<string, string>; cwd?: string; startSha?: string }>;

const appOver = async (
  repositories: Readonly<Record<string, string>>,
  { cwd = tempDir("run"), ...stored }: RunOptions = {},
) => {
  const storage: IStorage = memoryStorage();
  await seedPullRequestRun(storage, runRecord("r-1", cwd), repositories, [], stored);
  return changesRoutes({ storage, log: noopLogger });
};

const readRepos = async (res: Response): Promise<readonly RepoChanges[]> => {
  if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
  const { repos }: { repos: readonly RepoChanges[] } = await res.json();
  return repos;
};

const changesIn = async (path: string, options?: RunOptions): Promise<readonly RepoChanges[]> =>
  readRepos(await (await appOver({ alpha: path }, options)).request("/runs/r-1/changes"));

describe("GET /runs/:id/changes", () => {
  test("SC14: committed, uncommitted, new, deleted, renamed and staged changes are each listed once with their lines, per repo, and the index and git status stay as they were", async () => {
    const alpha = checkoutWithWorktree("alpha");
    const beta = checkoutWithWorktree("beta");
    const { worktree } = alpha;
    writeTree(worktree, { "src/committed.ts": "export const a = 2;\n" });
    git(worktree, "commit", "-qam", "work");
    git(worktree, "mv", "src/old-name.ts", "src/new-name.ts");
    writeTree(worktree, { "src/staged.ts": "export const c = 1;\nexport const d = 1;\n" });
    git(worktree, "add", "src/staged.ts");
    writeTree(worktree, {
      "src/edited.ts": "export const b = 9;\n",
      "docs/a note.md": "one\ntwo\n",
      "gone.md": null,
    });
    writeTree(beta.worktree, { "page.css": "body {}\n" });
    // main moves on while the run works; the branch still differs from where it left main
    writeTree(alpha.clone, { "on-main.md": "merged meanwhile\n", "src/edited.ts": "main's\n" });
    git(alpha.clone, "add", "on-main.md", "src/edited.ts");
    git(alpha.clone, "commit", "-qm", "on main");
    git(alpha.clone, "push", "-q", "origin", "main");
    const indexPath = git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const look = () => ({
      bytes: Bun.hash(readFileSync(indexPath)),
      mtimeMs: statSync(indexPath).mtimeMs,
      status: git(worktree, "--no-optional-locks", "status", "--porcelain"),
    });
    const before = look();

    const app = await appOver(
      { alpha: worktree, beta: beta.worktree },
      { repos: { alpha: "acme/al_pha" } },
    );
    const repos = await readRepos(await app.request("/runs/r-1/changes"));

    // O33
    expect(look()).toEqual(before);
    // O32
    const [first, second] = repos;
    expect(
      repos.map(({ repo, remote, branch, base, gone }) => [repo, remote, branch, base, gone]),
    ).toEqual([
      ["alpha", "acme/al_pha", "feat", "main", false],
      ["beta", null, "feat", "main", false],
    ]);
    expect(first?.files.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "docs/a note.md", oldPath: null, additions: 2, deletions: 0 },
      { path: "gone.md", oldPath: null, additions: 0, deletions: 1 },
      { path: "src/committed.ts", oldPath: null, additions: 1, deletions: 1 },
      { path: "src/edited.ts", oldPath: null, additions: 1, deletions: 1 },
      { path: "src/new-name.ts", oldPath: "src/old-name.ts", additions: 0, deletions: 0 },
      { path: "src/staged.ts", oldPath: null, additions: 1, deletions: 0 },
    ]);
    for (const line of ["+export const a = 2;", "+export const b = 9;", "+two", "-# Gone"]) {
      expect(first?.patch).toContain(line);
    }
    expect(second?.files.map((file) => file.path)).toEqual(["page.css"]);
  });

  test("SC15: a clean worktree has no files, and one that was deleted, or removed with a folder left behind in the checkout, is gone with none of the checkout's own edits", async () => {
    const clean = checkoutWithWorktree("clean");
    const none = {
      repo: "alpha",
      remote: null,
      branch: "feat",
      base: "main",
      error: null,
      files: [],
      patch: "",
    };
    expect(await changesIn(clean.worktree)).toEqual([{ ...none, gone: false }]);

    const gone = { ...none, gone: true };
    const { clone, worktree } = checkoutWithWorktree("removed");
    writeTree(clone, { "src/edited.ts": "a person's private work\n" });
    git(clone, "worktree", "remove", worktree);
    expect(await changesIn(worktree)).toEqual([gone]);

    mkdirSync(join(worktree, "dist"), { recursive: true });
    expect(await changesIn(worktree)).toEqual([gone]);
  });

  test("SC14: with no origin/main, the changes are those since the commit the run started from", async () => {
    const { clone, worktree } = checkoutWithWorktree("unfetched");
    const startSha = git(worktree, "rev-parse", "HEAD");
    writeTree(worktree, { "src/committed.ts": "export const a = 2;\n" });
    git(worktree, "commit", "-qam", "work");
    git(clone, "update-ref", "-d", "refs/remotes/origin/main");
    const [shown] = await changesIn(worktree, { startSha });
    expect(shown?.files.map((file) => file.path)).toEqual(["src/committed.ts"]);
  });

  test("a repo git cannot read says why and is not called gone, and the other repo still shows its changes", async () => {
    const [broken, fine] = [checkoutWithWorktree("broken"), checkoutWithWorktree("fine")];
    const index = git(
      broken.worktree,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
    );
    writeFileSync(index, "not an index");
    writeTree(fine.worktree, { "src/edited.ts": "export const b = 9;\n" });

    const app = await appOver({ alpha: broken.worktree, beta: fine.worktree });
    const [alpha, beta] = await readRepos(await app.request("/runs/r-1/changes"));

    expect(alpha).toMatchObject({ repo: "alpha", gone: false, files: [], patch: "" });
    expect(alpha?.error).toEndWith("failed: fatal: index: index file smaller than expected");
    expect(beta).toMatchObject({ repo: "beta", error: null, files: [{ path: "src/edited.ts" }] });
  });

  test("a new git repository with no commits inside the worktree does not hide the other changes", async () => {
    const { worktree } = checkoutWithWorktree("nested");
    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n", "vendor/new/a.ts": "x\n" });
    git(join(worktree, "vendor", "new"), "init", "-q");
    const [shown] = await changesIn(worktree);
    expect(shown?.error).toBeNull();
    expect(shown?.files.map((file) => file.path)).toContain("src/edited.ts");
  });

  test("a hook or a file monitor named in the worktree's git config, or in a new repository inside it, does not run, and a clean filter still does", async () => {
    const { clone, worktree } = checkoutWithWorktree("hostile");
    const marker = join(tempDir("marker"), "ran");
    const hooks = tempDir("hooks");
    const touch = `#!/bin/sh\necho "$0" >> ${marker}\n`;
    for (const name of ["post-index-change", "monitor"]) {
      writeFileSync(join(hooks, name), touch, { mode: 0o755 });
    }
    const nested = join(worktree, "vendor", "lib");
    writeTree(nested, { "a.ts": "x\n" });
    git(nested, "init", "-q");
    git(nested, "add", ".");
    git(nested, "commit", "-qm", "lib");
    writeTree(nested, { "a.ts": "y\n" });
    writeTree(worktree, {
      ".gitattributes": "*.big filter=short\n",
      "movie.big": "a very long movie\n",
    });
    git(clone, "config", "filter.short.clean", "echo pointer; cat >/dev/null");
    for (const repo of [clone, nested]) {
      git(repo, "config", "core.hooksPath", hooks);
      git(repo, "config", "core.fsmonitor", join(hooks, "monitor"));
    }

    const [shown] = await changesIn(worktree);

    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
    expect(shown?.error).toBeNull();
    expect(shown?.patch).toContain("+Subproject commit");
    expect(shown?.patch).toContain("+pointer");
    expect(shown?.patch).not.toContain("a very long movie");
  });

  test("SC15: a run working in the checkout itself has no worktree to show", async () => {
    const { clone } = checkoutWithWorktree("checkout");
    writeTree(clone, { "src/edited.ts": "a person's private work\n" });
    expect(await changesIn(clone)).toEqual([]);
  });

  test("a run whose project folder is itself a linked worktree shows none of the person's edits there, and shows its own worktree once it has one", async () => {
    const { clone, worktree: project } = checkoutWithWorktree("linked");
    writeTree(project, { "src/edited.ts": "a person's private work\n" });
    expect(await changesIn(project, { cwd: project })).toEqual([]);

    const own = join(project, ".worktrees", "r-1");
    git(clone, "worktree", "add", "-q", "-b", "own", own, "origin/main");
    expect(await changesIn(own, { cwd: project })).toMatchObject([
      { repo: "alpha", gone: false, files: [] },
    ]);
  });

  test("SC15: an ignored file is left out, and a link out of the worktree shows only the path it points to", async () => {
    const { worktree } = checkoutWithWorktree("links");
    writeTree(worktree, { "secret.log": "ignored\n" });
    symlinkSync("/etc/hosts", join(worktree, "hosts"));
    const [shown] = await changesIn(worktree);
    expect(shown?.files.map((file) => file.path)).toEqual(["hosts"]);
    const added = shown?.patch.split("\n").filter((line) => /^\+(?!\+\+ )/.test(line));
    expect(added).toEqual(["+/etc/hosts"]);
  });

  test("SC14: an edit that keeps a file's size, made in the second git last looked at the file, still shows", async () => {
    const { worktree } = checkoutWithWorktree("racy");
    writeTree(worktree, { "src/edited.ts": FILES["src/edited.ts"] });
    git(worktree, "add", "src/edited.ts");
    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n" });
    // git tells such an edit only by the index's time, so the read must be in a later second
    await Bun.sleep(1100);
    const [shown] = await changesIn(worktree);
    expect(shown?.patch).toContain("+export const b = 9;");
  });

  test("SC15: a second call with the first one's ETag answers 304 with no body until a file changes", async () => {
    const { worktree } = checkoutWithWorktree("etag");
    const app = await appOver({ alpha: worktree });
    const first = await app.request("/runs/r-1/changes");
    const headers = { "if-none-match": first.headers.get("etag") ?? "" };

    const second = await app.request("/runs/r-1/changes", { headers });
    expect([second.status, await second.text()]).toEqual([304, ""]);

    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n" });
    const third = await app.request("/runs/r-1/changes", { headers });
    expect((await readRepos(third))[0]?.files).toHaveLength(1);
    rmSync(worktree, { recursive: true, force: true });
  });
});
