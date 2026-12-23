import { describe, expect, test } from "bun:test";
import { type ScoreInput, scoreRow } from "./score.ts";

type Judged = ScoreInput["comments"][number];

const comment = (id: string, real: Judged["real"], ourReview: Judged["ourReview"]): Judged => ({
  id,
  source: "xhawk",
  title: id,
  severity: "High",
  category: "Defects: general",
  where: "a.ts:1",
  real,
  ourReview,
  whyMissed: null,
});

const input = (comments: readonly Judged[], ourFindings: number): ScoreInput => ({
  ourFindings,
  externalReviewedCommit: null,
  reviewRun: "feat",
  reviewSessions: [],
  comments: [...comments],
});

describe("scoreRow", () => {
  test("SC9824: only real comments count, every comment stays in details, and empty and zero cases are handled", () => {
    const all = [
      comment("a", "yes", "missed"),
      comment("b", "yes", "missed"),
      comment("c", "yes", "left-open"),
      comment("d", "yes", "fix-failed"),
      comment("e", "no", "missed"),
      comment("f", "preference", "missed"),
    ];
    const counted = scoreRow(input(all, 6));
    expect(counted).toMatchObject({
      stage: "code-review",
      value: 0.25,
      details: { missed: 2, leftOpen: 1, fixFailed: 1, ourFindings: 6 },
    });
    expect("details" in counted && counted.details.comments).toHaveLength(6);
    expect("details" in counted && Object.keys(counted.details)).toEqual([
      "missed",
      "leftOpen",
      "fixFailed",
      "ourFindings",
      "externalReviewedCommit",
      "reviewRun",
      "reviewSessions",
      "comments",
    ]);

    expect(scoreRow(input([], 3))).toEqual({
      stage: "code-review",
      value: null,
      skip: true,
      reason: "no outside review comments",
    });

    expect(scoreRow(input([comment("g", "no", "missed")], 0))).toMatchObject({
      value: 0,
      details: { missed: 0 },
    });
  });
});
