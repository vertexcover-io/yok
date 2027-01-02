import { randomUUID } from "node:crypto";
import {
  type AgentResult,
  checkBinary,
  type Effort,
  type IAgentProvider,
  type ILogger,
  type ITerminal,
  type ITerminalHost,
  type LaunchOptions,
  type McpServers,
  noopLogger,
  type PermissionMode,
  parseJson,
  type Result,
  type RunRequest,
  type SystemPrompt,
  spawn,
} from "@yok/sdk";
import { VERSION } from "@yok/sdk/internal";
import * as z from "zod";
import { pluginCheck } from "../plugin.ts";
import { claudeSettings } from "./claude-hooks.ts";
import { limitMenuKeys, readResetWait } from "./claude-limit.ts";
import {
  parseJsonAnswer,
  promptTerminal,
  respawnAgent,
  stopTerminal,
  summarize,
  systemPromptFlags,
  typeOver,
  writeToInbox,
} from "./common.ts";
import { claudeConfigCheck, trustLaunchFolder } from "./trust.ts";

// What Claude Code 2.1.285 shows in its pane. While it works, a spinner line (`✻ Compacting…`)
// or the hint under a queued prompt is on screen.
const SPINNER = /^[·✢✳✶✻✽*] \S.*…/;
export const CLAUDE_NOTHING_TO_COMPACT = "Not enough messages to compact.";
// Empties the input line; C-c would exit Claude when the box is already empty.
export const CLAUDE_CLEAR_INPUT_KEY = "C-u";
// Claude reads an Escape followed within 50 ms by another key as one Alt key, so the Escape is
// lost; after this pause it counts as a lone Escape (300 ms was proven on a live pane).
export const CLAUDE_ESCAPE_PAUSE_MS = 300;
// One Escape may not close a popup: /config opens with focus in its search box, where the first
// Escape only leaves the box. Two Escapes on a bare prompt open the Rewind menu, so another is
// sent only while the input box stays hidden, up to this many in all.
export const CLAUDE_MAX_ESCAPES = 3;

const ClaudeScreenSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ready"), text: z.string() }),
  z.object({ kind: z.literal("busy") }),
  // a choice or list waits on a person: no key may be sent
  z.object({ kind: z.literal("menu") }),
  // something with no cursor covers the box; Escape closes it
  z.object({ kind: z.literal("popup") }),
  z.object({ kind: z.literal("unknown") }),
]);
export type ClaudeScreen = z.infer<typeof ClaudeScreenSchema>;

// The rule over and under the input box, with a named session's name in the top one:
// `──── fix-login ─`, with fewer dashes before the name in a narrow pane, or none. Box corners and
// bars mark a panel's edge, such as /config's search box, never a rule.
const RULE = /^(?:─*\s*[^─\s][^─]*\s)?─+$/;
const BOX_EDGE = /[╭╮╰╯┌┐└┘│]/;

const isRule = (line: string): boolean => {
  const trimmed = line.trim();
  return RULE.test(trimmed) && !BOX_EDGE.test(trimmed);
};

const isCursorLine = (line: string): boolean => line.trim().startsWith("❯");
// The box's bottom edge and a dialog's edges never carry a title, and a line of text can end in " ─".
const isPlainRule = (line: string): boolean => /^─+$/.test(line.trim());

// The transcript above the lowest rule holds the user's old messages, which also start with ❯, so
// only a ❯ under it counts. The question dialog draws a rule above its last option, so its cursor
// sits between the two lowest rules; that counts only with a rule above, or it is transcript. A
// plain rule is preferred there, since an option's text can end in " ─".
export const readClaudeBox = (screen: string): ClaudeScreen => {
  if (screen.trim() === "") return { kind: "unknown" };
  const lines = screen.split("\n");
  const rule = lines.findLastIndex(isPlainRule);
  if (lines.slice(rule + 1).some(isCursorLine)) return { kind: "menu" };
  const top = lines.slice(0, rule).findLastIndex(isRule);
  const [input = "", ...rest] = lines.slice(top + 1, rule);
  if (top >= 0 && isCursorLine(input) && !rest.some(isCursorLine)) {
    const text = [input.trim().slice(1), ...rest].map((line) => line.trim()).join("\n");
    return { kind: "ready", text };
  }
  const plainAbove = lines.slice(0, rule).findLastIndex(isPlainRule);
  const ruleAbove = plainAbove >= 0 ? plainAbove : top;
  return ruleAbove >= 0 && lines.slice(ruleAbove + 1, rule).some(isCursorLine)
    ? { kind: "menu" }
    : { kind: "popup" };
};

