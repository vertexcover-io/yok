import * as z from "zod";
import { type Event, type JsonValue, NonEmptyStringSchema } from "./contracts.ts";
import {
  type Anchor,
  CommentAnchorSchema,
  CommentDraftSchema,
  CommentStatusSchema,
  type EmitInput,
  TriggerFiredEvent,
} from "./events.ts";
import type { SessionRef } from "./registry.ts";

// file is the path of the artifact the comment is on; "" for the whole run and for a repository,
// which the anchor names. Older comments on a pull request have its url.
export const CommentSchema = z.strictObject({
  id: NonEmptyStringSchema,
  artifactId: z.string().nullable(),
  file: z.string(),
  audience: CommentDraftSchema.shape.audience,
  userId: z.string().optional(),
  kind: CommentDraftSchema.shape.kind,
  text: z.string(),
  anchor: CommentAnchorSchema.optional(),
  status: CommentStatusSchema,
  createdAt: z.iso.datetime(),
  deliveredAt: z.iso.datetime().optional(),
  resolvedAt: z.iso.datetime().optional(),
  thread: z.array(
    z.strictObject({
      by: z.enum(["user", "agent"]),
      text: z.string(),
      at: z.iso.datetime(),
      // whether the run was going when a person wrote it; entries from before 0003 have none
      runState: z.enum(["running", "finished"]).optional(),
      userId: z.string().optional(),
    }),
  ),
});
export type Comment = z.infer<typeof CommentSchema>;
export type RunState = NonNullable<Comment["thread"][number]["runState"]>;

// A comment as comments.json held it, for `yok import-files`.
export const ImportedCommentSchema = CommentSchema.omit({
  artifactId: true,
  audience: true,
  userId: true,
}).extend({ file: NonEmptyStringSchema });
export type ImportedComment = z.infer<typeof ImportedCommentSchema>;

export type AgentReply = Readonly<{
  status: Exclude<Comment["status"], "sent" | "delivered">;
  text: string;
}>;

export const isOpen = (comment: Comment): boolean =>
  comment.status === "sent" || comment.status === "delivered";

const QUOTE_LIMIT = 80;
// On one line: a diagram's quote is its source.
const cut = (quote: string): string => {
  const line = quote.replace(/\s+/g, " ");
  return line.length > QUOTE_LIMIT ? `${line.slice(0, QUOTE_LIMIT)}…` : line;
};

type CodeAnchor = Extract<NonNullable<Comment["anchor"]>, { path: string }>;

// A quote in an artifact's text; an anchor on code or a repository carries a repo instead.
const findQuoteAnchor = (c: Comment): Anchor | undefined =>
  c.anchor !== undefined && "quote" in c.anchor ? c.anchor : undefined;

const findCodeAnchor = (c: Comment): CodeAnchor | undefined =>
  c.anchor !== undefined && "path" in c.anchor ? c.anchor : undefined;

const placeOf = (c: Comment): string => {
  const [from, to] = findQuoteAnchor(c)?.lines ?? [];
  const lines = from === undefined ? "" : `:${from === to ? from : `${from}-${to}`}`;
  return `${c.id} · ${c.file}${lines}`;
};

// The user's words the agent has not answered: everything after its last reply, or after the
// first entry (the comment itself) when it has not replied yet.
const unansweredWords = (c: Comment): readonly string[] => {
  const lastAgent = c.thread.findLastIndex((entry) => entry.by === "agent");
  return c.thread.slice(Math.max(lastAgent, 0) + 1).map((entry) => entry.text);
};

const blockOf = (c: Comment): string => {
  const words = unansweredWords(c);
  const seenBefore = c.deliveredAt !== undefined || c.thread.some((e) => e.by === "agent");
  if (seenBefore && words.length > 0) return `${c.id} · reply on its thread: ${words.join(" / ")}`;
  return firstBlock(c) + words.map((text) => `\n  then: ${text}`).join("");
};

// Where the code sits and the lines as they read when asked, so the agent reads the same code.
const codeBlock = (c: Comment, code: CodeAnchor): string => {
  if (!("snippet" in code)) {
    return `${c.id} · ${code.repo}:${code.path} · whole file at ${code.commit}\n  ${c.text}`;
  }
  const lines =
    code.startLine === code.endLine ? `${code.startLine}` : `${code.startLine}-${code.endLine}`;
  const snippet = code.snippet
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `${c.id} · ${code.repo}:${code.path}:${lines} (${code.side} side) at ${code.commit}\n  ${c.text}\n  code:\n${snippet}`;
};

const firstBlock = (c: Comment): string => {
  const code = findCodeAnchor(c);
  if (code !== undefined) return codeBlock(c, code);
  if (c.anchor !== undefined && "branch" in c.anchor) {
    return `${c.id} · ${c.anchor.repo} on branch ${c.anchor.branch} · whole repository\n  ${c.text}`;
  }
  if (c.artifactId === null) return `${c.id} · whole run\n  ${c.text}`;
  const anchor = findQuoteAnchor(c);
  const quote = cut(anchor?.quote ?? "");
  const words = `\n  ${c.text}`;
  if (c.kind === "approve")
    return `${c.id} · ${c.file} · approved: finish the stage that waits on it`;
  if (c.kind === "global") {
    // a pull request's comment has its address for a file
    const whole = c.file.startsWith("https://") ? "whole pull request" : "whole file";
    return `${c.id} · ${c.file} · ${whole}${words}`;
  }
  if (c.kind === "delete") {
    return `${placeOf(c)} · delete "${quote}"${c.text.trim() === "" ? "" : words}`;
  }
  if (c.kind === "replace") return `${placeOf(c)} · replace "${quote}" with "${c.text}"`;
  const heading = anchor?.heading === undefined ? "" : ` (${anchor.heading})`;
  return `${placeOf(c)}${heading} on "${quote}"${words}`;
};

