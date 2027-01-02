import { randomUUID } from "node:crypto";
import { CHAT_WORKFLOW, type WorkflowAgent, WorkflowAgentSchema } from "@yok/core";
import type {
  IAgentProvider,
  ILogger,
  IStorage,
  ITerminalHost,
  Result,
  State,
  WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  findRunRequest,
  type ISessionStore,
  processEnv,
  type StartRunRequest,
} from "@yok/sdk/internal";
import type { Context } from "hono";
import { Hono } from "hono";
import * as z from "zod";
import { jsonBody, type Vars } from "./api.ts";
import { isAgentAlive, readStateOrNull, scheduleDelivery } from "./delivery.ts";
import type { GitHubCalls } from "./identity.ts";
import { deleteRun } from "./projects.ts";
import {
  type ConfirmRunBody,
  ConfirmRunBodySchema,
  readHomeEnv,
  type StartChatBody,
  StartChatBodySchema,
} from "./protocol.ts";
import {
  conflict,
  type GitDeps,
  type LaunchError,
  noSuchRun,
  type RunDeps,
  refusalResponse,
  refuseOtherOwner,
  relaunchFoundRun,
  startForCaller,
  startProjectRun,
  withRunLock,
} from "./run.ts";

// The conversations of the Chats page. Each is a run of the chat workflow, started with source
// "chat", whose one step never finishes. chat.ts is something else: questions on a finished run.

type ReadDeps = Readonly<{
  storage: IStorage;
  host: ITerminalHost;
  providerFor: (agent: WorkflowAgent) => IAgentProvider;
  now: () => Date;
}>;
type ChatDeps = RunDeps &
  GitDeps &
  GitHubCalls &
  ReadDeps &
  Readonly<{ sessions: ISessionStore; log: ILogger }>;

export type ChatStatus =
  | "your-turn"
  | "working"
  | "asked"
  | "wants-run"
  | "stopped"
  // its agent is starting again, and its terminal shows no input box yet
  | "resuming";

export type ChatSummary = Readonly<{
  id: string;
  // null until its agent names it
  name: string | null;
  project: string;
  agent: WorkflowAgent;
  status: ChatStatus;
  // one that does not run is resumed before it is shown
  isRunning: boolean;
  usedAt: string;
  // the run its agent asked for, which the person has not answered
  request: (StartRunRequest & Readonly<{ since: string }>) | null;
}>;

// What only this server knows of its chats. It starts every agent, so nothing else has to know.

// how many pages show each chat now
const shown = new Map<string, number>();
// chats whose agent was just started: what they read as until its screen says more, at the latest
// until the time given
const begun = new Map<string, Readonly<{ status: ChatStatus; until: number }>>();
const closing = new Map<string, Promise<void>>();
const opening = new Map<string, Promise<Result<OpenedChat, LaunchError>>>();
// the places held for chats that are starting, each by its chat's id or a made-up one, and whose
const places = new Map<string, string | undefined>();
const placeQueues = new Map<string | undefined, Promise<unknown>>();

let opensAndStops = 0;
export const countOpensAndStops = (): number => opensAndStops;

type OpenedChat = Readonly<{ id: string }>;

// Long enough for an agent to draw its input box.
const BEGIN_MS = 20_000;

// Counts a page as showing the chat until the function it returns is called.
export const showChat = (id: string): (() => void) => {
  shown.set(id, (shown.get(id) ?? 0) + 1);
  return () => {
    const left = (shown.get(id) ?? 1) - 1;
    if (left === 0) shown.delete(id);
    else shown.set(id, left);
  };
};

const agentOf = ({ inputs }: WorkflowRun): WorkflowAgent =>
  WorkflowAgentSchema.catch("claude").parse(inputs.agent);

