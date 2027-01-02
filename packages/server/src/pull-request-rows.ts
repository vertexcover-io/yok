import { stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { ArtifactRow, Exec, IStorage, Repository } from "@yok/sdk";
import { createGit, execWithTimeout, pullRequestRepo, remoteRepo } from "@yok/sdk";
import {
  type PullRequestCommits,
  PullRequestCommitsSchema,
  PullRequestRepoSchema,
} from "@yok/sdk/internal";
import { readStateOrNull } from "./delivery.ts";
import type { ReadyRun } from "./overview.ts";

// One pull request the run recorded, for the repository picker.
export type PullRequestEntry = Readonly<{
  repo: string;
  folder: string;
  url: string;
  number: number;
  branch: string;
  base: string;
}>;

export type PullRequestFile = Readonly<{
  path: string;
  oldPath: string | null;
  additions: number;
  deletions: number;
}>;

// One commit of the run's branch. message is what follows the title, without the trailers a tool adds.
export type Commit = Readonly<{
  sha: string;
  author: string;
  // when it was committed, which a rebase moves, so that the newest is always the first
  at: string;
  title: string;
  message: string;
}>;

const git = createGit();

export const WORKTREE_GIT_TIMEOUT_MS = 60_000;
// The agent writes the worktree's git config, which can name programs for git to run, and these
// reads run as the server. Its hooks and its file monitor stay off, DIFF (worktree-changes.ts) turns
// off its diff programs and LOG its signature checker. A clean filter still runs: without it, every
// Git LFS file would show as changed.
export const GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
} as const;
export const plainGit = execWithTimeout(WORKTREE_GIT_TIMEOUT_MS, GIT_ENV);

const isSameRepo = (a: string | null | undefined, b: string): boolean =>
  a?.toLowerCase() === b.toLowerCase();

const rowRepo = (row: ArtifactRow): string | undefined =>
  PullRequestRepoSchema.safeParse(row.metadata).data?.repo ?? pullRequestRepo(row.url ?? "");

// The newest pull-request row of the run's repository KEY: the one in the same repo on the git
// host, else the one its name gives, else the one whose name is that repo. An agent types the
// name, so it may hold either. Runs from before yok stored repo read it from the checkout's origin.
export const findPullRequestRow = async (
  rows: readonly ArtifactRow[],
  key: string,
  repository: Repository | undefined,
  cwd: string,
): Promise<ArtifactRow | undefined> => {
  const prs = rows.filter((row) => row.type === "pull-request");
  if (prs.length === 0) return undefined;
  const repo =
    repository === undefined
      ? undefined
      : (repository.repo ?? remoteRepo((await git.remoteUrl(cwd, "origin")) ?? ""));
  const named = prs.findLast((row) => row.name === key);
  if (repo === undefined) return named;
  return (
    prs.findLast((row) => isSameRepo(rowRepo(row), repo)) ??
    named ??
    prs.findLast((row) => isSameRepo(row.name, repo))
  );
};

export const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

// A run's worktree is often removed once its PR merges. The project's own checkout shares its
// commits, and sits at the place in the project that the worktree had in the workspace.
export const gitFolder = async (
  projectDir: string,
  workspaceDir: string,
  worktreeDir: string,
): Promise<string> =>
  (await isFolder(worktreeDir))
    ? worktreeDir
    : resolve(projectDir, relative(workspaceDir, worktreeDir));

export const runGit = async (
  git: Exec,
  folder: string,
  args: readonly string[],
): Promise<string> => {
  const ran = await git("git", args, folder);
  if (ran.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
  }
  return ran.stdout;
};

// git diff --numstat -z prints "ADDED\tDELETED\tPATH\0", or for a rename
// "ADDED\tDELETED\t\0OLD\0NEW\0"; a binary file counts "-" for both.
export const parseNumstat = (output: string): readonly PullRequestFile[] => {
  const fields = output.split("\0");
  const files: PullRequestFile[] = [];
  let at = 0;
  while (at < fields.length - 1) {
    const [added = "", deleted = "", ...rest] = (fields[at] ?? "").split("\t");
    const path = rest.join("\t");
    const renamed = path === "";
    files.push({
      path: renamed ? (fields[at + 2] ?? "") : path,
      oldPath: renamed ? (fields[at + 1] ?? null) : null,
      additions: Number(added) || 0,
      deletions: Number(deleted) || 0,
    });
    at += renamed ? 3 : 1;
  }
  return files;
};

// Each commit ends its five fields with a NUL, which no commit can hold.
const LOG = [
  "log",
  "--no-show-signature",
  "--no-color",
  "--encoding=UTF-8",
  "-z",
  "--format=%H%x00%an%x00%cI%x00%s%x00%b",
] as const;
// a line that starts with a space or a tab goes on with the trailer over it
const TRAILER = /^(?:co-authored-by|signed-off-by|claude-session):.*(?:\n[ \t].*)*$/gim;

export const parseCommits = (output: string): readonly Commit[] => {
  const fields = output.split("\0");
  return Array.from({ length: Math.floor(fields.length / 5) }, (_, index) => {
    const [sha = "", author = "", at = "", title = "", body = ""] = fields.slice(index * 5);
    const message = body
      .replace(TRAILER, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { sha, author, at, title, message };
  });
};

// What HEAD holds and BASE does not, the newest first.
export const readCommits = async (
  folder: string,
  { base, head }: Readonly<{ base: string; head: string }>,
): Promise<readonly Commit[]> =>
  parseCommits(await runGit(plainGit, folder, [...LOG, `${base}..${head}`, "--"]));

const PR_NUMBER = /\/pull\/(\d+)/;

// A pull request with the artifacts row it was read from. commits is that row's metadata: the
// merge base and head the PR tab diffs, or null before the first show stored them.
export type StoredPullRequest = Readonly<{
  entry: PullRequestEntry;
  artifactId: string;
  commits: PullRequestCommits | null;
}>;

// The newest pull-request row of each workspace repository, in the workspace's order.
export const listStoredPullRequests = async (
  { storage }: Readonly<{ storage: IStorage }>,
  page: ReadyRun,
): Promise<readonly StoredPullRequest[]> => {
  const [rows, state] = await Promise.all([
    storage.artifacts.list(page.run.id),
    readStateOrNull(storage, page.run.id),
  ]);
  if (state === null) return [];
  const { workspace } = state;
  const found = await Promise.all(
    Object.entries(workspace.repositories).map(async ([repo, repository]) => {
      const { path, git } = repository;
      const folder = await gitFolder(page.run.cwd, workspace.path, path);
      const row = await findPullRequestRow(rows, repo, repository, folder);
      if (row === undefined || row.url === null) return [];
      const number = Number(PR_NUMBER.exec(row.url)?.[1] ?? 0);
      const commits = PullRequestCommitsSchema.safeParse(row.metadata);
      return [
        {
          entry: {
            repo,
            folder,
            url: row.url,
            number,
            branch: git.branch,
            base: git.baseBranch,
          },
          artifactId: row.id,
          commits: commits.success ? commits.data : null,
        },
      ];
    }),
  );
  return found.flat();
};
