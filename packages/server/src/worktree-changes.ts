import { copyFile, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Exec, ILogger, Repository } from "@yok/sdk";
import { execWithTimeout } from "@yok/sdk";
import type { PullRequestCommits } from "@yok/sdk/internal";
import { Hono } from "hono";
import { hasRunEnded, readStateOrNull } from "./delivery.ts";
import { type Changes, readChanges as readMoves } from "./follow-lines.ts";
import type { LiveStream } from "./live-stream.ts";
import { findViewedRun, type ReadyRun, requireReadyRun } from "./overview.ts";
import {
  type Commit,
  GIT_ENV,
  isFolder,
  listStoredPullRequests,
  type PullRequestFile,
  parseNumstat,
  plainGit,
  readCommits,
  runGit,
  type StoredPullRequest,
  WORKTREE_GIT_TIMEOUT_MS,
} from "./pull-request-rows.ts";
import type { ViewerDeps } from "./viewer.ts";

// How the code here stands to its pull request.
export type PullDrift = Readonly<{
  // the pull request's newest commit, as it was last fetched
  head: string;
  // the newest commit that is both here and on GitHub
  pushed: string;
  // how many of the pull request's commits are not here
  behind: number;
  // the files the run or the pull request changed that are not on GitHub as they are here
  notPushed: readonly string[];
  // each file that differs from HEAD by its name there, with how its lines moved: a Changes map
  moves: readonly (readonly [string, NonNullable<ReturnType<Changes["get"]>>])[];
}>;

