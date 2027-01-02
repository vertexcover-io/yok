import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  type AgentResult,
  type Check,
  type CheckContext,
  type Effort,
  fail,
  type IAgentProvider,
  type ILogger,
  type ITerminal,
  type ITerminalHost,
  type LaunchOptions,
  type McpServers,
  noopLogger,
  type Outcome,
  ok,
  type Result,
  type RunRequest,
  type Session,
  type SystemPrompt,
  spawn,
} from "@yok/sdk";
import { devPluginDir, VERSION } from "@yok/sdk/internal";
import * as z from "zod";
import { hasPiExtension, piPluginCheck, piPluginDir } from "../plugin.ts";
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

// pi's built-in tools that write a file and the input field that names it. Unlike Claude, pi
// names the field `path` for both `edit` and `write`; the adapter in pi-hooks.ts maps them.
export const PI_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
// The question tool comes from a pi package such as rpiv-ask-user-question; yok only hooks its
// calls, so the guards and the answer notice see them as they see Claude's AskUserQuestion.
export const PI_QUESTION_TOOL = "ask_user_question";

// The yok plugin root: devPluginDir's folder linking to the repo in a dev run, the clone
// `yok plugin install --agent pi` made for this version in a release. pi gets its extension and
// every skill under skills/ at launch.
export const piPluginRoot = (devDir: string | undefined): string => devDir ?? piPluginDir(VERSION);

// pi's thinking levels are the same words yok's Effort uses (low, medium, high, max), so the
// effort passes straight through as --thinking.
export type PiArgOptions = Readonly<{
  model?: string;
  effort?: Effort;
  systemPrompt?: SystemPrompt;
  mcpServers?: McpServers;
  name?: string;
  prompt?: string;
  pluginDir?: string | undefined;
}>;

// The extension that forwards pi's events to yok's hooks, and every yok skill as /skill:NAME.
export const piPluginArgs = (pluginDir: string): string[] => [
  "--extension",
  join(pluginDir, "pi", "yok-extension.ts"),
  "--skill",
  join(pluginDir, "skills"),
];

// pi exits when an --extension path is missing, so a root without yok's extension gets none.
export const installedPiPluginArgs = (pluginDir: string): string[] | undefined =>
  hasPiExtension(pluginDir) ? piPluginArgs(pluginDir) : undefined;

// A workflow pane loads no extension the person installed, so every run sees the same tools: the
// question and subagent tools references/pi.md names, from npm unpinned. pi installs an unpinned
// package once into its temporary extensions folder and reuses that copy on later launches.
const PI_RUN_PACKAGES = ["npm:pi-subagents", "npm:@juicesharp/rpiv-ask-user-question"];

export const piArgs = (options: PiArgOptions): string[] => {
  const pluginDir = options.pluginDir ?? piPluginRoot(devPluginDir());
  return [
    // An unattended pane has no one to answer pi's project-trust prompt.
    "--approve",
    "--no-extensions",
    ...PI_RUN_PACKAGES.flatMap((pkg) => ["--extension", pkg]),
    ...piPluginArgs(pluginDir),
    // --no-extensions turns off pi's built-in MCP too, which connects the servers yok registers.
    // A same-name server in pi's mcp.json wins, and its tools default to codemode exposure.
    ...(options.mcpServers !== undefined
      ? ["--extension", "builtin:mcp", "--extension", "builtin:codemode"]
      : []),
    ...(options.model !== undefined ? ["--model", options.model] : []),
    ...(options.effort !== undefined ? ["--thinking", options.effort] : []),
    ...systemPromptFlags(options.systemPrompt),
    ...(options.name !== undefined ? ["--name", options.name] : []),
    ...(options.prompt !== undefined ? [options.prompt] : []),
  ];
};

// pi draws its input box between the last two rules, above the folder and model footer. While a
// turn runs, pi writes its working status into the box's top rule ("── ⠋ Working ───"), so no
// widget or chat line can hide or fake it. A box scrolled past some of its lines writes
// "↑ N more" or "↓ N more" into a rule. A picker or dialog takes the box's place inside rules of
// its own, so it reads as a box that is not empty. The bottom rule carries no title, so a titled
// rule an extension draws below the box ("── Tasks ───") is a widget, not the box's edge. pi's
// rules span the pane, so a narrower line of dashes is a draft, not a rule.
const PI_BORDER = /^──.{7,}─$/;
const PI_WORKING = /^─+ ?[^─\s↑↓]/;
const PI_SCROLLED = /[↑↓] \d+ more/;
const PI_BOTTOM = /^─+( ↓ \d+ more ─+)?$/;

export type PiScreen = Readonly<{ busy: boolean; emptyInput: boolean }>;

