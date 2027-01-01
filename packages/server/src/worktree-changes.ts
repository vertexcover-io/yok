import { copyFile, lstat, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Exec, ILogger, Repository } from "@yok/sdk";
import { execWithTimeout } from "@yok/sdk";
import { Hono } from "hono";
import { hasRunEnded, readStateOrNull } from "./delivery.ts";
import { type FoundFile, findCommittedFile, isPicture, replyWithFile } from "./file-reply.ts";
import type { LiveStream } from "./live-stream.ts";
import { findViewedRun, type ReadyRun, requireReadyRun } from "./overview.ts";
import {
  type Commit,
  GIT_ENV,
  GIT_TIMEOUT_MS,
  isFolder,
  listStoredPullRequests,
  type PullRequestFile,
  parseNumstat,
  plainGit,
  readCommits,
  runGit,
  type StoredPullRequest,
} from "./pull-request-rows.ts";
import type { ViewerDeps } from "./viewer.ts";

export type RepoChanges = Readonly<{
  // the repository's key in the run's workspace
  repo: string;
  // OWNER/NAME on its git host; null for a run that did not store it
  remote: string | null;
  branch: string;
  base: string;
  // the worktree's folder is not there any more
  gone: boolean;
  // why git could not read the changes, or null
  error: string | null;
  files: readonly PullRequestFile[];
  patch: string;
  // the branch's own, the newest first
  commits: readonly Commit[];
  // how many changed files no commit holds yet
  uncommitted: number;
}>;

type Counts = Readonly<{ files: number; additions: number; deletions: number }>;

// What the stream tells of a repository: how much changed, never the code. counts are those of its
// pull request once the commits of one are stored, else the worktree's; null when neither was read.
// For a pull request that was there before the run, they are what the run changed on it.
export type RepoSummary = Pick<RepoChanges, "repo" | "remote" | "branch" | "base" | "gone"> &
  Readonly<{ unread: boolean; counts: Counts | null }>;

// The stream's "changes" event; etag is the one GET /runs/:id/changes gives with the same snapshot.
export type ChangesSummary = Readonly<{ etag: string; repos: readonly RepoSummary[] }>;

type ChangesDeps = Pick<ViewerDeps, "storage" | "log">;

const COPY_PREFIX = "yok-changes-";
const COPY_FOLDER = new RegExp(`\\S*${COPY_PREFIX}[^/]+/`, "g");
const CHANGES_EVERY_MS = 30_000;
const LOOK_EVERY_MS = 1000;

// A new git repository with no commit yet, which git can neither add nor diff.
const listEmptyRepositories = async (git: Exec, folder: string): Promise<readonly string[]> => {
  const shown = await runGit(git, folder, ["ls-files", "--others", "--exclude-standard", "-z"]);
  // git lists a folder, with its closing slash, only for a repository of its own
  const nested = shown.split("\0").filter((path) => path.endsWith("/"));
  const heads = await Promise.all(
    nested.map((path) => git("git", ["rev-parse", "--verify", "HEAD"], join(folder, path))),
  );
  return nested.filter((_, at) => heads[at]?.code !== 0);
};

