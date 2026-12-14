import { existsSync } from "node:fs";
import { appendFile, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command, Option } from "@commander-js/extra-typings";
import { type DoctorReport, runDoctor, type WorkflowAgent } from "@yok/core";
import {
  type ConfigError,
  createGit,
  type IGit,
  type LoadedConfig,
  loadConfigFile,
  type Result,
  readIfExists,
  spawn,
  stopRunningOnSignal,
} from "@yok/sdk";
import { runtimeChecks, startError } from "@yok/server";
import type { YokClient } from "@yok/server/client";
import { cliLog, commandLog, fail, resolveClient } from "./client.ts";
import { localTarget, printWarnings, showStartedRun } from "./run.ts";

// The names loadConfigFile looks for, in its order.
const CONFIG_FILES = [
  "orchestrate.config.yaml",
  "orchestrate.config.yml",
  "orchestrate.config.json",
] as const;

// The shipped setup workflow each agent runs; the agent is fixed per workflow. An agent with no
// setup workflow, such as pi, is not one init offers.
const SETUP_WORKFLOWS = {
  claude: "setup",
  codex: "setup-codex",
} as const satisfies Partial<Record<WorkflowAgent, string>>;
type SetupAgent = keyof typeof SETUP_WORKFLOWS;
const SETUP_AGENTS = ["claude", "codex"] as const satisfies readonly SetupAgent[];

// The doctor rows init makes pass by writing the starter files; any other failed row stops it.
const INIT_FIXES: readonly string[] = ["orchestrate-config", "yok-gitignored"];

type DoctorRows = DoctorReport["results"];

// On status, never on the report's failed list: summarize has already capped an optional row's
// fail to a warning there, and a warning never stops init.
export const blockingRows = (report: DoctorReport): DoctorRows =>
  report.results.filter((row) => row.status === "fail" && !INIT_FIXES.includes(row.name));

type ConfigAction = Readonly<
  | { action: "keep" }
  | { action: "write"; file: string }
  | { action: "ask"; file: string; problem: string }
  | { action: "stop"; problem: string }
>;

// keep: a config that loads, which the setup run builds on; write: there is none; ask: a lone
// file that does not load, which only the person may replace; stop: several files, where
// replacing one could leave the folder still not loading.
export const configAction = (
  loaded: Result<LoadedConfig, ConfigError>,
  present: readonly string[],
): ConfigAction => {
  if (loaded.ok) return { action: "keep" };
  if (loaded.error.code === "CONFIG_MISSING") return { action: "write", file: CONFIG_FILES[0] };
  const [file] = present;
  const problem = loaded.error.message;
  return present.length === 1 && file !== undefined
    ? { action: "ask", file, problem }
    : { action: "stop", problem };
};

export const starterConfig = (
  baseBranch: string | null,
  file: string = CONFIG_FILES[0],
): string => {
  const workspace = { layout: "mono", ...(baseBranch === null ? {} : { baseBranch }) };
  const config = { version: 2, workspace };
  const text = file.endsWith(".json")
    ? JSON.stringify(config, null, 2)
    : Bun.YAML.stringify(config, null, 2);
  return `${text}\n`;
};

// origin's default branch; with origin but no known default, none, since the branch checked out
// may be a feature branch; with no remote, the branch checked out. A repo with no commit has none.
export const pickBaseBranch = async (git: IGit, root: string): Promise<string | null> => {
  const remote = await git.defaultBranch(root);
  if (remote !== null) return remote;
  if (await git.hasRemote(root, "origin")) return null;
  const current = await git.currentBranch(root);
  return current.ok && current.value !== "HEAD" ? current.value : null;
};

// Run output, and the worktrees a task run creates at the starter config's default path; the
// workspace step refuses a worktree folder git does not ignore.
const RUN_FOLDERS = [".yok/", ".worktrees/"] as const;

// Only the root .gitignore reaches a teammate's clone; a global or .git/info/exclude rule stays
// on this machine. -v names the rule that decided, and a "!" rule un-ignores.
const gitignoreIgnores = async (root: string, folder: string): Promise<boolean> => {
  const probe = `${folder}probe`;
  const { code, stdout } = await spawn("git", ["check-ignore", "-v", probe], { cwd: root });
  return code === 0 && /^\.gitignore:\d+:[^!]/.test(stdout);
};

export const ignoreRunFolders = async (root: string): Promise<void> => {
  const ignored = await Promise.all(RUN_FOLDERS.map((folder) => gitignoreIgnores(root, folder)));
  const missing = RUN_FOLDERS.filter((_, i) => !ignored[i]);
  if (missing.length === 0) return;
  const path = join(root, ".gitignore");
  const text = (await readIfExists(path)) ?? "";
  const gap = text === "" || text.endsWith("\n") ? "" : "\n";
  await appendFile(path, `${gap}${missing.join("\n")}\n`);
};

