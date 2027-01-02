import type { Exec, ExecResult } from "./check.ts";
import type { Result } from "./contracts.ts";
import { execWithTimeout } from "./process.ts";

export const HOSTED_REMOTE = /(github\.com|bitbucket\.org)[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/i;
const HOSTED_PR_URL =
  /^https:\/\/(?:github\.com\/([^/]+\/[^/]+)\/pull|bitbucket\.org\/([^/]+\/[^/]+)\/pull-requests)\/\d+/i;

// OWNER/NAME from a git remote's URL, or from a pull request's link; undefined on any other host.
export const remoteRepo = (url: string): string | undefined => HOSTED_REMOTE.exec(url.trim())?.[2];
export const pullRequestRepo = (url: string): string | undefined => {
  const [, github, bitbucket] = HOSTED_PR_URL.exec(url) ?? [];
  return github ?? bitbucket;
};

export type WorktreeEntry = Readonly<{ path: string; branch: string | null }>;

export interface IGit {
  repoRoot(cwd: string): Promise<string | null>;
  commonDir(cwd: string): Promise<string | null>;
  currentBranch(cwd: string): Promise<Result<string>>;
  headSha(cwd: string): Promise<Result<string>>;
  defaultBranch(cwd: string): Promise<string | null>;
  isValidBranchName(cwd: string, name: string): Promise<boolean>;
  branchExists(cwd: string, branch: string): Promise<boolean>;
  isIgnored(cwd: string, path: string): Promise<boolean>;
  hasRemote(cwd: string, remote: string): Promise<boolean>;
  // The remote's URL as it is configured, before any insteadOf rewrite; null when there is none.
  remoteUrl(cwd: string, remote: string): Promise<string | null>;
  remoteHasBranch(cwd: string, remote: string, branch: string): Promise<Result<boolean>>;
  fetch(cwd: string, target: { remote: string; ref: string }): Promise<Result<void>>;
  // Makes BRANCH track UPSTREAM, a remote-tracking branch such as origin/feat-sync.
  setUpstream(cwd: string, branch: string, upstream: string): Promise<Result<void>>;
  // With a base, creates the branch from it; without one, checks the existing branch out.
  addWorktree(
    cwd: string,
    worktree: { path: string; branch: string; base?: string },
  ): Promise<Result<void>>;
  listWorktrees(cwd: string): Promise<Result<readonly WorktreeEntry[]>>;
  removeWorktree(cwd: string, path: string, options?: { force?: boolean }): Promise<Result<void>>;
  clone(cwd: string, url: string, dest: string): Promise<Result<void>>;
  // Fast-forwards the checked-out branch from its upstream; fails rather than merge.
  pullFastForward(cwd: string): Promise<Result<null, string>>;
}

const parseWorktreeBlock = (block: string): WorktreeEntry => {
  const field = (key: string): string | undefined =>
    block
      .split("\n")
      .find((line) => line.startsWith(`${key} `))
      ?.slice(key.length + 1);
  const branch = field("branch");
  return {
    path: field("worktree") ?? "",
    branch: branch ? branch.replace(/^refs\/heads\//, "") : null,
  };
};

export const GIT_TIMEOUT_MS = 10_000;
// A clone or pull that wants a password fails at once instead of asking on a terminal nobody reads.

// Every helper runs one git command and parses its output; a rejected exec (a timeout) never
// throws out of a helper, it just looks like a failed command. Callers leave `exec` out; tests
// pass a fake one.
export const createGit = (
  exec: Exec = execWithTimeout(GIT_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: "0" }),
): IGit => {
  const run = async (cwd: string, args: readonly string[]): Promise<ExecResult> => {
    try {
      return await exec("git", args, cwd);
    } catch (error) {
      // The reason (such as "timed out after 10s") is the only stderr a rejected run has.
      return {
        code: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const branchExists = async (cwd: string, branch: string): Promise<boolean> =>
    (await run(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;

  return {
    repoRoot: async (cwd) => {
      const { code, stdout } = await run(cwd, ["rev-parse", "--show-toplevel"]);
      return code === 0 ? stdout.trim() : null;
    },

    commonDir: async (cwd) => {
      const { code, stdout } = await run(cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]);
      return code === 0 ? stdout.trim() : null;
    },

    currentBranch: async (cwd) => {
      const { code, stdout, stderr } = await run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
      return code === 0 ? { ok: true, value: stdout.trim() } : { ok: false, error: stderr.trim() };
    },

    headSha: async (cwd) => {
      const { code, stdout, stderr } = await run(cwd, ["rev-parse", "HEAD"]);
      return code === 0 ? { ok: true, value: stdout.trim() } : { ok: false, error: stderr.trim() };
    },

    defaultBranch: async (cwd) => {
      const { code, stdout } = await run(cwd, [
        "symbolic-ref",
        "--short",
        "refs/remotes/origin/HEAD",
      ]);
      return code === 0 ? stdout.trim().replace(/^origin\//, "") : null;
    },

    isValidBranchName: async (cwd, name) =>
      (await run(cwd, ["check-ref-format", "--branch", name])).code === 0,

    branchExists,

    isIgnored: async (cwd, path) => (await run(cwd, ["check-ignore", "-q", path])).code === 0,

    hasRemote: async (cwd, remote) => (await run(cwd, ["remote", "get-url", remote])).code === 0,

    remoteUrl: async (cwd, remote) => {
      const { code, stdout } = await run(cwd, ["config", "--get", `remote.${remote}.url`]);
      return code === 0 ? stdout.trim() : null;
    },

    // ls-remote --exit-code exits 2 when nothing matches; any other failure is a real error.
    remoteHasBranch: async (cwd, remote, branch) => {
      const args = ["ls-remote", "--exit-code", "--heads", remote, `refs/heads/${branch}`];
      const { code, stderr } = await run(cwd, args);
      if (code === 0 || code === 2) return { ok: true, value: code === 0 };
      return { ok: false, error: stderr.trim() };
    },

    fetch: async (cwd, target) => {
      // "--" ends the options, so a ref such as "--upload-pack=CMD" can never be read as one.
      const { code, stderr } = await run(cwd, ["fetch", target.remote, "--", target.ref]);
      return code === 0 ? { ok: true, value: undefined } : { ok: false, error: stderr.trim() };
    },

    setUpstream: async (cwd, branch, upstream) => {
      const { code, stderr } = await run(cwd, ["branch", `--set-upstream-to=${upstream}`, branch]);
      return code === 0 ? { ok: true, value: undefined } : { ok: false, error: stderr.trim() };
    },

    // --no-track: git would make a branch started from origin/main track it, and a run pushes to
    // the branch it tracks.
    addWorktree: async (cwd, worktree) => {
      const args =
        worktree.base === undefined
          ? ["worktree", "add", worktree.path, worktree.branch]
          : ["worktree", "add", "--no-track", "-b", worktree.branch, worktree.path, worktree.base];
      const { code, stderr } = await run(cwd, args);
      return code === 0 ? { ok: true, value: undefined } : { ok: false, error: stderr.trim() };
    },

    listWorktrees: async (cwd) => {
      const { code, stdout, stderr } = await run(cwd, ["worktree", "list", "--porcelain"]);
      if (code !== 0) return { ok: false, error: stderr.trim() };
      const blocks = stdout
        .trim()
        .split("\n\n")
        .filter((block) => block !== "");
      return { ok: true, value: blocks.map(parseWorktreeBlock) };
    },

    removeWorktree: async (cwd, path, options) => {
      const force = options?.force === true ? ["--force"] : [];
      const { code, stderr } = await run(cwd, ["worktree", "remove", ...force, path]);
      return code === 0 ? { ok: true, value: undefined } : { ok: false, error: stderr.trim() };
    },

    // "--" stops a URL that starts with "-" from being read as an option.
    clone: async (cwd, url, dest) => {
      const { code, stderr } = await run(cwd, ["clone", "--quiet", "--", url, dest]);
      return code === 0 ? { ok: true, value: undefined } : { ok: false, error: stderr.trim() };
    },

    pullFastForward: async (cwd) => {
      const { code, stderr } = await run(cwd, ["pull", "--ff-only", "--quiet"]);
      return code === 0 ? { ok: true, value: null } : { ok: false, error: stderr.trim() };
    },
  };
};
