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
import { execWithTimeout, noopLogger } from "@yok/sdk";
import {
  appendRunEvent,
  memorySessionStore,
  memoryStorage,
  type PullRequestCommits,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import {
  claudeOver,
  commitAll,
  fakeHost,
  git,
  gitOrigin,
  type LiveEvent,
  liveReader,
  pinCommits,
  pushedWorktree,
  seedPullRequestRun,
  writeTree,
} from "./fake-host.ts";
import { viewerRoutes } from "./viewer.ts";
import { type ChangesSummary, changesRoutes, type RepoChanges } from "./worktree-changes.ts";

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

type RunOptions = Readonly<{
  repos?: Record<string, string>;
  cwd?: string;
  startSha?: string;
  workspacePath?: string;
  // the commits stored of alpha's pull request; with none the run has no pull request
  pull?: PullRequestCommits;
}>;

const appOver = async (
  repositories: Readonly<Record<string, string>>,
  { cwd = tempDir("run"), pull, ...stored }: RunOptions = {},
) => {
  const storage: IStorage = memoryStorage();
  const run = runRecord("r-1", cwd);
  const pulls = pull === undefined ? [] : [["alpha", "https://github.com/o/alpha/pull/1"] as const];
  await seedPullRequestRun(storage, run, repositories, pulls, stored);
  if (pull !== undefined) await pinCommits(storage, { ...run, name: "r-1" }, "alpha", pull);
  return changesRoutes({ storage, log: noopLogger });
};

const readOk = async <T>(res: Response): Promise<T> => {
  if (res.status !== 200) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json();
};

// The list of a run's repositories, then the changes of each that has some, as the Code tab reads them.
const readRepos = async (
  app: Hono,
  id = "r-1",
  headers: Readonly<Record<string, string>> = {},
): Promise<readonly RepoChanges[]> => {
  const listed = await app.request(`/runs/${id}/changes`, { headers });
  const { repos } = await readOk<ChangesSummary>(listed);
  return Promise.all(
    repos
      .filter(({ version }) => version !== null)
      .map(async ({ repo }) =>
        readOk<RepoChanges>(await app.request(`/runs/${id}/code/${repo}/changes`)),
      ),
  );
};

const changesIn = async (path: string, options?: RunOptions): Promise<readonly RepoChanges[]> =>
  readRepos(await appOver({ alpha: path }, options));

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
    const repos = await readRepos(app);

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
    // every line of each file as it is now, a changed one's as much as a new one's
    expect(first?.lineCounts).toEqual({
      "docs/a note.md": 2,
      "src/committed.ts": 1,
      "src/edited.ts": 1,
      "src/new-name.ts": 10,
      "src/staged.ts": 2,
    });
    // the renamed, staged, edited, new and deleted files
    expect([first?.uncommitted, second?.uncommitted]).toEqual([5, 1]);
    expect(first?.commits.map(({ title }) => title)).toEqual(["work"]);
    expect(second?.commits).toEqual([]);
  });

  test("the branch's own commits come newest first with their ids and messages, without main's that were merged in, and a commit that changes no file still changes the ETag", async () => {
    const { clone, worktree } = checkoutWithWorktree("commits");
    const commit = (day: number, ...args: readonly string[]): string => {
      const env = { ...process.env, GIT_COMMITTER_DATE: `2026-03-0${day}T10:00:00Z` };
      const named = ["-c", "user.name=Asha", "-c", "user.email=a@x.io"];
      const ran = Bun.spawnSync(["git", ...named, ...args], { cwd: worktree, env });
      expect(ran.exitCode).toBe(0);
      return git(worktree, "rev-parse", "HEAD");
    };
    const empty = ["commit", "-q", "--allow-empty", "-m"] as const;
    const first = commit(1, ...empty, "Add a table");
    git(clone, "commit", "-q", "--allow-empty", "-m", "on main");
    git(clone, "push", "-q", "origin", "main");
    const merge = commit(2, "merge", "-q", "--no-ff", "-m", "Merge main", "origin/main");
    const last = commit(3, ...empty, "Cache it\n\nIt was slow.\n\nCo-Authored-By: C <c@x.io>");

    const app = await appOver({ alpha: worktree });
    const read = await app.request("/runs/r-1/changes");
    const [shown] = await readRepos(app);
    expect(shown?.commits.map(({ sha, title }) => [sha, title])).toEqual([
      [last, "Cache it"],
      [merge, "Merge main"],
      [first, "Add a table"],
    ]);
    expect(shown?.commits[0]).toMatchObject({ author: "Asha", message: "It was slow." });
    expect(new Date(shown?.commits[0]?.at ?? "").toISOString()).toBe("2026-03-03T10:00:00.000Z");
    expect([shown?.files, shown?.uncommitted]).toEqual([[], 0]);

    commit(4, ...empty, "Say no more");
    const next = await app.request("/runs/r-1/changes");
    expect(next.headers.get("etag")).not.toBe(read.headers.get("etag"));
  });

  test("SC15: a clean worktree has no files, and one that was deleted, or removed with a folder left behind in the checkout, is gone with none of the checkout's own edits", async () => {
    const clean = checkoutWithWorktree("clean");
    const none = {
      repo: "alpha",
      remote: null,
      branch: "feat",
      base: "main",
      mergeBase: null,
      head: null,
      pull: null,
      pullUnread: false,
      error: null,
      files: [],
      lineCounts: {},
      patch: "",
      commits: [],
      uncommitted: 0,
    };
    const mergeBase = git(clean.worktree, "rev-parse", "origin/main");
    expect(await changesIn(clean.worktree)).toEqual([{ ...none, mergeBase, gone: false }]);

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
    const [alpha, beta] = await readRepos(app);

    expect(alpha).toMatchObject({ repo: "alpha", gone: false, files: [], patch: "" });
    expect(alpha?.error).toMatch(/./);
    // the copy's folder is another on each read, and would change the ETag
    expect(alpha?.error).not.toContain("yok-changes-");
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

  test("a hook, a file monitor, a diff program, a text converter or a signature checker named in the worktree's git config, or in a repository inside it, does not run, and a clean filter still does", async () => {
    const { clone, worktree } = checkoutWithWorktree("hostile");
    const marker = join(tempDir("marker"), "ran");
    const hooks = tempDir("hooks");
    const touch = `#!/bin/sh\necho "$0" >> ${marker}\n`;
    for (const name of ["post-index-change", "monitor", "external", "textconv"]) {
      writeFileSync(join(hooks, name), touch, { mode: 0o755 });
    }
    const [known, added] = [join(worktree, "vendor", "known"), join(worktree, "vendor", "added")];
    for (const nested of [known, added]) {
      writeTree(nested, { "a.ts": "x\n" });
      git(nested, "init", "-q");
      git(nested, "add", ".");
      git(nested, "commit", "-qm", "lib");
    }
    // git looks for edits inside a nested repository only when the base has it too
    git(worktree, "-c", "advice.addEmbeddedRepo=false", "add", "vendor/known");
    git(worktree, "commit", "-qm", "vendor");
    git(worktree, "update-ref", "refs/remotes/origin/main", "HEAD");
    const signature = "-----BEGIN PGP SIGNATURE-----\n\nx\n-----END PGP SIGNATURE-----";
    const signer = `${touch}cat >/dev/null\necho "${signature}"\necho "[GNUPG:] SIG_CREATED " >&2\n`;
    writeFileSync(join(hooks, "gpg"), signer, { mode: 0o755 });
    git(clone, "config", "gpg.program", join(hooks, "gpg"));
    git(clone, "config", "log.showSignature", "true");
    git(worktree, "commit", "-q", "--allow-empty", "-S", "-m", "signed");
    // signing ran it, and git checks a signature with the same program
    rmSync(marker);
    for (const nested of [known, added]) writeTree(nested, { "a.ts": "y\n" });
    writeTree(worktree, {
      ".gitattributes": "*.big filter=short\n*.ts diff=words\n",
      "movie.big": "a very long movie\n",
      "src/edited.ts": "export const b = 9;\n",
    });
    git(clone, "config", "diff.external", join(hooks, "external"));
    git(clone, "config", "diff.words.textconv", join(hooks, "textconv"));
    git(clone, "config", "filter.short.clean", "echo pointer; cat >/dev/null");
    for (const repo of [clone, known, added]) {
      git(repo, "config", "core.hooksPath", hooks);
      git(repo, "config", "core.fsmonitor", join(hooks, "monitor"));
    }

    const [shown] = await changesIn(worktree);

    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
    expect(shown?.error).toBeNull();
    expect(shown?.patch).toContain("+Subproject commit");
    expect(shown?.patch).not.toContain("-dirty");
    expect(shown?.patch).toContain("+pointer");
    expect(shown?.patch).not.toContain("a very long movie");
    expect(shown?.commits.map(({ title }) => title)).toEqual(["signed"]);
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
    expect((await readOk<ChangesSummary>(third)).repos[0]?.counts?.files).toBe(1);
    rmSync(worktree, { recursive: true, force: true });
  });
});