// Claude shows the queued-messages hint in its input box; the transcript may quote it too.
export const readClaudeScreen = (screen: string): ClaudeScreen => {
  const box = readClaudeBox(screen);
  const busy =
    screen.split("\n").some((line) => SPINNER.test(line)) ||
    (box.kind === "ready" && box.text.includes("Press up to edit queued messages"));
  return busy ? { kind: "busy" } : box;
};

const limitResetWait = async (terminal: ITerminal, message: string, now: Date) => {
  const screen = await terminal.capture();
  return readResetWait({ message, screen: screen.ok ? screen.value : "", now });
};

// Some Claude versions preselect "Upgrade your plan" in the limit menu, so a bare Enter would buy
// an upgrade; this picks "Stop and wait". A limit menu without that option is left alone.
const readScreen: IAgentProvider["readScreen"] = async (terminal) => {
  const first = await terminal.capture(0);
  if (!first.ok) return first;
  const keys = limitMenuKeys(first.value) ?? [];
  if (keys.length > 0) {
    const answered = await terminal.sendKeys(keys);
    if (!answered.ok) return answered;
  }
  const screen = keys.length > 0 ? await terminal.capture(0) : first;
  if (!screen.ok) return screen;
  if (keys.length > 0 && limitMenuKeys(screen.value)?.length !== 0)
    return { ok: true, value: null };
  const box = readClaudeBox(screen.value);
  return {
    ok: true,
    value: {
      text: screen.value,
      draft: box.kind === "ready" ? box.text.trim() : null,
      isWorking: readClaudeScreen(screen.value).kind === "busy",
    },
  };
};

const BYPASS_MODE = /⏵⏵ bypass permissions on/;

// The mode line sits under the input box; the transcript above it may quote the same words.
const bypassesPermissions = (screen: string): boolean => {
  const lines = screen.split("\n");
  return lines.slice(lines.findLastIndex(isPlainRule) + 1).some((line) => BYPASS_MODE.test(line));
};

const sendMessage: IAgentProvider["sendMessage"] = async (terminal, text, inbox) => {
  const typeIt = () => typeOver(terminal, text, readScreen, { showsHints: true });
  if (inbox === undefined) return typeIt();
  const screen = await terminal.capture();
  if (!screen.ok) return screen;
  // Claude Code would open a dialog there and drop the message unless a person allows it.
  if (bypassesPermissions(screen.value)) return typeIt();
  const written = await writeToInbox(inbox, text);
  return written.ok ? { ok: true, value: "sent" } : typeIt();
};

export type ClaudeArgOptions = Readonly<{
  model?: string;
  effort?: Effort;
  permissionMode?: PermissionMode;
  systemPrompt?: SystemPrompt;
  mcpServers?: McpServers;
  name?: string;
  prompt?: string;
  orchestrateArgv?: readonly string[];
  pluginDir?: string | undefined;
  // Set only for a pane no one watches; a human-run claude must not auto-approve a repo's .mcp.json.
  unattended?: boolean;
}>;

// A plugin folder loads as yok@inline, and Claude keeps an installed yok@yok on beside
// it, so the installed one is turned off. Claude reads only the last --settings, hence one object.
// Only an unattended launch carries the first three keys, since no one watches the pane: two answer
// the auto-mode warning and the project .mcp.json prompt. The third is there because, with
// auto-compact off, Claude stops at a full context without calling any hook.
const sessionSettings = (options: ClaudeArgOptions): Record<string, unknown> => ({
  ...(options.unattended === true
    ? {
        skipAutoPermissionPrompt: true,
        enableAllProjectMcpServers: true,
        autoCompactEnabled: true,
      }
    : {}),
  ...(options.orchestrateArgv !== undefined ? claudeSettings(options.orchestrateArgv) : {}),
  ...(options.pluginDir !== undefined ? { enabledPlugins: { "yok@yok": false } } : {}),
});

