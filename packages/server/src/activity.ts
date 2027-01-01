import { basename } from "node:path";
import type { AnsweredQuestion, Blocker, Event, State } from "@yok/sdk";
import { builtInHandlers, EVENT_SCHEMAS, findNodeRuns, nodePath } from "@yok/sdk/internal";
import * as z from "zod";
import { PR_NUMBER, skipReason } from "./overview.ts";

// good: a run or step started or finished. bad: something failed, or cannot go on without help.
type Tone = "good" | "bad" | "plain";

// isMarkdown: what a person or the agent wrote in a comment, kept whole for the page to format.
export type ActivityDetail = Readonly<{ label: string | null; text: string; isMarkdown: boolean }>;

// text is what happened. by is who did it, whose name the page writes before the text; its userId
// is null on a server with no sign-in. until is when yok goes on.
export type ActivityLine = Readonly<{
  at: string;
  tone: Tone;
  text: string;
  by: Readonly<{ userId: string | null }> | null;
  tookMs: number | null;
  until: string | null;
  details: readonly ActivityDetail[];
  // artifacts of the run, by their paths
  files: readonly string[];
  links: readonly Readonly<{ name: string; url: string }>[];
  // how many times it happened in a row
  count: number;
}>;

// What a closed step says of its lines.
type Told = Readonly<{
  questions: number;
  comments: number;
  waitedMs: number;
  hitLimit: boolean;
  sentBack: boolean;
}>;

export type StepState =
  | "running"
  | "done"
  // it ended well, with a review that asked for changes
  | "changes"
  | "failed"
  | "stopped"
  | "skipped";

type ActivityStep = Readonly<{
  kind: "step";
  key: string;
  path: string;
  // what a fix step fixes; null for a step known by its path
  name: string | null;
  // the round of the loop it is in; null outside a loop
  round: number | null;
  state: StepState;
  startedAt: string | null;
  endedAt: string | null;
  summary: string | null;
  // what it last said of its progress, while it runs
  latest: Readonly<{ text: string; at: string }> | null;
  // what a person has to do before it can go on
  waiting: Readonly<{ kind: "answer" | "approval"; since: string }> | null;
  lines: readonly ActivityLine[];
  told: Told;
}>;

// run: a line about the whole run. rest: lines no step holds, such as comments after the run's end.
export type ActivityItem =
  | ActivityStep
  | Readonly<{ kind: "run"; line: ActivityLine }>
  | Readonly<{ kind: "rest"; isOver: boolean; lines: readonly ActivityLine[]; told: Told }>;

// join: lines of one join that follow each other become one. once: told one time in a run.
type Draft = Readonly<{
  line: ActivityLine;
  join?: string;
  once?: string;
  tag?: "progress" | "question" | "answer" | "comment" | "limit" | "sent-back";
  ofRun?: true;
}>;

type EventType = keyof typeof EVENT_SCHEMAS;
type EventOf = { readonly [T in EventType]: z.infer<(typeof EVENT_SCHEMAS)[T]> };
type Around = Readonly<{ raw: Event; events: readonly Event[] }>;
type Writers = {
  readonly [T in EventType]?: (event: EventOf[T], around: Around) => Draft | null;
};

const SCHEMAS: { readonly [T in EventType]: z.ZodType<EventOf[T]> } = EVENT_SCHEMAS;

const isKnown = (type: string): type is EventType => Object.hasOwn(EVENT_SCHEMAS, type);

// Undefined for an event its schema refuses, such as one an older yok stored in another shape.
const read = <T extends EventType>(type: T, event: Event): EventOf[T] | undefined =>
  event.type === type ? SCHEMAS[type].safeParse(event).data : undefined;

const TEXT_LIMIT = 600;
const cut = (text: string): string =>
  text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT).trimEnd()}…` : text;

const say = (
  { raw }: Around,
  tone: Tone,
  text: string,
  more: Partial<ActivityLine> = {},
): ActivityLine => ({
  at: raw.ts,
  tone,
  text,
  by: null,
  tookMs: null,
  until: null,
  details: [],
  files: [],
  links: [],
  count: 1,
  ...more,
});

const detail = (text: string | undefined): readonly ActivityDetail[] =>
  text === undefined || text.trim() === ""
    ? []
    : [{ label: null, text: cut(text), isMarkdown: false }];

const quote = (text: string | undefined): readonly ActivityDetail[] =>
  text === undefined || text.trim() === "" ? [] : [{ label: null, text, isMarkdown: true }];

const msBetween = (from: string, to: string): number => Date.parse(to) - Date.parse(from);

const nameModel = (model: string): string => {
  const [, family, major, minor] = /^claude-([a-z]+)-(\d+)-(\d{1,2})\b/.exec(model) ?? [];
  if (family === undefined) return model;
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}.${minor}`;
};

