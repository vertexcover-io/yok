import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentResult,
  checkBinary,
  type IAgentProvider,
  type ILogger,
  type ITerminal,
  type ITerminalHost,
  type LaunchOptions,
  type McpServers,
  noopLogger,
  parseJson,
  type Result,
  type RunRequest,
  type SystemPrompt,
  spawn,
} from "@yok/sdk";
import { VERSION } from "@yok/sdk/internal";
import * as z from "zod";
import { pluginCheck } from "../plugin.ts";
import { codexHookOverrides } from "./codex-hooks.ts";
import {
  parseJsonAnswer,
  promptTerminal,
  respawnAgent,
  stopTerminal,
  summarize,
  typeLine,
} from "./common.ts";
import { realpathOr } from "./trust.ts";

type CodexArgOptions = Pick<
  LaunchOptions,
  "model" | "effort" | "systemPrompt" | "mcpServers" | "prompt" | "orchestrateArgv"
> &
  Readonly<{
    trustedFolder?: string;
    // the absolute path of the file holding a replaced system prompt
    instructionsFile?: string | undefined;
  }>;

const configFlags = (overrides: readonly string[]): string[] =>
  overrides.flatMap((override) => ["-c", override]);

const settingFlags = ({ model, effort }: Pick<CodexArgOptions, "model" | "effort">): string[] => [
  ...(model !== undefined ? ["-m", model] : []),
  ...(effort !== undefined
    ? configFlags([`model_reasoning_effort=${JSON.stringify(effort)}`])
    : []),
];

const appendFlags = (text: string | undefined): string[] =>
  text === undefined ? [] : configFlags([`developer_instructions=${JSON.stringify(text)}`]);

// Codex asks whether to trust a folder it has never opened, and nobody answers that in a
// server-started run. Trust given as a -c override lasts for this session and leaves
// ~/.codex/config.toml alone; the whole key goes in one TOML value, since a path's dots would
// split a dotted key.
const trustFlags = (folder: string | undefined): string[] =>
  folder === undefined
    ? []
    : configFlags([`projects={${JSON.stringify(folder)}={trust_level="trusted"}}`]);

const tomlList = (items: readonly string[]): string =>
  `[${items.map((item) => JSON.stringify(item)).join(",")}]`;

// Codex merges a -c table into a config.toml entry of the same name key by key, so args and
// env_vars are always set; a key yok never sets, such as cwd, stays from the file.
const mcpFlags = (servers: McpServers | undefined): string[] =>
  configFlags(
    Object.entries(servers ?? {}).map(([name, server]) => {
      const fields =
        "url" in server
          ? [
              `url=${JSON.stringify(server.url)}`,
              ...(server.tokenEnv === undefined
                ? []
                : [`bearer_token_env_var=${JSON.stringify(server.tokenEnv)}`]),
            ]
          : [
              `command=${JSON.stringify(server.command)}`,
              `args=${tomlList(server.args ?? [])}`,
              `env_vars=${tomlList(server.env ?? [])}`,
            ];
      return `mcp_servers.${name}={${fields.join(",")}}`;
    }),
  );

// Codex skips untrusted hooks, and the yok hooks arrive as -c overrides. The flag also covers
// hooks in the repo's own .codex/ config. Codex's default sandbox blocks the network, writes to
// .git and writes to the yok home, all of which a run needs, so it is bypassed as well.
export const codexArgs = (options: CodexArgOptions): string[] => [
  "--dangerously-bypass-hook-trust",
  "--dangerously-bypass-approvals-and-sandbox",
  ...(options.orchestrateArgv !== undefined
    ? configFlags(codexHookOverrides(options.orchestrateArgv))
    : []),
  ...settingFlags(options),
  ...appendFlags(options.systemPrompt?.mode === "append" ? options.systemPrompt.text : undefined),
  ...(options.instructionsFile !== undefined
    ? configFlags([`model_instructions_file=${JSON.stringify(options.instructionsFile)}`])
    : []),
  ...mcpFlags(options.mcpServers),
  ...trustFlags(options.trustedFolder),
  ...(options.prompt !== undefined ? [options.prompt] : []),
];

