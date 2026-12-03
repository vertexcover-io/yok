import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AgentResult,
  type Check,
  checkBinary,
  type Effort,
  fail,
  type IAgentProvider,
  type ILogger,
  type ITerminal,
  type ITerminalHost,
  type LaunchOptions,
  noopLogger,
  ok,
  type Result,
  type RunRequest,
  spawn,
} from "@yok/sdk";
import { devPluginDir, isCompiled, VERSION } from "@yok/sdk/internal";
import {
  parseJsonAnswer,
  promptTerminal,
  respawnAgent,
  stopTerminal,
  summarize,
} from "./common.ts";

// pi's built-in tools that write a file and the input field that names it. Unlike Claude, pi
// names the field `path` for both `edit` and `write`; the adapter in pi-hooks.ts maps them.
export const PI_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
// pi's tool that asks the person questions; yok ships it in the pi extension so a run can pause
// for input exactly as Claude's AskUserQuestion does.
export const PI_QUESTION_TOOL = "ask_user_question";

// How yok reaches the extension and skill it ships with pi. `pluginDir` is the yok plugin root:
// the repo in a dev run, the installed plugin in a release. pi loads the extension from
// `pi/yok-extension.ts` and the orchestrate skill from `skills/orchestrate` at launch.
export const piExtensionPath = (pluginDir: string): string =>
  join(pluginDir, "pi", "yok-extension.ts");
export const piOrchestrateSkillPath = (pluginDir: string): string =>
  join(pluginDir, "skills", "orchestrate");

// pi reads extensions and skills from ~/.pi/agent (or $PI_HOME); a compiled yok ships its pi
// extension and orchestrate skill into a versioned cache there, mirroring Claude's
// ~/.claude/plugins/cache/yok/yok/<version> and Codex's ~/.codex equivalent. The dev run's
// pluginDir is already the repo root (devPluginDir).
export const piPluginRoot = (env: NodeJS.ProcessEnv): string | undefined => {
  const repo = devPluginDir();
  if (repo !== undefined) return repo;
  return join(
    env.PI_HOME || join(homedir(), ".pi", "agent"),
    "plugins",
    "cache",
    "yok",
    "yok",
    VERSION,
  );
};

// pi's thinking levels are the same words yok's Effort uses (low, medium, high, max), so the
// effort passes straight through as --thinking.
export type PiArgOptions = Readonly<{
  model?: string;
  effort?: Effort;
  systemPrompt?: string;
  name?: string;
  prompt?: string;
  pluginDir?: string | undefined;
}>;

export const piArgs = (options: PiArgOptions): string[] => {
  const pluginDir = options.pluginDir ?? piPluginRoot(process.env);
  return [
    // Project trust: an unattended pane has no one to answer the trust prompt, and pi does not ask
    // for approval on every tool call, so --approve is the only gate (see docs/pi-support.md).
    "--approve",
    ...(pluginDir !== undefined
      ? ["--extension", piExtensionPath(pluginDir), "--skill", piOrchestrateSkillPath(pluginDir)]
      : []),
    ...(options.model !== undefined ? ["--model", options.model] : []),
    ...(options.effort !== undefined ? ["--thinking", options.effort] : []),
    ...(options.systemPrompt !== undefined ? ["--append-system-prompt", options.systemPrompt] : []),
    ...(options.name !== undefined ? ["--name", options.name] : []),
    ...(options.prompt !== undefined ? [options.prompt] : []),
  ];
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

// The extension finds the hook subcommand through this env var, set at launch and relaunch.
const orchestrateEnv = (orchestrateArgv: readonly string[] | undefined) =>
  orchestrateArgv === undefined ? {} : { YOK_ORCHESTRATE_ARGV: JSON.stringify(orchestrateArgv) };

// `pi --print` prints the assistant's answer text; `--session-id` pins the id so the result can
// be linked, and pi's output carries no structured envelope (unlike Claude's -p or Codex's exec).
const piRunArgs = <T>(request: RunRequest<T>): readonly string[] => [
  "--print",
  "--session-id",
  randomUUID(),
  ...(request.model !== undefined ? ["--model", request.model] : []),
  ...(request.effort !== undefined ? ["--thinking", request.effort] : []),
  ...(request.systemPrompt !== undefined ? ["--append-system-prompt", request.systemPrompt] : []),
  request.prompt,
];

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
      env: { ...(options.env ?? {}), ...orchestrateEnv(options.orchestrateArgv) },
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
      env: { ...(options.env ?? {}), ...orchestrateEnv(options.orchestrateArgv) },
    };
    return respawnAgent("pi", terminal, spec, log.child({ sessionId }));
  };

  const prompt = (terminal: ITerminal, text: string): Promise<Result<void>> =>
    promptTerminal(terminal, text, log);

  // pi queues a message submitted while it works, so there is no empty-input gate to wait for:
  // promptWhenReady degenerates to prompt.
  const promptWhenReady = async (
    terminal: ITerminal,
    text: string,
    _options: Readonly<{ whileBusy?: boolean }> = {},
  ): Promise<Result<"sent" | "not-ready">> => {
    const sent = await promptTerminal(terminal, text, log);
    return sent.ok ? { ok: true, value: "sent" } : sent;
  };

  const stop = (terminal: ITerminal): Promise<Result<void>> => stopTerminal("pi", terminal, log);

  const run = async <T = string>(request: RunRequest<T>): Promise<AgentResult<T>> => {
    const args = piRunArgs(request);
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
    return finish(parseJsonAnswer("pi", output, request.outputFormat, sessionId));
  };

  // pi has no usage-limit banner to read, so a limit reset time is never parsed; pi's own
  // auto-retry recovers from provider errors that pass, and the Stop hook's stuck detection
  // covers the rest (see docs/pi-support.md, edge cases §5).
  const checks: readonly Check[] = [
    {
      name: "pi",
      fix: ["npm i -g @earendil-works/pi-coding-agent"],
      run: checkBinary(binary),
    },
    {
      name: "pi-plugin",
      fix: ["yok plugin install --agent pi"],
      run: async ({ root, exec }) => {
        if (!isCompiled) return ok("dev: skills and extension come from this checkout");
        // A release ships the extension and orchestrate skill beside the binary; `pi list` only
        // confirms the runtime, since the extension is passed as --extension at launch.
        const listed = await exec(binary, ["list"], root);
        return listed.code === 0
          ? ok("pi runtime ready")
          : fail(`pi list failed: ${listed.stderr.slice(0, 200)}`);
      },
    },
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
    promptWhenReady,
    run,
  };
};
