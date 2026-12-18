import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CommandUnknownOpts } from "@commander-js/extra-typings";
import {
  compileWithProjectConfig,
  createLogger,
  resolveLevel,
  unwrap,
  WorkflowError,
  type WorkflowPlan,
} from "@yok/core";
import { type ILogger, type Result, spawnDetached, withLock, yokHome } from "@yok/sdk";
import { isCompiled, processEnv, selfArgv, VERSION } from "@yok/sdk/internal";
import { logPath, pidPath, publicOrigin, readHomeEnv, readPort, serverDomain } from "@yok/server";
import { createYokClient, type YokClient } from "@yok/server/client";
import * as z from "zod";

const HEALTH_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;

let level: ReturnType<typeof resolveLevel> | null = null;
// Read once, so a bad LOG_LEVEL warns once.
const cliLevel = (): ReturnType<typeof resolveLevel> => {
  level ??= resolveLevel("warn");
  return level;
};

let logger: ILogger | null = null;
// Logs go to stderr, so `--json` output on stdout stays parseable.
export const cliLog = (): ILogger => {
  logger ??= createLogger(
    { service: "yok-cli" },
    {
      destination: { write: (chunk: string) => void process.stderr.write(chunk) },
      level: cliLevel(),
    },
  );
  return logger;
};

export const commandLog = (command: string): ILogger =>
  cliLog().child({ component: "cli", command });

const stackOf = (error: Error): string => {
  const own = error.stack ?? error.message;
  return error.cause instanceof Error ? `${own}\nCaused by: ${stackOf(error.cause)}` : own;
};

// The terminal shows only the message; LOG_LEVEL=debug adds the stack.
export const fail = (problem: string | Error): void => {
  const debug = cliLevel() === "debug" || cliLevel() === "trace";
  const text = typeof problem === "string" ? problem : debug ? stackOf(problem) : problem.message;
  console.error(text);
  process.exitCode = 1;
};

// The original error stays as the cause, so LOG_LEVEL=debug still shows its stack.
export const errorText = (error: unknown): string | Error => {
  if (error instanceof WorkflowError) {
    return new Error(`${error.code}: ${error.message}`, { cause: error });
  }
  return error instanceof Error ? error : String(error);
};

// null means the error is already printed and the exit code set.
export const compileOrFail = async (
  path: string,
  cwd: string,
  configFile: string | null = null,
): Promise<WorkflowPlan | null> => {
  return compileWithProjectConfig(path, cwd, configFile).catch((error: unknown) => {
    fail(errorText(error));
    return null;
  });
};

export { apiErrorText } from "@yok/server/client";

// With no port file yet, port 1 answers nothing and the server counts as unreachable.
export const localUrl = (home: string): string => `http://127.0.0.1:${readPort(home) ?? 1}`;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Plain http is allowed only on this machine, so a login never crosses the network in clear.
export const checkServerUrl = (url: string): Result<string> => {
  if (!URL.canParse(url)) return { ok: false, error: `not a URL: ${url}` };
  const { protocol, hostname } = new URL(url);
  if (protocol === "https:") return { ok: true, value: url };
  if (protocol === "http:" && LOOPBACK_HOSTS.has(hostname)) return { ok: true, value: url };
  return { ok: false, error: `${url} must use https:// unless the server is on this machine` };
};

// Read on every call, since the first server start writes the port. A local command sends no
// token, so a gated server on this machine refuses it with the way to sign in.
export const yokClient = (home: string = yokHome()): YokClient => {
  const origin = publicOrigin(serverDomain(home, readPort(home) ?? 1));
  return createYokClient({
    url: localUrl(home),
    unauthenticated: `this server needs you signed in: run yok login --server ${origin}, then use --remote on your commands`,
    log: cliLog(),
  });
};

export const ENV_KEYS = {
  url: "YOK_SERVER_URL",
  token: "YOK_SERVER_TOKEN",
} as const;

// Saved by yok versions that logged in with a password, which a server no longer accepts.
export const OLD_PASSWORD_KEYS = ["YOK_SERVER_USER", "YOK_SERVER_PASSWORD"] as const;

export type RemoteSettings = Readonly<Record<keyof typeof ENV_KEYS, string>>;