describe("GET /runs/:id/code/:repo/changes", () => {
  test("an edit in one repo gives a new version to that repo alone, and its changes carry the version as their ETag", async () => {
    const [alpha, beta] = [checkoutWithWorktree("alpha"), checkoutWithWorktree("beta")];
    const app = await appOver({ alpha: alpha.worktree, beta: beta.worktree });
    const list = async () => {
      const { repos } = await readOk<ChangesSummary>(await app.request("/runs/r-1/changes"));
      return repos.map(({ version }) => version);
    };
    const before = await list();
    writeTree(alpha.worktree, { "src/edited.ts": "export const b = 9;\n" });
    const after = await list();
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);

    const read = await app.request("/runs/r-1/code/alpha/changes");
    expect(read.headers.get("etag")).toBe(after[0] ?? "");
    expect((await readOk<RepoChanges>(read)).patch).toContain("+export const b = 9;");
  });

  test("a repo the run does not have, and one with no code of the run's own, have no changes to read", async () => {
    const { clone } = checkoutWithWorktree("checkout");
    const app = await appOver({ alpha: clone });
    for (const repo of ["alpha", "other"]) {
      const res = await app.request(`/runs/r-1/code/${repo}/changes`);
      expect([res.status, await res.text()]).toEqual([404, "This run's code is gone."]);
    }
  });
});