const writeStarted = ({
  agentState,
  mode,
}: EventOf["workflow.node.started"]["payload"]): string => {
  const model = agentState?.model ?? null;
  const effort = agentState?.effort;
  return [
    "Started",
    ...(model === null ? [] : [` on ${nameModel(model)}`]),
    ...(effort === undefined ? [] : [`, ${effort} effort`]),
    ...(mode === "subagent" ? [`${effort === undefined ? "" : ","} in a helper agent`] : []),
  ].join("");
};

const FIX_NAMES: ReadonlyMap<string, string> = new Map([
  ["review", "Fix review findings"],
  ["qa", "Fix QA bugs"],
  ["pr", "Fix pull request feedback"],
]);

const FixStartSchema = z.object({
  payload: z.object({ stage: z.literal("fix"), input: z.object({ source: z.string() }) }),
});

const nameFix = (started: Event): string | null =>
  FIX_NAMES.get(FixStartSchema.safeParse(started).data?.payload.input.source ?? "") ?? null;

const nameLoop = (id: string): string => id.replaceAll("-", " ");

const CONTAINERS: ReadonlySet<string> = new Set(["loop", "switch", "include", "parallel", "group"]);
const isStep = (nodeType: string): boolean => nodeType !== "context" && !CONTAINERS.has(nodeType);

const findStart = ({ raw, events }: Around): string | null =>
  events.findLast(
    (e) => e.type === "workflow.node.started" && e.nodeRunId === raw.nodeRunId && e.seq < raw.seq,
  )?.ts ?? null;

const sinceStart = (around: Around): number | null => {
  const from = findStart(around);
  return from === null ? null : msBetween(from, around.raw.ts);
};

const findQuestion = ({ raw, events }: Around, toolUseId: string | undefined) => {
  const asked = events.findLast((e) => {
    if (e.type !== "agent.question.asked" || e.seq > raw.seq) return false;
    return read("agent.question.asked", e)?.payload.toolUseId === toolUseId;
  });
  return asked === undefined ? undefined : { at: asked.ts, ...read("agent.question.asked", asked) };
};

const RUN_ENDS: ReadonlySet<string> = new Set([
  "workflow.completed",
  "workflow.failed",
  "workflow.cancelled",
]);

const isRunOver = (events: readonly Event[]): boolean =>
  RUN_ENDS.has(
    events.findLast(({ type }) => RUN_ENDS.has(type) || type === "workflow.resumed")?.type ?? "",
  );

const ENDS_JUST_ANSWERED: ReadonlySet<string> = new Set([
  "agent.question.asked",
  "workflow.node.completed",
  "workflow.node.failed",
  "workflow.node.cancelled",
  "workflow.node.interrupted",
]);

// What a person last answered, until a step ends or the agent asks again. A run that is over shows
// none, since nothing after its end would clear it.
export const listJustAnswered = (events: readonly Event[]): readonly AnsweredQuestion[] => {
  const at = events.findLastIndex(({ type }) => type === "agent.question.answered");
  const answered = events[at];
  if (answered === undefined || isRunOver(events)) return [];
  if (events.slice(at + 1).some(({ type }) => ENDS_JUST_ANSWERED.has(type))) return [];
  const { answers = [], autoAfterMinutes } =
    read("agent.question.answered", answered)?.payload ?? {};
  return autoAfterMinutes === undefined ? answers : [];
};

const findLimitEnd = ({ raw, events }: Around): string | null =>
  events
    .map((e) => read("agent.limit.waiting", e)?.payload)
    .find((waiting) => waiting?.limitEventId === raw.id)?.resumeAt ?? null;

const findErrorEnd = ({ raw, events }: Around): string | null =>
  events
    .map((e) => read("agent.error.waiting", e)?.payload)
    .find((waiting) => waiting?.errorEventId === raw.id)?.resumeAt ?? null;