const readAgentStatus = async (
  run: WorkflowRun,
  state: State | null,
  live: ReadonlySet<string>,
  deps: ReadDeps,
): Promise<ChatStatus> => {
  const now = deps.now().getTime();
  const start = begun.get(run.id);
  const isBeginning = start !== undefined && now < start.until;
  if (run.terminal === null) {
    return now - Date.parse(run.createdAt) < BEGIN_MS * 3 ? "working" : "stopped";
  }
  if (!live.has(run.terminal)) return isBeginning ? start.status : "stopped";
  if (state !== null && findRunRequest(state) !== undefined) return "wants-run";
  if (state?.blockers.some(({ reason }) => reason === "approval")) return "asked";
  const screen = await deps.providerFor(agentOf(run)).readScreen(deps.host.find(run.terminal));
  if (!screen.ok || screen.value === null) return isBeginning ? start.status : "working";
  if (screen.value.isWorking) {
    begun.delete(run.id);
    return "working";
  }
  // A new chat's box stands empty for a moment before its agent takes up the first message.
  if (isBeginning && (screen.value.draft === null || start.status === "working")) {
    return start.status;
  }
  begun.delete(run.id);
  // A question stands above a half-written message. One that a stop left in the run is no longer
  // asked, and its input box is empty.
  const isOverDraft =
    screen.value.draft !== "" && state?.blockers.some(({ reason }) => reason === "question");
  return screen.value.draft === null || isOverDraft ? "asked" : "your-turn";
};

// When the chat's newest event was stored, leaving out the one that says its agent was closed.
const readUsedAt = async (run: WorkflowRun, state: State | null, deps: ReadDeps) => {
  if (state === null) return run.createdAt;
  const before = state.lastEventSeq - 2;
  const last = await deps.storage.runs.readEvents(run.id, before > 0 ? before : undefined);
  return last.findLast(({ type }) => type !== "agent.closed")?.ts ?? run.createdAt;
};

const summarizeChat = async (
  run: WorkflowRun,
  live: ReadonlySet<string>,
  deps: ReadDeps,
): Promise<ChatSummary> => {
  const state = await readStateOrNull(deps.storage, run.id);
  const [status, usedAt] = await Promise.all([
    readAgentStatus(run, state, live, deps),
    readUsedAt(run, state, deps),
  ]);
  const request = state === null ? undefined : findRunRequest(state);
  return {
    id: run.id,
    name: run.name,
    project: run.project,
    agent: agentOf(run),
    // a chat yok closed to make room waits for the person as it did before
    status: status === "stopped" && state?.closedBy === "yok" ? "your-turn" : status,
    isRunning: status !== "stopped",
    usedAt,
    request: request === undefined ? null : { ...request.details, since: request.since },
  };
};

const readChats = async (userId: string | undefined, deps: ReadDeps) => {
  const [runs, terminals] = await Promise.all([deps.storage.runs.listRuns(), deps.host.list()]);
  const live = new Set(terminals);
  const chats = await Promise.all(
    runs
      .filter((run) => run.source === "chat" && (userId === undefined || run.user === userId))
      .map(async (run) => ({ run, chat: await summarizeChat(run, live, deps) })),
  );
  return chats.toSorted((a, b) => b.chat.usedAt.localeCompare(a.chat.usedAt));
};

// The chats of one person, or of everyone on a server without sign-in, the one used last first.
export const listChats = async (
  userId: string | undefined,
  deps: ReadDeps,
): Promise<readonly ChatSummary[]> => (await readChats(userId, deps)).map(({ chat }) => chat);

const readLimit = (home: string, key: string, fallback: number): number =>
  z.coerce
    .number()
    .int()
    .min(1)
    .catch(fallback)
    .parse(readHomeEnv(home)[key] ?? processEnv()[key]);

const readLimits = (home: string) => ({
  soft: readLimit(home, "YOK_CHATS_SOFT_LIMIT", 4),
  hard: readLimit(home, "YOK_CHATS_HARD_LIMIT", 6),
});

