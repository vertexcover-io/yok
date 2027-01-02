import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { closeSessionReaders, readSession } from "@yok/agent-sessions";
import {
  agentProvider,
  builtInChecks,
  createLogger,
  type DoctorReport,
  loadStartEnv,
  type notifierHooks,
  resolveLevel,
  runDoctor,
  type WorkflowAgent,
  type WorkflowPlan,
  workflowChecks,
  yokTerminalHost,
} from "@yok/core";
import type {
  Check,
  IAgentProvider,
  ILogger,
  IStorage,
  ITerminalHost,
  McpServers,
  Result,
} from "@yok/sdk";
import { createGit, execWithTimeout, noopLogger, openGitHost } from "@yok/sdk";
import { openSessionStore, openStorage, processEnv, VERSION } from "@yok/sdk/internal";
import { Hono, type MiddlewareHandler } from "hono";
import { websocket } from "hono/bun";
import { except } from "hono/combine";
import { compress } from "hono/compress";
import { etag } from "hono/etag";
import prettyFactory from "pino-pretty";
import type { Vars } from "./api.ts";
import { type ApiDeps, createApi } from "./app.ts";
import { createYokClient } from "./client.ts";
import {
  deliverLeftQuestions,
  LEFT_QUESTIONS_CHECK_MS,
  resumeDeliveries,
  stopDeliveries,
} from "./delivery.ts";
import { identityRoutes, missingSignInKeys, requireCaller } from "./identity.ts";
import { integrationRoutes } from "./integrations.ts";
import { CLONE_TIMEOUT_MS } from "./projects.ts";
import { isGated, pidPath, portPath, publicOrigin, readPort, serverDomain } from "./protocol.ts";
import { type PullRequestDeps, pullRequestRoutes } from "./pull-request-routes.ts";
import { repoCodeRoutes } from "./repo-code.ts";
import { startSessionSync, stopSessionSync } from "./session-sync.ts";
import { slackHookRoutes } from "./slack.ts";
import { startScheduler, stopScheduler } from "./trigger.ts";
import { hostGuard, openInEditor, viewerRoutes } from "./viewer.ts";
import { changesRoutes } from "./worktree-changes.ts";

export type CheckCheckout = (
  // env: the env the session will get, checked instead of the checkout's when given
  input: Readonly<{
    cwd: string;
    config?: string;
    plan?: WorkflowPlan;
    env?: Result<Record<string, string>>;
    // a run being relaunched: the doctor checks its saved settings in place of the files'
    run?: Readonly<{ mcpServers?: McpServers }>;
  }>,
) => Promise<Readonly<{ env: Result<Record<string, string>>; report: DoctorReport }>>;

export type Runtime = Readonly<{
  host: ITerminalHost;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  checkCheckout: CheckCheckout;
}>;

// The PR tab's gh calls, as long as pull-requests.ts gives its own.
const GH_TIMEOUT_MS = 60_000;

// The PR tab's GitHub: as the server's own gh login, or as one person when env carries their token,
// which is laid over the server's env.
export const openPullRequestHost = (
  cwd: string,
  env: Readonly<Record<string, string>>,
  storage: IStorage,
) => {
  const exec = execWithTimeout(GH_TIMEOUT_MS, {
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
    ...env,
  });
  return openGitHost(cwd, { storage, exec });
};

export const defaultRuntime = (log: ILogger = noopLogger): Runtime => {
  const host = yokTerminalHost(log);
  return {
    host,
    providerFor: (agent) => agentProvider({ agent, host, log }),
    checkCheckout,
  };
};

export const runtimeChecks = (agent: WorkflowAgent): readonly Check[] => {
  const { host, providerFor } = defaultRuntime();
  return [...host.checks, ...providerFor(agent).checks];
};

