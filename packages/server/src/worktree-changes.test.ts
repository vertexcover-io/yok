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
import { appendRunEvent, memorySessionStore, memoryStorage } from "@yok/sdk/internal";
import { Hono } from "hono";
import {
  claudeOver,
  fakeHost,
  git,
  gitOrigin,
  type SseEvent,
  seedPullRequestRun,
  sseReader,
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
    const [shown] = await readRepos(read.clone());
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
      error: null,
      files: [],
      patch: "",
      commits: [],
      uncommitted: 0,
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
    expect((await readRepos(third))[0]?.files).toHaveLength(1);
    rmSync(worktree, { recursive: true, force: true });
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
    startSha?: string,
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
      pollMs: 50,
      changesEveryMs: EVERY_MS,
    };
    const app = new Hono().route("/", viewerRoutes(deps)).route("/", changesRoutes(deps));
    const openPage = async () => sseReader(await app.request(`/runs/${id}/stream`));
    const emit = async (event: Parameters<typeof appendRunEvent>[2]): Promise<void> => {
      const added = await appendRunEvent(storage, { ...run, name: id }, event);
      if (!added.ok) throw new Error(added.error);
    };
    return { id, app, storage, openPage, emit };
  };

  type ChangesEvent = SseEvent & Readonly<{ data: ChangesSummary }>;
  const isChanges = (event: SseEvent): event is ChangesEvent => event.event === "changes";
  const changesOf = (sse: ReturnType<typeof sseReader>): readonly ChangesSummary[] =>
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
      const etag = (await app.request(`/runs/${id}/changes`)).headers.get("etag") ?? "";
      expect(changesOf(sse)).toEqual([
        {
          etag,
          repos: [
            { ...about, repo: "alpha", gone: false, counts },
            { ...about, repo: "beta", gone: true, counts: null },
          ],
        },
      ]);

      await Bun.sleep(3 * EVERY_MS);
      expect(changesOf(sse)).toHaveLength(1);
      writeTree(worktree, { "new.md": "one\ntwo\nthree\n" });
      await waitUntil(() => changesOf(sse).length === 2);
      expect(changesOf(sse)[1]?.repos[0]?.counts).toEqual({ ...counts, additions: 4 });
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
      const [changes] = await readRepos(await app.request(`/runs/${id}/changes`, { headers }));
      return changes?.files.map(({ path }) => path);
    };
    const sse = await openPage();
    try {
      await waitUntil(() => reads() > 0);
      writeTree(worktree, { "late.md": "x\n" });
      expect(await anew()).toContain("late.md");
      writeTree(worktree, { "later.md": "x\n" });
      const [kept] = await readRepos(await app.request(`/runs/${id}/changes`));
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
      startSha,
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
