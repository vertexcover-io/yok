import { realpath, stat } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import {
  AgentInputUnreachableEvent,
  AgentStoppedEvent,
  type ArtifactRef,
  type AskedQuestion,
  closingLine,
  type Event,
  emitRunEvent,
  LimitWaitingEvent,
  type LinkArtifact,
  NOTIFIER_SUBSCRIBER,
  type NodeRun,
  type Notifier,
  QuestionAnsweredEvent,
  QuestionAskedEvent,
  type Result,
  readPolicies,
  type State,
  SUBSCRIBER_TIMEOUT_S,
  type Subscriber,
  type SubscriberInput,
  WorkflowBlockedEvent,
} from "@yok/sdk";
import { processEnv, readQuestionDeadline, readViewerOrigin } from "@yok/sdk/internal";
import * as z from "zod";
import { realPathsInArtifacts } from "./workflow/done.ts";

export type Notice = Readonly<{
  title: string;
  body: string;
  // Mention the person; set for moments they must act on.
  mention: boolean;
  // artifact files, relative to the run folder, to link to or upload into the thread
  files: readonly string[];
}>;

export interface INotifier {
  // posts into the thread when one is given, or starts one; resolves to the thread's id
  post(notice: Notice, threadId: string | undefined): Promise<string>;
  // "too-large" when the provider refuses the file for its size, "too-slow" when the deadline
  // cancels it; any other refusal throws
  upload(file: string, threadId: string, deadline?: AbortSignal): Promise<UploadOutcome>;
}

export type UploadOutcome = "uploaded" | "too-large" | "too-slow";

const makeNotice = (title: string, extra: Partial<Omit<Notice, "title">> = {}): Notice => ({
  title,
  body: "",
  mention: false,
  files: [],
  ...extra,
});

const parsePayload = <T extends z.ZodType>(event: Event, schema: T): z.infer<T> | undefined =>
  schema.safeParse(event.payload).data;

const MessageSchema = z.looseObject({ message: z.string() });
const PlacementPayload = z.looseObject({ parents: z.array(z.string()).optional() });
const StartedPayload = z.looseObject({ notify: z.boolean().optional() });
const ApprovalPayload = z.looseObject({ path: z.string() });
const FailedCallPayload = z.looseObject({
  subscriber: z.string(),
  eventType: z.string(),
  status: z.literal("failed"),
  error: MessageSchema,
});

// Containers only hold other nodes, so they never post.
const CONTAINERS: ReadonlySet<NodeRun["nodeType"]> = new Set([
  "loop",
  "switch",
  "include",
  "parallel",
  "group",
]);

type PlacedRun = Readonly<{ path: readonly string[]; run: NodeRun }>;

// Every node run in the tree, parents before children, each with the ids that lead to it.
const flattenRuns = (
  runs: Readonly<Record<string, NodeRun>>,
  parents: readonly string[] = [],
): readonly PlacedRun[] =>
  Object.entries(runs).flatMap(([id, run]) => [
    { path: [...parents, id], run },
    ...flattenRuns(run.nodes ?? {}, [...parents, id]),
  ]);

const runAt = (state: State, path: readonly string[]): NodeRun | undefined =>
  flattenRuns(state.nodeRuns).find((placed) => placed.path.join("/") === path.join("/"))?.run;

const eventPath = (event: Event): readonly string[] => [
  ...(parsePayload(event, PlacementPayload)?.parents ?? []),
  event.nodeId ?? "",
];

// "qa-loop › qa · round 2" inside a loop, else the node id. The loop is the closest one around
// the node; an include or a switch adds nothing.
const labelOf = (state: State, path: readonly string[]): string => {
  const id = path.at(-1) ?? "a node";
  const loops = path
    .slice(0, -1)
    .map((_, index) => ({ id: path[index] ?? "", run: runAt(state, path.slice(0, index + 1)) }))
    .filter(({ run }) => run?.nodeType === "loop");
  const loop = loops.at(-1);
  if (loop === undefined) return id;
  return `${loop.id} › ${id} · round ${loop.run?.iteration ?? 1}`;
};

