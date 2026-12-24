import { describe, expect, test } from "bun:test";
import * as z from "zod";
import {
  AuditFixesSchema,
  AuditSchema,
  judgeValue,
  MetricOutputSchema,
  MetricSchema,
} from "./audits.ts";

describe("judgeValue", () => {
  test.each<
    [string, number | null, number, "higher" | "lower", "passed" | "failed" | "not_measured"]
  >([
    ["SC1: higher 80 vs limit 80 passes", 80, 80, "higher", "passed"],
    ["SC1: higher 79 vs limit 80 fails", 79, 80, "higher", "failed"],
    ["SC1: lower 30 vs limit 30 passes", 30, 30, "lower", "passed"],
    ["SC1: lower 31 vs limit 30 fails", 31, 30, "lower", "failed"],
    ["SC1: null is not_measured", null, 30, "lower", "not_measured"],
  ])("%s", (_name, value, limit, prefer, expected) => {
    expect(judgeValue(value, limit, prefer)).toBe(expected);
  });
});

describe("MetricOutputSchema", () => {
  test.each<[string, unknown, boolean]>([
    ["SC2: a value parses", { value: 3 }, true],
    ["SC2: a list of stage rows parses", [{ stage: "qa", value: 1 }], true],
    ["SC2: a null value with a reason parses", { value: null, reason: "no changed lines" }, true],
    ["SC2: a null value with no reason is refused", { value: null }, false],
    ["SC2: an unknown field is refused", { value: 3, extra: 1 }, false],
    [
      "SC9804: a skipped row with nothing to measure parses",
      { value: null, skip: true, reason: "no changed lines" },
      true,
    ],
    ["SC9804: a skipped row with a value is refused", { value: 3, skip: true, reason: "x" }, false],
    ["SC9804: a skipped row with no reason is refused", { value: null, skip: true }, false],
    [
      "defects-1: a row named after a non-slug exec node id such as run_tests parses",
      [{ stage: "run_tests", value: 8 }],
      true,
    ],
    ["defects-2: a measured row with skip false parses", { value: 3, skip: false }, true],
    ["xhawk: an empty list of rows is refused", [], false],
  ])("%s", (_name, input, ok) => {
    expect(MetricOutputSchema.safeParse(input).success).toBe(ok);
  });
});

const METRIC = {
  name: "lead-time",
  scope: { type: "workflow" },
  description: "Hours from start to end",
  category: "time",
  limit: 24,
  prefer: "lower",
  implementation: "metrics/lead-time.sh",
};

describe("MetricSchema", () => {
  test("a metric with no kind parses", () => {
    expect(MetricSchema.safeParse(METRIC).success).toBe(true);
  });

  test.each(["code", "judgement"])(
    "a metric that still has kind: %s is refused, naming kind",
    (kind) => {
      const parsed = MetricSchema.safeParse({ ...METRIC, kind });
      expect(parsed.success).toBe(false);
      expect(parsed.success ? "" : z.prettifyError(parsed.error)).toContain('"kind"');
    },
  );
});

describe("AuditSchema", () => {
  const audit = (metrics: unknown[]) => ({
    name: "mine",
    type: "per-run",
    workflows: ["task"],
    metrics,
  });

  test.each<[string, unknown[]]>([
    ["the same name twice", ["duration", "duration"]],
    ["a name and its override", ["duration", { id: "duration", limit: 5 }]],
    ["a name and an inline metric of that name", ["lead-time", METRIC]],
  ])("xhawk: an audit naming one metric twice, as %s, is refused naming it", (_name, metrics) => {
    const parsed = AuditSchema.safeParse(audit(metrics));
    expect(parsed.success).toBe(false);
    expect(parsed.success ? "" : z.prettifyError(parsed.error)).toContain(
      `names metric ${typeof metrics[0] === "string" ? metrics[0] : "lead-time"} twice`,
    );
  });

  test("xhawk: an audit naming each metric once parses", () => {
    expect(AuditSchema.safeParse(audit(["duration", "qa-cycles", METRIC])).success).toBe(true);
  });

  test.each<[string, unknown, boolean]>([
    ["a cron", { cron: "30 23 * * *" }, true],
    ["a cron with a timezone", { cron: "30 23 * * *", timezone: "Asia/Kolkata" }, true],
    ["a run-end with a cron", { on: "run-end", cron: "30 23 * * *" }, false],
  ])("SC9831: an audit whose trigger is %s parses: %p", (_name, trigger, parses) => {
    expect(AuditSchema.safeParse({ ...audit(["duration"]), trigger }).success).toBe(parses);
  });
});

describe("AuditFixesSchema", () => {
  const m1 = { id: "m-1", why: "retried" };
  const fix = (over: Record<string, unknown>, details: Record<string, unknown> = {}) => ({
    metric: "duration",
    repo: "yok",
    rows: ["m-1"],
    kind: "skill",
    state: "need approval",
    details: {
      problem: "slow",
      proof: { rows: [m1] },
      solution: { file: "skills/qa/SKILL.md", diff: "--- a\n+++ b" },
      ...details,
    },
    ...over,
  });

  test.each<[string, unknown, string | null]>([
    ["a need approval fix with a diff", fix({}), null],
    ["a not clear fix with no solution", fix({ state: "not clear" }, { solution: null }), null],
    ["a need approval fix with no solution", fix({}, { solution: null }), "details.solution"],
    ["a fix stating auto", fix({ state: "auto" }), "state"],
    ["a fix with no rows", fix({ rows: [] }), "rows"],
    ["a fix whose proof skips its row", fix({ rows: ["m-2"] }), "details.proof.rows"],
    [
      "a fix with an extra proof row",
      fix({}, { proof: { rows: [m1, { id: "m-2", why: "retried" }] } }),
      "details.proof.rows",
    ],
  ])("SC9921: %s", (_name, row, refusedAt) => {
    const result = AuditFixesSchema.safeParse({ fixes: [row] });
    if (refusedAt === null) return expect(result.success).toBe(true);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join(".")).join(" ")).toContain(
      refusedAt,
    );
  });

  test("SC9921: the refusal names the rows the proof misses and the ones it adds", () => {
    const row = fix({ rows: ["m-2"] });
    const result = AuditFixesSchema.safeParse({ fixes: [row] });
    expect(result.error?.issues.map((issue) => issue.message).join(" ")).toMatch(
      /m-2.*m-1|m-1.*m-2/,
    );
  });
});
