import { describe, expect, test } from "bun:test";
import * as z from "zod";
import { PrUpdateTriageInputSchema, PrUpdateTriageOutputSchema } from "./round.ts";

const PR = "https://github.com/o/r/pull/1";
const JOB = "https://github.com/o/r/actions/runs/1/job/2";
const input = {
  items: [
    {
      type: "check",
      id: `check CI / test ${"a".repeat(40)} ${JOB}`,
      pr: PR,
      url: JOB,
      name: "CI / test",
      commit: "a".repeat(40),
      failures: 1,
      stuck: false,
    },
    { type: "conflict", id: "conflict a b", pr: PR, url: PR, base: "main" },
  ],
  round: 1,
  workspace: { branch: "feat", repos: [{ name: "r", worktreeDir: "/work/r" }] },
};
const fix = { id: "check 1", summary: "test fails", trigger: "expected 2, got 3", hint: "fix add" };
const output = {
  conflicts: [{ repo: "r", base: "main" }],
  fixes: [fix],
  answers: [
    { itemId: "check 2", pr: PR, text: "`CI / lint` fails on main too." },
    { itemId: "check 3", pr: PR, text: null },
  ],
};

const explain = (schema: z.ZodType, value: unknown): string => {
  const parsed = schema.safeParse(value);
  return parsed.success ? "accepted" : z.prettifyError(parsed.error);
};

describe("the shapes of a round's triage", () => {
  test("SC9030: items with a round, and an output with a conflict, a fix and answers, are accepted", () => {
    expect(explain(PrUpdateTriageInputSchema, input)).toBe("accepted");
    expect(explain(PrUpdateTriageOutputSchema, output)).toBe("accepted");
  });

  test("a change asked for on the run's page is taken as an item with no pull request, and its answer names none", () => {
    const request = { type: "request", id: "request c3 2", comment: "c3", body: "c3 · whole run" };
    expect(explain(PrUpdateTriageInputSchema, { ...input, items: [request] })).toBe("accepted");
    const answer = { itemId: "request c3 2", pr: null, text: null };
    expect(explain(PrUpdateTriageOutputSchema, { ...output, answers: [answer] })).toBe("accepted");
  });

  test("SC9030: an input with no round is refused, naming round", () => {
    const { round: _, ...rest } = input;
    expect(explain(PrUpdateTriageInputSchema, rest)).toContain("at round");
  });

  test("SC9030: an output whose fix has no summary is refused, naming summary", () => {
    const { summary: _, ...rest } = fix;
    expect(explain(PrUpdateTriageOutputSchema, { ...output, fixes: [rest] })).toContain(
      "at fixes[0].summary",
    );
  });
});