describe("GET /runs/:id/changes with a pull request", () => {
  const changed = {
    "src/committed.ts": "export const a = 2;\n",
    "src/edited.ts": "export const b = 2;\n",
  };

  const readOne = async (path: string, options?: RunOptions): Promise<RepoChanges> => {
    const [shown] = await changesIn(path, options);
    if (shown === undefined) throw new Error("the reply leaves the repository out");
    return shown;
  };

  test.each([
    ["follows origin", ["-u"]],
    ["follows nothing", []],
  ] as const)(
    "SC1: with a branch that %s, the diff is the worktree's as with no pull request, and the edited, new, removed and put back files are not pushed until the agent pushes",
    async (_label, push) => {
      const { worktree, pull } = pushedWorktree("alpha", FILES, changed, push);
      writeTree(worktree, {
        "src/edited.ts": "export const b = 3;\n",
        "src/committed.ts": FILES["src/committed.ts"],
        "new.md": "new\n",
        "gone.md": null,
      });
      const notPushed = ["gone.md", "new.md", "src/committed.ts", "src/edited.ts"];

      // O1
      const shown = await readOne(worktree, { pull });
      const { pull: _, ...withPull } = shown;
      const { pull: none, ...withoutPull } = await readOne(worktree);
      expect(withPull).toEqual(withoutPull);
      expect(none).toBeNull();
      expect(shown).toMatchObject({ mergeBase: pull.mergeBase, head: null, gone: false });
      expect(shown.files.map(({ path }) => path).toSorted()).toEqual([
        "gone.md",
        "new.md",
        "src/edited.ts",
      ]);
      // O2
      expect(shown.pull?.notPushed.toSorted()).toEqual(notPushed);
      commitAll(worktree, "more");
      const committed = await readOne(worktree, { pull });
      expect(committed.pull?.notPushed.toSorted()).toEqual(notPushed);
      git(worktree, "push", "-q", "origin", "feat");
      const pushed = await readOne(worktree, { pull });
      expect(pushed.pull).toMatchObject({
        head: pull.head,
        pushed: git(worktree, "rev-parse", "HEAD"),
        behind: 0,
        notPushed: [],
      });
    },
  );

  // Two commits on main, on GitHub and fetched, one of a new file and one of a file of main's own.
  const moveMain = ({ source, bare, clone }: ReturnType<typeof pushedWorktree>): void => {
    writeTree(source, { "on-main.md": "new on main\n" });
    commitAll(source, "first on main");
    writeTree(source, { "src/staged.ts": "export const c = 2;\n" });
    commitAll(source, "second on main");
    git(source, "push", "-q", bare, "main");
    git(clone, "fetch", "-q", "origin");
  };

  test.each([
    ["merged into the branch", ["merge", "-q", "--no-edit"], {}, []],
    ["under the rebased branch", ["rebase", "-q"], {}, []],
    [
      "under the rebased branch with a file edited since",
      ["rebase", "-q"],
      { "src/edited.ts": "export const b = 3;\n" },
      ["src/edited.ts"],
    ],
  ] as const)(
    "SC2: main %s marks no file but the run's own edit",
    async (_label, bring, edits, notPushed) => {
      const made = pushedWorktree("alpha", FILES, changed);
      moveMain(made);
      git(made.worktree, ...bring, "origin/main");
      writeTree(made.worktree, edits);

      const shown = await readOne(made.worktree, { pull: made.pull });

      expect(shown.error).toBeNull();
      expect(readFileSync(join(made.worktree, "on-main.md"), "utf8")).toBe("new on main\n");
      expect(shown.pull?.notPushed).toEqual(notPushed);
    },
  );

  test("a pushed rename that the agent takes back is one file that is not pushed, as is a rename made since", async () => {
    const lines = { "src/old-name.ts": null, "src/new-name.ts": FILES["src/old-name.ts"] };
    const { worktree, pull } = pushedWorktree("alpha", FILES, lines);
    git(worktree, "mv", "src/new-name.ts", "src/old-name.ts");
    const undone = await readOne(worktree, { pull });
    expect(undone.files).toEqual([]);
    expect(undone.pull?.notPushed).toEqual(["src/old-name.ts"]);

    git(worktree, "mv", "src/old-name.ts", "src/third.ts");
    const renamed = await readOne(worktree, { pull });
    expect(renamed.files.map(({ path }) => path)).toEqual(["src/third.ts"]);
    expect(renamed.pull?.notPushed).toEqual(["src/third.ts"]);
  });

  test("a merge commit that brings the branch into main leaves its files and commits on show, until the worktree itself moves to main", async () => {
    const { source, bare, clone, worktree, pull } = pushedWorktree("alpha", FILES, changed);
    const before = await readOne(worktree, { pull });
    git(source, "fetch", "-q", bare, "feat");
    git(source, "merge", "-q", "--no-ff", "-m", "Merge feat", "FETCH_HEAD");
    git(source, "push", "-q", bare, "main");
    git(clone, "fetch", "-q", "origin");

    expect(before.commits).toHaveLength(1);
    expect(await readOne(worktree, { pull })).toEqual(before);

    git(worktree, "merge", "-q", "--ff-only", "origin/main");
    expect(await readOne(worktree, { pull })).toMatchObject({ files: [], commits: [] });
  });

  test("SC3: with the worktree removed, removed with its folder left behind, or never made, the reply is the pull request's commits and nothing of the checkout's own edit", async () => {
    const { clone, worktree, pull } = pushedWorktree("alpha", FILES, changed);
    const inWorktree = await readOne(worktree, { pull });
    writeTree(worktree, { "src/edited.ts": "never pushed\n" });
    git(clone, "worktree", "remove", "--force", worktree);
    writeTree(clone, { "src/edited.ts": "a person's private work\n" });

    const options = { pull, cwd: clone };
    const removed = await readOne(worktree, { ...options, workspacePath: worktree });
    mkdirSync(join(worktree, "dist"), { recursive: true });
    const leftBehind = await readOne(worktree, { ...options, workspacePath: worktree });
    const inCheckout = await readOne(clone, options);

    expect(removed).toEqual({
      ...inWorktree,
      head: pull.head,
      pull: { head: pull.head, pushed: pull.head, behind: 0, notPushed: [], moves: [] },
    });
    expect(removed.files.map(({ path }) => path)).toEqual(["src/committed.ts", "src/edited.ts"]);
    expect(removed.commits.map(({ title }) => title)).toEqual(["the pull request"]);
    expect(removed.patch).toContain("+export const b = 2;");
    expect(removed.patch).not.toContain("private work");
    expect(leftBehind).toEqual(removed);
    expect(inCheckout).toEqual(removed);
  });

  test("SC3: with no pull request, a removed worktree is gone and a run in the checkout is left out", async () => {
    const { clone, worktree } = pushedWorktree("alpha", FILES, changed);
    git(clone, "worktree", "remove", worktree);
    expect(await readOne(worktree, { cwd: clone, workspacePath: worktree })).toMatchObject({
      gone: true,
      mergeBase: null,
      head: null,
      pull: null,
      files: [],
    });
    expect(await changesIn(clone, { cwd: clone })).toEqual([]);
  });

  test("SC4: a teammate's commit that is not here counts as behind and marks none of its files", async () => {
    const { source, bare, clone, worktree, pull } = pushedWorktree("alpha", FILES, changed);
    git(source, "fetch", "-q", bare, "feat");
    git(source, "checkout", "-q", "-B", "feat", "FETCH_HEAD");
    writeTree(source, { "teammate.md": "theirs\n" });
    commitAll(source, "a teammate's");
    git(source, "push", "-q", bare, "feat");
    git(clone, "fetch", "-q", "origin");
    writeTree(worktree, { "src/edited.ts": "export const b = 3;\n" });

    const head = git(source, "rev-parse", "HEAD");
    const shown = await readOne(worktree, { pull: { ...pull, head } });

    expect(shown.pull).toMatchObject({
      head,
      pushed: pull.head,
      behind: 1,
      notPushed: ["src/edited.ts"],
    });
  });

  test("a pull request whose commit git no longer has leaves the worktree's code on show, and the reply says the two were not compared", async () => {
    const { worktree, pull } = pushedWorktree("alpha", FILES, changed);
    const { pull: _, ...whole } = await readOne(worktree, { pull });
    const lost = await readOne(worktree, { pull: { ...pull, head: "5".repeat(40) } });
    expect(whole.pullUnread).toBe(false);
    expect(lost).toEqual({ ...whole, pull: null, pullUnread: true });
  });

  test("SC4: the agent's pushed commit that a rebase on main made again is not missing here", async () => {
    const made = pushedWorktree("alpha", FILES, changed);
    moveMain(made);
    git(made.worktree, "rebase", "-q", "origin/main");
    expect(git(made.worktree, "rev-parse", "HEAD")).not.toBe(made.pull.head);
    expect((await readOne(made.worktree, { pull: made.pull })).pull?.behind).toBe(0);
  });
});