// The leaf node the agent is working on, if any.
const openNodePath = (state: State): readonly string[] | undefined =>
  flattenRuns(state.nodeRuns).find(
    ({ run }) => run.status === "running" && !CONTAINERS.has(run.nodeType),
  )?.path;

const atOpenNode = (state: State): string => {
  const path = openNodePath(state);
  return path === undefined ? "" : ` at ${labelOf(state, path)}`;
};

const formatDuration = (state: State): string => {
  const end = state.completedAt === null ? Date.now() : Date.parse(state.completedAt);
  const minutes = Math.max(0, Math.round((end - Date.parse(state.startedAt)) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

const byCompletion = (a: PlacedRun, b: PlacedRun): number =>
  (a.run.completedAt ?? "").localeCompare(b.run.completedAt ?? "");

// The summary of the last node that posted to the thread: the run's result.
const lastSummary = (state: State): readonly string[] => {
  const posted = flattenRuns(state.nodeRuns)
    .filter(({ run }) => run.notify === true && run.summary !== undefined)
    .toSorted(byCompletion);
  const summary = posted.at(-1)?.run.summary;
  return summary === undefined ? [] : [summary];
};

const formatLink = (link: LinkArtifact): string => `${link.name} · ${link.url}`;

const linksOf = (artifacts: readonly ArtifactRef[]): readonly LinkArtifact[] =>
  artifacts.flatMap((artifact) => ("url" in artifact ? [artifact] : []));

// Every link the run's nodes handed over; a type and name given twice shows its latest url.
const listLinks = (state: State): readonly string[] => {
  const links = flattenRuns(state.nodeRuns).flatMap(({ run }) => linksOf(run.artifacts));
  const latest = new Map(links.map((link) => [`${link.type}/${link.name}`, link]));
  return [...latest.values()].map(formatLink);
};

// The leaf that failed first: the failure that ended the run, not the cleanup after it.
const firstFailure = (state: State): PlacedRun | undefined =>
  flattenRuns(state.nodeRuns)
    .filter(({ run }) => run.status === "failed" && !CONTAINERS.has(run.nodeType))
    .toSorted(byCompletion)[0];

const firstLine = (text: string | undefined): readonly string[] => {
  const line = text?.split("\n")[0]?.trim();
  return line ? [line] : [];
};

// The notifier's own failures are not posted: posting them would fail the same way.
const describeSubscriberFailure = (event: Event): Notice | undefined => {
  const call = parsePayload(event, FailedCallPayload);
  if (call === undefined || call.subscriber === NOTIFIER_SUBSCRIBER) return undefined;
  return makeNotice(`Subscriber ${call.subscriber} failed on ${call.eventType}`, {
    body: call.error.message,
  });
};

const formatQuestion = (question: AskedQuestion): string =>
  [`*${question.question}*`, ...question.options.map((option) => `• ${option}`)].join("\n");

// An ISO 8601 UTC time's characters 11-16 are its HH:MM.
const formatUtcClock = (at: string): string => `${at.slice(11, 16)} UTC`;

// Only Claude has the hook that hands over yok's own reply.
const describeAutoReply = (event: Event, agent: string | undefined, state: State): string => {
  const policies = readPolicies(state.policies);
  const deadline = agent === "claude" ? readQuestionDeadline(policies, event.ts) : null;
  if (deadline === null) return "";
  const at = formatUtcClock(deadline.toISOString());
  return ` If nobody does, yok replies in ${policies.questionTimeout} min, at ${at}.`;
};

const describeQuestion = (event: Event, state: State): Notice => {
  const asked = parsePayload(event, QuestionAskedEvent.shape.payload);
  const questions = asked?.questions ?? [];
  return makeNotice(`❓ Waiting for you${atOpenNode(state)}`, {
    mention: true,
    body: [
      ...questions.map(formatQuestion),
      `_Answer in the session.${describeAutoReply(event, asked?.agent, state)}_`,
    ].join("\n\n"),
  });
};

// A person who answered needs no message about it.
const describeAutoAnswer = (event: Event, state: State): Notice | undefined => {
  const answered = parsePayload(event, QuestionAnsweredEvent.shape.payload);
  if (answered?.autoAfterMinutes === undefined) return undefined;
  return makeNotice(`Auto-answered after ${answered.autoAfterMinutes} min${atOpenNode(state)}`, {
    body: answered.answers.map(({ question }) => `• ${question}`).join("\n"),
  });
};

// Keyed by the file's name without its extension, so plan.md and plan.html both read "Plan".
const APPROVAL_FILE_NAMES: ReadonlyMap<string, string> = new Map([
  ["design", "Design"],
  ["plan", "Plan"],
]);

const describeApproval = (event: Event): Notice | undefined => {
  const path = parsePayload(event, ApprovalPayload)?.path;
  if (path === undefined) return undefined;
  const file = basename(path);
  const name = APPROVAL_FILE_NAMES.get(file.replace(/\.[^.]*$/, "")) ?? file;
  return makeNotice(`${name} ready for approval`, {
    mention: true,
    body: "_Approve in the viewer, or type approve in the session._",
    files: [path],
  });
};

const describeNodeStart = (event: Event, state: State): Notice | undefined =>
  parsePayload(event, StartedPayload)?.notify === true
    ? makeNotice(`▶ ${labelOf(state, eventPath(event))} · started`)
    : undefined;

// A node's own words: the summary it ended with, its links, and its files to upload.
const describeNodeEnd = (event: Event, state: State): Notice | undefined => {
  const path = eventPath(event);
  const run = runAt(state, path);
  if (run?.notify !== true) return undefined;
  return makeNotice(`✓ ${labelOf(state, path)} · done`, {
    body: [
      ...(run.summary === undefined ? [] : [run.summary]),
      ...linksOf(run.artifacts).map(formatLink),
    ].join("\n"),
    files: run.artifacts.flatMap((artifact) => ("path" in artifact ? [artifact.path] : [])),
  });
};

const describeCompleted = (_: Event, state: State): Notice =>
  makeNotice(`✅ Run complete · ${formatDuration(state)}`, {
    mention: true,
    body: [
      ...lastSummary(state),
      ...listLinks(state),
      closingLine(state.runName, "completed"),
    ].join("\n"),
  });

const describeFailed = (_: Event, state: State): Notice => {
  const failed = firstFailure(state);
  const where = failed === undefined ? "" : ` at ${labelOf(state, failed.path)}`;
  const error = MessageSchema.safeParse(failed?.run.output).data?.message;
  return makeNotice(`❌ Run failed${where} · ${formatDuration(state)}`, {
    mention: true,
    body: [...firstLine(error), ...listLinks(state), closingLine(state.runName, "failed")].join(
      "\n",
    ),
  });
};

type BuildNotice = (event: Event, state: State) => Notice | undefined;

// Every message the thread can hold. Node lines carry the node's own summary from the run's state;
// the rest are fixed templates.
const NOTICE_BY_EVENT: Readonly<Record<string, BuildNotice>> = {
  "workflow.started": (_, state) => {
    const prompt = state.input.prompt;
    return makeNotice("Yok run started", {
      mention: true,
      body: typeof prompt === "string" ? prompt.slice(0, 500) : "",
    });
  },
  "workflow.node.started": describeNodeStart,
  "workflow.node.completed": describeNodeEnd,
  "agent.question.asked": describeQuestion,
  "agent.question.answered": describeAutoAnswer,
  "artifact.approval.requested": describeApproval,
  "workflow.completed": describeCompleted,
  "workflow.failed": describeFailed,
  "agent.stuck": (_, state) =>
    makeNotice(`⚠️ Agent stuck${atOpenNode(state)}`, {
      mention: true,
      body: "The agent stopped twice with the node still open. Open the session and tell it to go on.",
    }),
  "agent.input.unreachable": (event) => {
    const blocked = parsePayload(event, AgentInputUnreachableEvent.shape.payload);
    if (blocked === undefined) return undefined;
    return makeNotice(`⚠ Agent blocked at ${blocked.step} — Could not reach Claude's input box`, {
      mention: true,
      body: `Claude's input box did not show, so yok typed nothing. Open the session, close whatever covers Claude's input box, and type ${blocked.line}.`,
    });
  },
  "agent.stopped": (event, state) => {
    const stop = parsePayload(event, AgentStoppedEvent.shape.payload);
    return makeNotice(`⛔ Agent stopped${atOpenNode(state)} · ${stop?.error ?? "error"}`, {
      mention: true,
      body: [...firstLine(stop?.message), "Fix the cause, then resume the session."].join("\n"),
    });
  },
  "agent.limit.waiting": (event, state) => {
    const resumeAt = parsePayload(event, LimitWaitingEvent.shape.payload)?.resumeAt;
    const when = resumeAt === undefined ? "" : ` · resumes at ${formatUtcClock(resumeAt)}`;
    return makeNotice(`⏸ Rate limit${atOpenNode(state)}${when}`, {
      mention: true,
      body: "The run goes on by itself. Nothing to do.",
    });
  },
  "agent.limit.resumed": (_, state) => {
    const path = openNodePath(state);
    const node = path === undefined ? "" : ` ${labelOf(state, path)}`;
    return makeNotice(`▶ Rate limit over · resuming${node}`);
  },
  "workflow.blocked": (event) => {
    const block = parsePayload(event, WorkflowBlockedEvent.shape.payload);
    if (block === undefined) return undefined;
    return makeNotice(`Run blocked · ${block.stage} needs ${block.missing.join(", ")}`, {
      mention: true,
    });
  },
  "subscriber.called": describeSubscriberFailure,
};

// The event types init freezes the notifier under.
export const NOTIFIER_EVENTS: readonly string[] = Object.keys(NOTICE_BY_EVENT);

// What the notifier posts for an event, or undefined when the event is not worth a message.
export const describeEvent = (event: Event, state: State): Notice | undefined =>
  NOTICE_BY_EVENT[event.type]?.(event, state);

// Slack reads <…> as a mention or a link, so text from a prompt or an agent could ping the
// channel or disguise a link.
export const escapeSlack = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Outside the bold marker: Slack renders <@ID> as a name, and bold-wrapping it reads as shouting.
export const formatSlackText = (notice: Notice, memberId: string | undefined): string => {
  const title = `*${escapeSlack(notice.title)}*`;
  const heading = notice.mention && memberId ? `<@${memberId}> ${title}` : title;
  return notice.body === "" ? heading : `${heading}\n${escapeSlack(notice.body)}`;
};

const SLACK_API = "https://slack.com/api";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type SlackConfig = Readonly<{
  token: string;
  channel: string;
  memberId: string | undefined;
  fetch: Fetch;
}>;

const SlackReplySchema = z.looseObject({ ok: z.boolean(), error: z.string().optional() });

// GitHub's token formats: gho_ (OAuth), ghp_, ghu_, ghs_, ghr_, and fine-grained github_pat_;
// and Atlassian API tokens, which Bitbucket takes, ATATT….
const HOST_TOKEN =
  /\b(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ATATT[A-Za-z0-9_=-]{20,})/g;

export const redactTokens = (text: string): string => text.replace(HOST_TOKEN, "[redacted]");

export class SlackApiError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`slack ${method} failed: ${code}`);
    this.code = code;
  }
}