// The input box with its two rules, or a dialog that took its place.
const findPiBox = (screen: string): readonly string[] | undefined => {
  const lines = screen.split("\n").map((line) => line.trimEnd());
  const rules = lines.flatMap((line, i) => (PI_BORDER.test(line) ? [i] : []));
  const columns = (i: number): number => [...(lines[i] ?? "")].length;
  const width = Math.max(0, ...rules.map(columns));
  const borders = rules.filter((i) => columns(i) === width);
  const bottom = borders.findLast((i) => PI_BOTTOM.test(lines[i] ?? ""));
  const top = borders.findLast((i) => bottom !== undefined && i < bottom);
  return top === undefined || bottom === undefined ? undefined : lines.slice(top, bottom + 1);
};

export const readPiScreen = (screen: string): PiScreen => {
  const box = findPiBox(screen);
  if (box === undefined) return { busy: false, emptyInput: false };
  return {
    busy: PI_WORKING.test(box[0] ?? ""),
    emptyInput:
      !box.some((line) => PI_SCROLLED.test(line)) &&
      box.slice(1, -1).every((line) => line.trim() === ""),
  };
};

const PI_CURSOR = /^\s*[❯→]\s/;

// A dialog stands between the rules too, and is known by its cursor.
const readScreen: IAgentProvider["readScreen"] = async (terminal) => {
  const screen = await terminal.capture(0);
  if (!screen.ok) return screen;
  const inside = findPiBox(screen.value)?.slice(1, -1);
  const isBox = inside !== undefined && !inside.some((line) => PI_CURSOR.test(line));
  const draft = isBox ? inside.map((line) => line.trim()).join("\n") : null;
  const { busy: isWorking, emptyInput } = readPiScreen(screen.value);
  // a box scrolled to a blank line is not empty
  return {
    ok: true,
    value: { text: screen.value, draft: emptyInput ? "" : draft || null, isWorking },
  };
};

// pi shows the status in its own pane; like Codex, yok renders the run status in the tmux status
// bar, so the extension needs no statusline hook.
const statusLineOf = ({
  orchestrateArgv,
  env,
}: Pick<LaunchOptions, "orchestrateArgv" | "env">): readonly string[] | undefined => {
  const runId = env?.YOK_RUN_ID;
  if (orchestrateArgv === undefined || runId === undefined) return undefined;
  return [...orchestrateArgv, "statusline", "--run-id", runId];
};

// The extension finds the hook subcommand and the run's MCP servers through these, set at launch
// and relaunch.
const extensionEnv = ({ orchestrateArgv, mcpServers }: LaunchOptions) => ({
  ...(orchestrateArgv === undefined
    ? {}
    : { YOK_ORCHESTRATE_ARGV: JSON.stringify(orchestrateArgv) }),
  ...(mcpServers === undefined ? {} : { YOK_MCP_SERVERS: JSON.stringify(mcpServers) }),
});

// pi has no schema flag, so a model can wrap the JSON it was asked for in a code fence anyway.
const PI_FENCED = /^```(?:json)?\n([\s\S]*)\n```$/;
const unfence = (answer: string): string => PI_FENCED.exec(answer)?.[1] ?? answer;

// A resume reopens its id; a fork copies the session into newId; anything else starts newId.
const piSessionArgs = (session: Session | undefined, newId: string): readonly string[] => {
  if (session?.mode === "resume") return ["--session-id", session.id];
  if (session?.mode === "fork") return ["--fork", session.id, "--session-id", newId];
  return ["--session-id", newId];
};

// pi has no schema flag like Claude's --json-schema, so the schema goes in the prompt.
const promptFor = <T>(request: RunRequest<T>): string =>
  request.outputFormat === undefined
    ? request.prompt
    : `${request.prompt}\n\nAnswer with only a JSON value, with no prose or code fence around it, that matches this JSON Schema:\n${JSON.stringify(z.toJSONSchema(request.outputFormat))}`;

const MODEL_ONLY_ARGS = [
  "--no-approve",
  "--no-session",
  "--no-tools",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
];

// `pi --print` prints the assistant's answer text; `--session-id` pins the id so the result can
// be linked, and pi's output carries no structured envelope (unlike Claude's -p or Codex's exec).
const piRunArgs = <T>(request: RunRequest<T>, newId: string): readonly string[] => [
  "--print",
  ...(request.modelOnly === true ? MODEL_ONLY_ARGS : ["--approve"]),
  ...piSessionArgs(request.session, newId),
  ...(request.model !== undefined ? ["--model", request.model] : []),
  ...(request.effort !== undefined ? ["--thinking", request.effort] : []),
  ...(request.systemPrompt !== undefined
    ? [
        request.modelOnly === true ? "--system-prompt" : "--append-system-prompt",
        request.systemPrompt,
      ]
    : []),
  // a prompt starting with - or @ would otherwise be read as an option or a file
  "--",
  promptFor(request),
];

// The oldest pi yok was run on: readPiScreen reads pi 1.4.0's input box, and pi-subagents needs
// pi 1.2.0 or newer. pi.registerMcpServer and the built-in mcp and codemode extensions, which a
// run's mcpServers need, came in pi 0.99.0, so every pi this allows has them.
const PI_MIN_VERSION = "1.4.0";
const PI_UPDATE = "npm i -g @earendil-works/pi-coding-agent@latest";

