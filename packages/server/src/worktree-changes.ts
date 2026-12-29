import { copyFile, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Exec, ILogger, IStorage, Repository } from "@yok/sdk";
import { execWithTimeout } from "@yok/sdk";
import { Hono } from "hono";
import type { SSEStreamingApi } from "hono/streaming";
import { hasRunEnded, readStateOrNull } from "./delivery.ts";
import { findViewedRun, type ReadyRun, requireReadyRun } from "./overview.ts";
import {
  isFolder,
  listStoredPullRequests,
  type PullRequestFile,
  parseNumstat,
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
}>;

type Counts = Readonly<{ files: number; additions: number; deletions: number }>;

// What the stream tells of a repository: how much changed, never the code. counts are those of its
// pull request once the commits of one are stored, else the worktree's; null when neither was read.
// For a pull request that was there before the run, they are what the run changed on it.
export type RepoSummary = Pick<RepoChanges, "repo" | "remote" | "branch" | "base" | "gone"> &
  Readonly<{ unread: boolean; counts: Counts | null }>;

// The stream's "changes" event; etag is the one GET /runs/:id/changes gives with the same reading.
export type ChangesSummary = Readonly<{ etag: string; repos: readonly RepoSummary[] }>;

type ChangesDeps = Pick<ViewerDeps, "storage" | "log">;

const COPY_PREFIX = "yok-changes-";
const COPY_FOLDER = new RegExp(`\\S*${COPY_PREFIX}[^/]+/`, "g");
const GIT_TIMEOUT_MS = 60_000;
const CHANGES_EVERY_MS = 30_000;
const LOOK_EVERY_MS = 1000;
// The agent writes the worktree's git config, which can name programs for git to run, and these
// reads run as the server. Its hooks and its file monitor stay off, and DIFF turns off its diff
// programs. A clean filter still runs: without it, every Git LFS file would show as changed.
const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
} as const;
const plainGit = execWithTimeout(GIT_TIMEOUT_MS, GIT_ENV);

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
): Promise<Pick<RepoChanges, "files" | "patch">> =>
  withIndexCopy(path, async (git) => {
    const base = await findBase(path, at);
    const [patch, numstat] = await Promise.all([
      runGit(git, path, [...DIFF, base]),
      runGit(git, path, [...DIFF, "--numstat", "-z", base]),
    ]);
    return { files: parseNumstat(numstat), patch };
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

// One look at a run: whether it is over, and what besides its files a reading rests on, as text.
const lookAtRun = async ({ storage }: ChangesDeps, { run }: ReadyRun) => {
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

type Reading = Readonly<{ body: string; summary: ChangesSummary }>;

const readRun = async (
  deps: ChangesDeps,
  page: ReadyRun,
  repositories: Readonly<Record<string, Repository>>,
): Promise<Reading> => {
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
  return { body, summary: { etag, repos: summaries.filter((repo) => repo !== null) } };
};

// What the pages open on one run share: the latest reading, the one under way, and the one a
// Refresh waits for because the one under way began before it.
type Shared = {
  pages: number;
  latest: Reading | null;
  // when the latest one began, and what lookAtRun saw then
  begun: Readonly<{ at: number; stamp: string }> | null;
  going: Promise<Reading> | null;
  next: Promise<Reading> | null;
};

const sharedByStorage = new WeakMap<IStorage, Map<string, Shared>>();

const findShared = (storage: IStorage, id: string): Shared => {
  const runs = sharedByStorage.get(storage) ?? new Map<string, Shared>();
  sharedByStorage.set(storage, runs);
  const shared = runs.get(id) ?? { pages: 0, latest: null, begun: null, going: null, next: null };
  runs.set(id, shared);
  return shared;
};

// A reading holds a whole patch, so it goes with the last page that shows it.
const dropUnused = (storage: IStorage, id: string): void => {
  const { pages, going, next } = findShared(storage, id);
  if (pages === 0 && going === null && next === null) sharedByStorage.get(storage)?.delete(id);
};

// The reading under way, else a new one: a run never has two at once.
const beginReading = (deps: ChangesDeps, page: ReadyRun): Promise<Reading> => {
  const { id } = page.run;
  const shared = findShared(deps.storage, id);
  const read = async (): Promise<Reading> => {
    const at = performance.now();
    const { stamp, repositories } = await lookAtRun(deps, page);
    shared.begun = { at, stamp };
    shared.latest = await readRun(deps, page, repositories);
    return shared.latest;
  };
  shared.going ??= read().finally(() => {
    shared.going = null;
    dropUnused(deps.storage, id);
  });
  return shared.going;
};

// Reads git after this call, whatever is under way.
const readAnew = (deps: ChangesDeps, page: ReadyRun): Promise<Reading> => {
  const shared = findShared(deps.storage, page.run.id);
  if (shared.going === null) return beginReading(deps, page);
  shared.next ??= shared.going
    .catch(() => null)
    .then(() => {
      shared.next = null;
      return beginReading(deps, page);
    });
  return shared.next;
};

const readShared = async (deps: ChangesDeps, page: ReadyRun): Promise<Reading> => {
  const { pages, latest } = findShared(deps.storage, page.run.id);
  return pages > 0 && latest !== null ? latest : beginReading(deps, page);
};

// A run that goes on is read again after EVERY ms; one that is over only when what it holds changes.
const isDue = async (deps: ChangesDeps, page: ReadyRun, every: number): Promise<boolean> => {
  const { isOver, stamp } = await lookAtRun(deps, page);
  const { begun, latest } = findShared(deps.storage, page.run.id);
  if (begun === null || begun.stamp !== stamp) return true;
  return (!isOver || latest === null) && performance.now() - begun.at >= every;
};

// Sends a page the "changes" event, in a loop beside the stream's own, so a slow git holds up
// nothing else the stream sends. While no page is open on a run, nothing reads its changes.
export const streamChanges = async (
  stream: SSEStreamingApi,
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
  const shared = findShared(storage, id);
  shared.pages += 1;
  let sent: string | null = null;
  while (!stream.aborted && !stream.closed && !stopping.aborted) {
    try {
      const page = await findViewedRun(storage, id);
      if (page.kind === "ready" && (await isDue(deps, page, changesEveryMs))) {
        await beginReading(deps, page);
      }
    } catch (error) {
      log.warn({ err: error, runId: id }, "a run's changes were not read");
    }
    const data = shared.latest === null ? null : JSON.stringify(shared.latest.summary);
    if (data !== null && data !== sent) await stream.writeSSE({ event: "changes", data });
    sent = data;
    await stream.sleep(pollMs);
  }
  shared.pages -= 1;
  dropUnused(storage, id);
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of this route. A request with
// "cache-control: no-cache" reads git; any other may get the reading the open pages share.
export const changesRoutes = (deps: ChangesDeps) =>
  new Hono()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "a run's changes were not read");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/changes", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const isAnew = c.req.header("cache-control") === "no-cache";
      const { body, summary } = await (isAnew ? readAnew : readShared)(deps, page);
      const { etag } = summary;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
      return c.body(body, 200, { etag, "content-type": "application/json" });
    });
