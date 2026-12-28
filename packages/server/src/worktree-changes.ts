import { copyFile, mkdtemp, realpath, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Exec, ILogger, Repository } from "@yok/sdk";
import { execWithTimeout } from "@yok/sdk";
import { Hono } from "hono";
import { readStateOrNull } from "./delivery.ts";
import { type PullRequestFile, parseNumstat } from "./pull-request-routes.ts";
import { isFolder, type ReadyRun, requireReadyRun, runGit, type ViewerDeps } from "./viewer.ts";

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

type ChangesDeps = Pick<ViewerDeps, "storage"> & Readonly<{ log: ILogger }>;

const COPY_PREFIX = "yok-changes-";
const COPY_FOLDER = new RegExp(`\\S*${COPY_PREFIX}[^/]+/`, "g");
const GIT_TIMEOUT_MS = 60_000;
// The agent writes the worktree's git config, which can name programs for git to run; these reads
// run as the server, so its hooks and its file monitor stay off.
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
// Asking whether a submodule is dirty runs git inside it, without GIT_ENV's settings.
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

const readBody = async ({ storage, log }: ChangesDeps, page: ReadyRun): Promise<string> => {
  const state = await readStateOrNull(storage, page.run.id);
  const repositories = Object.entries(state?.workspace.repositories ?? {});
  const { cwd } = page.run;
  const read = await Promise.all(
    repositories.map(([repo, at]) => readChanges(repo, at, { cwd, log })),
  );
  return JSON.stringify({ repos: read.filter((changes) => changes !== null) });
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of this route.
export const changesRoutes = (deps: ChangesDeps) => {
  // the read each run has going, which every tab that asks meanwhile shares
  const reads = new Map<string, Promise<string>>();
  return new Hono()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "a run's changes were not read");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/changes", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      const { id } = page.run;
      const reading = reads.get(id) ?? readBody(deps, page).finally(() => reads.delete(id));
      reads.set(id, reading);
      const body = await reading;
      const etag = `"${Bun.hash(body).toString(16)}"`;
      if (c.req.header("if-none-match") === etag) return c.body(null, 304, { etag });
      return c.body(body, 200, { etag, "content-type": "application/json" });
    });
};