// The chat's run is left as it was: its step stays open, and opening the chat carries it on.
const closeAgent = (
  run: WorkflowRun,
  terminal: string,
  by: NonNullable<State["closedBy"]>,
  deps: ChatDeps,
): Promise<void> => {
  const { id } = run;
  const going = closing.get(id);
  if (going !== undefined) return going;
  begun.delete(id);
  const close = async () => {
    const ref = { id, cwd: run.cwd, name: run.name ?? id };
    const event = { type: "agent.closed", source: "viewer", payload: { by } };
    const stored = await appendRunEvent(deps.storage, ref, event);
    if (!stored.ok) deps.log.error({ runId: id, err: stored.error }, "a close was not stored");
    const killed = await deps.host.find(terminal).kill();
    if (!killed.ok) deps.log.error({ runId: id, err: killed.error }, "a chat's agent still runs");
  };
  const closed = close().finally(() => {
    closing.delete(id);
    opensAndStops += 1;
  });
  closing.set(id, closed);
  return closed;
};

// A person's checks go one at a time, so two chats never take the same last place.
const inPlaceQueue = <T>(userId: string | undefined, work: () => Promise<T>): Promise<T> => {
  const next = (placeQueues.get(userId) ?? Promise.resolve()).then(work);
  const settled = next.catch(() => undefined);
  placeQueues.set(userId, settled);
  void settled.then(() => {
    if (placeQueues.get(userId) === settled) placeQueues.delete(userId);
  });
  return next;
};

// Holds a place for the chat KEY names among the person's running ones, and closes the agents that
// make way for it. At the hard limit it is refused, and THEN says what to press afterwards.
const takePlace = (
  key: string,
  userId: string | undefined,
  then: string,
  deps: ChatDeps,
): Promise<Result<null, LaunchError>> =>
  inPlaceQueue(userId, async () => {
    const { soft, hard } = readLimits(deps.home);
    const running = (await readChats(userId, deps)).flatMap(({ run, chat }) => {
      const { id, terminal } = run;
      // one with no terminal yet is counted by the place it holds
      const isCounted = chat.isRunning && terminal !== null;
      return isCounted && !closing.has(id) && !places.has(id)
        ? [{ run, terminal, status: chat.status }]
        : [];
    });
    const count = running.length + [...places.values()].filter((who) => who === userId).length;
    if (count >= hard) {
      return conflict(
        `You have ${count} ${count === 1 ? "chat" : "chats"} running, which is the most you can run at once. Stop one, or wait for one to finish, and then ${then}.`,
      );
    }
    places.set(key, userId);
    running
      .filter(({ run, status }) => status === "your-turn" && !shown.has(run.id))
      .toReversed()
      .slice(0, Math.max(0, count + 1 - soft))
      .forEach(({ run, terminal }) => void closeAgent(run, terminal, "yok", deps));
    return { ok: true, value: null };
  });

const launchChat = async (
  { prompt, project, agent }: StartChatBody,
  userId: string | undefined,
  deps: ChatDeps,
): Promise<Result<OpenedChat, LaunchError>> => {
  const started = await startProjectRun(
    { workflow: CHAT_WORKFLOW, project, inputs: { prompt, agent } },
    deps,
    deps.log,
    { source: "chat", agent, ...(userId === undefined ? {} : { user: userId }) },
  );
  if (!started.ok) return started;
  const { id } = started.value.run;
  begun.set(id, { status: "working", until: deps.now().getTime() + BEGIN_MS });
  return { ok: true, value: { id } };
};

const startChat = async (
  body: StartChatBody,
  userId: string | undefined,
  deps: ChatDeps,
): Promise<Result<OpenedChat, LaunchError>> => {
  const key = randomUUID();
  const place = await takePlace(key, userId, "press Start chat again", deps);
  if (!place.ok) return place;
  return launchChat(body, userId, deps).finally(() => places.delete(key));
};