describe("the changes event of a run's stream", () => {
  const EVERY_MS = 400;

  // NAME's worktree with one file whose every read by git adds a line to a log and takes SLOW seconds.
  const watchedWorktree = (name: string, slow = 0) => {
    const { clone, worktree } = checkoutWithWorktree(name);
    const marker = join(tempDir("reads"), "log");
    writeFileSync(marker, "");
    git(clone, "config", "filter.seen.clean", `echo read >> ${marker}; sleep ${slow}; cat`);
    writeTree(worktree, { ".gitattributes": "*.seen filter=seen\n", "a.seen": "one\n" });
    return { clone, worktree, reads: () => readFileSync(marker, "utf8").split("\n").length - 1 };
  };

  const openRun = async (
    repositories: Readonly<Record<string, string>>,
    pulls: readonly (readonly [string, string])[] = [],
    { startSha, pollMs = 50 }: Readonly<{ startSha?: string | undefined; pollMs?: number }> = {},
  ) => {
    const storage: IStorage = memoryStorage();
    // the server keeps one cache per run id, which tests with the same id would share
    const id = `r-${crypto.randomUUID()}`;
    const run = runRecord(id, tempDir("run"));
    await seedPullRequestRun(storage, run, repositories, pulls, { startSha });
    const { host } = fakeHost("");
    const deps = {
      storage,
      sessions: memorySessionStore(),
      gitExec: execWithTimeout(60_000),
      log: noopLogger,
      providerFor: () => claudeOver(host),
      host,
      home: tempDir("home"),
      gated: false,
      now: () => new Date(),
      stopping: new AbortController().signal,
      openInEditor: () => ({ ok: true, value: null }) as const,
      pollMs,
      changesEveryMs: EVERY_MS,
    };
    const app = new Hono().route("/", viewerRoutes(deps)).route("/", changesRoutes(deps));
    const openPage = () => liveReader(app, `/runs/${id}/stream`);
    const emit = async (event: Parameters<typeof appendRunEvent>[2]): Promise<void> => {
      const added = await appendRunEvent(storage, { ...run, name: id }, event);
      if (!added.ok) throw new Error(added.error);
    };
    return { id, app, storage, openPage, emit };
  };

  type ChangesEvent = LiveEvent & Readonly<{ data: ChangesSummary }>;
  const isChanges = (event: LiveEvent): event is ChangesEvent => event.event === "changes";
  const changesOf = (sse: Awaited<ReturnType<typeof liveReader>>): readonly ChangesSummary[] =>
    sse.seen.filter(isChanges).map(({ data }) => data);
  const waitUntil = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(25);
    expect(check()).toBe(true);
  };

  test("a stream says which repo git could not read, with no counts", async () => {
    const { worktree } = checkoutWithWorktree("alpha");
    const index = git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index");
    writeFileSync(index, "not an index");
    const { openPage } = await openRun({ alpha: worktree });
    const sse = await openPage();
    try {
      await sse.waitFor(isChanges);
      expect(changesOf(sse)[0]?.repos).toMatchObject([{ gone: false, unread: true, counts: null }]);
    } finally {
      await sse.close();
    }
  });

  test("a stream gets each repo's counts with the route's ETag and never the patch, once until a file changes", async () => {
    const { worktree } = checkoutWithWorktree("alpha");
    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n", "new.md": "one\ntwo\n" });
    const removed = checkoutWithWorktree("removed");
    git(removed.clone, "worktree", "remove", removed.worktree);
    const { id, app, openPage } = await openRun({ alpha: worktree, beta: removed.worktree });
    const sse = await openPage();
    try {
      await sse.waitFor(isChanges);
      const about = { remote: null, branch: "feat", base: "main", unread: false };
      const counts = { files: 2, additions: 3, deletions: 1 };
      const version = expect.any(String);
      const repos = [
        { ...about, repo: "alpha", gone: false, counts, version },
        { ...about, repo: "beta", gone: true, counts: null, version },
      ];
      const listed = await app.request(`/runs/${id}/changes`);
      const etag = listed.headers.get("etag") ?? "";
      expect(await listed.json()).toEqual({ etag, repos });
      expect(changesOf(sse)).toEqual([{ etag, repos }]);

      await Bun.sleep(3 * EVERY_MS);
      expect(changesOf(sse)).toHaveLength(1);
      writeTree(worktree, { "new.md": "one\ntwo\nthree\n" });
      await waitUntil(() => changesOf(sse).length === 2);
      expect(changesOf(sse)[1]?.repos[0]?.counts).toEqual({ ...counts, additions: 4 });
    } finally {
      await sse.close();
    }
  });

  test("a page that read a change undone before the stream told of it is told of the code as it is again", async () => {
    const { worktree } = checkoutWithWorktree("undone");
    const { id, app, openPage, emit } = await openRun({ alpha: worktree }, [], { pollMs: 1000 });
    // once the run is over, only a page that asks has the worktree read again
    await emit({ type: "workflow.completed", source: "workflow", payload: {} });
    const sse = await openPage();
    const readAnew = async (): Promise<string | null> => {
      const headers = { "cache-control": "no-cache" };
      return (await app.request(`/runs/${id}/changes`, { headers })).headers.get("etag");
    };
    try {
      await sse.waitFor(isChanges);
      const before = changesOf(sse).length;
      writeTree(worktree, { "new.md": "one\n" });
      const changed = await readAnew();
      writeTree(worktree, { "new.md": null });
      const undone = await readAnew();
      expect(undone).not.toBe(changed);
      await waitUntil(
        () => changesOf(sse).length > before && changesOf(sse).at(-1)?.etag === undone,
      );
    } finally {
      await sse.close();
    }
  });

  test("two pages share one reading, no page means no reading, and a page that opens later reads anew", async () => {
    const { worktree, reads } = watchedWorktree("shared");
    const { id, app, openPage } = await openRun({ alpha: worktree });
    await app.request(`/runs/${id}/changes`);
    const once = reads();
    expect(once).toBeGreaterThan(0);
    await Bun.sleep(2 * EVERY_MS);
    expect(reads()).toBe(once);

    const pages = [await openPage(), await openPage()];
    for (const sse of pages) await sse.waitFor(isChanges);
    expect(reads()).toBe(2 * once);
    // the Code tab takes the reading the pages share
    await app.request(`/runs/${id}/changes`);
    expect(reads()).toBe(2 * once);

    for (const sse of pages) await sse.close();
    await Bun.sleep(EVERY_MS);
    const left = reads();
    await Bun.sleep(3 * EVERY_MS);
    expect(reads()).toBe(left);

    writeTree(worktree, { "b.md": "later\n" });
    const later = await openPage();
    await later.waitFor(isChanges);
    expect(changesOf(later)[0]?.repos[0]?.counts?.files).toBe(3);
    await later.close();
  });

  test("the changes are read once more as the run ends, then never again, and a run opened after its end is read once", async () => {
    const { worktree, reads } = watchedWorktree("ends");
    const { id, app, openPage, emit } = await openRun({ alpha: worktree });
    await app.request(`/runs/${id}/changes`);
    const once = reads();
    const sse = await openPage();
    await sse.waitFor(isChanges);
    writeTree(worktree, { "last.md": "the last edit\n" });
    await emit({ type: "workflow.completed", source: "workflow", payload: {} });
    await waitUntil(() => changesOf(sse).at(-1)?.repos[0]?.counts?.files === 3);
    await Bun.sleep(EVERY_MS);
    const ended = reads();
    await Bun.sleep(3 * EVERY_MS);
    expect(reads()).toBe(ended);
    await sse.close();
    await Bun.sleep(EVERY_MS);

    const later = await openPage();
    await later.waitFor(isChanges);
    await Bun.sleep(3 * EVERY_MS);
    expect(reads()).toBe(ended + once);
    await later.close();
  });

  test("an open page asks where a question's code is again and again, and git is run for it once", async () => {
    const { worktree, reads } = watchedWorktree("asked");
    const { id, storage, openPage, emit } = await openRun({ alpha: worktree });
    const commit = git(worktree, "rev-parse", "HEAD");
    const anchor = { repo: "alpha", path: "src/edited.ts", commit };
    const note = { artifactId: null, audience: "agent", kind: "global" } as const;
    const write = (text: string, on = {}) =>
      storage.comments.add(id, [{ ...note, ...on, text }], { runState: "running" });
    await write("Why?", { anchor });
    // only a run that goes on has its changes read every so often
    await emit({ type: "workflow.completed", source: "workflow", payload: {} });
    const sse = await openPage();
    // the stream sends the comments once it has placed them all
    const placeAnew = async (text: string): Promise<void> => {
      await write(text);
      await sse.waitFor(
        ({ event, data }) => event === "comments" && JSON.stringify(data).includes(text),
        15_000,
      );
    };
    try {
      await sse.waitFor(isChanges, 15_000);
      await placeAnew("first");
      const known = reads();
      // git writes a line there for every command
      const trace = join(tempDir("trace"), "log");
      writeFileSync(trace, "");
      process.env.GIT_TRACE = trace;
      await placeAnew("second");
      await placeAnew("third");
      expect(reads()).toBe(known);
      expect(readFileSync(trace, "utf8")).toBe("");
    } finally {
      delete process.env.GIT_TRACE;
      await sse.close();
    }
  });

  test("a git that takes seconds delays no other event, and no second reading starts beside it", async () => {
    const { worktree, reads } = watchedWorktree("slow", 2);
    const { id, storage, openPage } = await openRun({ alpha: worktree });
    const sse = await openPage();
    try {
      await waitUntil(() => reads() > 0);
      const note = { artifactId: null, audience: "team", kind: "global", text: "Hi" } as const;
      await storage.comments.add(id, [note], { runState: "running" });
      await sse.waitFor(
        ({ event, data }) => event === "comments" && JSON.stringify(data).includes("Hi"),
      );
      expect(changesOf(sse)).toEqual([]);
      const begun = reads();
      await Bun.sleep(2 * EVERY_MS);
      expect(reads()).toBe(begun);
      await sse.waitFor(isChanges, 15_000);
    } finally {
      await sse.close();
    }
  }, 30_000);

  test("a request that asks for no kept copy reads git again, even while an older reading is under way", async () => {
    const { worktree, reads } = watchedWorktree("refresh", 0.5);
    const { id, app, openPage, emit } = await openRun({ alpha: worktree });
    await emit({ type: "workflow.completed", source: "workflow", payload: {} });
    const anew = async () => {
      const headers = { "cache-control": "no-cache" };
      const [changes] = await readRepos(app, id, headers);
      return changes?.files.map(({ path }) => path);
    };
    const sse = await openPage();
    try {
      await waitUntil(() => reads() > 0);
      writeTree(worktree, { "late.md": "x\n" });
      expect(await anew()).toContain("late.md");
      writeTree(worktree, { "later.md": "x\n" });
      const [kept] = await readRepos(app, id);
      expect(kept?.files.map(({ path }) => path)).not.toContain("later.md");
      expect(await anew()).toContain("later.md");
      // the open page hears of it too
      await waitUntil(() => changesOf(sse).at(-1)?.repos[0]?.counts?.files === 4);
    } finally {
      await sse.close();
    }
  }, 30_000);

  test("a repo with a pull request counts what the pull request holds once its commits are stored, and a run in the project's own folder shows nothing but its pull request", async () => {
    const { clone, worktree } = checkoutWithWorktree("pulled");
    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n" });
    git(worktree, "commit", "-qam", "work");
    const [mergeBase, head] = ["HEAD~1", "HEAD"].map((at) => git(worktree, "rev-parse", at));
    writeTree(worktree, { "not-pushed.md": "x\n" });
    const own = checkoutWithWorktree("own");
    writeTree(own.clone, { "src/edited.ts": "a person's private work\n" });
    const { id, storage, openPage, emit } = await openRun({ alpha: worktree, own: own.clone }, [
      ["alpha", "https://github.com/o/alpha/pull/1"],
      ["own", "https://github.com/o/own/pull/2"],
    ]);
    expect(existsSync(clone)).toBe(true);
    const sse = await openPage();
    try {
      await sse.waitFor(isChanges);
      const countsNow = () =>
        changesOf(sse)
          .at(-1)
          ?.repos.map(({ repo, counts }) => [repo, counts]);
      const inWorktree = { files: 2, additions: 2, deletions: 1 };
      expect(countsNow()).toEqual([
        ["alpha", inWorktree],
        ["own", null],
      ]);

      const [row] = (await storage.artifacts.list(id)).filter(({ name }) => name === "alpha");
      const metadata = { mergeBase: mergeBase ?? "", head: head ?? "" };
      const payload = { artifactId: row?.id ?? "", metadata };
      await emit({ type: "artifact.updated", source: "viewer", payload });
      await waitUntil(() => changesOf(sse).length === 2);
      expect(countsNow()).toEqual([
        ["alpha", { files: 1, additions: 1, deletions: 1 }],
        ["own", null],
      ]);
    } finally {
      await sse.close();
    }
  });

  test("a repo whose pull request was there before the run counts what the run changed since it started, pushed or not, and never the person's own edits in the project's folder", async () => {
    const { clone, worktree } = checkoutWithWorktree("given");
    writeTree(worktree, { "src/edited.ts": "export const b = 9;\n", "before.md": "x\ny\n" });
    git(worktree, "add", ".");
    git(worktree, "commit", "-qm", "the pull request as it was");
    const [mergeBase, startSha] = ["HEAD~1", "HEAD"].map((at) => git(worktree, "rev-parse", at));
    writeTree(worktree, { "fix.md": "fixed\n" });
    git(worktree, "add", ".");
    git(worktree, "commit", "-qm", "fix");
    const head = git(worktree, "rev-parse", "HEAD");
    writeTree(worktree, { "not-pushed.md": "one\ntwo\n" });
    writeTree(clone, { "src/edited.ts": "a person's private work\n" });
    const { id, storage, openPage, emit } = await openRun(
      { alpha: worktree, own: clone },
      [
        ["alpha", "https://github.com/o/alpha/pull/1"],
        ["own", "https://github.com/o/own/pull/2"],
      ],
      { startSha },
    );
    for (const { id: artifactId } of await storage.artifacts.list(id)) {
      const metadata = { mergeBase: mergeBase ?? "", head };
      await emit({ type: "artifact.updated", source: "viewer", payload: { artifactId, metadata } });
    }
    const sse = await openPage();
    try {
      await sse.waitFor(isChanges);
      expect(changesOf(sse)[0]?.repos.map(({ repo, counts }) => [repo, counts])).toEqual([
        ["alpha", { files: 2, additions: 3, deletions: 0 }],
        ["own", { files: 1, additions: 1, deletions: 0 }],
      ]);
    } finally {
      await sse.close();
    }
  });
});