const RefusalSchema = z.object({
  issues: z.array(
    z.object({
      message: z.string().optional(),
      findings: z.array(z.object({ message: z.string() })).optional(),
    }),
  ),
});

// done prints its refusal as JSON inside the error's message.
const readRefusal = (message: string): readonly string[] => {
  try {
    const { issues } = RefusalSchema.parse(JSON.parse(message));
    return issues.flatMap(({ findings, message: own }) => [
      ...(findings ?? []).map((finding) => finding.message),
      ...(own === undefined ? [] : [own]),
    ]);
  } catch {
    return [message];
  }
};

const isBeforeRun = (createdAt: string | undefined, { events }: Around): boolean =>
  createdAt !== undefined && Date.parse(createdAt) < Date.parse(events[0]?.ts ?? "");

const namePlace = (file: string | undefined): string => {
  if (file === undefined) return "the run";
  const number = PR_NUMBER.exec(file)?.[1];
  return number === undefined ? basename(file) : `pull request #${number}`;
};

type CommentAt = Pick<EventOf["artifact.comment.replied"]["payload"], "file" | "anchor">;

// A question on a repository or its code has no file: its anchor names them.
const nameCommented = ({ file, anchor }: CommentAt): string => {
  if (anchor === undefined || !("repo" in anchor)) return namePlace(file);
  return "path" in anchor ? basename(anchor.path) : `${anchor.repo}:${anchor.branch}`;
};

const PULL_REQUEST_HOST = "github";

const ENDS = {
  done: ["good", "Finished"],
  changes: ["good", "Asked for changes"],
  failed: ["bad", "Did not pass"],
} as const;