const REQUEST_TIMEOUT_MS = 10_000;

export const parseRemoteSettings = (
  source: Readonly<Record<string, string | undefined>>,
): RemoteSettings => {
  const url = source[ENV_KEYS.url];
  if (!url) throw new Error(`${ENV_KEYS.url} not set; run yok login --server URL`);
  const token = source[ENV_KEYS.token];
  if (!token) {
    const hasPassword = OLD_PASSWORD_KEYS.some((key) => source[key]);
    throw new Error(
      hasPassword
        ? `${url} was saved with a password, which servers no longer accept; run yok login --server ${url}`
        : `${ENV_KEYS.token} not set; run yok login --server ${url}`,
    );
  }
  unwrap(checkServerUrl(url));
  return { url: url.replace(/\/+$/, ""), token };
};

// Both come from the shell when it sets YOK_SERVER_URL, else both from HOME/.env, so a shell
// token is never sent to the saved server and a CI job needs no login.
export const remoteSettings = (home: string): RemoteSettings => {
  const env = processEnv();
  return parseRemoteSettings(env[ENV_KEYS.url] ? env : readHomeEnv(home));
};

const refusedLogin = (url: string): string =>
  `the server did not accept this login: run yok login --server ${url}`;

// The health check needs the status itself, which the typed client folds into one ApiError: a
// proxy answers 502 when yok is down.
export const getFromServer = async (
  { url, token }: RemoteSettings,
  path: string,
): Promise<Response> => {
  const host = new URL(url).host;
  const reply = await fetch(`${url}${path}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (reply === null || reply.status === 502) throw new Error(`${host} is not answering`);
  if (reply.status === 401) throw new Error(refusedLogin(url));
  if (reply.ok) return reply;
  const text = (await reply.text().catch(() => "")).trim().slice(0, 200);
  throw new Error(`${host} answered ${path} with ${reply.status}${text === "" ? "" : `: ${text}`}`);
};

const HealthSchema = z.object({ pid: z.number(), version: z.string(), startedAt: z.number() });

export type Remote = Readonly<{
  client: YokClient;
  url: string;
  health: z.infer<typeof HealthSchema>;
}>;

// Every --remote command but login and logout starts here. It never starts a server, which needs the
// server's own machine. A version mismatch only warns, since most releases change no routes.
export const connect = async (home: string): Promise<Remote> => {
  const settings = remoteSettings(home);
  const reply = await getFromServer(settings, "/api/health");
  const health = HealthSchema.safeParse(await reply.json().catch(() => null));
  if (!health.success) {
    throw new Error(`${new URL(settings.url).host} did not answer /api/health as a yok server`);
  }
  if (health.data.version !== VERSION) {
    console.error(`warning: this CLI is ${VERSION}, the server is ${health.data.version}`);
  }
  const { url, token } = settings;
  const client = createYokClient({
    url,
    token,
    unauthenticated: refusedLogin(url),
    log: cliLog(),
  });
  return { client, url, health: health.data };
};

// The root --remote flag, read from the leaf command that runs.
export const isRemote = (command: CommandUnknownOpts): boolean =>
  command.optsWithGlobals().remote === true;

// The saved login is read only with --remote, so a plain command never leaves this machine.
export const resolveClient = async (
  remote: boolean,
  onOtherVersion: OnOtherVersion = "warn",
): Promise<YokClient> => {
  if (remote) return (await connect(yokHome())).client;
  const home = yokHome();
  await ensureServer(home, replaceBeforeFor(home, CHECKOUT, isCompiled), onOtherVersion);
  return yokClient();
};

// "server status" for a subcommand, "run" for a top-level one.
export const commandPath = (command: CommandUnknownOpts): string =>
  command.parent === null ? "" : `${commandPath(command.parent)} ${command.name()}`.trim();

const REMOTE_COMMANDS = new Set([
  "run",
  "project",
  "trigger",
  "doctor",
  "login",
  "logout",
  "ls",
  "resume",
  "retry",
  "server status",
]);
const SERVER_MACHINE_COMMANDS = new Set(["server start", "server stop", "server restart"]);

// Refuses --remote on a command that acts on this machine before the action runs: the message
// names the command and the exact thing to type instead.
export const checkRemoteFlag = (remote: boolean, path: string): void => {
  const [head = ""] = path.split(" ");
  if (!remote) return;
  if (REMOTE_COMMANDS.has(path) || REMOTE_COMMANDS.has(head)) return;
  if (SERVER_MACHINE_COMMANDS.has(path)) {
    throw new Error(
      `yok ${path} works only on the server's machine: run it there, without --remote`,
    );
  }
  throw new Error(
    `yok ${path} works only on this machine: run it as yok ${path}, without --remote`,
  );
};

