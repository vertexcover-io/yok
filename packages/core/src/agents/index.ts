import type { AgentAdapter, IAgentProvider, ILogger, ITerminalHost, RunSession } from "@yok/sdk";
import { type WorkflowAgent, WorkflowAgentSchema } from "../workflow/types.ts";
import { claudeProvider } from "./claude.ts";
import { claudeAdapter } from "./claude-hooks.ts";
import { codexProvider } from "./codex.ts";
import { codexAdapter } from "./codex-hooks.ts";
import { piProvider } from "./pi.ts";
import { piAdapter } from "./pi-hooks.ts";

export const HOOK_AGENTS = WorkflowAgentSchema.options;
export type HookAgent = WorkflowAgent;
export const agentAdapters: Readonly<Record<WorkflowAgent, AgentAdapter>> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  pi: piAdapter,
};

export type AgentProviderOptions = Readonly<{
  agent: WorkflowAgent;
  host: ITerminalHost;
  env: Readonly<Record<string, string | undefined>>;
  log: ILogger;
}>;

type ProviderBuild = (options: Omit<AgentProviderOptions, "agent">) => IAgentProvider;

// One env override per agent, so `pi` never falls through to another binary's flag.
export const agentBinary = (
  agent: WorkflowAgent,
  env: Readonly<Record<string, string | undefined>>,
): string => {
  const overrides: Readonly<Record<WorkflowAgent, string | undefined>> = {
    claude: env.YOK_CLAUDE_BIN,
    codex: env.YOK_CODEX_BIN,
    pi: env.YOK_PI_BIN,
  };
  return overrides[agent] ?? agent;
};

const providers: Readonly<Record<WorkflowAgent, ProviderBuild>> = {
  claude: ({ host, env, log }) => claudeProvider({ host, binary: agentBinary("claude", env), log }),
  codex: ({ host, env, log }) => codexProvider({ host, binary: agentBinary("codex", env), log }),
  pi: ({ host, env, log }) => piProvider({ host, binary: agentBinary("pi", env), log }),
};

export const agentProvider = ({ agent, ...options }: AgentProviderOptions): IAgentProvider =>
  providers[agent](options);

// The agent of the run's workflow session with that id; a chat session is never one.
export const findSessionAgent = (
  sessions: readonly RunSession[],
  sessionId: string,
): WorkflowAgent | undefined => {
  const agent = sessions.find(
    (session) => session.mode !== "chat" && session.sessionId === sessionId,
  )?.agent;
  const parsed = WorkflowAgentSchema.safeParse(agent);
  return parsed.success ? parsed.data : undefined;
};