// The words for each event worth a line. An event with no entry is left out: yok's own calls, and
// what another event already tells.
const WRITERS: Writers = {
  "workflow.started": ({ payload }, around) => ({
    line: say(around, "good", `Run started with the ${payload.workflow} workflow`),
    ofRun: true,
  }),
  "workflow.completed": (_, around) => ({
    line: say(around, "good", "Run finished", {
      tookMs: msBetween(around.events[0]?.ts ?? around.raw.ts, around.raw.ts),
    }),
    ofRun: true,
  }),
  "workflow.failed": (_, around) => ({ line: say(around, "bad", "Run failed"), ofRun: true }),
  "workflow.cancelled": (_, around) => ({
    line: say(around, "plain", "Run cancelled"),
    ofRun: true,
  }),
  "workflow.resumed": (_, around) => ({
    line: say(around, "plain", "Run picked up again"),
    ofRun: true,
  }),
  "workflow.blocked": ({ payload }, around) => ({
    line: say(around, "bad", "Run cannot go on: a file is missing", {
      details: detail(payload.missing.join(", ")),
    }),
  }),
  "workflow.node.started": ({ payload }, around) => {
    if (payload.nodeType === "context") {
      return { line: say(around, "plain", "Making room in the agent's memory") };
    }
    if (!isStep(payload.nodeType)) return null;
    return { line: say(around, "good", writeStarted(payload)) };
  },
  "workflow.node.completed": ({ payload }, around) => {
    if (payload.nodeType === "context") {
      return {
        line: say(around, "plain", "Agent's memory has room again", { tookMs: sinceStart(around) }),
      };
    }
    if (!isStep(payload.nodeType)) return null;
    const [tone, text] = ENDS[judge(payload.output)];
    const artifacts = payload.artifacts ?? [];
    return {
      line: say(around, tone, text, {
        tookMs: sinceStart(around),
        details: detail(payload.summary),
        files: artifacts.flatMap((artifact) => ("path" in artifact ? [artifact.path] : [])),
        links: artifacts.flatMap((artifact) =>
          "url" in artifact && artifact.url.startsWith("https://")
            ? [{ name: artifact.name, url: artifact.url }]
            : [],
        ),
      }),
    };
  },
  "workflow.node.failed": ({ nodeId, payload }, around) => {
    if (isStep(payload.nodeType)) {
      const details = detail(payload.error.message);
      return { line: say(around, "bad", "Failed", { tookMs: sinceStart(around), details }) };
    }
    if (payload.error.kind !== "exhausted") return null;
    const text = `The ${nameLoop(nodeId)} used up its ${payload.attempts} rounds`;
    return { line: say(around, "bad", text), ofRun: true };
  },
  "workflow.node.progressed": ({ payload }, around) => ({
    line: say(around, "plain", payload.text, {
      files: payload.files ?? [],
      links: payload.links ?? [],
    }),
    tag: "progress",
  }),
  "workflow.node.cancelled": ({ payload }, around) =>
    isStep(payload.nodeType)
      ? { line: say(around, "plain", "Cancelled", { tookMs: sinceStart(around) }) }
      : null,
  "workflow.node.skipped": ({ payload }, around) =>
    isStep(payload.nodeType)
      ? {
          line: say(around, "plain", "Skipped", {
            details: detail(skipReason(payload.skip) ?? ""),
          }),
        }
      : null,
  "workflow.node.interrupted": ({ payload }, around) =>
    isStep(payload.nodeType)
      ? { line: say(around, "bad", "Cut off: the agent's session ended") }
      : null,
  // the Started line of the step it was for names a model the agent did restart on
  "workflow.model.applied": ({ payload }, around) =>
    payload.applied
      ? null
      : {
          line: say(around, "bad", `Could not switch the agent to ${nameModel(payload.model)}`, {
            details: detail(payload.reason),
          }),
        },
  "workflow.session.replaced": (_, around) => ({
    line: say(around, "plain", "Agent went on in a new session"),
  }),
  "workspace.created": ({ payload }, around) => ({
    line: say(around, "plain", `Made the branch ${payload.branch}`),
  }),
  "workspace.create-failed": ({ payload }, around) => ({
    line: say(around, "bad", "Could not make the workspace", {
      details: payload.errors.flatMap(({ message }) => detail(message)),
    }),
  }),
  "workspace.repository.added": ({ payload }, around) => ({
    line: say(around, "plain", `Added the repository ${payload.repoId}`),
  }),
  "workspace.repository.add-failed": ({ payload }, around) => ({
    line: say(around, "bad", `Could not add the repository ${payload.repoId}`, {
      details: detail(payload.error.message),
    }),
  }),
  "agent.question.asked": ({ payload: { questions } }, around) => ({
    line: say(
      around,
      "plain",
      questions.length === 1
        ? "Agent asked a question"
        : `Agent asked ${questions.length} questions`,
      {
        details: questions.map(({ header, question }) => ({
          label: header ?? null,
          text: cut(question),
          isMarkdown: false,
        })),
      },
    ),
    tag: "question",
  }),
  "agent.question.answered": ({ payload }, around) => {
    const asked = findQuestion(around, payload.toolUseId);
    const titleOf = (question: string): string | null =>
      asked?.payload?.questions.find((q) => q.question === question)?.header ?? null;
    const { userId, autoAfterMinutes } = payload;
    const told = userId === undefined ? "Answered" : "answered";
    const isAuto = autoAfterMinutes !== undefined;
    const text = isAuto ? `Auto-answered after ${autoAfterMinutes} min` : told;
    return {
      line: say(around, "plain", text, {
        by: userId === undefined ? null : { userId },
        tookMs: asked === undefined ? null : msBetween(asked.at, around.raw.ts),
        details: payload.answers.map(({ question, answer }) => ({
          label: titleOf(question),
          text: cut(answer),
          isMarkdown: false,
        })),
      }),
      tag: "answer",
    };
  },
  "agent.menu.cancelled": ({ payload }, around) => ({
    line: say(around, "plain", "Closed the agent's menu so it could read a comment", {
      details: [...detail(payload.reason), ...detail(payload.menu)],
    }),
  }),
  "agent.limit.reached": ({ payload }, around) => ({
    line: say(around, "plain", "Agent hit its usage limit", {
      details: detail(payload.message),
      until: findLimitEnd(around),
    }),
    join: "limit",
    tag: "limit",
  }),
  "agent.limit.resumed": (_, around) => ({
    line: say(around, "plain", "Usage limit is over, so yok told the agent to go on"),
  }),
  "agent.error.reached": ({ payload }, around) => ({
    line: say(around, "plain", "Agent hit an error", {
      details: detail(payload.message ?? payload.error),
      until: findErrorEnd(around),
    }),
    join: "error",
  }),
  "agent.error.resumed": (_, around) => ({
    line: say(around, "plain", "yok told the agent to go on after the error"),
  }),
  "agent.stopped": ({ payload }, around) => ({
    line: say(around, "bad", "Agent stopped and needs a person", {
      details: detail(payload.message ?? payload.error),
    }),
    join: "stopped",
  }),
  "agent.stuck": (_, around) => ({
    line: say(around, "bad", "Agent is stuck and needs a person"),
  }),
  "agent.input.unreachable": ({ payload }, around) => ({
    line: say(around, "bad", "yok could not type to the agent", { details: detail(payload.line) }),
  }),
  "agent.resumed": ({ payload }, around) => {
    if (payload.reason === "question") return null;
    const what = payload.reason === "usage-limit" ? "the usage limit" : "an error";
    return { line: say(around, "plain", `Agent went on after ${what}`) };
  },
  "hooks.stop.called": ({ payload }, around) =>
    payload.decision === "continue"
      ? {
          line: say(around, "plain", "Agent stopped too early, so yok told it to carry on"),
          join: "early",
        }
      : null,
  "orchestrate.done": ({ payload }, around) => {
    if (payload.status !== "rejected" || !("message" in payload.output)) return null;
    return {
      line: say(around, "plain", "yok sent the work back", {
        details: readRefusal(payload.output.message).flatMap(detail),
      }),
      tag: "sent-back",
    };
  },
  "orchestrate.verifier": ({ payload }, around) =>
    payload.status === "passed"
      ? { line: say(around, "plain", "yok checked the work: passed"), join: "checked" }
      : null,
  "subscriber.called": ({ payload }, around) => {
    if (payload.status !== "failed") return null;
    const isChat = payload.subscriber === "notifier";
    const text = isChat ? "Could not post to the chat" : `${payload.subscriber} did not work`;
    return {
      line: say(around, "bad", text, { details: detail(payload.error?.message) }),
      once: payload.subscriber,
    };
  },
  "policy.applied": ({ payload }, around) => {
    if (payload.effect === "auto-approved") {
      const text = `yok approved ${namePlace(payload.path)} by itself, as this run is set to`;
      return { line: say(around, "plain", text) };
    }
    if (payload.effect !== "question-refused") return null;
    return {
      line: say(around, "plain", "Agent wanted to ask, but this run takes no questions"),
      join: "refused",
    };
  },
  "artifact.approval.requested": ({ payload }, around) => ({
    line: say(around, "plain", `Waiting for approval of ${namePlace(payload.path)}`),
  }),
  "artifact.approval.granted": ({ payload }, around) => ({
    line: say(around, "plain", `Approved ${namePlace(payload.path)}`),
  }),
  "artifact.comment.added": ({ payload }, around) => {
    const [comment] = payload.comments;
    if (comment === undefined) return null;
    if (comment.platform === PULL_REQUEST_HOST) return writeGitHub("commented", comment, around);
    const by = { userId: comment.userId ?? null };
    if (comment.kind === "approve") {
      return { line: say(around, "plain", `approved ${namePlace(comment.file)}`, { by }) };
    }
    return {
      line: say(around, "plain", `commented on ${nameCommented(comment)}`, {
        by,
        details: quote(comment.text),
      }),
      tag: "comment",
    };
  },
  "artifact.comment.replied": ({ payload }, around) => {
    if (payload.platform === PULL_REQUEST_HOST) return writeGitHub("replied", payload, around);
    const details = quote(payload.text);
    if (payload.by === "agent") {
      const text = `Agent replied on ${nameCommented(payload)}`;
      return { line: say(around, "plain", text, { details }) };
    }
    const by = { userId: payload.userId ?? null };
    const text = `replied on ${nameCommented(payload)}`;
    return { line: say(around, "plain", text, { by, details }) };
  },
  "artifact.comment.started": ({ payload }, around) => {
    const count = payload.requests.length;
    const by = { userId: payload.userId ?? null };
    return {
      line: say(around, "plain", `started ${count} ${count === 1 ? "change" : "changes"}`, { by }),
    };
  },
  "forge.pull-request.merge-accepted": ({ payload }, around) => ({
    line: say(around, "plain", `merged ${namePlace(payload.url)}`, {
      by: { userId: payload.userId ?? null },
    }),
  }),
};