const checkPi = async (binary: string, { root, exec }: CheckContext): Promise<Outcome> => {
  const { code, stdout } = await exec(binary, ["--version"], root);
  if (code !== 0) return fail("not on PATH", [PI_UPDATE]);
  const version = /\d+\.\d+\.\d+/.exec(stdout)?.[0];
  if (version === undefined) return fail(`cannot parse "${stdout.trim()}"`, [PI_UPDATE]);
  return Bun.semver.order(version, PI_MIN_VERSION) < 0
    ? fail(`pi ${version} is older than ${PI_MIN_VERSION}`, [PI_UPDATE])
    : ok(`pi ${version}`);
};

export type PiProviderOptions = Readonly<{
  host: ITerminalHost;
  log?: ILogger;
  binary?: string;
  newId?: () => string;
}>;

export const piProvider = ({
  host,
  log: parentLog = noopLogger,
  binary = "pi",
  newId = randomUUID,
}: PiProviderOptions): IAgentProvider => {
  const log = parentLog.child({ component: "pi" });

  const launch = async (
    options: LaunchOptions,
  ): Promise<Result<{ terminalName: string; terminal: ITerminal }>> => {
    const { continueSession } = options;
    const terminalName = continueSession?.terminalName ?? newId();
    // --session-id opens the exact session (creating it if missing), which is how a run whose
    // terminal is gone resumes its conversation in a fresh pane.
    const session = continueSession === undefined ? [] : ["--session-id", continueSession.id];
    const statusLine = statusLineOf(options);
    const created = await host.create({
      name: terminalName,
      cwd: options.cwd,
      argv: [binary, ...session, ...piArgs(options)],
      env: { ...(options.env ?? {}), ...extensionEnv(options) },
      ...(statusLine === undefined ? {} : { statusLine }),
    });
    if (!created.ok) {
      log.error({ err: created.error }, "pi not started: the terminal session failed");
      return created;
    }
    log.info({ cwd: options.cwd, model: options.model }, "pi session started");
    return { ok: true, value: { terminalName, terminal: created.value } };
  };

  const relaunch = async (
    terminal: ITerminal,
    sessionId: string,
    options: LaunchOptions,
  ): Promise<Result<void>> => {
    // pi's --session-id both opens and creates, so a model switch (same id) and a context step's
    // new session (fresh id) go through the same flag; there is no separate --resume for a known id.
    const spec = {
      cwd: options.cwd,
      argv: [binary, "--session-id", sessionId, ...piArgs(options)],
      env: { ...(options.env ?? {}), ...extensionEnv(options) },
    };
    return respawnAgent("pi", terminal, spec, log.child({ sessionId }));
  };

  const prompt = (terminal: ITerminal, text: string): Promise<Result<void>> =>
    promptTerminal(terminal, text, log);

  const stop = (terminal: ITerminal): Promise<Result<void>> => stopTerminal("pi", terminal, log);

  const run = async <T = string>(request: RunRequest<T>): Promise<AgentResult<T>> => {
    const args = piRunArgs(request, newId());
    const startedAt = Date.now();
    const spawned = await spawn(binary, args, {
      cwd: request.cwd,
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.abortSignal === undefined ? {} : { signal: request.abortSignal }),
    });
    const finish = (result: AgentResult<T>): AgentResult<T> => {
      const fields = {
        sessionId: result.sessionId,
        cwd: request.cwd,
        durationMs: Date.now() - startedAt,
      };
      if (result.ok) log.info(fields, "headless pi --print finished");
      else log.error({ ...fields, err: result.error }, "headless pi --print failed");
      return result;
    };
    if (spawned.stopped === "aborted")
      return finish({ ok: false, error: new Error("run aborted") });
    const sessionId = args[args.indexOf("--session-id") + 1] ?? "";
    if (spawned.code !== 0) {
      return finish({
        ok: false,
        error: new Error(`pi exited with code ${spawned.code} ${summarize(spawned.stderr.trim())}`),
        sessionId,
      });
    }
    const output = spawned.stdout.trim();
    if (request.outputFormat === undefined)
      return finish({ ok: true, output: output as T, sessionId });
    return finish(parseJsonAnswer("pi", unfence(output), request.outputFormat, sessionId));
  };

  // pi has no usage-limit banner to read, so a limit reset time is never parsed; pi's own
  // auto-retry recovers from provider errors that pass, and the Stop hook's stuck detection
  // covers the rest.
  const checks: readonly Check[] = [
    {
      name: "pi",
      fix: [PI_UPDATE],
      run: (context) => checkPi(binary, context),
    },
    piPluginCheck(piPluginDir(VERSION), VERSION),
  ];

  return {
    type: "pi",
    skillPrefix: "/skill:",
    checks,
    launch,
    relaunch,
    prompt,
    stop,
    limitResetWait: () => Promise.resolve(null),
    sendMessage: async (terminal, text, inbox) => {
      const written = inbox === undefined ? undefined : await writeToInbox(inbox, text);
      if (written?.ok === true) return { ok: true, value: "sent" };
      return typeOver(terminal, text, readScreen);
    },
    readScreen,
    run,
  };
};