// What yok doctor checks on a checkout, plus a workflow's own checks when one is starting. Its
// env checks fall back to process.env, which is the server's.
export const checkCheckoutWith = async (
  runtime: readonly Check[],
  { cwd, config, plan, run, ...given }: Parameters<CheckCheckout>[0],
  doctor: typeof runDoctor = runDoctor,
): ReturnType<CheckCheckout> => {
  const agent = plan?.agent ?? "claude";
  const env = given.env ?? (await loadStartEnv(config ?? null, cwd, plan ?? { env: {}, agent }));
  const declared = plan === undefined ? [] : workflowChecks(plan.doctor, env);
  const report = await doctor({
    cwd,
    config,
    extraChecks: [...runtime, ...declared, ...builtInChecks(plan, env, run)],
  });
  return { env, report };
};

const checkCheckout: CheckCheckout = (input) =>
  checkCheckoutWith(runtimeChecks(input.plan?.agent ?? "claude"), input);

export type RootDeps = ApiDeps &
  PullRequestDeps &
  Readonly<{
    port: number;
    domain: string;
    // SERVER_DOMAIN was set when the server started: every route then needs a caller
    gated: boolean;
    slackFetch?: notifierHooks.Fetch;
  }>;

// These answer for as long as the page is open: etag() would wait for an end that never comes.
const LIVE_ROUTES = ["/stream", "/chats/stream", "/runs/:id/stream", "/api/runs/:id/terminal"];

// The browser keeps its copy but asks each time whether it is still right, since the agent rewrites
// files at any moment. private: no proxy on the way may keep what one person is allowed to see.
const keepInBrowser: MiddlewareHandler = async (c, next) => {
  await next();
  const isRead = c.req.method === "GET" && (c.res.ok || c.res.status === 304);
  if (isRead && !c.res.headers.has("cache-control")) {
    c.header("cache-control", "private, no-cache");
  }
};

// The API sits under /api so its routes never shadow a dashboard page: the API's GET /runs/view
// once also matched the dashboard's GET /runs/:id. The Slack hook is added before the API, whose
// 404 for an unknown path would otherwise answer first. requireCaller sits here and not in
// createApi, so the in-memory client a Slack command uses is not asked for a login.
export const createRoot = (deps: RootDeps) => {
  const api = createApi(deps);
  // A chat command runs through the API's own routes, so it is checked and answered as one
  // from yok --remote is.
  const self = new Hono().route("/api", api);
  const client = createYokClient({
    url: "http://yok.internal",
    send: async (input, init) => self.request(input, init),
  });
  const identityDeps = {
    ...deps,
    publicOrigin: publicOrigin(deps.domain),
    log: deps.log.child({ component: "identity" }),
  };
  return new Hono<{ Variables: Vars }>()
    .use("*", hostGuard(deps.port, deps.domain))
    .use("*", requireCaller(deps))
    .use("*", except(LIVE_ROUTES, compress(), keepInBrowser, etag()))
    .route("/api/hooks/slack", slackHookRoutes({ ...deps, client }))
    .route("/api", api)
    .route("/", identityRoutes(identityDeps))
    .route("/", integrationRoutes({ ...identityDeps, exec: deps.gitExec }))
    .route("/", viewerRoutes({ ...deps, log: deps.log.child({ component: "viewer" }) }))
    .route("/", pullRequestRoutes({ ...deps, log: deps.log.child({ component: "pull-requests" }) }))
    .route("/", changesRoutes({ ...deps, log: deps.log.child({ component: "changes" }) }))
    .route("/", repoCodeRoutes({ ...deps, log: deps.log.child({ component: "code" }) }));
};

// A port the caller names must be free: a service manager or a TLS proxy points at it. The saved
// port falls back to any free one. It answers 503 until startServer loads the app, which needs
// the bound port. The dashboard's /stream stays open and quiet between changes: no idle limit.
const listen = (port: number | undefined, saved: number | null) => {
  const serve = (at: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: at,
      idleTimeout: 0,
      fetch: () => new Response("starting", { status: 503 }),
      websocket,
    });
  if (port !== undefined) return serve(port);
  try {
    return serve(saved ?? 0);
  } catch {
    return serve(0);
  }
};

// A newer server may already have written its own pid, and the CLI trusts only server.pid.
const removeOwnPid = async (home: string): Promise<void> => {
  const pid = await readFile(pidPath(home), "utf8").catch(() => "");
  if (pid === String(process.pid)) await rm(pidPath(home), { force: true });
};