// yok reads GitHub's comments when it looks, so each goes by the time GitHub gives it.
function writeGitHub(
  verb: string,
  said: Readonly<{
    author?: string | undefined;
    createdAt?: string | undefined;
    file?: string | undefined;
  }>,
  around: Around,
): Draft | null {
  if (isBeforeRun(said.createdAt, around)) return null;
  const who = said.author ?? "Someone";
  const at = said.createdAt ?? around.raw.ts;
  const text = `${who} ${verb} on ${namePlace(said.file)}, on GitHub`;
  return { line: say(around, "plain", text, { at }), join: `${verb} ${who}`, tag: "comment" };
}

const VerdictSchema = z.object({ verdict: z.string().optional(), status: z.string().optional() });

// How a stage that ended well judged the work it looked at.
function judge(output: unknown): "done" | "changes" | "failed" {
  const said = VerdictSchema.safeParse(output).data;
  if (said?.verdict === "CHANGES_REQUESTED") return "changes";
  return said?.status === "FAIL" ? "failed" : "done";
}

const writeAs = <T extends EventType>(type: T, around: Around): Draft | null => {
  const write = WRITERS[type];
  const event = write === undefined ? undefined : read(type, around.raw);
  return event === undefined ? null : (write?.(event, around) ?? null);
};

