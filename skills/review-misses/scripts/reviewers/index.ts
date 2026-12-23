import { NonEmptyStringSchema, type PRDiscussion, type Result } from "@yok/sdk";
import * as z from "zod";
import { readXhawk } from "./xhawk.ts";

export const SeveritySchema = z.enum(["Critical", "High", "Medium", "Low"]);

// One finding an outside reviewer left on a pull request, the same from every adapter.
export const ReviewCommentSchema = z.strictObject({
  // unique across the pull request: the adapter's name, the comment's id, and for a comment
  // holding several findings the finding's number
  id: NonEmptyStringSchema,
  // the adapter's name
  source: NonEmptyStringSchema,
  title: z.string(),
  body: z.string(),
  severity: SeveritySchema,
  // the reviewer's own category, as it wrote it
  category: z.string(),
  // null when the reviewer named no file or line
  path: z.string().nullable(),
  line: z.number().int().nullable(),
  // the commit the reviewer read; null when it did not say
  reviewedCommit: z.string().nullable(),
});
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;

// Reads one reviewer's findings out of a pull request's discussion; every other comment is left.
export type ReviewerAdapter = (discussion: PRDiscussion) => readonly ReviewComment[];

export const REVIEWERS: Readonly<Record<string, ReviewerAdapter>> = { xhawk: readXhawk };

const KEPT = new Set<ReviewComment["severity"]>(["Critical", "High", "Medium"]);

// A repo-relative path with no quotes, colons, spaces or `..` segment, and no leading `-` or `/`.
const SAFE_PATH = /^[A-Za-z0-9_@.[(][A-Za-z0-9_.@+=,~/[\]()-]*$/;

const isSafePath = (path: string): boolean =>
  SAFE_PATH.test(path) && !path.split("/").includes("..");

// The comment text names the path, so one that is not a plain repo path is dropped, line too.
const withSafePath = (comment: ReviewComment): ReviewComment =>
  comment.path === null || isSafePath(comment.path)
    ? comment
    : { ...comment, path: null, line: null };

// The findings of each named reviewer at Medium or worse, or why a name has no adapter.
export const collectComments = (
  discussion: PRDiscussion,
  names: readonly string[],
): Result<readonly ReviewComment[]> => {
  const unknown = names.find((name) => REVIEWERS[name] === undefined);
  if (unknown !== undefined) {
    const known = Object.keys(REVIEWERS).join(", ");
    return { ok: false, error: `no reviewer adapter ${unknown}; yok has ${known}` };
  }
  const comments = names.flatMap((name) => REVIEWERS[name]?.(discussion) ?? []).map(withSafePath);
  return { ok: true, value: comments.filter((comment) => KEPT.has(comment.severity)) };
};
