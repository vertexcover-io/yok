import { describe, expect, test } from "bun:test";
import type { MetricInput, Pass } from "@yok/sdk";
import { measure as duration } from "./duration.ts";
import { measure as qaCycles } from "./qa-cycles.ts";

const AT = "2026-11-19T10:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

const pass = (
  path: string,
  stage: string | undefined,
  minutes: number | null,
  status = "completed",
): Pass => ({
  path,
  ...(stage === undefined ? {} : { stage }),
  status,
  start: AT,
  end: minutes === null ? null : at(minutes),
});

const input = (passes: readonly Pass[]): MetricInput => ({
  run: {
    id: "r-m",
    name: "feat",
    workflow: "task",
    status: "completed",
    startedAt: AT,
    completedAt: at(60),
    nodes: {},
    passes: [...passes],
  },
  needs: {},
});

describe("duration", () => {
  test("SC10: one row per stage with each node's pass minutes, none for a loop or an unended pass", () => {
    const rows = duration(
      input([
        pass("design", "design", 10),
        pass("review-loop", undefined, 20),
        pass("review-loop.code-review", "code-review", 5),
        pass("review-loop.code-review", "code-review", 4),
        pass("review-loop.fix", "fix", 3),
        pass("qa-loop.fix", "fix", 2),
        pass("qa-loop.qa", "qa", null, "running"),
      ]),
    );
    expect(rows).toEqual([
      { stage: "design", value: 10, details: { design: [10] } },
      { stage: "code-review", value: 9, details: { "review-loop.code-review": [5, 4] } },
      { stage: "fix", value: 5, details: { "review-loop.fix": [3], "qa-loop.fix": [2] } },
    ]);
  });
});

describe("qa-cycles", () => {
  test("SC11: counts the qa passes that ended, not an interrupted, unended or other-stage pass", () => {
    const row = qaCycles(
      input([
        pass("qa-loop.qa", "qa", 5),
        pass("qa-loop.qa", "qa", 6),
        pass("qa-loop.qa", "qa", 1, "interrupted"),
        pass("qa-loop.qa", "qa", null, "running"),
        pass("design", "design", 3),
      ]),
    );
    expect(row).toEqual({ value: 2 });
  });
});