const writeDraft = (around: Around): Draft | null =>
  isKnown(around.raw.type) ? writeAs(around.raw.type, around) : null;

const CommentBatchSchema = z.object({ comments: z.array(z.json()).min(1) });

// A batch of comments is one event; each comment is told on its own.
const splitComments = (event: Event): readonly Event[] => {
  if (event.type !== "artifact.comment.added") return [event];
  const { comments } = CommentBatchSchema.safeParse(event.payload).data ?? { comments: [] };
  return comments.map((comment) => ({ ...event, payload: { comments: [comment] } }));
};

type Wait = NonNullable<ActivityStep["waiting"]> & Readonly<{ nodeRunId: string }>;

// A run before its first event. Only its steps and blockers are read.
const NEW_RUN: State = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "run",
  runName: "run",
  runDir: "/",
  version: "0",
  workflow: { name: "run", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: "",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: { type: "mono", path: "/", repositories: {} },
  nodeRuns: {},
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
};

// The run's state as its log tells it. An event that does not fit the ones before it, as an older
// yok may have stored, changes nothing.
const foldState = (events: readonly Event[]): State =>
  events.reduce((state, event) => {
    try {
      return builtInHandlers[event.type]?.(state, event) ?? state;
    } catch {
      return state;
    }
  }, NEW_RUN);

const listSaidToAgent = (event: Event) => {
  const replied = read("artifact.comment.replied", event)?.payload;
  const said =
    read("artifact.comment.added", event)?.payload.comments ??
    (replied?.by === "user" ? [replied] : []);
  return said.filter(
    ({ platform, audience }) => platform !== PULL_REQUEST_HOST && audience !== "team",
  );
};

const isAnswerTo = (event: Event, commentId: string): boolean => {
  const replied = read("artifact.comment.replied", event)?.payload;
  return (
    (replied?.by === "agent" && replied.id === commentId) ||
    read("hooks.stop.called", event)?.payload.reason === "awaiting-approval"
  );
};

// Since when a file waits for approval. A person who comments has acted, so the wait stops while the
// agent works on it, and starts again once the agent has answered everything said since. What is
// said on a file that another step waits for is that step's.
const findApprovalStart = (
  events: readonly Event[],
  { since, details }: Extract<Blocker, { reason: "approval" }>,
): string | null => {
  const otherFiles = new Set(
    events.flatMap((event) => read("artifact.approval.requested", event)?.payload.path ?? []),
  );
  otherFiles.delete(details.file);
  const said = events.flatMap((event) =>
    event.ts < since
      ? []
      : listSaidToAgent(event)
          .filter(({ file }) => file === undefined || !otherFiles.has(file))
          .map(({ id }) => ({ id, seq: event.seq })),
  );
  const answers = said.map(({ id, seq }) =>
    events.find((event) => event.seq > seq && isAnswerTo(event, id)),
  );
  if (answers.includes(undefined)) return null;
  return answers.reduce(
    (start, answer) => (answer && answer.ts > start ? answer.ts : start),
    since,
  );
};

