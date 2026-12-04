import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { renderMarkdown, unwrap } from "@yok/core";
import type { Exec, IPullRequests, PullRequest, PullRequestPin, Result, State } from "@yok/sdk";
import { emitRunEvent } from "@yok/sdk";
import { type Context, Hono } from "hono";
import type { Vars } from "./api.ts";
import { readStateOrNull } from "./delivery.ts";
import { type ReadyRun, requireReadyRun, type ViewerDeps } from "./viewer.ts";

export type PullRequestDeps = ViewerDeps &
  Readonly<{
    // env is laid over the server's own env for the gh commands this host runs
    gitHost: (cwd: string, env?: Record<string, string>) => Promise<Result<IPullRequests>>;
    // runs git in a repository's folder
    gitExec: Exec;
    gated: boolean;
  }>;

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

// GET /runs/:id/pull-requests/:repo. With no checkout there is no diff, and mergeBase is null
// when the pull request was never pinned.
export type PullRequestView = Readonly<{
  pr: PullRequest;
  descriptionHtml: string;
  mergeBase: string | null;
  head: string;
  patch: string;
  files: readonly PullRequestFile[];
  checkout: boolean;
}>;

const GITHUB_ONLY = "pull requests are shown for GitHub only";
const PR_NUMBER = /\/pull\/(\d+)/;

// The newest pull-request row of each workspace repository, in the workspace's order.
export const listPullRequests = async (
  deps: PullRequestDeps,
  page: ReadyRun,
): Promise<readonly PullRequestEntry[]> => {
  const [rows, state] = await Promise.all([
    deps.storage.artifacts.list(page.run.id),
    readStateOrNull(deps.storage, page.run.id),
  ]);
  const urls = new Map(
    rows.flatMap((row) =>
      row.type === "pull-request" && row.name !== null && row.url !== null
        ? [[row.name, row.url] as const]
        : [],
    ),
  );
  return Object.entries(state?.workspace.repositories ?? {}).flatMap(([repo, { path, git }]) => {
    const url = urls.get(repo);
    if (url === undefined) return [];
    const number = Number(PR_NUMBER.exec(url)?.[1] ?? 0);
    return [{ repo, folder: path, url, number, branch: git.branch, base: git.baseBranch }];
  });
};

// null on a Bitbucket project, which the PR tab does not show.
const openGitHub = async (deps: PullRequestDeps, page: ReadyRun): Promise<IPullRequests | null> => {
  const host = unwrap(await deps.gitHost(page.run.cwd));
  return host.name === "github" ? host : null;
};

type FoundPullRequest = Readonly<{
  page: ReadyRun;
  host: IPullRequests;
  entry: PullRequestEntry;
  state: State | null;
}>;

const findPullRequest = async (
  c: Context,
  deps: PullRequestDeps,
): Promise<FoundPullRequest | Response> => {
  const page = await requireReadyRun(c, deps);
  if (page instanceof Response) return page;
  const host = await openGitHub(deps, page);
  if (host === null) return c.text(GITHUB_ONLY, 404);
  const entry = (await listPullRequests(deps, page)).find((pr) => pr.repo === c.req.param("repo"));
  if (entry === undefined) return c.text("not found", 404);
  return { page, host, entry, state: await readStateOrNull(deps.storage, page.run.id) };
};

const runGit = async (deps: PullRequestDeps, folder: string, args: readonly string[]) => {
  const ran = await deps.gitExec("git", args, folder);
  if (ran.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${ran.stderr.trim() || `exit ${ran.code}`}`);
  }
  return ran.stdout;
};

const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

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

// The tab diffs the commits pinned on first show. A new head GitHub reports moves the pin once it
// can be fetched; a merge keeps GitHub's head, so the diff stays after the branch is gone.
const pinPullRequest = async (
  deps: PullRequestDeps,
  { page, entry, state }: FoundPullRequest,
  pr: PullRequest,
): Promise<PullRequestPin> => {
  const pinned = state?.pullRequestPins?.[entry.repo];
  if (pinned !== undefined && pinned.url === entry.url && pinned.head === pr.head) return pinned;
  const fetched = await deps.gitExec(
    "git",
    ["fetch", "origin", "--", pr.base, pr.head],
    entry.folder,
  );
  if (fetched.code !== 0 && pinned?.url === entry.url) return pinned;
  if (fetched.code !== 0) throw new Error(`git fetch failed: ${fetched.stderr.trim()}`);
  const mergeBase = (
    await runGit(deps, entry.folder, ["merge-base", `origin/${pr.base}`, pr.head])
  ).trim();
  const pin = { url: entry.url, mergeBase, head: pr.head };
  const run = { id: page.run.id, cwd: page.run.cwd, name: basename(page.runDir) };
  const event = {
    type: "pull-request.pinned",
    source: "viewer",
    payload: { repo: entry.repo, ...pin },
  };
  unwrap(await emitRunEvent(run, event, deps.storage));
  return pin;
};

// createRoot (server.ts) puts hostGuard and requireCaller in front of these routes.
export const pullRequestRoutes = (deps: PullRequestDeps) =>
  new Hono<{ Variables: Vars }>()
    .onError((error, c) => {
      deps.log.warn({ err: error, path: c.req.path }, "reading a pull request failed");
      return c.text(error.message, 502);
    })
    .get("/runs/:id/pull-requests", async (c) => {
      const page = await requireReadyRun(c, deps);
      if (page instanceof Response) return page;
      if ((await openGitHub(deps, page)) === null) return c.text(GITHUB_ONLY, 404);
      return c.json({ pullRequests: await listPullRequests(deps, page) });
    })
    .get("/runs/:id/pull-requests/:repo", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      const pr = unwrap(await found.host.view(found.entry.url));
      const descriptionHtml = renderMarkdown(pr.body);
      if (!(await isFolder(found.entry.folder))) {
        const mergeBase = found.state?.pullRequestPins?.[found.entry.repo]?.mergeBase ?? null;
        const shown: PullRequestView = {
          pr,
          descriptionHtml,
          mergeBase,
          head: pr.head,
          patch: "",
          files: [],
          checkout: false,
        };
        return c.json(shown);
      }
      const pin = await pinPullRequest(deps, found, pr);
      const range = [pin.mergeBase, pin.head];
      const [patch, numstat] = await Promise.all([
        runGit(deps, found.entry.folder, ["diff", "--no-color", "--no-ext-diff", "-M", ...range]),
        runGit(deps, found.entry.folder, ["diff", "--numstat", "-z", "-M", ...range]),
      ]);
      const shown: PullRequestView = {
        pr,
        descriptionHtml,
        mergeBase: pin.mergeBase,
        head: pin.head,
        patch,
        files: parseNumstat(numstat),
        checkout: true,
      };
      return c.json(shown);
    })
    .get("/runs/:id/pull-requests/:repo/file", async (c) => {
      const found = await findPullRequest(c, deps);
      if (found instanceof Response) return found;
      const pin = found.state?.pullRequestPins?.[found.entry.repo];
      const commit = c.req.query("commit") ?? "";
      const path = c.req.query("path") ?? "";
      // only the two commits the tab diffs are readable here
      if (pin === undefined || ![pin.mergeBase, pin.head].includes(commit) || path === "") {
        return c.text("not found", 404);
      }
      const shown = await deps.gitExec("git", ["show", `${commit}:${path}`], found.entry.folder);
      return shown.code === 0 ? c.text(shown.stdout) : c.text("not found", 404);
    });