// A chat its agent never named has no conversation to go back to, so a new one takes its place.
const restartChat = async (run: WorkflowRun, deps: ChatDeps) => {
  const prompt = z.string().parse(run.inputs.prompt);
  const body = { prompt, project: run.project, agent: agentOf(run) };
  const started = await launchChat(body, run.user, deps);
  if (!started.ok) return started;
  // only the new one counts towards the limits from here
  places.delete(run.id);
  begun.delete(run.id);
  await deleteRun(deps.storage, run, deps.host, deps.sessions);
  return started;
};

const resumeChat = async (
  run: WorkflowRun,
  deps: ChatDeps,
): Promise<Result<OpenedChat, LaunchError>> => {
  const { id, name, user } = run;
  await closing.get(id);
  if (await isAgentAlive(run, deps.host)) return { ok: true, value: { id } };
  const place = await takePlace(id, user, `open "${name ?? "New chat"}" again`, deps);
  if (!place.ok) return place;
  begun.set(id, { status: "resuming", until: Number.POSITIVE_INFINITY });
  try {
    if (name === null) return await restartChat(run, deps);
    const resumed = await withRunLock(id, () => relaunchFoundRun(deps, deps.log, id));
    if (!resumed.ok) return resumed;
    begun.set(id, { status: "resuming", until: deps.now().getTime() + BEGIN_MS });
    return { ok: true, value: { id } };
  } finally {
    places.delete(id);
    if (begun.get(id)?.until === Number.POSITIVE_INFINITY) begun.delete(id);
  }
};

// Two pages that open the same chat share one start of its agent.
const openChat = (run: WorkflowRun, deps: ChatDeps): Promise<Result<OpenedChat, LaunchError>> => {
  const going = opening.get(run.id);
  if (going !== undefined) return going;
  const opened = resumeChat(run, deps).finally(() => {
    opening.delete(run.id);
    opensAndStops += 1;
  });
  opening.set(run.id, opened);
  return opened;
};

const stopChat = async (
  run: WorkflowRun,
  deps: ChatDeps,
): Promise<Result<Readonly<{ stopped: string }>, LaunchError>> => {
  const { id, terminal } = run;
  if (terminal === null || opening.has(id)) {
    return conflict("This chat is still starting. Stop it once its terminal shows.");
  }
  await closeAgent(run, terminal, "person", deps);
  return { ok: true, value: { stopped: id } };
};

type RunAnswer =
  | Readonly<{ outcome: "started"; runId: string; message: string }>
  | Readonly<{ outcome: "cancelled"; message: string }>;

// Records the person's answer, which closes the request, and has it typed into the chat's terminal.
const answerRequest = async (
  run: WorkflowRun,
  answer: RunAnswer,
  userId: string | undefined,
  deps: ChatDeps,
): Promise<void> => {
  const ref = { id: run.id, cwd: run.cwd, name: run.name ?? run.id };
  const stored = await appendRunEvent(deps.storage, ref, {
    type: "agent.run.answered",
    source: "viewer",
    payload: { ...answer, ...(userId === undefined ? {} : { userId }) },
  });
  if (!stored.ok)
    deps.log.error({ runId: run.id, error: stored.error }, "an answer was not stored");
  void scheduleDelivery(run.id, deps);
};

// The open request of the chat, or why there is none to answer.
const requireRequest = async (
  id: string,
  deps: ChatDeps,
): Promise<Result<StartRunRequest, LaunchError>> => {
  const state = await readStateOrNull(deps.storage, id);
  const request = state === null ? undefined : findRunRequest(state);
  if (request === undefined) return conflict("This chat no longer asks to start a run.");
  return { ok: true, value: request.details };
};

const isNameFree = async (name: string, project: string, deps: ChatDeps): Promise<boolean> =>
  (await deps.storage.runs.findRunsByName(name)).every((run) => run.project !== project);