// What people still have to answer or approve, oldest first. An answer sent from the page counts at
// once, though the agent has yet to read it.
const listWaits = (events: readonly Event[]): readonly Wait[] => {
  const { blockers, nodeRuns } = foldState(events);
  return blockers.flatMap((blocker): readonly Wait[] => {
    const path = blocker.node?.split(".") ?? [];
    const run = findNodeRuns(nodeRuns, path.slice(0, -1))[path.at(-1) ?? ""];
    // a question of a session that died is still in the state when its step starts again
    if (run?.status !== "running" || blocker.since < (run.startedAt ?? "")) return [];
    const { nodeRunId } = run;
    if (blocker.reason === "question" && blocker.details.submitted === undefined) {
      return [{ kind: "answer", since: blocker.since, nodeRunId }];
    }
    if (blocker.reason !== "approval") return [];
    const since = findApprovalStart(events, blocker);
    return since === null ? [] : [{ kind: "approval", since, nodeRunId }];
  });
};

type StepEnd = Readonly<{ state: StepState; summary: string | null }>;

// How an event ends its step; null when it does not.
const readEnd = (event: Event): StepEnd | null => {
  const completed = read("workflow.node.completed", event)?.payload;
  if (completed !== undefined) {
    return { state: judge(completed.output), summary: completed.summary ?? null };
  }
  const failed = read("workflow.node.failed", event)?.payload;
  if (failed !== undefined) return { state: "failed", summary: cut(failed.error.message) };
  const skipped = read("workflow.node.skipped", event)?.payload;
  if (skipped !== undefined) return { state: "skipped", summary: skipReason(skipped.skip) };
  return read("workflow.node.cancelled", event) === undefined
    ? null
    : { state: "stopped", summary: null };
};

// The step an event is about, when it names one. done was called for the step its input holds.
const findNodeRunId = (event: Event): string | undefined =>
  event.nodeRunId ?? read("orchestrate.done", event)?.payload.input.nodeRunId;

const PlacedNodeSchema = z.object({
  nodeId: z.string(),
  payload: z.object({
    nodeType: z.string(),
    parents: z.array(z.string()).default([]),
    iteration: z.number().optional(),
  }),
});

const joinDrafts = (drafts: readonly Draft[]): readonly Draft[] =>
  drafts.reduce<readonly Draft[]>((joined, draft) => {
    const last = joined.at(-1);
    if (draft.join === undefined || last?.join !== draft.join) return [...joined, draft];
    const line = { ...last.line, until: draft.line.until, count: last.line.count + 1 };
    return [...joined.slice(0, -1), { ...last, line }];
  }, []);

const tell = (drafts: readonly Draft[]): Told => {
  const tagged = (tag: Draft["tag"]) => drafts.filter((draft) => draft.tag === tag);
  const sum = (numbers: readonly number[]) => numbers.reduce((total, n) => total + n, 0);
  return {
    questions: tagged("question").length,
    comments: tagged("comment").length,
    waitedMs: sum(tagged("answer").map(({ line }) => line.tookMs ?? 0)),
    hitLimit: tagged("limit").length > 0,
    sentBack: tagged("sent-back").length > 0,
  };
};

const drawLines = (drafts: readonly Draft[]) => ({
  lines: joinDrafts(drafts).map(({ line }) => line),
  told: tell(drafts),
});

type OpenStep = Readonly<{
  key: string;
  nodeRunId: string | undefined;
  path: string;
  name: string | null;
  round: number | null;
  startedAt: string | null;
  endedAt: string | null;
  end: StepEnd | null;
  drafts: Draft[];
}>;
type OpenItem =
  | OpenStep
  | Readonly<{ line: ActivityLine }>
  | Readonly<{ isOver: boolean; drafts: readonly Draft[] }>;

const closeItem = (item: OpenItem, waits: readonly Wait[]): ActivityItem => {
  if ("line" in item) return { kind: "run", line: item.line };
  if ("isOver" in item) return { kind: "rest", isOver: item.isOver, ...drawLines(item.drafts) };
  const { key, path, name, round, startedAt, endedAt, end, drafts } = item;
  const latest = drafts.findLast(({ tag }) => tag === "progress")?.line;
  const wait = waits.findLast(({ nodeRunId }) => nodeRunId === item.nodeRunId);
  return {
    kind: "step",
    key,
    path,
    name,
    round,
    state: end?.state ?? "running",
    startedAt,
    endedAt,
    summary: end?.summary ?? null,
    latest: end !== null || latest === undefined ? null : { text: latest.text, at: latest.at },
    waiting: end !== null || wait === undefined ? null : { kind: wait.kind, since: wait.since },
    ...drawLines(drafts),
  };
};