// Git works on a copy of the index in a temporary folder: `add -N` lists new files there, and the
// refresh git diff does is written there too. The worktree's own index is only read. The copy keeps
// the index's time, which git compares with a file's to tell an edit made just after it was written.
const withIndexCopy = async <T>(folder: string, read: (git: Exec) => Promise<T>): Promise<T> => {
  const temp = await mkdtemp(join(tmpdir(), COPY_PREFIX));
  try {
    const copy = join(temp, "index");
    const shown = await runGit(plainGit, folder, ["rev-parse", "--git-path", "index"]);
    const index = resolve(folder, shown.trim());
    const { atime, mtime } = await stat(index);
    await copyFile(index, copy);
    await utimes(copy, atime, mtime);
    const git = execWithTimeout(GIT_TIMEOUT_MS, { ...GIT_ENV, GIT_INDEX_FILE: copy });
    const skipped = (await listEmptyRepositories(git, folder)).map(
      (path) => `:(exclude,literal)${path}`,
    );
    await runGit(git, folder, ["add", "--intent-to-add", "--", ".", ...skipped]);
    return await read(git);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};

// Where the branch left its base, as a pull request would diff it; the commit the workspace started
// from when the base is not on origin.
const findBase = async (
  folder: string,
  { baseBranch, startSha }: Repository["git"],
): Promise<string> => {
  const found = await plainGit("git", ["merge-base", "HEAD", `origin/${baseBranch}`], folder);
  return found.code === 0 ? found.stdout.trim() : startSha;
};

// The prefixes are named because a person's git config can change them, and the page reads them.
// What a run left uncommitted inside a submodule is no change of this repository's.
const DIFF = [
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=dirty",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "-M",
] as const;

// A folder left behind by a removed worktree is gone too: git would walk up from it to the project's
// own checkout and show a person's private work. A checkout is a folder that is no linked worktree.
const classifyFolder = async (path: string): Promise<"worktree" | "checkout" | "gone"> => {
  if (!(await isFolder(path))) return "gone";
  const asked = ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"];
  const shown = await plainGit("git", ["rev-parse", ...asked], path);
  const [top = "", gitDir = "", commonDir = ""] = shown.stdout.split("\n");
  if (shown.code !== 0 || (await realpath(top)) !== (await realpath(path))) return "gone";
  const isLinked = (await realpath(gitDir)) !== (await realpath(resolve(path, commonDir)));
  return isLinked ? "worktree" : "checkout";
};

const readPatch = (
  path: string,
  at: Repository["git"],
): Promise<Pick<RepoChanges, "files" | "patch" | "commits" | "uncommitted">> =>
  withIndexCopy(path, async (git) => {
    const base = await findBase(path, at);
    const commits = await readCommits(path, { base, head: "HEAD" });
    const [patch, numstat, sinceHead] = await Promise.all([
      runGit(git, path, [...DIFF, base]),
      runGit(git, path, [...DIFF, "--numstat", "-z", base]),
      // with no commit of its own the branch is still at its base, whose diff says it already
      commits.length === 0 ? null : runGit(git, path, [...DIFF, "--numstat", "-z", "HEAD"]),
    ]);
    const files = parseNumstat(numstat);
    const uncommitted = sinceHead === null ? files.length : parseNumstat(sinceHead).length;
    return { files, patch, commits, uncommitted };
  });

// Null for a repository the run works on in the project's own folder, a linked worktree or not: that
// is no worktree of the run's, and may hold a person's own edits.
const readChanges = async (
  repo: string,
  { path, repo: remote, git: at }: Repository,
  { cwd, log }: Readonly<{ cwd: string; log: ILogger }>,
): Promise<RepoChanges | null> => {
  const about = {
    repo,
    remote: remote ?? null,
    branch: at.branch,
    base: at.baseBranch,
    gone: false,
    error: null,
    files: [],
    patch: "",
    commits: [],
    uncommitted: 0,
  };
  try {
    const kind = await classifyFolder(path);
    if (kind === "checkout") return null;
    if (kind === "gone") return { ...about, gone: true };
    if ((await realpath(path)) === (await realpath(cwd).catch(() => null))) return null;
    return { ...about, ...(await readPatch(path, at)) };
  } catch (error) {
    log.warn({ err: error, path }, "a repository's changes were not read");
    const message = error instanceof Error ? error.message : String(error);
    // git names the index's copy, whose folder is another on each read and would change the ETag
    return { ...about, error: message.replace(COPY_FOLDER, "") };
  }
};

const countFiles = (files: readonly PullRequestFile[]): Counts => ({
  files: files.length,
  additions: files.reduce((sum, file) => sum + file.additions, 0),
  deletions: files.reduce((sum, file) => sum + file.deletions, 0),
});

// What the pull request holds. One that was there before the run also holds other people's work, so
// it counts from where the run started, up to the worktree as it is when that can be read.
const countPullRequest = async (
  { entry, commits }: StoredPullRequest,
  { path, git: at }: Repository,
  { isRead, log }: Readonly<{ isRead: boolean; log: ILogger }>,
): Promise<Counts | null> => {
  const count = async (git: Exec, folder: string, range: readonly string[]): Promise<Counts> =>
    countFiles(parseNumstat(await runGit(git, folder, [...DIFF, "--numstat", "-z", ...range])));
  const { folder } = entry;
  try {
    const base = commits?.mergeBase ?? (await findBase(folder, at));
    const asked = ["merge-base", "--is-ancestor", at.startSha, base];
    const wasThere = (await plainGit("git", asked, folder)).code === 1;
    if (wasThere && isRead) {
      return await withIndexCopy(path, (git) => count(git, path, [at.startSha]));
    }
    if (commits === null) return null;
    return await count(plainGit, folder, [wasThere ? at.startSha : base, commits.head]);
  } catch (error) {
    log.warn({ err: error, url: entry.url }, "a pull request's files were not counted");
    return null;
  }
};

// One look at a run: whether it is over, and what besides its files a snapshot rests on, as text.
const inspectRun = async ({ storage }: ChangesDeps, { run }: ReadyRun) => {
  const [state, rows] = await Promise.all([
    readStateOrNull(storage, run.id),
    storage.artifacts.list(run.id),
  ]);
  const repositories = state?.workspace.repositories ?? {};
  const pulls = rows
    .filter(({ type }) => type === "pull-request")
    .map(({ id, url, metadata }) => [id, url, metadata]);
  const isOver = hasRunEnded(state);
  return { isOver, repositories, stamp: JSON.stringify([isOver, repositories, pulls]) };
};

type ChangesSnapshot = Readonly<{
  body: string;
  repos: readonly RepoChanges[];
  // those the run worked on when this was read, by their key
  repositories: Readonly<Record<string, Repository>>;
  summary: ChangesSummary;
}>;

const buildSnapshot = async (
  deps: ChangesDeps,
  page: ReadyRun,
  repositories: Readonly<Record<string, Repository>>,
): Promise<ChangesSnapshot> => {
  const { log } = deps;
  const { cwd } = page.run;
  const [found, stored] = await Promise.all([
    Promise.all(
      Object.entries(repositories).map(([repo, at]) => readChanges(repo, at, { cwd, log })),
    ),
    listStoredPullRequests(deps, page),
  ]);
  const read = found.filter((changes) => changes !== null);
  const summaries = await Promise.all(
    Object.entries(repositories).map(async ([repo, at]): Promise<RepoSummary | null> => {
      const changes = read.find((item) => item.repo === repo);
      const pull = stored.find(({ entry }) => entry.repo === repo);
      if (changes === undefined && pull === undefined) return null;
      const { gone = false, error = null, files = [] } = changes ?? {};
      const isRead = changes !== undefined && !gone && error === null;
      const inPull = pull === undefined ? null : await countPullRequest(pull, at, { isRead, log });
      return {
        repo,
        remote: at.repo ?? null,
        branch: at.git.branch,
        base: at.git.baseBranch,
        gone,
        unread: error !== null,
        counts: inPull ?? (isRead ? countFiles(files) : null),
      };
    }),
  );
  const body = JSON.stringify({ repos: read });
  const etag = `"${Bun.hash(body).toString(16)}"`;
  const summary = { etag, repos: summaries.filter((repo) => repo !== null) };
  return { body, repos: read, repositories, summary };
};

// What the streams open on one run share: the latest snapshot, the refresh in flight, and the one
// queued behind it for a Refresh that came after it began.
type RunCache = {
  openStreams: number;
  snapshot: ChangesSnapshot | null;
  // when the last refresh started, and what inspectRun saw then
  lastRefresh: Readonly<{ startedAt: number; stamp: string }> | null;
  inFlight: Promise<ChangesSnapshot> | null;
  queued: Promise<ChangesSnapshot> | null;
};

const cacheByRun = new Map<string, RunCache>();

const findCache = (id: string): RunCache => {
  const cache = cacheByRun.get(id) ?? {
    openStreams: 0,
    snapshot: null,
    lastRefresh: null,
    inFlight: null,
    queued: null,
  };
  cacheByRun.set(id, cache);
  return cache;
};

// A snapshot holds a whole patch, so it goes with the last stream that shows it.
const evictIfUnused = (id: string): void => {
  const { openStreams, inFlight, queued } = findCache(id);
  if (openStreams === 0 && inFlight === null && queued === null) cacheByRun.delete(id);
};

// The refresh in flight, else a new one: a run never has two at once.
const refreshSnapshot = (deps: ChangesDeps, page: ReadyRun): Promise<ChangesSnapshot> => {
  const { id } = page.run;
  const cache = findCache(id);
  const refresh = async (): Promise<ChangesSnapshot> => {
    const startedAt = performance.now();
    const { stamp, repositories } = await inspectRun(deps, page);
    cache.lastRefresh = { startedAt, stamp };
    cache.snapshot = await buildSnapshot(deps, page, repositories);
    return cache.snapshot;
  };
  cache.inFlight ??= refresh().finally(() => {
    cache.inFlight = null;
    evictIfUnused(id);
  });
  return cache.inFlight;
};

// Reads git after this call, whatever is in flight.
const getFreshSnapshot = (deps: ChangesDeps, page: ReadyRun): Promise<ChangesSnapshot> => {
  const cache = findCache(page.run.id);
  if (cache.inFlight === null) return refreshSnapshot(deps, page);
  cache.queued ??= cache.inFlight
    .catch(() => null)
    .then(() => {
      cache.queued = null;
      return refreshSnapshot(deps, page);
    });
  return cache.queued;
};

const getCachedSnapshot = async (deps: ChangesDeps, page: ReadyRun): Promise<ChangesSnapshot> => {
  const { openStreams, snapshot } = findCache(page.run.id);
  return openStreams > 0 && snapshot !== null ? snapshot : refreshSnapshot(deps, page);
};

// A run that goes on is read again after EVERY ms; one that is over only when what it holds changes.
const needsRefresh = async (deps: ChangesDeps, page: ReadyRun, every: number): Promise<boolean> => {
  const { isOver, stamp } = await inspectRun(deps, page);
  const { lastRefresh, snapshot } = findCache(page.run.id);
  if (lastRefresh === null || lastRefresh.stamp !== stamp) return true;
  return (!isOver || snapshot === null) && performance.now() - lastRefresh.startedAt >= every;
};

// Sends a page the "changes" event, in a loop beside the stream's own, so a slow git holds up
// nothing else the stream sends. While no page is open on a run, nothing reads its changes.
export const streamChanges = async (
  stream: LiveStream,
  deps: ViewerDeps,
  id: string,
): Promise<void> => {
  const {
    storage,
    log,
    stopping,
    pollMs = LOOK_EVERY_MS,
    changesEveryMs = CHANGES_EVERY_MS,
  } = deps;
  const cache = findCache(id);
  cache.openStreams += 1;
  let sent: string | null = null;
  while (!stream.isClosed() && !stopping.aborted) {
    try {
      const page = await findViewedRun(storage, id);
      if (page.kind === "ready" && (await needsRefresh(deps, page, changesEveryMs))) {
        await refreshSnapshot(deps, page);
      }
    } catch (error) {
      log.warn({ err: error, runId: id }, "a run's changes were not read");
    }
    const json = cache.snapshot === null ? null : JSON.stringify(cache.snapshot.summary);
    if (json !== null && json !== sent) await stream.send("changes", json);
    sent = json;
    await Bun.sleep(pollMs);
  }
  cache.openStreams -= 1;
  evictIfUnused(id);
};

// PATH as the worktree holds it now. No link on the way is followed: it may lead to a file the
// changes do not hold, such as one git ignores.
const findWorktreeFile = async (folder: string, path: string): Promise<FoundFile | null> => {
  const names = path.split("/");
  const steps = names.map((_, at) => join(folder, ...names.slice(0, at + 1)));
  const infos = await Promise.all(steps.map((step) => lstat(step).catch(() => null)));
  const file = infos.at(-1);
  if (!file?.isFile() || !infos.slice(0, -1).every((info) => info?.isDirectory())) return null;
  const { size, mtimeMs } = file;
  return { abs: join(folder, path), size, etag: `"${size}-${mtimeMs}"` };
};

const isTracked = async (folder: string, path: string): Promise<boolean> => {
  const asked = ["--literal-pathspecs", "ls-files", "-z", "--", path];
  const shown = await plainGit("git", asked, folder);
  return shown.stdout === `${path}\0`;
};

const findChangedFile = async (
  { path: folder, git: at }: Repository,
  { path, oldPath }: Pick<PullRequestFile, "path" | "oldPath">,
  side: string | undefined,
): Promise<FoundFile | null> => {
  if (side === "new") return findWorktreeFile(folder, path);
  if (side !== "old") return null;
  return findCommittedFile(folder, await findBase(folder, at), oldPath ?? path);
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of these routes. A request with
// "cache-control: no-cache" reads git; any other may get the snapshot the open streams share.
export const changesRoutes = (deps: ChangesDeps) =>
  new Hono()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "a run's changes were not read");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/changes", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const wantsFresh = c.req.header("cache-control") === "no-cache";
      const { body, summary } = await (wantsFresh ? getFreshSnapshot : getCachedSnapshot)(
        deps,
        page,
      );
      const { etag } = summary;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
      return c.body(body, 200, { etag, "content-type": "application/json" });
    })
    // PATH is the file's path in the changes, on either side. Only what they hold is readable here,
    // and the pictures git tracks beside it.
    .get("/runs/:id/changes/:repo/file", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const { repos, repositories } = await getCachedSnapshot(deps, page);
      const repo = c.req.param("repo");
      const path = c.req.query("path") ?? "";
      const at = repositories[repo];
      const changes = repos.find((item) => item.repo === repo);
      if (changes === undefined || at === undefined) return c.text("not found", 404);
      const changed = changes.files.find((file) => file.path === path);
      const isReadable =
        changed !== undefined || (isPicture(path) && (await isTracked(at.path, path)));
      if (!isReadable) return c.text("not found", 404);
      const file = await findChangedFile(
        at,
        changed ?? { path, oldPath: null },
        c.req.query("side"),
      );
      return file === null ? c.text("not found", 404) : replyWithFile(c, path, file);
    });