// Claude expands ${NAME} from its own env, so only names travel. No --strict-mcp-config: the
// project's .mcp.json and the user's servers load too, and this list wins a name they share.
const claudeMcpConfig = (servers: McpServers): string =>
  JSON.stringify({
    mcpServers: Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        "url" in server
          ? {
              type: "http",
              url: server.url,
              ...(server.tokenEnv === undefined
                ? {}
                : { headers: { Authorization: `Bearer \${${server.tokenEnv}}` } }),
            }
          : {
              type: "stdio",
              command: server.command,
              ...(server.args === undefined ? {} : { args: server.args }),
              ...(server.env === undefined
                ? {}
                : { env: Object.fromEntries(server.env.map((key) => [key, `\${${key}}`])) }),
            },
      ]),
    ),
  });

export const claudeArgs = (options: ClaudeArgOptions): string[] => {
  const settings = sessionSettings(options);
  return [
    ...(options.model !== undefined ? ["--model", options.model] : []),
    ...(options.effort !== undefined ? ["--effort", options.effort] : []),
    ...(options.permissionMode !== undefined ? ["--permission-mode", options.permissionMode] : []),
    ...systemPromptFlags(options.systemPrompt),
    // --mcp-config takes many values, so in its = form the arguments after it stay their own
    ...(options.mcpServers !== undefined
      ? [`--mcp-config=${claudeMcpConfig(options.mcpServers)}`]
      : []),
    ...(options.name !== undefined ? ["--name", options.name] : []),
    ...(Object.keys(settings).length > 0 ? ["--settings", JSON.stringify(settings)] : []),
    ...(options.pluginDir !== undefined ? ["--plugin-dir", options.pluginDir] : []),
    ...(options.prompt !== undefined ? [options.prompt] : []),
  ];
};

const MODEL_ONLY_ARGS = [
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--tools",
  "",
  "--no-session-persistence",
];

// Claude Code 2.1.358 refuses a schema that names the 2020-12 draft, which Zod writes into each one.
const claudeJsonSchema = (format: z.ZodType): string => {
  const { $schema: _, ...schema } = z.toJSONSchema(format);
  return JSON.stringify(schema);
};

export const claudeRunArgs = <T>(request: RunRequest<T>): string[] => [
  "-p",
  request.prompt,
  "--output-format",
  "json",
  ...(request.model !== undefined ? ["--model", request.model] : []),
  ...(request.effort !== undefined ? ["--effort", request.effort] : []),
  ...(request.permissionMode !== undefined ? ["--permission-mode", request.permissionMode] : []),
  ...(request.systemPrompt !== undefined
    ? [
        request.modelOnly === true ? "--system-prompt" : "--append-system-prompt",
        request.systemPrompt,
      ]
    : []),
  ...(request.modelOnly === true ? MODEL_ONLY_ARGS : []),
  ...(request.session?.mode === "resume" ? ["--resume", request.session.id] : []),
  ...(request.session?.mode === "fork" ? ["--resume", request.session.id, "--fork-session"] : []),
  ...(request.outputFormat !== undefined
    ? ["--json-schema", claudeJsonSchema(request.outputFormat)]
    : []),
];

// The claude binary's headless stdout shape; session_id is missing on some early failures.
const ClaudeCliOutputSchema = z.object({
  result: z.string(),
  session_id: z.string().optional(),
  is_error: z.boolean(),
});

// Logged in place of the full argv: prompt and system-prompt text can hold anything the user typed.
const REDACTED_RUN_FLAGS = new Set(["-p", "--append-system-prompt", "--system-prompt"]);
const redactRunArgs = (args: readonly string[]): string[] =>
  args.map((arg, i) => (REDACTED_RUN_FLAGS.has(args[i - 1] ?? "") ? "[redacted]" : arg));

export type ClaudeProviderOptions = Readonly<{
  host: ITerminalHost;
  log?: ILogger;
  binary?: string;
  newId?: () => string;
}>;