// The round of the closest loop around a node.
const findRound = (
  rounds: ReadonlyMap<string, number>,
  parents: readonly string[],
): number | null =>
  parents
    .map((_, i) => rounds.get(parents.slice(0, i + 1).join(".")))
    .findLast((round) => round !== undefined) ?? null;

// A loop passes over the steps its first round has no work for; only a person's skip is news.
const isSkippedByPerson = (event: Event): boolean =>
  read("workflow.node.skipped", event)?.payload.skip.reason === "user-skipped";

// The run's story from its log: a box for each step, in the order they started, with the lines about
// the whole run between them. What happens while no step is open gets the next one ready, so it goes
// into that step's box.
export const listActivity = (events: readonly Event[]): readonly ActivityItem[] => {
  const items: OpenItem[] = [];
  const rounds = new Map<string, number>();
  const told = new Set<string>();
  let waiting: Draft[] = [];
  let isOver = false;

  const findOpen = (
    wanted: Partial<Pick<OpenStep, "path" | "nodeRunId">> = {},
  ): OpenStep | undefined =>
    items
      .filter((item) => "path" in item)
      .findLast(
        (step) =>
          step.end === null &&
          (wanted.path === undefined || step.path === wanted.path) &&
          (wanted.nodeRunId === undefined || step.nodeRunId === wanted.nodeRunId),
      );
  const flush = (): void => {
    if (waiting.length > 0) items.push({ isOver, drafts: waiting });
    waiting = [];
  };

  for (const raw of events.flatMap(splitComments)) {
    const placed = raw.type.startsWith("workflow.node.")
      ? PlacedNodeSchema.safeParse(raw).data
      : undefined;
    const path = placed === undefined ? "" : nodePath(placed.payload.parents, placed.nodeId);
    if (placed?.payload.nodeType === "loop") {
      if (raw.type === "workflow.node.started") rounds.set(path, 1);
      if (raw.type === "workflow.node.iterated") rounds.set(path, placed.payload.iteration ?? 1);
    }
    const round = findRound(rounds, placed?.payload.parents ?? []);
    const nodeRunId = findNodeRunId(raw);
    const named = nodeRunId === undefined ? undefined : findOpen({ nodeRunId });
    const draft = writeDraft({ raw, events });
    if (draft === null || (draft.once !== undefined && told.has(draft.once))) continue;
    if (draft.once !== undefined) told.add(draft.once);
    if (draft.ofRun) {
      flush();
      items.push({ line: draft.line });
      isOver = RUN_ENDS.has(raw.type) || (isOver && raw.type !== "workflow.resumed");
      continue;
    }
    const isOwn = placed !== undefined && isStep(placed.payload.nodeType);
    if (!isOwn) {
      // Stop leaves the step it cut off open, for a resume to go on in
      const step = named ?? (isOver ? undefined : findOpen());
      (step?.drafts ?? waiting).push(draft);
      continue;
    }
    const end = readEnd(raw);
    if (end?.state === "skipped" && round !== null && !isSkippedByPerson(raw)) continue;
    const open = findOpen({ path });
    const isStart = raw.type === "workflow.node.started";
    const step: OpenStep = {
      key: open?.key ?? `${path}@${raw.seq}`,
      nodeRunId: raw.nodeRunId,
      path,
      name: open?.name ?? nameFix(raw),
      round,
      startedAt: open?.startedAt ?? (isStart ? raw.ts : null),
      endedAt: end === null ? null : raw.ts,
      end,
      drafts: [...(open?.drafts ?? waiting), draft],
    };
    if (open === undefined) {
      waiting = [];
      items.push(step);
    } else items[items.indexOf(open)] = step;
  }
  flush();
  const waits = listWaits(events);
  return items.map((item) => closeItem(item, waits));
};

const ActorsSchema = z.object({
  userId: z.string().optional(),
  comments: z.array(z.object({ userId: z.string().optional() })).optional(),
});

// The user ids of the people a run's events name.
export const listActors = (events: readonly Event[]): readonly string[] =>
  events.flatMap(({ payload }) => {
    const { userId, comments = [] } = ActorsSchema.safeParse(payload).data ?? {};
    return [userId, ...comments.map((comment) => comment.userId)].filter((id) => id !== undefined);
  });
