import type { AgentType } from "./agent.ts";
import type { AnsweredQuestion, AskedQuestion } from "./contracts.ts";
import type { ILogger } from "./logger.ts";
import type { IStorage } from "./repositories.ts";

export type HookDeps = Readonly<{
  storage: IStorage;
  log: ILogger;
  // How long a hook that waits for answers sleeps between looks, in ms; POLL_MS (core's
  // permission-request.ts) when left out.
  pollMs?: number;
}>;

// What one agent answers: each takes the agent's raw hook input and the handler it was registered
// with, and returns the text to print. A hook the agent lacks prints nothing.
export type AgentAdapter = Readonly<{
  // whether yok can restart or compact the agent in its pane: context nodes, model switches
  contextSteps: boolean;
  // whether the agent can start a subagent on demand and message it while it runs: subagent nodes
  subagents: boolean;
  // whether the agent can run background work beside its own: several nodes from one `next`
  parallelSteps: boolean;
  stop?: (stdin: string, deps: HookDeps, handler: StopHandler) => Promise<string>;
  sessionStart?: (stdin: string, deps: HookDeps, handler: SessionStartHandler) => Promise<string>;
  preToolUse?: (stdin: string, deps: HookDeps, handler: PreToolUseHandler) => Promise<string>;
  postToolUse?: (stdin: string, deps: HookDeps, handler: PostToolUseHandler) => Promise<string>;
  stopFailure?: (stdin: string, deps: HookDeps, handler: StopFailureHandler) => Promise<string>;
  permissionRequest?: (
    stdin: string,
    deps: HookDeps,
    handler: PermissionRequestHandler,
  ) => Promise<string>;
}>;

export type HookReply =
  | { readonly kind: "allow" }
  | { readonly kind: "continue"; readonly message: string };
// One step of a session, in order: a message the user typed, a shell command the agent ran, a
// question it put to the person, or any other tool it called, such as a file edit.
export type TranscriptEntry =
  | { readonly kind: "prompt"; readonly text: string }
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "question" }
  | { readonly kind: "tool"; readonly name: string };

export type StopInput = Readonly<{
  agent: AgentType;
  sessionId: string;
  // whether the agent can start a new session or compact in its pane for a context node
  contextSteps: boolean;
  // whether the agent reports a background task (a helper, a shell command) still in flight
  waitingOnBackground: boolean;
  // undefined when the transcript is missing or cannot be read
  readTranscript: () => Promise<readonly TranscriptEntry[] | undefined>;
  // the text the agent ended its turn with, when the agent reports it
  lastMessage?: string;
}>;

// One rule for the end of a turn, shared by every agent: it sees only the parsed input.
export type StopHandler = Readonly<{
  name: string;
  run: (input: StopInput, deps: HookDeps) => Promise<HookReply>;
}>;

// A tool call as any agent's adapter parses it: a file it writes, a shell command, questions
// for the person, or none of these.
export type ToolCall =
  | { readonly kind: "file-write"; readonly path: string }
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "question"; readonly questions: readonly AskedQuestion[] }
  | { readonly kind: "other" };

export type ToolUse = Readonly<{
  agent: AgentType;
  sessionId: string;
  // the agent's own name for the tool, e.g. Bash; only logged
  toolName: string;
  // the agent's id for this call, when it gives one
  toolUseId?: string;
  // whether one of the session's sub-agents made the call, not the main agent
  subagent: boolean;
  cwd: string;
  call: ToolCall;
}>;

export type ToolVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly message: string; readonly path?: string };

// One rule for a tool call, shared by every agent: it sees only the parsed input.
export type PreToolUseHandler = Readonly<{
  name: string;
  run: (use: ToolUse, deps: HookDeps) => Promise<ToolVerdict>;
}>;

export type SessionStartInput = Readonly<{
  agent: AgentType;
  sessionId: string;
  // why the session started: startup, clear, compact or resume
  source: string;
  // the socket the session takes messages on, for an agent that has one
  inbox?: string;
}>;

// One rule for a session starting, shared by every agent: it sees only the parsed input. What it
// returns is added to the agent's context.
export type SessionStartHandler = Readonly<{
  name: string;
  run: (input: SessionStartInput, deps: HookDeps) => Promise<string | undefined>;
}>;

export type StopFailureInput = Readonly<{
  agent: AgentType;
  sessionId: string;
  error: string;
  // set by the agent's adapter, which knows its own error names
  usageLimit: boolean;
  // an API error that may pass on its own, such as a dropped connection
  retryable: boolean;
  message: string | undefined;
  // undefined when the transcript is missing or cannot be read
  readTranscript: () => Promise<readonly TranscriptEntry[] | undefined>;
}>;

// The agent ignores this hook's answer, so a handler only observes.
export type StopFailureHandler = Readonly<{
  name: string;
  run: (input: StopFailureInput, deps: HookDeps) => Promise<void>;
}>;

// What a tool call returned, as any agent's adapter parses it: the person's answers, or neither.
export type ToolResult =
  | { readonly kind: "answers"; readonly answers: readonly AnsweredQuestion[] }
  | { readonly kind: "other" };

export type PostToolUseInput = Readonly<{
  agent: AgentType;
  sessionId: string;
  toolName: string;
  toolUseId?: string;
  result: ToolResult;
}>;

// The agent ignores this hook's answer, so a handler only observes.
export type PostToolUseHandler = Readonly<{
  name: string;
  run: (input: PostToolUseInput, deps: HookDeps) => Promise<void>;
}>;

// A question the agent is about to show the person in its own menu.
export type PermissionRequestInput = Readonly<{
  agent: AgentType;
  sessionId: string;
  questions: readonly AskedQuestion[];
}>;

// Runs beside the agent's menu, for as long as it likes. Answers go to the agent and close the menu;
// undefined leaves the question to the menu.
export type PermissionRequestHandler = Readonly<{
  name: string;
  run: (
    input: PermissionRequestInput,
    deps: HookDeps,
  ) => Promise<readonly AnsweredQuestion[] | undefined>;
}>;