// The approval goes last, so the agent reads the other comments before it.
const byPlace = (a: Comment, b: Comment): number => {
  if ((a.kind === "approve") !== (b.kind === "approve")) return a.kind === "approve" ? 1 : -1;
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  return (findQuoteAnchor(a)?.lines?.[0] ?? 0) - (findQuoteAnchor(b)?.lines?.[0] ?? 0);
};

// The Chats page shows no replies, so a chat's agent answers in its terminal.
export const deliveryMessage = (
  comments: readonly Comment[],
  runName: string,
  { isChat = false }: Readonly<{ isChat?: boolean }> = {},
): string =>
  [
    `[review] ${comments.length} new comment${comments.length === 1 ? "" : "s"} from the viewer:`,
    ...[...comments].sort(byPlace).map(blockOf),
    isChat
      ? "Answer here in the terminal, where the person reads it."
      : `Reply to each: yok orchestrate comments reply --run ${runName} --id ID --status answered|changed|declined --text -`,
  ].join("\n");

// A comment with every later message on its thread, for a reader that has not seen the conversation.
export const describeThread = (c: Comment): string =>
  [
    firstBlock(c),
    ...c.thread.slice(1).map((entry) => `  ${entry.by}: ${entry.text.replaceAll("\n", "\n    ")}`),
  ].join("\n");

// What the headless call is sent. Its rules are in its system prompt; the statuses it may give are
// here too, since a chat it resumes may have begun when others were allowed.
export const questionMessage = (
  comments: readonly Comment[],
  statuses: readonly AgentReply["status"][],
): string =>
  [
    `[question] ${comments.length} comment${comments.length === 1 ? "" : "s"} from the run's page; reply to each by its id, with the status ${statuses.join(" or ")}:`,
    ...[...comments].sort(byPlace).map(describeThread),
  ].join("\n");

// JSON.stringify drops the optional fields a comment leaves undefined, which a payload may not hold.
const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value));

// A whole-run comment has no file, and only an agent comment is served by agent sessions.
const toYokFields = (c: Comment, sessions: readonly SessionRef[]) => ({
  platform: "yok",
  audience: c.audience,
  ...(c.file === "" ? {} : { file: c.file }),
  ...(c.audience === "agent" ? { sessions } : {}),
});

export const commentsAddedEvent = (
  comments: readonly Comment[],
  sessions: readonly SessionRef[],
): EmitInput => ({
  type: "artifact.comment.added",
  source: "viewer",
  payload: toJson({
    comments: comments.map((c) => ({
      id: c.id,
      kind: c.kind,
      text: c.text,
      anchor: c.anchor,
      userId: c.userId,
      ...toYokFields(c, sessions),
    })),
  }),
});

export const commentRepliedEvent = (
  source: "viewer" | "orchestrate",
  comment: Comment,
  sessions: readonly SessionRef[],
): EmitInput => {
  const { id, anchor, status, thread } = comment;
  const reply = thread.at(-1);
  return {
    type: "artifact.comment.replied",
    source,
    payload: toJson({
      id,
      by: reply?.by,
      status,
      text: reply?.text,
      anchor,
      userId: reply?.userId,
      ...toYokFields(comment, sessions),
    }),
  };
};

// What yok adds to the reply under a change that is saved: when it becomes one, and when the run's
// own agent only answered a question on it.
export const SAVED_REPLY = "Added to the list. Press Start when you're ready.";
export const STILL_SAVED_REPLY = "The change is still on the list.";

const RepliedStatus = z.object({
  id: z.string(),
  by: z.string(),
  status: z.string().optional(),
});

// The comments that ask for a change the run was not sent: the agent's last word on them, by the
// log, is that they do. A question on one since says nothing against it.
export const findSavedComments = (events: readonly Event[]): ReadonlySet<string> => {
  const latest = new Map(
    events.flatMap((event): readonly (readonly [string, string | undefined])[] => {
      if (event.type === "artifact.comment.replied") {
        const { id, by, status } = RepliedStatus.parse(event.payload);
        return by === "agent" ? [[id, status]] : [];
      }
      if (event.type !== "workflow.trigger.fired") return [];
      const { items } = TriggerFiredEvent.parse(event).payload;
      return items.flatMap((item) => (item.type === "request" ? [[item.comment, "sent"]] : []));
    }),
  );
  return new Set([...latest].flatMap(([id, status]) => (status === "requested" ? [id] : [])));
};

export const commentResolvedEvent = (comment: Comment, userId: string | undefined): EmitInput => ({
  type: "artifact.comment.resolved",
  source: "viewer",
  payload: toJson({ id: comment.id, resolved: comment.resolvedAt !== undefined, userId }),
});
