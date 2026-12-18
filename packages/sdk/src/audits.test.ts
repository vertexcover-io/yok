import { describe, expect, test } from "bun:test";
import { judgeValue, MetricOutputSchema } from "./audits.ts";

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
  ])("%s", (_name, input, ok) => {
    expect(MetricOutputSchema.safeParse(input).success).toBe(ok);
  });
});
