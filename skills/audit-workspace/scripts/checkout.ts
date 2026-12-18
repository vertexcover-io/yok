#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type CheckoutConfig, loadCheckoutConfig } from "@yok/sdk";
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

// What the audit run's exec node passes: the stage's input and the folder to check out into.
const CheckOutReposInputSchema = AuditWorkspaceInputSchema.extend({ dir: z.string().min(1) });
const RemoveCheckoutsInputSchema = z.strictObject({ dir: z.string().min(1) });

type ExecContext = Readonly<{ cwd: string }>;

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

// The repo NAME inside the project, and the setup its checkout runs: in a multi layout the package
// named NAME gives both, with its own commands.workspaceSetup over workspace.setup.
const findRepo = (
  project: CheckoutConfig,
  name: string,
): Readonly<{ source: string; setup: string | undefined }> => {
  const { config, root } = project;
  const pkg = config.workspace.layout === "multi" ? config.packages[name] : undefined;
  if (pkg === undefined) return { source: root, setup: config.workspace.setup };
  const own = Object.hasOwn(pkg.commands, "workspaceSetup");
  return {
    source: resolve(root, pkg.path),
    setup: own ? pkg.commands.workspaceSetup?.command : config.workspace.setup,
  };
};

// The setup, such as bun install, so the checkout's tests can run.
const runSetup = (path: string, setup: string | undefined): void => {
  if (setup === undefined) return;
  const ran = spawnSync("sh", ["-c", setup], { cwd: path, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`workspace setup failed in ${path}: ${ran.stderr.trim()}`);
};

// Checks BRANCH out detached at DIR/NAME from the repo holding WORKTREE, or from that repo inside
// the project once WORKTREE was removed. Run again, it reuses the checkout it made.
const checkOut = ({
  dir,
  branch,
  repo,
  project,
}: Readonly<{
  dir: string;
  branch: string;
  repo: z.infer<typeof RepoSchema>;
  project: CheckoutConfig;
}>): Checkout => {
  const path = join(dir, repo.name);
  const { source, setup } = findRepo(project, repo.name);
  const repoDir = existsSync(repo.worktreeDir) ? repo.worktreeDir : source;
  if (!existsSync(path)) {
    git(repoDir, ["worktree", "add", "--detach", path, findRef(repoDir, branch)]);
  }
  runSetup(path, setup);
  const base = git(path, ["merge-base", "HEAD", findDefaultBranch(path)]);
  return { name: repo.name, path, base, head: git(path, ["rev-parse", "HEAD"]) };
};

const checkOutAll = async (
  input: z.infer<typeof CheckOutReposInputSchema>,
  projectDir: string,
): Promise<z.infer<typeof AuditWorkspaceOutputSchema>> => {
  const loaded = await loadCheckoutConfig(projectDir);
  if (!loaded.ok) throw new Error(`no project config at ${projectDir}: ${loaded.error}`);
  const dir = resolve(input.dir);
  // one repo at a time: two setups at once would fight over the machine
  const repos = input.repos.map((repo) =>
    checkOut({ dir, branch: input.branch, repo, project: loaded.value }),
  );
  return { repos };
};

// The audit run's audit-workspace node. Its cwd is the audit run's, the project root.
export const checkOutRepos = (input: unknown, context: ExecContext) =>
  checkOutAll(CheckOutReposInputSchema.parse(input), context.cwd);

// The audit run's last node: removes every checkout in DIR, through the repo each came from.
export const removeCheckouts = (input: unknown): { removed: string[] } => {
  const { dir } = RemoveCheckoutsInputSchema.parse(input);
  if (!existsSync(dir)) return { removed: [] };
  const removed = readdirSync(dir).map((name) => {
    const path = join(dir, name);
    const common = resolve(path, git(path, ["rev-parse", "--git-common-dir"]));
    // run from the source repo: git refuses to remove the worktree it runs in
    git(dirname(common), ["--git-dir", common, "worktree", "remove", "--force", path]);
    return name;
  });
  return { removed };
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
  const output = await checkOutAll({ dir, branch, repos }, process.cwd());
  process.stdout.write(`${JSON.stringify(output)}\n`);
};

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