// The sandbox is bypassed as in codexArgs: inside it `yok orchestrate` cannot open yok.db.
export const codexRunArgs = <T>(request: RunRequest<T>, schemaFile?: string): string[] => [
  "exec",
  ...(request.session !== undefined && request.session.mode !== "new"
    ? [request.session.mode]
    : []),
  "--json",
  "--skip-git-repo-check",
  "--dangerously-bypass-approvals-and-sandbox",
  ...settingFlags(request),
  ...appendFlags(request.systemPrompt),
  ...(schemaFile !== undefined ? ["--output-schema", schemaFile] : []),
  ...(request.session !== undefined && request.session.mode !== "new" ? [request.session.id] : []),
  request.prompt,
];

const JsonlEventSchema = z.looseObject({
  type: z.string(),
  thread_id: z.string().optional(),
  message: z.string().optional(),
  error: z.looseObject({ message: z.string().optional() }).optional(),
  item: z.looseObject({ type: z.string(), text: z.string().optional() }).optional(),
});
type JsonlEvent = z.infer<typeof JsonlEventSchema>;

const parseEvents = (stdout: string): Result<JsonlEvent[]> => {
  const events: JsonlEvent[] = [];
  for (const raw of stdout.split("\n").filter((line) => line.trim() !== "")) {
    const json = parseJson(raw);
    const parsed = JsonlEventSchema.safeParse(json.ok ? json.value : undefined);
    if (!parsed.success) return { ok: false, error: "codex produced invalid JSONL output" };
    events.push(parsed.data);
  }
  return { ok: true, value: events };
};

const failureOf = (events: readonly JsonlEvent[]): string | undefined => {
  const failed = events.find((event) => event.type === "turn.failed" || event.type === "error");
  if (failed === undefined) return undefined;
  return failed.error?.message ?? failed.message ?? failed.type;
};

const answerOf = (events: readonly JsonlEvent[]): string | undefined =>
  events
    .filter((event) => event.type === "item.completed" && event.item?.type === "agent_message")
    .at(-1)?.item?.text;

export const interpretCodexOutput = <T>(
  { code, stdout, stderr }: Readonly<{ code: number; stdout: string; stderr: string }>,
  outputFormat?: z.ZodType<T>,
): AgentResult<T> => {
  const parsed = parseEvents(stdout);
  const events = parsed.ok ? parsed.value : [];
  const sessionId = events.find((event) => event.type === "thread.started")?.thread_id;
  const withSession = sessionId !== undefined ? { sessionId } : {};
  if (code !== 0) {
    return {
      ok: false,
      error: new Error(`codex exited with code ${code} ${summarize(stderr.trim())}`),
      ...withSession,
    };
  }
  if (!parsed.ok) return { ok: false, error: new Error(parsed.error) };
  const failure = failureOf(parsed.value);
  if (failure !== undefined) return { ok: false, error: new Error(failure), ...withSession };
  if (sessionId === undefined) {
    return { ok: false, error: new Error("codex output is missing thread.started") };
  }
  const answer = answerOf(parsed.value);
  if (answer === undefined) {
    return { ok: false, error: new Error("codex produced no answer"), sessionId };
  }
  if (!outputFormat) return { ok: true, output: answer as T, sessionId };
  return parseJsonAnswer("codex", answer, outputFormat, sessionId);
};

// Logged in place of the full argv: the prompt, last on the line, and developer instructions
// can hold anything the user typed.
export const redactCodexRunArgs = (args: readonly string[]): string[] =>
  args.map((arg, i) =>
    i === args.length - 1 || arg.startsWith("developer_instructions=") ? "[redacted]" : arg,
  );