// The chat's lock keeps a second press of Start run from starting the run twice.
const confirmRun = (
  c: Context<{ Variables: Vars }>,
  run: WorkflowRun,
  { prompt, project, workflow, interaction }: ConfirmRunBody,
  deps: ChatDeps,
) =>
  withRunLock(run.id, async () => {
    const request = await requireRequest(run.id, deps);
    if (!request.ok) return request;
    const asked = request.value.name;
    const name =
      asked !== undefined && (await isNameFree(asked, project, deps)) ? { name: asked } : {};
    const body = { project, workflow, inputs: { prompt }, policies: { interaction }, ...name };
    const started = await startForCaller(c, deps, body, "web");
    if (!started.ok) return started;
    const { run: launched, note } = started.value;
    const called = name.name ?? launched.id;
    const message = `yok: started run ${called} (${workflow}, ${project}), as you confirmed`;
    const answer = { outcome: "started", runId: launched.id, message } as const;
    await answerRequest(run, answer, c.get("caller")?.userId, deps);
    const value = {
      run: { id: launched.id },
      name: called,
      ...(note === undefined ? {} : { note }),
    };
    return { ok: true, value };
  });

const cancelRequest = (run: WorkflowRun, userId: string | undefined, deps: ChatDeps) =>
  withRunLock(run.id, async () => {
    const request = await requireRequest(run.id, deps);
    if (!request.ok) return request;
    const message = "yok: you cancelled the run";
    await answerRequest(run, { outcome: "cancelled", message }, userId, deps);
    return { ok: true, value: { cancelled: true } };
  });

// The chat the route names, when it is the caller's.
const requireChat = async (
  c: Context<{ Variables: Vars }>,
  deps: ChatDeps,
): Promise<Result<WorkflowRun, LaunchError>> => {
  const id = c.req.param("id") ?? "";
  const run = await deps.storage.runs.findRun(id);
  if (run?.source !== "chat") return noSuchRun(id);
  const refused = await refuseOtherOwner(deps, id, c.get("caller")?.userId);
  return refused ?? { ok: true, value: run };
};

// Mounted at /chats by app.ts. Chained, so each route's input and output types reach ApiType.
export const chatRoutes = (given: ChatDeps) => {
  const deps = { ...given, log: given.log.child({ component: "chats" }) };
  return new Hono<{ Variables: Vars }>()
    .get("/", async (c) => c.json({ chats: await listChats(c.get("caller")?.userId, deps) }, 200))
    .post("/", jsonBody(StartChatBodySchema), async (c) => {
      const started = await startChat(c.req.valid("json"), c.get("caller")?.userId, deps);
      return started.ok ? c.json(started.value, 201) : refusalResponse(c, started.error);
    })
    .post("/:id/open", async (c) => {
      const chat = await requireChat(c, deps);
      const opened = chat.ok ? await openChat(chat.value, deps) : chat;
      return opened.ok ? c.json(opened.value, 200) : refusalResponse(c, opened.error);
    })
    .post("/:id/stop", async (c) => {
      const chat = await requireChat(c, deps);
      const stopped = chat.ok ? await stopChat(chat.value, deps) : chat;
      return stopped.ok ? c.json(stopped.value, 200) : refusalResponse(c, stopped.error);
    })
    .post("/:id/run/start", jsonBody(ConfirmRunBodySchema), async (c) => {
      const chat = await requireChat(c, deps);
      const started = chat.ok ? await confirmRun(c, chat.value, c.req.valid("json"), deps) : chat;
      return started.ok ? c.json(started.value, 201) : refusalResponse(c, started.error);
    })
    .post("/:id/run/cancel", async (c) => {
      const chat = await requireChat(c, deps);
      const answered = chat.ok
        ? await cancelRequest(chat.value, c.get("caller")?.userId, deps)
        : chat;
      return answered.ok ? c.json(answered.value, 200) : refusalResponse(c, answered.error);
    });
};
