#!/usr/bin/env bun
import { readFile } from "node:fs/promises";
import { NonEmptyStringSchema } from "@yok/sdk";
import * as z from "zod";
import { SeveritySchema } from "./reviewers/index.ts";

const OurReviewSchema = z.enum(["missed", "left-open", "fix-failed"]);

export const JudgedCommentSchema = z.strictObject({
  id: NonEmptyStringSchema,
  source: NonEmptyStringSchema,
  title: z.string(),
  severity: SeveritySchema,
  // ours, from references/categories.md, such as "Defects: concurrency"
  category: NonEmptyStringSchema,
  // PATH:LINE, or PATH, or "" when the reviewer named no place
  where: z.string(),
  real: z.enum(["yes", "no", "preference"]),
  // what our code review did with it, by references/matching.md
  ourReview: OurReviewSchema,
  // only for a real miss: why the reviewers did not raise it
  whyMissed: z
    .strictObject({
      reason: z.enum(["not-opened", "read-not-flagged", "handoff-only", "other"]),
      note: NonEmptyStringSchema,
    })
    .nullable(),
});

export const ScoreInputSchema = z.strictObject({
  // findings at Medium or worse our code review raised, across every pass
  ourFindings: z.number().int().nonnegative(),
  externalReviewedCommit: z.string().nullable(),
  // the measured run, whose code-review stage is judged
  reviewRun: NonEmptyStringSchema,
  // the sessions whose reviewer sub-agents were read for whyMissed
  reviewSessions: z.array(NonEmptyStringSchema),
  comments: z.array(JudgedCommentSchema),
});
export type ScoreInput = z.infer<typeof ScoreInputSchema>;

const countReal = (input: ScoreInput, ourReview: z.infer<typeof OurReviewSchema>): number =>
  input.comments.filter((comment) => comment.real === "yes" && comment.ourReview === ourReview)
    .length;

// The code-review row: a value with its counts, or a skip when the reviewer left nothing.
export const scoreRow = (input: ScoreInput) => {
  if (input.comments.length === 0) {
    return { stage: "code-review", value: null, skip: true, reason: "no outside review comments" };
  }
  const missed = countReal(input, "missed");
  const total = missed + input.ourFindings;
  return {
    stage: "code-review",
    value: total === 0 ? 0 : Math.round((missed / total) * 1000) / 1000,
    details: {
      missed,
      leftOpen: countReal(input, "left-open"),
      fixFailed: countReal(input, "fix-failed"),
      ...input,
    },
  };
};

const USAGE = "usage: score.ts score FILE   (FILE holds the judged comments as JSON)";

export const main = async (argv: readonly string[]): Promise<void> => {
  const [command, file, ...extra] = argv;
  if (command !== "score" || file === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const parsed = ScoreInputSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
  if (!parsed.success) {
    console.error(`${file}: ${z.prettifyError(parsed.error)}`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`${JSON.stringify(scoreRow(parsed.data), null, 2)}\n`);
};

if (import.meta.main) await main(process.argv.slice(2));
