import { realpathSync } from "node:fs";
import { chmod, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Command, InvalidArgumentError, Option } from "@commander-js/extra-typings";
import {
  agentBinary,
  answerClaudeDialogs,
  installPlugin,
  type WorkflowAgent,
  WorkflowAgentSchema,
} from "@yok/core";
import { execWithTimeout, type Result } from "@yok/sdk";
import { isCompiled, VERSION } from "@yok/sdk/internal";
import { fail } from "./client.ts";

// The custom parser replaces the one `.choices()` installs, so it validates the value itself.
const parseAgent = (
  value: string,
  previous: readonly WorkflowAgent[] = [],
): readonly WorkflowAgent[] => {
  const agent = WorkflowAgentSchema.safeParse(value);
  if (!agent.success) {
    throw new InvalidArgumentError(
      `expected ${WorkflowAgentSchema.options.join(" or ")}, got ${value}`,
    );
  }
  return [...previous, agent.data];
};

export const agentOption = (description: string) =>
  new Option("--agent <name>", description).argParser(parseAgent);

const DEV_PLUGIN = "yok-dev loads the plugin from this checkout: start Claude with yok-dev claude";

type Env = Readonly<Record<string, string | undefined>>;

// An agent counts as installed when its CLI is on PATH.
export const agentsOnPath = (env: Env): readonly WorkflowAgent[] =>
  WorkflowAgentSchema.options.filter(
    (agent) => Bun.which(agentBinary(agent, env), { PATH: env.PATH ?? "" }) !== null,
  );

// No agent to move would leave the new binary without a matching plugin, so nothing runs.
export const updateAgents = (
  named: readonly WorkflowAgent[] | undefined,
  env: Env,
): Result<readonly WorkflowAgent[]> => {
  if (named !== undefined) return { ok: true, value: named };
  const found = agentsOnPath(env);
  if (found.length > 0) return { ok: true, value: found };
  return {
    ok: false,
    error: "found no claude, codex or pi on PATH: install one, or name it with --agent",
  };
};

// installPlugin also throws: on a timeout, or on agent output it cannot parse.
const tryInstall = async (agent: WorkflowAgent, env: Env): Promise<Result<string, string>> => {
  const binary = agentBinary(agent, env);
  try {
    return await installPlugin(agent, binary, VERSION, execWithTimeout(120_000), process.cwd());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `${binary} plugin install failed: ${message}` };
  }
};

// Every agent is tried, so one broken agent does not keep the others on the old plugin. Each agent
// writes only its own config, so they run at once; results print in the order named.
export const installAll = async (agents: readonly WorkflowAgent[], env: Env): Promise<number> => {
  const results = await Promise.all(agents.map((agent) => tryInstall(agent, env)));
  for (const result of results) {
    if (result.ok) console.log(result.value);
    else console.error(result.error);
  }
  const failed = agents.filter((_, i) => results[i]?.ok === false);
  if (failed.length === 0) return 0;
  if (agents.length > 1) {
    console.error(
      `the yok plugin did not move for ${failed.join(" and ")}: limit it with --agent NAME`,
    );
  }
  return 1;
};

// Runs start Claude in panes nobody watches, so its one-time dialogs are answered at install.
const answerDialogs = async (env: Env): Promise<void> => {
  const answered = await answerClaudeDialogs({ ...process.env, ...env });
  if (!answered.ok) console.error(`Claude's first-run dialogs stay unanswered: ${answered.error}`);
};

// A bare call that finds no agent is not a failure: install.sh runs it on every machine, and a
// binary without an agent is still a working install.
export const installPlugins = async (
  named: readonly WorkflowAgent[] | undefined,
  env: Env,
): Promise<number> => {
  const agents = named ?? agentsOnPath(env);
  if (agents.length === 0) {
    console.log("No claude, codex or pi found. Install one, then run: yok plugin install");
    return 0;
  }
  if (agents.includes("claude")) await answerDialogs(env);
  return installAll(agents, env);
};

export type PackageManager = "homebrew" | "npm";

// A binary Homebrew or npm put in place is theirs to replace and remove.
export const installedBy = (execPath: string): PackageManager | null => {
  if (execPath.includes("/Cellar/yok/")) return "homebrew";
  if (execPath.includes("/node_modules/@vertexcover/yok-")) return "npm";
  return null;
};

// The two lines install.sh writes. An update runs plugin install in the new binary, so every
// update from any version leaves the shortcut a fresh install leaves. npm and Homebrew make
// yok-remote from their package, and their bin folder is theirs.
export const writeRemoteShortcut = async (execPath: string): Promise<void> => {
  if (installedBy(execPath) !== null) return;
  const shortcut = join(dirname(execPath), "yok-remote");
  await writeFile(shortcut, '#!/bin/sh\nexec "$(dirname "$0")/yok" --remote "$@"\n');
  await chmod(shortcut, 0o755);
};

export const pluginCommand = () =>
  new Command("plugin").description("Manage the yok agent plugin").addCommand(
    new Command("install")
      .description("Install the plugin at this binary's version, or move an installed one to it")
      .addOption(agentOption("claude, codex or pi; repeatable; default: every one found on PATH"))
      .action(async ({ agent }) => {
        if (!isCompiled) return fail(DEV_PLUGIN);
        await writeRemoteShortcut(realpathSync(process.execPath));
        process.exitCode = await installPlugins(agent, process.env);
      }),
  );
