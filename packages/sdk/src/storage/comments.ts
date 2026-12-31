import { and, eq, getTableColumns, inArray, isNull, or, type SQL } from "drizzle-orm";
import { type Comment, CommentSchema, isOpen } from "../comments.ts";
import type { Result } from "../contracts.ts";
import type { CommentAuthor, ICommentRepository, StoredDraft } from "../repositories.ts";
import * as tables from "../schema.ts";
import { ensureArtifactRow } from "./artifacts.ts";
import { type Db, IMMEDIATE, now } from "./common.ts";

// A comment row with the path or url of the artifacts row it is on.
const commentColumns = {
  ...getTableColumns(tables.comments),
  path: tables.artifacts.path,
  url: tables.artifacts.url,
};
type CommentRow = typeof tables.comments.$inferSelect &
  Readonly<{ path: string | null; url: string | null }>;
type ThreadEntry = Comment["thread"][number];

// A whole-run comment has no artifacts row, so its file is "".
const toComment = (row: CommentRow): Comment =>
  CommentSchema.parse({
    id: row.id,
    artifactId: row.artifactId,
    file: row.path ?? row.url ?? "",
    audience: row.audience,
    ...(row.userId === null ? {} : { userId: row.userId }),
    kind: row.kind,
    text: row.text,
    status: row.status,
    createdAt: row.createdAt,
    ...(row.deliveredAt === null ? {} : { deliveredAt: row.deliveredAt }),
    ...(row.resolvedAt === null ? {} : { resolvedAt: row.resolvedAt }),
    ...(row.anchor === null ? {} : { anchor: row.anchor }),
    thread: row.thread,
  });

const commentNumber = (id: string): number => Number.parseInt(id.slice(1), 10) || 0;

const selectCommentsWhere = (db: Db, where: SQL | undefined): readonly Comment[] =>
  db
    .select(commentColumns)
    .from(tables.comments)
    .leftJoin(tables.artifacts, eq(tables.comments.artifactId, tables.artifacts.id))
    .where(where)
    .all()
    .map(toComment)
    .toSorted((a, b) => commentNumber(a.id) - commentNumber(b.id));

const selectComments = (db: Db, runId: string): readonly Comment[] =>
  selectCommentsWhere(db, eq(tables.comments.runId, runId));

const userWords = (draft: StoredDraft): string => {
  if (draft.kind === "delete")
    return `Delete this.${draft.text.trim() === "" ? "" : ` ${draft.text}`}`;
  if (draft.kind === "replace") return `Replace with “${draft.text}”`;
  return draft.text;
};

const userEntry = (text: string, at: string, by: CommentAuthor): ThreadEntry => ({
  by: "user",
  text,
  at,
  runState: by.runState,
  ...(by.userId === undefined ? {} : { userId: by.userId }),
});

// Numbered from the highest cN, not the row count, so ids match the ones comments.json held.
const insertComments = (
  db: Db,
  runId: string,
  drafts: readonly StoredDraft[],
  by: CommentAuthor,
  at: string,
): readonly Comment[] =>
  db.transaction((tx) => {
    const first = Math.max(0, ...selectComments(tx, runId).map((c) => commentNumber(c.id))) + 1;
    const rows = drafts.map((draft, i) => ({
      runId,
      id: `c${first + i}`,
      artifactId: draft.artifactId,
      audience: draft.audience,
      userId: by.userId ?? null,
      kind: draft.kind,
      text: draft.text,
      anchor: draft.anchor ?? null,
      status: "sent",
      thread: [userEntry(userWords(draft), at, by)],
      createdAt: at,
      updatedAt: at,
    }));
    tx.insert(tables.comments).values(rows).run();
    const ids = rows.map((row) => row.id);
    return selectCommentsWhere(
      tx,
      and(eq(tables.comments.runId, runId), inArray(tables.comments.id, ids)),
    );
  }, IMMEDIATE);

