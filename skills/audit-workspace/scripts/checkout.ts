#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "@yok/sdk";
import * as z from "zod";

const RepoSchema = z.strictObject({ name: z.string().min(1), worktreeDir: z.string().min(1) });
export const AuditWorkspaceInputSchema = z.strictObject({
  branch: z.string().min(1),
  repos: z.array(RepoSchema).min(1),
});

const CheckoutSchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  // where the run's branch left origin's default branch
  base: z.string().min(1),
  head: z.string().min(1),
});
export type Checkout = z.infer<typeof CheckoutSchema>;
export const AuditWorkspaceOutputSchema = z.strictObject({ repos: z.array(CheckoutSchema).min(1) });

export const schemas = {
  "audit-workspace.input.v1": AuditWorkspaceInputSchema,
  "audit-workspace.output.v1": AuditWorkspaceOutputSchema,
};

const git = (cwd: string, args: readonly string[]): string => {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (ran.error !== undefined) {
    throw new Error(`git ${args.join(" ")} could not run in ${cwd}: ${ran.error.message}`);
  }
  if (ran.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${ran.stderr.trim()}`);
  }
  return ran.stdout.trim();
};

// origin's default branch as origin/HEAD names it, origin/main when the clone never recorded one
const findDefaultBranch = (cwd: string): string => {
  const ran = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd,
    encoding: "utf8",
  });
  return ran.status === 0 ? ran.stdout.trim() : "origin/main";
};

// BRANCH, or origin/BRANCH once the local branch was deleted after its merge.
const findRef = (cwd: string, branch: string): string => {
  const local = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd,
  });
  return local.status === 0 ? branch : `origin/${branch}`;
};

// The project's workspace.setup, such as bun install, so the checkout's tests can run.
const runSetup = async (path: string): Promise<void> => {
  const config = await loadConfig(path);
  const setup = config.ok ? config.value.workspace.setup : undefined;
  if (setup === undefined) return;
  const ran = spawnSync("sh", ["-c", setup], { cwd: path, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`workspace setup failed in ${path}: ${ran.stderr.trim()}`);
};

// Checks BRANCH out detached at DIR/NAME from the repo holding WORKTREE, or from PROJECT_DIR once
// WORKTREE was removed: in a mono layout that is the same repo. Run again, it reuses the checkout
// it made.
export const checkOut = async ({
  dir,
  branch,
  repo,
  projectDir,
}: Readonly<{
  dir: string;
  branch: string;
  repo: z.infer<typeof RepoSchema>;
  projectDir: string;
}>): Promise<Checkout> => {
  const path = join(dir, repo.name);
  const repoDir = existsSync(repo.worktreeDir) ? repo.worktreeDir : projectDir;
  if (!existsSync(path)) {
    git(repoDir, ["worktree", "add", "--detach", path, findRef(repoDir, branch)]);
  }
  await runSetup(path);
  const base = git(path, ["merge-base", "HEAD", findDefaultBranch(path)]);
  return { name: repo.name, path, base, head: git(path, ["rev-parse", "HEAD"]) };
};

const USAGE = "usage: checkout --dir DIR --branch BRANCH --repo NAME=WORKTREE [--repo …]\n";

export const main = async (argv: readonly string[]): Promise<void> => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      dir: { type: "string" },
      branch: { type: "string" },
      repo: { type: "string", multiple: true },
    },
  });
  const { dir, branch, repo = [] } = values;
  if (dir === undefined || branch === undefined || repo.length === 0) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  const repos = repo.map((entry) => {
    const [name = "", worktreeDir = ""] = entry.split("=");
    return RepoSchema.parse({ name, worktreeDir });
  });
  const checkouts: Checkout[] = [];
  for (const each of repos) {
    checkouts.push(
      await checkOut({ dir: resolve(dir), branch, repo: each, projectDir: process.cwd() }),
    );
  }
  process.stdout.write(`${JSON.stringify({ repos: checkouts })}\n`);
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