// Only a bare › counts as an empty input box. Codex draws an empty box's hint dim, so a screen
// captured with colors drops dim text, then every other color code, leaving what was typed.
const EMPTY_INPUT = /^\s*›\s*$/;
const BUSY = /esc to interrupt/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal color codes
const DIM_TEXT = /\x1b\[(?:[\d;]*;)?2(?:;[\d;]*)?m[^\x1b]*/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal color codes
const COLOR_CODE = /\x1b\[[\d;]*m/g;

const hasEmptyInput = (screen: string): boolean =>
  screen
    .replace(DIM_TEXT, "")
    .replace(COLOR_CODE, "")
    .split("\n")
    .some((line) => EMPTY_INPUT.test(line));

const statusLineOf = ({
  orchestrateArgv,
  env,
}: Pick<LaunchOptions, "orchestrateArgv" | "env">): readonly string[] | undefined => {
  const runId = env?.YOK_RUN_ID;
  if (orchestrateArgv === undefined || runId === undefined) return undefined;
  return [...orchestrateArgv, "statusline", "--run-id", runId];
};

// `codex exec --output-schema` takes a file path.
const writeSchema = async <T>(
  outputFormat: z.ZodType<T>,
): Promise<Readonly<{ dir: string; file: string }>> => {
  const dir = await mkdtemp(join(tmpdir(), "yok-codex-"));
  const file = join(dir, "schema.json");
  await writeFile(file, JSON.stringify(z.toJSONSchema(outputFormat)));
  return { dir, file };
};

// The folder sits in a temp folder other users may share, so it must be a real folder this user
// owns, and closed to everyone else (an older build made it 0755).
const ensurePrivateDir = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) {
    throw new Error(`${dir} is not a folder owned by this user`);
  }
  if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
};

// Codex takes a replaced system prompt only as a file. It is written on every launch, since the
// system may clear its temp folder during a run, and renamed in, since a Codex that another launch
// just started may be reading the same path.
const writeInstructions = async (
  systemPrompt: SystemPrompt | undefined,
): Promise<Result<string | undefined>> => {
  if (systemPrompt?.mode !== "replace") return { ok: true, value: undefined };
  const { text } = systemPrompt;
  const dir = join(tmpdir(), "yok-system-prompts");
  const file = join(dir, `${createHash("sha256").update(text).digest("hex")}.md`);
  const tempFile = `${file}.tmp-${randomUUID()}`;
  try {
    await ensurePrivateDir(dir);
    await writeFile(tempFile, text, { mode: 0o600 });
    await rename(tempFile, file);
    return { ok: true, value: file };
  } catch (error) {
    // A folder this user cannot search fails the rm too, and its error would hide the first one.
    await rm(tempFile, { force: true }).catch(() => undefined);
    return { ok: false, error: `system prompt file ${file} cannot be written: ${String(error)}` };
  }
};

export type CodexProviderOptions = Readonly<{
  host: ITerminalHost;
  log?: ILogger;
  binary?: string;
  newId?: () => string;
}>;