const updateComment = (
  db: Db,
  runId: string,
  id: string,
  change: (comment: Comment) => Result<Comment>,
): Result<Comment> =>
  db.transaction((tx): Result<Comment> => {
    const where = and(eq(tables.comments.runId, runId), eq(tables.comments.id, id));
    const [comment] = selectCommentsWhere(tx, where);
    if (comment === undefined) return { ok: false, error: `no comment ${id}` };
    const updated = change(comment);
    if (!updated.ok) return updated;
    tx.update(tables.comments)
      .set({
        status: updated.value.status,
        thread: updated.value.thread,
        resolvedAt: updated.value.resolvedAt ?? null,
      })
      .where(where)
      .run();
    return updated;
  }, IMMEDIATE);

// `typed` is the comments as they were when typed into the session. One that gained a thread
// entry since (a user reply posted mid-delivery) stays sent, so its new words go out next time.
const markCommentsDelivered = (
  db: Db,
  runId: string,
  typed: readonly Comment[],
  at: string,
): readonly Comment[] =>
  db.transaction((tx) => {
    const marked = selectComments(tx, runId)
      .filter(
        (comment) =>
          isOpen(comment) &&
          typed.some((t) => t.id === comment.id && t.thread.length === comment.thread.length),
      )
      .map((comment): Comment => ({ ...comment, status: "delivered", deliveredAt: at }));
    if (marked.length === 0) return marked;
    const ids = marked.map((comment) => comment.id);
    tx.update(tables.comments)
      .set({ status: "delivered", deliveredAt: at })
      .where(and(eq(tables.comments.runId, runId), inArray(tables.comments.id, ids)))
      .run();
    return marked;
  }, IMMEDIATE);

const reopened = ({ resolvedAt: _, ...comment }: Comment): Comment => comment;

// The time is read before each transaction: its callback is synchronous and must await nothing.
export const commentRepository = (db: Db): ICommentRepository => ({
  list: async (runId) => selectComments(db, runId),
  add: async (runId, drafts, by) =>
    drafts.length === 0 ? [] : insertComments(db, runId, drafts, by, now()),
  addUserReply: async (runId, id, text, by) => {
    const at = now();
    return updateComment(db, runId, id, (comment) => ({
      ok: true,
      value: {
        ...reopened(comment),
        status: "sent",
        thread: [...comment.thread, userEntry(text, at, by)],
      },
    }));
  },
  reply: async (runId, id, reply) => {
    if (reply.text.trim() === "") return { ok: false, error: "the reply has no text" };
    const at = now();
    return updateComment(db, runId, id, (comment) => {
      if (comment.audience !== "agent") {
        return { ok: false, error: `${id} is a comment for the team, not the agent` };
      }
      const thread = [...comment.thread, { by: "agent" as const, text: reply.text, at }];
      return { ok: true, value: { ...comment, status: reply.status, thread } };
    });
  },
  markDelivered: async (runId, typed) => markCommentsDelivered(db, runId, typed, now()),
  setResolved: async (runId, id, resolved) => {
    const at = now();
    return updateComment(db, runId, id, (comment) => ({
      ok: true,
      value: resolved ? { ...comment, resolvedAt: at } : reopened(comment),
    }));
  },
  listRunsWithOpenAgentComments: async () =>
    db
      .selectDistinct({ runId: tables.comments.runId })
      .from(tables.comments)
      .where(
        and(
          eq(tables.comments.audience, "agent"),
          or(
            inArray(tables.comments.status, ["sent", "delivered"]),
            // resolving a change request takes it back
            and(eq(tables.comments.status, "requested"), isNull(tables.comments.resolvedAt)),
          ),
        ),
      )
      .all()
      .map((row) => row.runId),
  importComments: async (runId, imported) => {
    const at = now();
    db.transaction((tx) => {
      for (const { file, ...comment } of imported) {
        tx.insert(tables.comments)
          .values({
            ...comment,
            runId,
            artifactId: ensureArtifactRow(tx, runId, file, at).id,
            updatedAt: at,
          })
          .onConflictDoNothing()
          .run();
      }
    }, IMMEDIATE);
  },
});