const tailOf = (path: string, lines = 20): string =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").slice(-lines).join("\n") : "";

// Signal 0 only checks that the process exists and belongs to this user.
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readServerPid = (home: string): number | null => {
  try {
    const pid = Number.parseInt(readFileSync(pidPath(home), "utf8"), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
};

type Running = Readonly<{ pid: number; version: string; startedAt: number }>;

// The server yok runs here, or null when the pid on the port is not the one in server.pid.
// Another user's process could be on that port.
export const runningServer = async (home: string = yokHome()): Promise<Running | null> => {
  const health = await yokClient(home).health();
  if (!health.ok) return null;
  const { pid } = health.value;
  return pid === readServerPid(home) && isAlive(pid) ? health.value : null;
};

// The starting server writes its port only once it listens, so the port is re-read on each poll.
const waitForHealth = async (home: string, deadline: number): Promise<boolean> => {
  while (Date.now() < deadline) {
    if ((await runningServer(home)) !== null) return true;
    await sleep(POLL_INTERVAL_MS);
  }
  return (await runningServer(home)) !== null;
};

// HOME/source when it holds the yok-dev checkout and CHECKOUT is another one, else null. That home
// belongs to the pinned checkout: its schema and its server follow that code, not CHECKOUT's.
export const pinnedElsewhere = (home: string, checkout: string): string | null => {
  const source = join(home, "source");
  if (!existsSync(source)) return null;
  return realpathSync(source) === realpathSync(checkout) ? null : source;
};

// Takes a pid runningServer vouched for. The server's tmux sessions keep running.
export const stopServer = async (pid: number): Promise<void> => {
  const log = cliLog().child({ component: "cli" });
  const startedAt = Date.now();
  process.kill(pid, "SIGTERM");
  while (isAlive(pid) && Date.now() < startedAt + STOP_TIMEOUT_MS) {
    await sleep(POLL_INTERVAL_MS);
  }
  if (!isAlive(pid)) {
    log.info({ pid, durationMs: Date.now() - startedAt }, "server stopped");
    return;
  }
  log.warn({ pid }, "server still running 5s after SIGTERM");
  throw new Error(`server (pid ${pid}) is still running ${STOP_TIMEOUT_MS / 1000}s after SIGTERM`);
};

const CHECKOUT = join(import.meta.dir, "..", "..", "..");

// From source, a server older than this command runs stale code and is replaced, unless HOME
// belongs to another checkout: a branch's command must not swap the pinned yok-dev server for
// its own code.
export const replaceBeforeFor = (home: string, checkout: string, compiled: boolean): number =>
  compiled || pinnedElsewhere(home, checkout) !== null ? 0 : performance.timeOrigin;

// A server of another version is kept: whatever started it (systemd, a person) restarts it.
export const isCurrentServer = (server: Running | null, replaceBefore: number): boolean =>
  server !== null && server.startedAt >= replaceBefore;

const RESTART_HINT = "If this is a local yok server, run `yok server restart`.";

export const versionWarning = (server: string, cli: string): string | null =>
  server === cli
    ? null
    : `warning: this CLI is ${cli}, the yok server is ${server}; restart the server to use ${cli}.\n${RESTART_HINT}`;

export const runBlocked = (server: string, cli: string): string =>
  `the yok server is on version ${server} and this CLI is ${cli}; restart the server before starting a run.\n${RESTART_HINT}`;

// "stop" is for a command that starts a run: the server checks the plugin against its own
// version, and the plugin ships at the CLI's, so the run would be refused there with fixes that
// do not restart the server.
export type OnOtherVersion = "warn" | "stop";

const checkVersion = (server: Running, onOtherVersion: OnOtherVersion): void => {
  if (server.version === VERSION) return;
  if (onOtherVersion === "stop") throw new Error(runBlocked(server.version, VERSION));
  const warning = versionWarning(server.version, VERSION);
  if (warning !== null) console.error(warning);
};

// Starts the server under a lock, replacing one started before replaceBefore (epoch ms).
export const ensureServer = async (
  home: string = yokHome(),
  replaceBefore: number = replaceBeforeFor(home, CHECKOUT, isCompiled),
  onOtherVersion: OnOtherVersion = "warn",
): Promise<void> => {
  // Checked again inside the lock: another command may have started the server meanwhile.
  const found = await runningServer(home);
  if (found !== null && isCurrentServer(found, replaceBefore)) {
    return checkVersion(found, onOtherVersion);
  }
  // withLock would create a missing home with the umask's mode.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  await withLock(join(home, ".start.lock"), async () => {
    const running = await runningServer(home);
    if (running !== null && isCurrentServer(running, replaceBefore)) {
      return checkVersion(running, onOtherVersion);
    }
    const log = cliLog().child({ component: "cli" });
    if (running !== null) {
      log.info({ pid: running.pid, startedAt: running.startedAt }, "replacing an older server");
      await stopServer(running.pid);
    }

    const [command, ...args] = [...selfArgv(), "server", "start"];
    const startedAt = Date.now();
    const pid = spawnDetached(command, args, {
      cwd: home,
      // The server's env reaches every run's agent session, so a remote login set in this shell
      // stays out of it.
      env: {
        YOK_HOME: home,
        YOK_SERVER_URL: undefined,
        YOK_SERVER_TOKEN: undefined,
        YOK_SERVER_USER: undefined,
        YOK_SERVER_PASSWORD: undefined,
      },
      output: logPath(home),
    });
    log.info({ pid, command: [command, ...args], log: logPath(home) }, "server process started");

    const started = await waitForHealth(home, Date.now() + HEALTH_TIMEOUT_MS);
    if (started) {
      log.info({ pid, durationMs: Date.now() - startedAt }, "server answering /health");
      return;
    }
    const tail = tailOf(logPath(home));
    log.error({ pid, tail }, "server did not answer /health within 5s");
    throw new Error(`yok server did not start within ${HEALTH_TIMEOUT_MS / 1000}s\n${tail}`);
  });
};

