import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Command } from "@commander-js/extra-typings";
import { agentBinary, uninstallPlugin, type WorkflowAgent } from "@yok/core";
import { execWithTimeout, spawnInteractive, yokHome } from "@yok/sdk";
import { isCompiled } from "@yok/sdk/internal";
import { fail, runningServer, stopServer, updateWarning } from "./client.ts";
import { agentOption, agentsOnPath, updateAgents } from "./plugin.ts";

const NPM_PACKAGE = "@vertexcover/yok";
const DEV_UPDATE = "yok-dev is this checkout: run git pull";

const DEV_UNINSTALL = "yok-dev is this checkout: there is nothing to uninstall";

// binaryReady: npm put the new release in place, whatever the plugin install did.
export type UpdateOutcome = Readonly<{ code: number; binaryReady: boolean }>;

const failed = (message: string): UpdateOutcome => {
  console.error(message);
  return { code: 1, binaryReady: false };
};

// Only the agents the user named go along: the new binary picks the rest, since it alone knows
// every agent its release supports.
const installPluginWith = (
  binary: string,
  named: readonly WorkflowAgent[] | undefined,
): Promise<number> =>
  spawnInteractive(
    binary,
    ["plugin", "install", ...(named ?? []).flatMap((agent) => ["--agent", agent])],
    { cwd: process.cwd() },
  );

export type UpdateRequest = Readonly<{
  agent: readonly WorkflowAgent[] | undefined;
  preRelease: boolean;
  execPath: string;
}>;

// The update command without the restart warning, which the action prints once the binary is ready.
// npm replaces the binary at execPath, and the plugin install runs in the new one: it knows its own
// version, which this process does not.
export const updateYok = async (
  { agent, preRelease, execPath }: UpdateRequest,
  compiled: boolean = isCompiled,
): Promise<UpdateOutcome> => {
  if (!compiled) return failed(DEV_UPDATE);
  // Checked before npm runs, so no binary moves when there is no plugin to move with it.
  const agents = updateAgents(agent);
  if (!agents.ok) return failed(agents.error);
  const args = ["install", "-g", `${NPM_PACKAGE}@${preRelease ? "next" : "latest"}`];
  const code = await spawnInteractive("npm", args, { cwd: process.cwd() });
  if (code !== 0) return failed(`npm ${args.join(" ")} exited with ${code}`);
  return { code: await installPluginWith(execPath, agent), binaryReady: true };
};

export const updateCommand = () =>
  new Command("update")
    .description(
      "Install the newest yok release from npm, move the plugin to it, and warn when a running server needs a restart",
    )
    .option("--pre-release", "take the newest release of any kind, not only stable")
    .addOption(agentOption("claude, codex or pi; repeatable; default: every one found on PATH"))
    .action(async ({ agent, preRelease }) => {
      const { code, binaryReady } = await updateYok({
        agent,
        preRelease: preRelease === true,
        execPath: realpathSync(process.execPath),
      });
      process.exitCode = code;
      if (!binaryReady) return;
      // The server keeps running the binary it started from. Whatever started it restarts it:
      // a restart from here would take a server away from systemd or the terminal that runs it.
      const running = await runningServer();
      if (running !== null) console.error(updateWarning(running.pid));
    });

// Without a terminal to answer, the plugin stays.
const askYes = async (question: string): Promise<boolean> => {
  if (process.stdin.isTTY !== true) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(question).finally(() => prompt.close());
  return /^y(es)?$/i.test(answer.trim());
};

// An agent that is not installed has no plugin to remove.
const removePlugins = async (): Promise<boolean> => {
  for (const agent of agentsOnPath()) {
    const binary = agentBinary(agent);
    const result = await uninstallPlugin(agent, binary, execWithTimeout(120_000), process.cwd());
    if (!result.ok) {
      fail(result.error);
      return false;
    }
    console.log(result.value);
  }
  return true;
};

const uninstall = async (plugin: boolean | undefined): Promise<void> => {
  const home = yokHome();
  const running = await runningServer(home);
  if (running !== null) {
    await stopServer(running.pid);
    console.log(`stopped the yok server (pid ${running.pid}); its tmux sessions keep running`);
  }
  const withPlugin =
    plugin ?? (await askYes("Also remove the yok plugin from claude, codex and pi? [y/N] "));
  // Stops before yok's data goes, so a failed plugin removal can be run again.
  if (withPlugin && !(await removePlugins())) return;
  // Always ~/.yok, never YOK_HOME: that can point anywhere, even at $HOME.
  const installDir = join(homedir(), ".yok");
  await rm(installDir, { recursive: true, force: true });
  console.log(`removed ${installDir}`);
  if (!withPlugin) console.log("kept the yok plugin");
  console.log(`to remove the yok command: npm rm -g ${NPM_PACKAGE}`);
};

export const uninstallCommand = () =>
  new Command("uninstall")
    .description("Remove yok from this machine; asks whether to remove the agent plugin too")
    .option("--plugin", "also remove the yok plugin from claude, codex and pi, without asking")
    .option("--no-plugin", "keep the yok plugin, without asking")
    .action(async ({ plugin }) => {
      if (!isCompiled) return fail(DEV_UNINSTALL);
      await uninstall(plugin).catch((error: unknown) =>
        fail(error instanceof Error ? error : String(error)),
      );
    });
