import * as z from "zod";
import type { Check } from "./check.ts";
import type { Result } from "./contracts.ts";
import type { McpServers } from "./mcp-servers.ts";
import type { SystemPrompt } from "./system-prompt.ts";

export const EffortSchema = z.enum(["low", "medium", "high", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

export type Session =
  | { readonly mode: "new" }
  | { readonly mode: "resume" | "fork"; readonly id: string };

export const PermissionModeSchema = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export type TerminalSpec = Readonly<{
  name: string;
  cwd: string;
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  // a command whose output the host shows in the session's status bar; none leaves the bar off
  statusLine?: readonly string[];
}>;

// One pane of a terminal: what an agent's screen is read from and typed into.
export interface ITerminal {
  // typed literally, so words like "Enter" stay text; text with a newline is pasted as one block
  sendText(text: string): Promise<Result<void>>;
  // key names such as "Enter", "Escape"
  sendKeys(keys: readonly string[]): Promise<Result<void>>;
  // with colors, the screen keeps its escape codes, such as the dim mark on an input box's hint
  capture(lines?: number, options?: Readonly<{ colors?: boolean }>): Promise<Result<string>>;
  isAlive(): Promise<boolean>;
  kill(): Promise<Result<void>>;
  // renames the session the pane belongs to
  rename(name: string): Promise<Result<void>>;
  // stops the program in the pane and starts another in the same pane
  respawn(spec: Omit<TerminalSpec, "name">): Promise<Result<void>>;
  attachCommand(): readonly string[];
}

// Where panes come from: it opens new ones and finds running ones by name.
export interface ITerminalHost {
  readonly checks: readonly Check[];
  create(spec: TerminalSpec): Promise<Result<ITerminal>>;
  // the active pane of the session named exactly `name`, whether or not it is running yet
  find(name: string): ITerminal;
  list(): Promise<readonly string[]>;
}

export type ResetWait = Readonly<{ ms: number; from: "message" | "screen" }>;

export const AgentTypeSchema = z.enum(["claude", "codex", "pi", "opencode"]);
export type AgentType = z.infer<typeof AgentTypeSchema>;

export type LaunchOptions = Readonly<{
  cwd: string;
  // first message, passed as the agent's positional argument
  prompt?: string;
  env?: Readonly<Record<string, string>>;
  // added to the agent's own system prompt, or put in its place
  systemPrompt?: SystemPrompt;
  // given to the agent beside the servers its own config files name
  mcpServers?: McpServers;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: Effort;
  // the session's display name (claude --name)
  name?: string;
  // relaunch only: continue the session's conversation (claude --resume) instead of starting
  // a new session on that id
  resume?: boolean;
  // launch only: continue session `id`'s conversation in a new terminal named `terminalName`,
  // for a run whose terminal is gone; without it, launch starts a new session under a fresh
  // name
  continueSession?: Readonly<{ id: string; terminalName: string }>;
  // argv that runs the orchestrate script; the provider registers the agent's hooks and status
  // line as its subcommands
  orchestrateArgv?: readonly string[];
  // a plugin folder to load for this session only (Claude's --plugin-dir); set for runs started
  // from source so the agent reads the repo's skills
  pluginDir?: string | undefined;
}>;

export type RunRequest<T = string> = {
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: string;
  readonly effort?: Effort;
  // always added to the agent's own system prompt
  readonly systemPrompt?: string;
  // just the model answering `prompt` under `systemPrompt`, with none of the agent's tools, hooks, MCP
  // servers, settings files or saved sessions
  readonly modelOnly?: boolean;
  // Claude only (--permission-mode)
  readonly permissionMode?: PermissionMode;
  readonly outputFormat?: z.ZodType<T>;
  readonly session?: Session;
  readonly env?: Readonly<Record<string, string>>;
  readonly abortSignal?: AbortSignal;
};

// A failure can happen before the agent opens a session, so its sessionId is optional.
export type AgentResult<T = string> =
  | { readonly ok: true; readonly output: T; readonly sessionId: string }
  | { readonly ok: false; readonly error: Error; readonly sessionId?: string };

export type AgentScreen = Readonly<{
  // without the scrollback or colors
  text: string;
  // what the input box holds: "" when it is empty, null when no input box shows. A hint an agent
  // draws in an empty box may read as text.
  draft: string | null;
  // the screen shows a turn going on
  isWorking: boolean;
}>;

export interface IAgentProvider {
  readonly type: AgentType;
  // what goes before a yok skill's name to invoke it in a message: "/yok:" for Claude, "$yok:" for
  // Codex
  readonly skillPrefix: string;
  readonly checks: readonly Check[];
  // interactive sessions never return a result
  // no session id: the agent's SessionStart hook links it
  launch(options: LaunchOptions): Promise<Result<{ terminalName: string; terminal: ITerminal }>>;
  // replaces the agent running in `terminal` with a new session on `sessionId`, in the same pane
  relaunch(terminal: ITerminal, sessionId: string, options: LaunchOptions): Promise<Result<void>>;
  prompt(terminal: ITerminal, text: string): Promise<Result<void>>;
  // how long until the usage limit that stopped the agent in `terminal` resets, read from its
  // error message or else its screen; null when neither names a time
  limitResetWait(terminal: ITerminal, message: string, now: Date): Promise<ResetWait | null>;
  // gives a running session a message, also while it works. `inbox` is the socket its start hook
  // reported: Claude and pi take the message there, whatever their screen shows. With no socket, or
  // one that refuses, and always for Codex, it is typed: text in the input box is cleared first and
  // lost, and with no input box on the screen nothing is typed and the answer is "not-ready".
  // "sent" is the socket.
  sendMessage(
    terminal: ITerminal,
    text: string,
    inbox: string | undefined,
  ): Promise<Result<"sent" | "typed" | "not-ready">>;
  // reads the visible screen; null right after answering a usage-limit menu with "wait", which is
  // the one menu a provider answers itself
  readScreen(terminal: ITerminal): Promise<Result<AgentScreen | null>>;
  stop(terminal: ITerminal): Promise<Result<void>>;
  // headless: waits for the answer
  run<T = string>(request: RunRequest<T>): Promise<AgentResult<T>>;
}