// Replaces a running server and starts a stopped one. The new one keeps the old one's port.
export const restartServer = async (home: string = yokHome()): Promise<Running> => {
  await ensureServer(home, Date.now());
  const running = await runningServer(home);
  if (running === null) throw new Error("the yok server stopped right after it started");
  return running;
};

type OpenDecision = Readonly<{
  noOpen: boolean;
  isTTY: boolean;
  platform: NodeJS.Platform;
}>;

// Over SSH with no display, xdg-open can start a text browser that takes over the terminal.
export const shouldOpenBrowser = ({ noOpen, isTTY, platform }: OpenDecision): boolean => {
  if (noOpen || !isTTY) return false;
  const env = processEnv();
  if (env.CI !== undefined && env.CI !== "" && env.CI !== "false") return false;
  if (platform !== "linux") return true;
  return Boolean(env.DISPLAY) || Boolean(env.WAYLAND_DISPLAY);
};

const openerFor = (
  platform: NodeJS.Platform,
  url: string,
): readonly [string, readonly string[]] => {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]];
  return ["xdg-open", [url]];
};

// The URL is always printed as well, so a failed open is only logged.
export const openInBrowser = (url: string): void => {
  const [command, args] = openerFor(process.platform, url);
  try {
    spawnDetached(command, args, { cwd: process.cwd(), output: "ignore" });
  } catch (error) {
    cliLog().debug({ err: error, command }, "could not open the browser");
  }
};

export const openForPerson = (url: string, noOpen: boolean): void => {
  const isTTY = process.stdout.isTTY === true;
  if (shouldOpenBrowser({ noOpen, isTTY, platform: process.platform })) {
    openInBrowser(url);
  }
};
