import * as z from "zod";
import { type JsonValue, NonEmptyStringSchema } from "./contracts.ts";
import {
  type AgentStatusSchema,
  type Anchor,
  CommentAnchorSchema,
  CommentDraftSchema,
  CommentStatusSchema,
  type EmitInput,
} from "./events.ts";
import type { SessionRef } from "./registry.ts";

// file is the path of the artifact the comment is on, or the pull request's url; "" for the whole
// run.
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

export type AgentReply = Readonly<{ status: z.infer<typeof AgentStatusSchema>; text: string }>;

export const isOpen = (comment: Comment): boolean =>
  comment.status === "sent" || comment.status === "delivered";

const QUOTE_LIMIT = 80;
const cut = (quote: string): string =>
  quote.length > QUOTE_LIMIT ? `${quote.slice(0, QUOTE_LIMIT)}…` : quote;

const QUESTION_RULES =
  "This is a question, not a request for a change. Do not edit files, commit, push or post because of it. If it asks you to change code, say that code changes are not made from this page, explain what you would change, and reply with status `declined`. Then carry on with your work.";

type CodeAnchor = Exclude<NonNullable<Comment["anchor"]>, Anchor>;

// A quote in an artifact's text; an anchor on code carries a repo instead.
const findQuoteAnchor = (c: Comment): Anchor | undefined =>
  c.anchor !== undefined && "quote" in c.anchor ? c.anchor : undefined;

const findCodeAnchor = (c: Comment): CodeAnchor | undefined =>
  c.anchor !== undefined && "repo" in c.anchor ? c.anchor : undefined;

// On the pull request's code or the whole run, where the agent is to answer and change nothing.
const isQuestion = (c: Comment): boolean =>
  c.artifactId === null || findCodeAnchor(c) !== undefined;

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
  if (c.artifactId === null) return `${c.id} · whole run\n  ${c.text}`;
  const anchor = findQuoteAnchor(c);
  const quote = cut(anchor?.quote ?? "");
  const words = `\n  ${c.text}`;
  if (c.kind === "approve")
    return `${c.id} · ${c.file} · approved: finish the stage that waits on it`;
  if (c.kind === "global") return `${c.id} · ${c.file} · whole file${words}`;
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

// The run's agent can change code, so a question typed into it carries the rules with it, at the
// end of each block: a batch can mix an artifact comment that asks for a change with a question.
const addQuestionRules = (c: Comment, block: string): string =>
  isQuestion(c) ? `${block}\n  ${QUESTION_RULES}` : block;

// question: end each PR or whole-run block with the rules that it is a question, not a change.
export const deliveryMessage = (
  comments: readonly Comment[],
  runName: string,
  { question }: Readonly<{ question: boolean }>,
): string =>
  [
    `[review] ${comments.length} new comment${comments.length === 1 ? "" : "s"} from the viewer:`,
    ...[...comments]
      .sort(byPlace)
      .map((c) => (question ? addQuestionRules(c, blockOf(c)) : blockOf(c))),
    `Reply to each: yok orchestrate comments reply --run ${runName} --id ID --status answered|changed|declined --text -`,
  ].join("\n");

// What the question agent is sent: each question with every later message on its thread, so a new
// session still has the whole conversation. Its rules and reply command are in its system prompt.
const threadBlock = (c: Comment): string =>
  [firstBlock(c), ...c.thread.slice(1).map((entry) => `  ${entry.by}: ${entry.text}`)].join("\n");

export const questionMessage = (comments: readonly Comment[]): string =>
  [
    `[question] ${comments.length} question${comments.length === 1 ? "" : "s"} from the run's page; reply to each by its id:`,
    ...[...comments].sort(byPlace).map(threadBlock),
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
