import { Command } from "@commander-js/extra-typings";
import {
  agentBinary,
  claudeArgs,
  installedPiPluginArgs,
  piPluginRoot,
  type WorkflowAgent,
} from "@yok/core";
import { spawnInteractive, yokHome } from "@yok/sdk";
import { devPluginDir, prependPath, selfArgv, writeShim } from "@yok/sdk/internal";

// pi finds no installed plugin on its own, so it gets yok's extension and skills whenever they are
// there, and opens without yok otherwise. A person answers pi's project-trust prompt here, so
// there is no --approve.
const piLaunchArgs = (): readonly string[] => {
  const root = piPluginRoot(process.env, devPluginDir());
  const args = installedPiPluginArgs(root);
  if (args !== undefined) return args;
  process.stderr.write(
    `yok: the pi plugin is not installed at ${root}, so pi opens without yok. Run \`yok plugin install --agent pi\` to add it.\n`,
  );
  return [];
};

const pluginArgs = (agent: WorkflowAgent): readonly string[] => {
  if (agent === "pi") return piLaunchArgs();
  const dir = devPluginDir();
  if (dir === undefined) return [];
  if (agent === "claude") return claudeArgs({ pluginDir: dir });
  return [];
};

// Opens the agent with this program as its `yok`.
export const agentCommand = (agent: WorkflowAgent) =>
  new Command(agent)
    .description(`Open ${agent} with this yok as the session's yok command`)
    .argument("[args...]", `arguments passed to ${agent} unchanged`)
    .allowUnknownOption()
    .passThroughOptions()
    .helpOption(false)
    .action(async (args) => {
      const shimDir = writeShim(selfArgv(), yokHome());
      const binary = agentBinary(agent, process.env);
      process.exitCode = await spawnInteractive(binary, [...pluginArgs(agent), ...args], {
        cwd: process.cwd(),
        env: { PATH: prependPath(shimDir, process.env.PATH) },
      });
    });