// Callers check /health first: this always starts.
export const startServer = async ({
  home,
  runtime,
  port,
}: {
  home: string;
  runtime?: Runtime;
  port?: number;
}): Promise<Readonly<{ stop: () => Promise<void> }>> => {
  const isTTY = process.stdout.isTTY === true;
  const level = resolveLevel();
  const log = createLogger(
    { service: "yok-server" },
    isTTY
      ? {
          level,
          destination: prettyFactory({
            colorize: true,
            translateTime: "SYS:HH:MM:ss",
            ignore: "pid,hostname",
          }),
        }
      : { level },
  );

  const serverLog = log.child({ component: "server" });
  // Only a home this creates gets 0700; one that exists keeps the mode its owner gave it.
  await mkdir(home, { recursive: true, mode: 0o700 });
  // Opened before the port is bound, so an SQLite too old or a yok.db from a newer yok stops the
  // start with nothing listening.
  const storage = openStorage(home);
  const sessions = openSessionStore(home);
  // Bound before anything starts, so a named port that is taken leaves nothing running.
  const server = listen(port, readPort(home));
  const boundPort = server.port as number;
  const domain = serverDomain(home, boundPort);
  const origin = publicOrigin(domain);
  const gated = isGated(home);
  const noWayIn = gated ? missingSignInKeys(home) : undefined;
  if (noWayIn !== undefined) serverLog.warn({}, noWayIn);

  const { host, providerFor, checkCheckout } = runtime ?? defaultRuntime(log);
  const version = VERSION;
  const viewerLog = log.child({ component: "viewer" });
  const deliveryDeps = { storage, providerFor, host, home, log: viewerLog };
  void resumeDeliveries(deliveryDeps);
  const leftQuestionsCheck = setInterval(() => {
    deliverLeftQuestions(deliveryDeps).catch((error: unknown) =>
      viewerLog.error({ err: error }, "left questions not checked"),
    );
  }, LEFT_QUESTIONS_CHECK_MS);
  const triggersLog = log.child({ component: "triggers" });
  const stopping = new AbortController();
  const gitExec = execWithTimeout(CLONE_TIMEOUT_MS, { GIT_TERMINAL_PROMPT: "0" });
  const git = createGit(gitExec);
  const gitHost: PullRequestDeps["gitHost"] = (cwd, env = {}) =>
    openPullRequestHost(cwd, env, storage);
  startScheduler({
    storage,
    providerFor,
    host,
    home,
    publicOrigin: origin,
    checkCheckout,
    git,
    gitHost,
    log: triggersLog,
    now: () => new Date(),
  });
  startSessionSync({
    storage,
    sessions,
    host,
    log: log.child({ component: "session-sync" }),
    read: readSession,
  });
  const root = createRoot({
    storage,
    sessions,
    providerFor,
    host,
    log,
    home,
    publicOrigin: origin,
    pid: process.pid,
    version,
    startedAt: Date.now(),
    stopping: stopping.signal,
    git,
    gitHost,
    gitExec,
    checkCheckout,
    port: boundPort,
    domain,
    gated,
    now: () => new Date(),
    openInEditor: (target) => openInEditor({ ...target, env: processEnv() }),
  });
  server.reload({ fetch: root.fetch, websocket });
  await writeFile(portPath(home), String(boundPort));
  await writeFile(pidPath(home), String(process.pid));
  serverLog.info({ port: boundPort, pid: process.pid, version, origin }, "server listening");

  const stop = async (): Promise<void> => {
    stopDeliveries();
    clearInterval(leftQuestionsCheck);
    await stopScheduler();
    await stopSessionSync();
    await closeSessionReaders();
    // The live streams and terminal sockets never finish on their own; end them first. stop()
    // then resolves once the other in-flight requests finish, so a run still launching gets
    // recorded.
    stopping.abort();
    await server.stop();
    await storage.close();
    await sessions.close();
    await removeOwnPid(home);
  };

  const shutdown = (signal: string): void => {
    serverLog.info({ signal }, `received ${signal}; stopping once in-flight requests finish`);
    void stop().then(() => {
      serverLog.info({}, "server stopped; tmux sessions keep running");
      process.exit(0);
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  return { stop };
};