// Turns `claude -p --output-format json` stdout and its exit code into an AgentResult.
export const interpretOutput = <T>(
  { code, stdout, stderr }: Readonly<{ code: number; stdout: string; stderr: string }>,
  outputFormat?: z.ZodType<T>,
): AgentResult<T> => {
  const json = parseJson(stdout);
  if (!json.ok && code !== 0) {
    return {
      ok: false,
      error: new Error(`claude exited with code ${code} ${summarize(stderr.trim())}`),
    };
  }
  if (!json.ok) {
    return {
      ok: false,
      error: new Error(`claude produced invalid JSON output ${summarize(stdout)}`),
    };
  }
  const parsed = ClaudeCliOutputSchema.safeParse(json.value);
  if (!parsed.success) {
    return {
      ok: false,
      error: new Error(`claude output failed validation: ${parsed.error.message}`),
    };
  }

  const { result, session_id: sessionId, is_error: isError } = parsed.data;
  const withSession = sessionId !== undefined ? { sessionId } : {};
  if (code !== 0) {
    return { ok: false, error: new Error(`claude exited with code ${code}`), ...withSession };
  }
  if (isError) return { ok: false, error: new Error(result), ...withSession };
  if (sessionId === undefined) {
    return { ok: false, error: new Error("claude output is missing session_id") };
  }
  if (!outputFormat) return { ok: true, output: result as T, sessionId };
  return parseJsonAnswer("claude", result, outputFormat, sessionId);
};

export const claudeProvider = ({
  host,
  log: parentLog = noopLogger,
  binary = "claude",
  newId = randomUUID,
}: ClaudeProviderOptions): IAgentProvider => {
  const log = parentLog.child({ component: "claude" });

  const launch = async (
    options: LaunchOptions,
  ): Promise<Result<{ terminalName: string; terminal: ITerminal }>> => {
    const { continueSession } = options;
    const terminalName = continueSession?.terminalName ?? newId();
    const session = continueSession === undefined ? [] : ["--resume", continueSession.id];
    const sessionLog = log.child({ terminalName });
    const settings = {
      cwd: options.cwd,
      model: options.model,
      permissionMode: options.permissionMode,
    };
    await trustLaunchFolder(options, sessionLog);
    const created = await host.create({
      name: terminalName,
      cwd: options.cwd,
      argv: [binary, ...session, ...claudeArgs({ ...options, unattended: true })],
      env: options.env ?? {},
    });
    if (!created.ok) {
      sessionLog.error({ err: created.error }, "claude not started: the terminal session failed");
      return created;
    }
    sessionLog.info(settings, "claude session started");
    return { ok: true, value: { terminalName, terminal: created.value } };
  };

  const relaunch = async (
    terminal: ITerminal,
    sessionId: string,
    options: LaunchOptions,
  ): Promise<Result<void>> => {
    const session = options.resume === true ? ["--resume", sessionId] : ["--session-id", sessionId];
    const spec = {
      cwd: options.cwd,
      argv: [binary, ...session, ...claudeArgs({ ...options, unattended: true })],
      env: options.env ?? {},
    };
    await trustLaunchFolder(options, log.child({ sessionId }));
    return respawnAgent("claude", terminal, spec, log.child({ sessionId }));
  };

  const prompt = (terminal: ITerminal, text: string): Promise<Result<void>> =>
    promptTerminal(terminal, text, log);

  const stop = (terminal: ITerminal): Promise<Result<void>> =>
    stopTerminal("claude", terminal, log);

  const run = async <T = string>(request: RunRequest<T>): Promise<AgentResult<T>> => {
    const args = claudeRunArgs(request);
    const startedAt = Date.now();

    const finish = (result: AgentResult<T>): AgentResult<T> => {
      const fields = {
        sessionId: result.sessionId,
        cwd: request.cwd,
        args: redactRunArgs(args),
        durationMs: Date.now() - startedAt,
      };
      if (result.ok) log.info(fields, "headless claude -p finished");
      else log.error({ ...fields, err: result.error }, "headless claude -p failed");
      return result;
    };

    const spawned = await spawn(binary, args, {
      cwd: request.cwd,
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.abortSignal === undefined ? {} : { signal: request.abortSignal }),
    });
    if (spawned.stopped === "aborted")
      return finish({ ok: false, error: new Error("run aborted") });
    return finish(interpretOutput(spawned, request.outputFormat));
  };

  return {
    type: "claude",
    skillPrefix: "/yok:",
    checks: [
      {
        name: "claude",
        fix: ["npm i -g @anthropic-ai/claude-code"],
        run: checkBinary(binary),
      },
      pluginCheck("claude", binary, VERSION),
      claudeConfigCheck(),
    ],
    launch,
    relaunch,
    prompt,
    stop,
    limitResetWait,
    sendMessage,
    readScreen,
    run,
  };
};
