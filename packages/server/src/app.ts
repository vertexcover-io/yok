import { randomUUID } from "node:crypto";
import type { ILogger } from "@yok/sdk";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { errorResponse, type Vars } from "./api.ts";
import { chatRoutes } from "./chats.ts";
import type { GitHubCalls } from "./identity.ts";
import { pullRequestStateRoutes } from "./pr-watch.ts";
import { type ProjectDeps, projectRoutes } from "./projects.ts";
import { doctorRoutes, runRoutes } from "./run.ts";
import { terminalRoutes } from "./terminal.ts";
import { type TriggerRouteDeps, triggerRoutes } from "./trigger.ts";

const requestLogger =
  (log: ILogger): MiddlewareHandler<{ Variables: Vars }> =>
  async (c, next) => {
    const reqId = randomUUID();
    const reqLog = log.child({ component: "http", reqId });
    c.set("log", reqLog);
    const route = { method: c.req.method, path: c.req.path };
    const start = Date.now();
    await next();
    c.header("x-request-id", reqId);
    const fields = { ...route, status: c.res.status, durationMs: Date.now() - start };
    // Every CLI command checks /health first, so it would drown the other lines at info.
    if (c.res.status >= 500) reqLog.error(fields, "request finished");
    else if (route.path === "/api/health") reqLog.debug(fields, "request finished");
    else reqLog.info(fields, "request finished");
  };

export type ApiDeps = TriggerRouteDeps &
  ProjectDeps &
  GitHubCalls &
  Readonly<{
    log: ILogger;
    pid: number;
    version: string;
    startedAt: number;
    // Aborted when the server stops; open terminal sockets close on it.
    stopping: AbortSignal;
    // the clock a session's expiry and a starting run's 5 minutes are read against
    now: () => Date;
  }>;

// Routes are chained so their input and output types build up in the app's type, which the
// client (client.ts) reads through ApiType. createRoot (server.ts) mounts it at /api.
export const createApi = (deps: ApiDeps) =>
  new Hono<{ Variables: Vars }>()
    .use("*", requestLogger(deps.log))
    .onError((error, c) => {
      if (error instanceof HTTPException && error.status === 400) {
        return errorResponse(c, 400, "bad-request", error.message);
      }
      c.get("log").error({ err: error }, "request failed with an unexpected error");
      return errorResponse(c, 500, "internal", error.message);
    })
    .get("/health", (c) =>
      c.json({ pid: deps.pid, version: deps.version, startedAt: deps.startedAt }, 200),
    )
    .get("/me", (c) => {
      const caller = c.get("caller");
      if (caller === undefined) return c.json({ user: null }, 200);
      const { userId: id, user } = caller;
      const login = user.accounts.github?.login ?? null;
      return c.json({ user: { id, name: user.name, email: user.email, login } }, 200);
    })
    // A token revokes itself; a browser session has no token, and cannot name another here.
    .delete("/tokens/current", async (c) => {
      const caller = c.get("caller");
      if (caller === undefined) {
        return errorResponse(c, 401, "unauthenticated", "no token to revoke: run yok login first");
      }
      if (caller.tokenId === undefined) {
        return errorResponse(
          c,
          400,
          "bad-request",
          "only a token can revoke itself: sign out of the browser, or revoke tokens in Settings",
        );
      }
      await deps.storage.users.deleteToken(caller.userId, caller.tokenId);
      return c.json({ revoked: true }, 200);
    })
    .route("/runs", runRoutes(deps))
    .route("/runs", pullRequestStateRoutes(deps))
    .route("/runs", terminalRoutes(deps))
    .route("/chats", chatRoutes(deps))
    .route("/projects", projectRoutes(deps))
    .route("/triggers", triggerRoutes(deps))
    .route("/doctor", doctorRoutes(deps));

export type ApiType = ReturnType<typeof createApi>;