export const codexProvider = ({
  host,
  log: parentLog = noopLogger,
  binary = "codex",
  newId = randomUUID,
}: CodexProviderOptions): IAgentProvider => {
  const log = parentLog.child({ component: "codex" });

  const launch = async (
    options: LaunchOptions,
  ): Promise<Result<{ terminalName: string; terminal: ITerminal }>> => {
    const { continueSession } = options;
    const terminalName = continueSession?.terminalName ?? newId();
    const session = continueSession === undefined ? [] : ["resume", continueSession.id];
    const sessionLog = log.child({ terminalName });
    const statusLine = statusLineOf(options);
    const instructions = await writeInstructions(options.systemPrompt);
    if (!instructions.ok) {
      sessionLog.error({ err: instructions.error }, "codex not started: no system prompt file");
      return instructions;
    }
    const trustedFolder = await realpathOr(options.cwd);
    const created = await host.create({
      name: terminalName,
      cwd: options.cwd,
      argv: [
        binary,
        ...session,
        ...codexArgs({ ...options, trustedFolder, instructionsFile: instructions.value }),
      ],
      env: options.env ?? {},
      ...(statusLine === undefined ? {} : { statusLine }),
    });
    if (!created.ok) {
      sessionLog.error({ err: created.error }, "codex not started: the terminal session failed");
      return created;
    }
    sessionLog.info({ cwd: options.cwd, model: options.model }, "codex session started");
    return { ok: true, value: { terminalName, terminal: created.value } };
  };

  const relaunch = async (
    terminal: ITerminal,
    sessionId: string,
    options: LaunchOptions,
  ): Promise<Result<void>> => {
    if (options.resume === true) {
      return { ok: false, error: "codex cannot resume a session in its pane" };
    }
    const sessionLog = log.child({ sessionId });
    const instructions = await writeInstructions(options.systemPrompt);
    if (!instructions.ok) {
      sessionLog.error({ err: instructions.error }, "codex not relaunched: no system prompt file");
      return instructions;
    }
    const trustedFolder = await realpathOr(options.cwd);
    const spec = {
      cwd: options.cwd,
      argv: [
        binary,
        ...codexArgs({ ...options, trustedFolder, instructionsFile: instructions.value }),
      ],
      env: options.env ?? {},
    };
    return respawnAgent("codex", terminal, spec, sessionLog);
  };

  const prompt = (terminal: ITerminal, text: string): Promise<Result<void>> =>
    promptTerminal(terminal, text, log);

  // While busy, Codex runs a typed slash command such as /rename at once.
  const promptWhenReady = async (
    terminal: ITerminal,
    text: string,
    options: Readonly<{ whileBusy?: boolean }> = {},
  ): Promise<Result<"sent" | "not-ready">> => {
    const screen = await terminal.capture(undefined, { colors: true });
    if (!screen.ok) return screen;
    const busy = options.whileBusy !== true && BUSY.test(screen.value);
    if (busy || !hasEmptyInput(screen.value)) return { ok: true, value: "not-ready" };
    const typed = await typeLine(terminal, text);
    return typed.ok ? { ok: true, value: "sent" } : typed;
  };

  const stop = (terminal: ITerminal): Promise<Result<void>> => stopTerminal("codex", terminal, log);

  const run = async <T = string>(request: RunRequest<T>): Promise<AgentResult<T>> => {
    const startedAt = Date.now();
    const schema =
      request.outputFormat === undefined ? undefined : await writeSchema(request.outputFormat);
    try {
      const args = codexRunArgs(request, schema?.file);
      const spawned = await spawn(binary, args, {
        cwd: request.cwd,
        ...(request.env === undefined ? {} : { env: request.env }),
        ...(request.abortSignal === undefined ? {} : { signal: request.abortSignal }),
      });
      const result: AgentResult<T> =
        spawned.stopped === "aborted"
          ? { ok: false, error: new Error("run aborted") }
          : interpretCodexOutput(spawned, request.outputFormat);
      const fields = {
        sessionId: result.sessionId,
        cwd: request.cwd,
        args: redactCodexRunArgs(args),
        durationMs: Date.now() - startedAt,
      };
      if (result.ok) log.info(fields, "headless codex exec finished");
      else log.error({ ...fields, err: result.error }, "headless codex exec failed");
      return result;
    } finally {
      if (schema !== undefined) await rm(schema.dir, { recursive: true, force: true });
    }
  };

  return {
    type: "codex",
    // Codex names a plugin's skill PLUGIN:NAME, and a bare $orchestrate would match a person's own
    // skill of that name instead.
    skillPrefix: "$yok:",
    checks: [
      { name: "codex", fix: ["npm i -g @openai/codex"], run: checkBinary(binary) },
      pluginCheck("codex", binary, VERSION),
    ],
    launch,
    relaunch,
    prompt,
    stop,
    limitResetWait: () => Promise.resolve(null),
    promptWhenReady,
    run,
  };
};