export const callSlack = async (
  config: SlackConfig,
  method: string,
  form: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, unknown>>> => {
  const res = await config.fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    // every message yok sends to Slack passes here, so an agent echoing its env cannot leak a token
    body: new URLSearchParams(
      Object.fromEntries(Object.entries(form).map(([key, value]) => [key, redactTokens(value)])),
    ).toString(),
  });
  const reply = SlackReplySchema.safeParse(await res.json()).data;
  if (reply?.ok !== true) {
    throw new SlackApiError(method, reply?.error ?? String(res.status));
  }
  return reply;
};

const toThreadParams = (threadId: string | undefined): Readonly<Record<string, string>> =>
  threadId === undefined ? {} : { thread_ts: threadId };

// Slack's codes for a file over the workspace's or Slack's own size limit.
const SIZE_REFUSALS: ReadonlySet<string> = new Set([
  "file_upload_size_restricted",
  "file_too_large",
]);

const requestUploadUrl = async (
  config: SlackConfig,
  form: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, unknown>> | "too-large"> => {
  try {
    return await callSlack(config, "files.getUploadURLExternal", form);
  } catch (error) {
    if (error instanceof SlackApiError && SIZE_REFUSALS.has(error.code)) return "too-large";
    throw error;
  }
};

// Slack's upload address answers 400 "invalid length" to a file over its 1 GB limit, though it
// hands out the address for any size; a proxy in front of it answers 413.
const refusedForSize = async (put: Response): Promise<boolean> => {
  if (put.status === 413) return true;
  return put.status === 400 && (await put.text()).includes("invalid length");
};

export const createSlackNotifier = (config: SlackConfig): INotifier => ({
  post: async (notice, threadId) => {
    const text = formatSlackText(notice, config.memberId);
    const res = await callSlack(config, "chat.postMessage", {
      channel: config.channel,
      text,
      ...toThreadParams(threadId),
    });
    if (threadId !== undefined) return threadId;
    if (typeof res.ts !== "string") throw new Error("slack chat.postMessage returned no ts");
    return res.ts;
  },
  upload: async (file, threadId, deadline) => {
    if (deadline?.aborted) return "too-slow";
    const { size } = await stat(file);
    const name = basename(file);
    const ticket = await requestUploadUrl(config, {
      filename: name,
      length: String(size),
    });
    if (ticket === "too-large") return "too-large";
    const uploadUrl = ticket.upload_url;
    const fileId = ticket.file_id;
    if (typeof uploadUrl !== "string" || typeof fileId !== "string") {
      throw new Error("slack files.getUploadURLExternal returned no upload url");
    }
    const put = await config
      .fetch(uploadUrl, { method: "POST", body: Bun.file(file), signal: deadline ?? null })
      .catch((error: unknown) => {
        if (deadline?.aborted) return "too-slow" as const;
        throw error;
      });
    if (put === "too-slow") return put;
    if (await refusedForSize(put)) return "too-large";
    if (!put.ok) throw new Error(`slack file upload failed: ${put.status}`);
    await callSlack(config, "files.completeUploadExternal", {
      files: JSON.stringify([{ id: fileId, title: name }]),
      channel_id: config.channel,
      ...toThreadParams(threadId),
    });
    return "uploaded";
  },
});

export const SLACK_REQUIRED_KEYS = ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"] as const;

type Env = Readonly<Record<string, string | undefined>>;

export const findMissingNotifierKeys = (env: Env): readonly string[] =>
  SLACK_REQUIRED_KEYS.filter((key) => !env[key]);

// Secrets come from the run's env, which its agent session starts with and every subscriber process
// inherits. That env is built from .env and the config's and workflow's env and envFile, so keep a
// token in .env or an envFile, not inline in a committed file.
export const openNotifier = (type: Notifier["type"], env: Env): Result<INotifier> => {
  const { SLACK_BOT_TOKEN: token, SLACK_CHANNEL_ID: channel, SLACK_MEMBER_ID: memberId } = env;
  if (!token || !channel) {
    const missing = findMissingNotifierKeys(env).join(" and ");
    return { ok: false, error: `the ${type} notifier needs ${missing} in the run's env` };
  }
  return { ok: true, value: createSlackNotifier({ token, channel, memberId, fetch }) };
};

export type OpenNotifier = typeof openNotifier;

// What init freezes as the notifier subscriber's module: the CLI serves this file under that name, so
// it loads in a compiled binary, where this file has no path on disk.
export const NOTIFIER_MODULE = "yok:notifier";

const appendLines = (notice: Notice, lines: readonly string[]): Notice => {
  if (lines.length === 0) return notice;
  return { ...notice, body: [notice.body, ...lines].filter((line) => line !== "").join("\n") };
};

// Each part is encoded on its own, so a # in a file's name becomes %23 and cannot end the path.
const encodePath = (file: string): string => file.split("/").map(encodeURIComponent).join("/");

// One line per file that opens the run viewer on it; the viewer reads the file's path, relative to
// the run folder, from the part after #.
const formatViewerLinks = (
  origin: string,
  runId: string,
  files: readonly string[],
): readonly string[] =>
  files.map((file) => `${basename(file)} \u00b7 ${origin}/runs/${runId}#${encodePath(file)}`);

// The viewer reads a file's path relative to the run folder, with / separators.
const relativeToRun = async (runDir: string, files: readonly string[]): Promise<string[]> => {
  const root = await realpath(runDir);
  return files.map((file) => relative(root, file).split(sep).join("/"));
};

// A run started from a chat thread posts to that thread's channel and tags whoever typed the
// command, both kept in its events, over the channel and member its session's env names.
const threadEnv = (state: State): Readonly<Record<string, string>> => {
  const { channel, user } = state.notification ?? {};
  return {
    ...(typeof channel === "string" ? { SLACK_CHANNEL_ID: channel } : {}),
    ...(typeof user === "string" ? { SLACK_MEMBER_ID: user } : {}),
  };
};

// The subscriber's own timeout does not cancel its work, so uploads stop short of it, leaving time
// for the warnings.
const UPLOAD_DEADLINE_MS = (SUBSCRIBER_TIMEOUT_S.detached - 15) * 1000;

const UPLOAD_WARNINGS = {
  "too-large": "is too large for Slack",
  "too-slow": "took too long to send to Slack",
} as const;

// Posts the event's message into the run's thread. With a viewer origin its files go in as links;
// without one they are uploaded. The first post opens the thread, recorded as
// notification.thread.started so later posts reply in it. A failure throws, so the SDK records a
// failed call.
export const notify = async (
  type: Notifier["type"],
  { event, state, run }: SubscriberInput,
  open: OpenNotifier,
  record: typeof emitRunEvent,
  viewerOrigin: string | undefined,
): Promise<{ threadId: string } | undefined> => {
  const described = describeEvent(event, state);
  if (described === undefined) return undefined;
  const opened = open(type, { ...processEnv(), ...threadEnv(state) });
  if (!opened.ok) throw new Error(opened.error);
  const checked = await realPathsInArtifacts(state.runDir, described.files);
  const linked = viewerOrigin !== undefined;
  const files = linked ? [] : checked;
  const notice = linked
    ? appendLines(
        described,
        formatViewerLinks(viewerOrigin, state.runId, await relativeToRun(state.runDir, checked)),
      )
    : described;
  const known = state.notification?.threadId;
  const thread = typeof known === "string" ? known : undefined;
  const threadId = await opened.value.post(notice, thread);
  if (thread === undefined) {
    const stored = await record(run, {
      type: "notification.thread.started",
      source: "notifier",
      payload: { provider: type, threadId },
    });
    if (!stored.ok) throw new Error(`thread ${threadId} not recorded: ${stored.error}`);
  }
  const deadline = AbortSignal.timeout(UPLOAD_DEADLINE_MS);
  for (const file of files) {
    const outcome = await opened.value.upload(file, threadId, deadline);
    if (outcome === "uploaded") continue;
    const warning = `⚠️ ${basename(file)} ${UPLOAD_WARNINGS[outcome]}; open it in the run viewer.`;
    // The file is still in the run viewer, so a warning the chat refuses is not worth stopping for.
    await opened.value.post(makeNotice(warning), threadId).catch(() => undefined);
  }
  return { threadId };
};

// The subscriber init freezes for `notifier: { type: slack }`.
export const slack: Subscriber = (input) =>
  notify("slack", input, openNotifier, emitRunEvent, readViewerOrigin());