// With no terminal there is nobody to answer, so the config stays as it is.
export const confirmReplace = async (
  file: string,
  problem: string,
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
): Promise<boolean> => {
  console.error(`${file} does not load: ${problem}`);
  if (input.isTTY !== true) return false;
  const prompt = createInterface({ input, output: process.stderr });
  const answer = await prompt.question(
    `Replace ${file} with a starter config and run setup? [y/N] `,
  );
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
};

// A repository can point a file init writes at any path on this machine; init writes only to
// regular files it can see.
export const symlinkedFiles = async (root: string): Promise<readonly string[]> => {
  const names = [...CONFIG_FILES, ".gitignore"];
  const linked = await Promise.all(
    names.map(async (name) => (await lstat(join(root, name)).catch(() => null))?.isSymbolicLink()),
  );
  return names.filter((_, i) => linked[i] === true);
};

type RunTarget = Extract<Awaited<ReturnType<typeof localTarget>>, { ok: true }>["value"];
type SetupTarget = Readonly<{ client: YokClient; target: RunTarget }>;

// Resolved before init writes anything, so a project it cannot name leaves the checkout as it was.
const setupTarget = async (
  cwd: string,
  agent: SetupAgent,
  project: string | undefined,
): Promise<Result<SetupTarget>> => {
  const client = await resolveClient(false, "stop");
  const target = await localTarget(client, {
    workflow: SETUP_WORKFLOWS[agent],
    opts: { input: {}, ...(project === undefined ? {} : { project }) },
    cwd,
  });
  return target.ok ? { ok: true, value: { client, target: target.value } } : target;
};

const startSetupRun = async (
  { client, target }: SetupTarget,
  cwd: string,
  flags: Readonly<{ open: boolean; attach: boolean }>,
): Promise<void> => {
  const log = commandLog("init");
  const result = await client.run({ ...target, inputs: {}, policies: {} });
  if (!result.ok) return fail(startError(result.error));
  log.info({ runId: result.value.run.id, cwd }, "setup run started");
  printWarnings(result.value.warnings);
  await showStartedRun(result.value, flags, cwd, log);
};

export const initCommand = () =>
  new Command("init")
    .description("Set this project up for yok: write a starter config, then start the setup run")
    .option("--no-attach", "do not attach to the setup session's terminal once it starts")
    .option("--no-open", "do not open the setup run's page in the browser")
    .option(
      "--project <name>",
      "the project this checkout is registered as, when its folder name cannot name one",
    )
    .addOption(
      new Option("--agent <agent>", "the agent the setup run works on")
        .choices(SETUP_AGENTS)
        .default("claude" as const),
    )
    .action(async (opts) => {
      stopRunningOnSignal();
      const cwd = process.cwd();
      const git = createGit();
      const root = await git.repoRoot(cwd);
      if (root === null) return fail("not inside a git repository: run git init, then yok init");

      // Machine rows only: compiling a workflow loads the very config the redo question is
      // about. The server's check at launch adds the setup workflow's own rows.
      const report = await runDoctor({
        cwd: root,
        extraChecks: runtimeChecks(opts.agent),
        log: cliLog(),
      });
      const blockers = blockingRows(report);
      if (blockers.length > 0) {
        for (const row of blockers) {
          console.error(`${row.name}: ${row.detail}`);
          for (const fix of row.fix) console.error(`  fix: ${fix}`);
        }
        return fail(
          "yok init stopped before writing anything: fix the rows above, then run it again",
        );
      }

      const linked = await symlinkedFiles(root);
      if (linked.length > 0) {
        return fail(
          `${linked.join(", ")}: a symbolic link; yok init writes only regular files. Replace it with a regular file, then run yok init again`,
        );
      }

      const loaded = await loadConfigFile(root);
      const present = CONFIG_FILES.filter((name) => existsSync(join(root, name)));
      const plan = configAction(loaded, present);
      if (plan.action === "stop") {
        console.error(plan.problem);
        return fail("stopped: no file was changed; leave one config file, then run yok init again");
      }
      if (plan.action === "ask" && !(await confirmReplace(plan.file, plan.problem))) {
        return fail("stopped: no file was changed");
      }
      const target = await setupTarget(cwd, opts.agent, opts.project);
      if (!target.ok) return fail(`${target.error}; no file was changed`);
      if (plan.action !== "keep") {
        const text = starterConfig(await pickBaseBranch(git, root), plan.file);
        await writeFile(join(root, plan.file), text);
      }
      await ignoreRunFolders(root);
      await startSetupRun(target.value, cwd, opts);
    });