export type RepoChanges = Readonly<{
  // the repository's key in the run's workspace
  repo: string;
  // OWNER/NAME on its git host; null for a run that did not store it
  remote: string | null;
  branch: string;
  base: string;
  // the commit the patch starts from, and the one it ends at: null for the files on disk. Both are
  // null when there is no patch.
  mergeBase: string | null;
  head: string | null;
  // the worktree's folder is not there any more, nor a pull request's commits in its place
  gone: boolean;
  pull: PullDrift | null;
  // git could not compare the code here with its pull request, so nothing is known of what is pushed
  pullUnread: boolean;
  // why git could not read the changes, or null
  error: string | null;
  files: readonly PullRequestFile[];
  // how many lines each of the files has now; a deleted one is not in it
  lineCounts: Readonly<Record<string, number>>;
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
  Readonly<{
    unread: boolean;
    counts: Counts | null;
    // the ETag of GET /runs/:id/code/:repo/changes, which is another once anything in it changed; null
    // for a repository with no changes to show there
    version: string | null;
  }>;

// What GET /runs/:id/changes and the stream's "changes" event say; etag changes with anything in repos.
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
export const withIndexCopy = async <T>(
  folder: string,
  read: (git: Exec, env: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T> => {
  const temp = await mkdtemp(join(tmpdir(), COPY_PREFIX));
  try {
    const copy = join(temp, "index");
    const shown = await runGit(plainGit, folder, ["rev-parse", "--git-path", "index"]);
    const index = resolve(folder, shown.trim());
    const { atime, mtime } = await stat(index);
    await copyFile(index, copy);
    await utimes(copy, atime, mtime);
    const env = { ...GIT_ENV, GIT_INDEX_FILE: copy };
    const git = execWithTimeout(WORKTREE_GIT_TIMEOUT_MS, env);
    const skipped = (await listEmptyRepositories(git, folder)).map(
      (path) => `:(exclude,literal)${path}`,
    );
    await runGit(git, folder, ["add", "--intent-to-add", "--", ".", ...skipped]);
    return await read(git, env);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};

// Where the code of a run's repository is: its worktree, or with that gone the last commits of its pull
// request, which the project's own checkout holds. commit is null for the files on disk.
export type CodeHere = Readonly<{
  folder: string;
  commit: string | null;
  mergeBase: string;
  pull: PullRequestCommits | null;
}>;

// Where the branch left its base, as a pull request would diff it; the commit the workspace started
// from when the base is not on origin.
const findBase = async (
  folder: string,
  { baseBranch, startSha }: Repository["git"],
): Promise<string> => {
  const found = await plainGit("git", ["merge-base", "HEAD", `origin/${baseBranch}`], folder);
  return found.code === 0 ? found.stdout.trim() : startSha;
};

// Once a merge commit has brought the branch into its base, git finds HEAD itself as the place where
// it left. The pull request still knows the place, as long as HEAD is one of its commits.
const findWorktreeBase = async (
  folder: string,
  at: Repository["git"],
  pull: PullRequestCommits | null,
): Promise<string> => {
  const base = await findBase(folder, at);
  if (pull === null || base === pull.mergeBase) return base;
  const isAncestor = async (older: string, newer: string): Promise<boolean> =>
    (await plainGit("git", ["merge-base", "--is-ancestor", older, newer], folder)).code === 0;
  const found = await Promise.all([
    isAncestor("HEAD", base),
    isAncestor(pull.mergeBase, "HEAD"),
    isAncestor("HEAD", pull.head),
  ]);
  return found.every(Boolean) ? pull.mergeBase : base;
};

// The prefixes are named because a person's git config can change them, and the page reads them.
// What a run left uncommitted inside a submodule is no change of this repository's.
export const DIFF = [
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

// A repository the run works on in the project's own folder, a linked worktree or not, is no worktree
// of the run's, and may hold a person's own edits.
const findCode = async (
  { path, git: at }: Repository,
  stored: StoredPullRequest | undefined,
  cwd: string,
): Promise<CodeHere | null> => {
  const commits = stored?.commits ?? null;
  const isWorktree = (await classifyFolder(path)) === "worktree";
  if (isWorktree && (await realpath(path)) !== (await realpath(cwd).catch(() => null))) {
    const mergeBase = await findWorktreeBase(path, at, commits);
    return { folder: path, commit: null, mergeBase, pull: commits };
  }
  if (commits === null || !(await isFolder(stored?.entry.folder ?? ""))) return null;
  return {
    folder: stored?.entry.folder ?? "",
    commit: commits.head,
    mergeBase: commits.mergeBase,
    pull: commits,
  };
};

// Reads with a git that sees the files on disk as its index has them, new ones included; a commit
// needs no index.
export const withCode = <T>(
  { folder, commit }: CodeHere,
  read: (git: Exec, range: (from: string) => readonly string[]) => Promise<T>,
): Promise<T> =>
  commit === null
    ? withIndexCopy(folder, (git) => read(git, (from) => [from]))
    : read(plainGit, (from) => [from, commit]);

// The names of moved lines are read, so a person's git config must not quote or rename them.
export const MOVES = ["-c", "core.quotePath=false", ...DIFF, "-U0"] as const;

const readDrift = async (
  git: Exec,
  { folder, mergeBase }: CodeHere,
  { branch }: Repository["git"],
  pull: PullRequestCommits,
): Promise<PullDrift> => {
  const { head } = pull;
  // the agent's own push moves these, long before the page asks GitHub again
  const refs = await Promise.all(
    ["@{upstream}", `origin/${branch}`].map((ref) =>
      git("git", ["rev-parse", "--verify", "--quiet", ref], folder),
    ),
  );
  const onGitHub = refs.flatMap(({ code, stdout }) => (code === 0 ? [stdout.trim()] : []));
  const found = await runGit(git, folder, ["merge-base", "HEAD", head, ...onGitHub]);
  const pushed = found.trim();
  const list = async (...range: readonly string[]): Promise<readonly string[]> =>
    (await runGit(git, folder, [...DIFF, "--name-only", "-z", ...range]))
      .split("\0")
      .filter((name) => name !== "");
  const [behind, sincePush, sinceHead, here, inPull, moves] = await Promise.all([
    // a commit that a rebase made again here is not missing
    runGit(git, folder, ["rev-list", "--count", "--cherry-pick", "--right-only", `HEAD...${head}`]),
    list(pushed),
    list(head),
    // under both names: a rename taken back leaves only the old one in the list since the push
    list("--no-renames", mergeBase),
    list("--no-renames", pull.mergeBase, head),
    runGit(git, folder, [...MOVES, head]),
  ]);
  // A teammate's push is no work of this run's, nor is what main brought in with a merge or a rebase.
  const isDifferent = new Set(sinceHead);
  const isOurs = new Set([...here, ...inPull]);
  return {
    head,
    pushed,
    behind: Number(behind),
    notPushed: sincePush.filter((name) => isDifferent.has(name) && isOurs.has(name)),
    moves: [...readMoves(moves)],
  };
};

type CodeRead = Pick<
  RepoChanges,
  | "mergeBase"
  | "head"
  | "files"
  | "lineCounts"
  | "patch"
  | "commits"
  | "uncommitted"
  | "pull"
  | "pullUnread"
>;

// git's own name for a tree with nothing in it: beside it, every line of a file is an added one.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const countLines = async (
  git: Exec,
  folder: string,
  { files, head }: Readonly<{ files: readonly PullRequestFile[]; head: string | null }>,
): Promise<RepoChanges["lineCounts"]> => {
  if (files.length === 0) return {};
  const range = head === null ? [EMPTY_TREE] : [EMPTY_TREE, head];
  const paths = files.map(({ path }) => `:(top,literal)${path}`);
  const shown = await runGit(git, folder, [...DIFF, "--numstat", "-z", ...range, "--", ...paths]);
  return Object.fromEntries(parseNumstat(shown).map(({ path, additions }) => [path, additions]));
};

const readCommitted = async ({ folder, mergeBase }: CodeHere, head: string): Promise<CodeRead> => {
  const range = [mergeBase, head];
  const [patch, numstat, commits] = await Promise.all([
    runGit(plainGit, folder, [...DIFF, ...range]),
    runGit(plainGit, folder, [...DIFF, "--numstat", "-z", ...range]),
    readCommits(folder, { base: mergeBase, head }),
  ]);
  const pull = { head, pushed: head, behind: 0, notPushed: [], moves: [] };
  const files = parseNumstat(numstat);
  const lineCounts = await countLines(plainGit, folder, { files, head });
  const read = { mergeBase, head, files, lineCounts, patch, commits, pull };
  return { ...read, uncommitted: 0, pullUnread: false };
};

const readOnDisk = (code: CodeHere, at: Repository["git"], log: ILogger): Promise<CodeRead> =>
  withIndexCopy(code.folder, async (git) => {
    const { folder: path, mergeBase: base, pull: stored } = code;
    const commits = await readCommits(path, { base, head: "HEAD" });
    const [patch, numstat, pull, sinceHead] = await Promise.all([
      runGit(git, path, [...DIFF, base]),
      runGit(git, path, [...DIFF, "--numstat", "-z", base]),
      // git may have dropped a teammate's commit that no branch here holds
      stored === null
        ? null
        : readDrift(git, code, at, stored).catch((error: unknown) => {
            log.warn({ err: error, path }, "a worktree was not compared with its pull request");
            return null;
          }),
      // with no commit of its own the branch is still at its base, whose diff says it already
      commits.length === 0 ? null : runGit(git, path, [...DIFF, "--numstat", "-z", "HEAD"]),
    ]);
    const files = parseNumstat(numstat);
    const uncommitted = sinceHead === null ? files.length : parseNumstat(sinceHead).length;
    const pullUnread = stored !== null && pull === null;
    const lineCounts = await countLines(git, path, { files, head: null });
    const read = { mergeBase: base, head: null, files, lineCounts, patch, commits, pull };
    return { ...read, uncommitted, pullUnread };
  });

// changes: null for a repository with no code of the run's to show, nor one that is gone. code: null
// when there is none to read, or git could not read it.
const readChanges = async (
  repo: string,
  repository: Repository,
  {
    stored,
    cwd,
    log,
  }: Readonly<{ stored: StoredPullRequest | undefined; cwd: string; log: ILogger }>,
): Promise<Readonly<{ changes: RepoChanges | null; code: CodeHere | null }>> => {
  const { path, repo: remote, git: at } = repository;
  const about = {
    repo,
    remote: remote ?? null,
    branch: at.branch,
    base: at.baseBranch,
    mergeBase: null,
    head: null,
    gone: false,
    pull: null,
    pullUnread: false,
    error: null,
    files: [],
    lineCounts: {},
    patch: "",
    commits: [],
    uncommitted: 0,
  };
  try {
    const code = await findCode(repository, stored, cwd);
    if (code === null) {
      const isGone = (await classifyFolder(path)) === "gone";
      return { changes: isGone ? { ...about, gone: true } : null, code };
    }
    const read =
      code.commit === null ? readOnDisk(code, at, log) : readCommitted(code, code.commit);
    return { changes: { ...about, ...(await read) }, code };
  } catch (error) {
    log.warn({ err: error, path }, "a repository's changes were not read");
    const message = error instanceof Error ? error.message : String(error);
    // git names the index's copy, whose folder is another on each read and would change the ETag
    return { changes: { ...about, error: message.replace(COPY_FOLDER, "") }, code: null };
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

type CodeByRepo = ReadonlyMap<string, CodeHere>;
type ChangesSnapshot = Readonly<{
  summary: ChangesSummary;
  // the RepoChanges of each repository that has some, as JSON
  bodies: ReadonlyMap<string, string>;
  code: CodeByRepo;
}>;

const hashTag = (text: string): string => `"${Bun.hash(text).toString(16)}"`;

const mapCode = (found: readonly (readonly [string, CodeHere | null])[]): CodeByRepo =>
  new Map(found.flatMap(([repo, code]) => (code === null ? [] : [[repo, code] as const])));

const buildSnapshot = async (
  deps: ChangesDeps,
  page: ReadyRun,
  repositories: Readonly<Record<string, Repository>>,
): Promise<ChangesSnapshot> => {
  const { log } = deps;
  const { cwd } = page.run;
  const stored = await listStoredPullRequests(deps, page);
  const pullOf = new Map(stored.map((pull) => [pull.entry.repo, pull]));
  const found = await Promise.all(
    Object.entries(repositories).map(async ([repo, at]) => ({
      repo,
      ...(await readChanges(repo, at, { stored: pullOf.get(repo), cwd, log })),
    })),
  );
  const read = found.flatMap(({ changes }) => (changes === null ? [] : [changes]));
  const bodies = new Map(read.map((changes) => [changes.repo, JSON.stringify(changes)]));
  const summaries = await Promise.all(
    Object.entries(repositories).map(async ([repo, at]): Promise<RepoSummary | null> => {
      const changes = read.find((item) => item.repo === repo);
      const pull = stored.find(({ entry }) => entry.repo === repo);
      if (changes === undefined && pull === undefined) return null;
      const { gone = false, error = null, files = [] } = changes ?? {};
      const isRead = changes !== undefined && !gone && error === null;
      const isOnDisk = isRead && changes.head === null;
      const inPull =
        pull === undefined ? null : await countPullRequest(pull, at, { isRead: isOnDisk, log });
      const body = bodies.get(repo);
      return {
        repo,
        remote: at.repo ?? null,
        branch: at.git.branch,
        base: at.git.baseBranch,
        gone,
        unread: error !== null,
        counts: inPull ?? (isRead ? countFiles(files) : null),
        version: body === undefined ? null : hashTag(body),
      };
    }),
  );
  const repos = summaries.filter((repo) => repo !== null);
  const code = mapCode(found.map(({ repo, code }) => [repo, code]));
  return { summary: { etag: hashTag(JSON.stringify(repos)), repos }, bodies, code };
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

// The refresh in flight, else a new one: a run never has two at once. A reading that finds nothing
// new keeps the snapshot, so a stream that holds an older one knows that a page may have read others
// since, even when the code is back as it was.
const refreshSnapshot = (deps: ChangesDeps, page: ReadyRun): Promise<ChangesSnapshot> => {
  const { id } = page.run;
  const cache = findCache(id);
  const refresh = async (): Promise<ChangesSnapshot> => {
    const startedAt = performance.now();
    const { stamp, repositories } = await inspectRun(deps, page);
    cache.lastRefresh = { startedAt, stamp };
    const next = await buildSnapshot(deps, page, repositories);
    if (cache.snapshot?.summary.etag !== next.summary.etag) cache.snapshot = next;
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
  const sleep = deps.makeLoopSleep?.() ?? Bun.sleep;
  const cache = findCache(id);
  cache.openStreams += 1;
  let sent: ChangesSnapshot | null = null;
  while (!stream.isClosed() && !stopping.aborted) {
    try {
      const page = await findViewedRun(storage, id);
      if (page.kind === "ready" && (await needsRefresh(deps, page, changesEveryMs))) {
        await refreshSnapshot(deps, page);
      }
    } catch (error) {
      log.warn({ err: error, runId: id }, "a run's changes were not read");
    }
    const { snapshot } = cache;
    if (snapshot !== null && snapshot !== sent) {
      await stream.send("changes", JSON.stringify(snapshot.summary));
    }
    sent = snapshot;
    await sleep(pollMs);
  }
  cache.openStreams -= 1;
  evictIfUnused(id);
};

// Where the code of each of a run's repositories is now.
export const locateCode = async (
  { storage }: Pick<ChangesDeps, "storage">,
  page: ReadyRun,
): Promise<CodeByRepo> => {
  const [stored, state] = await Promise.all([
    listStoredPullRequests({ storage }, page),
    readStateOrNull(storage, page.run.id),
  ]);
  const found = await Promise.all(
    Object.entries(state?.workspace.repositories ?? {}).map(async ([repo, repository]) => {
      const pull = stored.find(({ entry }) => entry.repo === repo);
      return [repo, await findCode(repository, pull, page.run.cwd).catch(() => null)] as const;
    }),
  );
  return mapCode(found);
};

export type LocatedCode = Readonly<{ code: CodeByRepo; state: string }>;

// The same, from the reading the open pages share, with a name for its state that changes with it. With
// no such reading the code is located anew, under a name of its own. The stream asks every second.
export const locateShownCode = async (
  deps: Pick<ChangesDeps, "storage">,
  page: ReadyRun,
): Promise<LocatedCode> => {
  const snapshot = cacheByRun.get(page.run.id)?.snapshot ?? null;
  if (snapshot !== null) return { code: snapshot.code, state: snapshot.summary.etag };
  return { code: await locateCode(deps, page), state: crypto.randomUUID() };
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of these routes. Asking for the list
// with "cache-control: no-cache" reads git; any other request may get the snapshot the open streams share.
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
      const { summary } = await (wantsFresh ? getFreshSnapshot : getCachedSnapshot)(deps, page);
      const { etag } = summary;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
      return c.json(summary, 200, { etag });
    })
    .get("/runs/:id/code/:repo/changes", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const { bodies } = await getCachedSnapshot(deps, page);
      const body = bodies.get(c.req.param("repo"));
      if (body === undefined) return c.text("This run's code is gone.", 404);
      return c.body(body, 200, { etag: hashTag(body), "content-type": "application/json" });
    });
