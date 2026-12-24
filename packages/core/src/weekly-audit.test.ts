import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FixRow, type JsonObject, JsonObjectSchema, type Metric, type State } from "@yok/sdk";
import * as z from "zod";
import type { LoadedWeeklyAudit } from "./audits.ts";
import { buildWeeklyWorkflow, groupFixes, listCandidates, settleFixes } from "./weekly-audit.ts";

const metric = (name: string, scope: Metric["scope"]): Metric => ({
  name,
  scope,
  description: name,
  category: "quality",
  limit: 1,
  prefer: "lower",
  implementation: `/yok/skills/${name}`,
  needs: [],
});

const loaded: LoadedWeeklyAudit = {
  name: "weekly",
  audit: {
    name: "weekly",
    type: "weekly",
    workflows: ["task", "quick"],
    fixFor: ["duration", "review-misses", "coverage"],
    fixStages: { "code-review": "review-misses-fix" },
  },
  metrics: [
    metric("duration", { type: "stage", stageName: "*", workflowLimit: [] }),
    metric("review-misses", { type: "stage", stageName: "code-review", workflowLimit: [] }),
    metric("coverage", { type: "workflow", workflowLimit: [] }),
  ],
  fixers: [
    {
      stage: "code-review",
      name: "review-misses-fix",
      dir: "/yok/skills/review-misses-fix",
      handles: ["review-misses"],
    },
  ],
  workflowRows: {
    task: ["code-review", "qa", "run_tests"],
    quick: ["code-review", "qa", "run_tests"],
  },
  stageDirs: { "code-review": "/yok/skills/code-review", qa: "/yok/skills/qa" },
};

const OPTIONS = {
  yokRoot: "/yok",
  runDir: "/proj/.yok/weekly-week-1",
  project: "proj",
  projectRoot: "/proj",
};
const PERIOD = { start: "2026-12-19T00:00:00.000Z", end: "2026-12-26T00:00:00.000Z" };

describe("SC9902: the weekly workflow's fix steps", () => {
  test("one step per stage x workflow x fixer, with code-review split between two fixers", () => {
    const byId = Object.fromEntries(listCandidates(loaded).map((each) => [each.id, each.metrics]));
    expect(byId["fix_task_code-review_review-misses-fix"]).toEqual(["review-misses"]);
    expect(byId["fix_task_code-review_audit-fixes"]).toEqual(["duration"]);
    expect(byId["fix_task_qa_audit-fixes"]).toEqual(["duration"]);
    expect(byId["fix_task_run_tests_audit-fixes"]).toEqual(["duration"]);
    expect(byId["fix_task_audit-fixes"]).toEqual(["coverage"]);
    expect(byId["fix_quick_qa_audit-fixes"]).toEqual(["duration"]);
    expect(byId["fix_quick_audit-fixes"]).toEqual(["coverage"]);
    expect(Object.keys(byId)).toHaveLength(10);
  });

  test("every fix step waits on collect, runs only when its group has rows, may fail, and names its input and output check", () => {
    const { workflow, input } = buildWeeklyWorkflow(loaded, PERIOD, OPTIONS);
    const nodes = readNodes(workflow);
    const collect = nodes[0];
    const fixes = nodes.filter((node) => node.id.startsWith("fix_"));
    expect(collect).toMatchObject({ id: "collect", type: "exec" });
    expect(fixes).toHaveLength(10);
    for (const node of fixes) {
      expect(node).toMatchObject({
        dependsOn: ["collect"],
        when: `{{ nodes.collect.output.groups.${node.id} }}`,
        allowFailure: true,
        input: { file: `/proj/.yok/weekly-week-1/fix-inputs/${node.id}.json` },
        output: { zodSchema: "audit.fixes.v1" },
      });
    }
    expect(fixes.find((node) => node.id === "fix_task_code-review_review-misses-fix")?.stage).toBe(
      "/yok/skills/review-misses-fix",
    );
    expect(input.fixSteps).toEqual(fixes.map((node) => node.id));
    expect(input).toMatchObject({ audit: "weekly", type: "weekly", periodStart: PERIOD.start });
  });

  test("the merge agent runs as a subagent, apart from the session that drives the run", () => {
    const { workflow } = buildWeeklyWorkflow(loaded, PERIOD, OPTIONS);
    expect(readNodes(workflow).find((node) => node.id === "merge-fixes")).toMatchObject({
      type: "agent",
      mode: "subagent",
    });
  });
});

const NodesSchema = z.array(z.looseObject({ id: z.string() }));
const readNodes = (workflow: JsonObject) => NodesSchema.parse(workflow.nodes);

const fix = (
  metric: string,
  rows: readonly string[],
  over: {
    repo?: string;
    kind?: FixRow["kind"];
    file?: string | null;
    state?: FixRow["state"];
  } = {},
): FixRow => {
  const {
    repo = "yok",
    kind = "skill",
    file = "skills/qa/SKILL.md",
    state = "need approval",
  } = over;
  return {
    metric,
    repo,
    rows: [...rows],
    kind,
    state,
    details: {
      problem: `${metric} fails`,
      proof: {
        rows: rows.map((id) => ({ id, why: "slow" })),
        runs: [],
        sessions: [],
        comments: [],
      },
      solution: file === null ? null : { file, diff: `--- a/${file}\n+++ b/${file}\n+${metric}\n` },
    },
  };
};

describe("SC9908: groupFixes", () => {
  const A = fix("duration", ["m1"]);
  const B = fix("qa-cycles", ["m2"]);
  const C = fix("duration", ["m3"], { file: "skills/qa/references/x.md" });
  const D = fix("duration", ["m4"], { file: null, state: "not clear" });
  const E = fix("duration", ["m5"], { kind: "code" });

  test("rows of one repo, kind and file form a group; the rest, and rows with no change, stay single", () => {
    const split = groupFixes([A, B, C, D, E]);
    expect(split.groups).toEqual([[A, B]]);
    expect(split.singles).toEqual(expect.arrayContaining([C, D, E]));
    expect(split.singles).toHaveLength(3);
    expect(split.hasGroups).toBe(true);
  });

  test("with only C and D there is no group", () => {
    expect(groupFixes([C, D])).toEqual({ singles: [D, C], groups: [], hasGroups: false });
  });
});

describe("SC9909: settleFixes", () => {
  const A = fix("duration", ["m1"]);
  const B = fix("qa-cycles", ["m2"]);
  const C = fix("duration", ["m3"], { file: "skills/qa/references/x.md" });
  const MERGED = [fix("duration", ["m1"]), fix("qa-cycles", ["m2"])].map((each) => ({
    ...each,
    details: { ...each.details, problem: "merged" },
  }));
  const AT = "2026-12-24T10:00:00.000Z";

  const nodeRun = (status: "completed" | "failed", output: unknown) => ({
    nodeRunId: "n1",
    nodeType: "agent" as const,
    status,
    startedAt: AT,
    completedAt: AT,
    artifacts: [],
    output: JsonObjectSchema.parse(output),
  });
  const done = (output: unknown) => nodeRun("completed", output);
  const broke = () => nodeRun("failed", { message: "boom" });

  // A run folder where collect handed m1-m4 and the fix steps wrote A, B and C, and its state.
  const settle = (nodeRuns: State["nodeRuns"], files: readonly FixRow[] = [A, B, C]) => {
    const runDir = realpathSync(mkdtempSync(join(tmpdir(), "settle-")));
    mkdirSync(join(runDir, "fix-inputs"));
    mkdirSync(join(runDir, "fixes"));
    const handed = [
      { id: "m1", metric: "duration" },
      { id: "m2", metric: "qa-cycles" },
      { id: "m3", metric: "duration" },
      { id: "m4", metric: "duration" },
    ];
    writeFileSync(join(runDir, "fix-inputs", "fix_a.json"), JSON.stringify({ rows: handed }));
    for (const [index, each] of files.entries()) {
      writeFileSync(join(runDir, "fixes", `fix_${index}.json`), JSON.stringify([each]));
    }
    const state: State = {
      schemaVersion: 1,
      lastEventSeq: 0,
      runId: "r-w",
      runName: "weekly-week-1",
      runDir,
      version: "2.0.0",
      workflow: { name: "audit-weekly", path: "workflow.yaml" },
      input: {},
      scope: null,
      startedAt: AT,
      completedAt: AT,
      status: "completed",
      workspace: { type: "mono", path: runDir, repositories: {} },
      tiers: null,
      nodeRuns,
      activeSessions: [],
      eventHandlers: {},
      subscribers: {},
    };
    return settleFixes(state);
  };
  const split = { singles: [C], groups: [[A, B]], hasGroups: true };
  const unmerged = [
    C,
    { ...A, state: "not clear" as const },
    { ...B, state: "not clear" as const },
  ];

  test("a merge agent's answer replaces its group, one row per metric, beside the singles", async () => {
    const saved = await settle({
      merge: done(split),
      "merge-fixes": done({ fixes: MERGED }),
    });
    expect(saved).toEqual([C, ...MERGED]);
  });

  test("a failed merge agent, or a failed merge step, saves the grouped rows unmerged as not clear", async () => {
    expect(await settle({ merge: done(split), "merge-fixes": broke() })).toEqual(unmerged);
    expect(await settle({ merge: broke() })).toEqual(unmerged);
  });

  test("an answer that names a row no step was handed, or leaves one out, counts as no answer", async () => {
    const extra = [...MERGED, fix("duration", ["m9"])];
    expect(await settle({ merge: done(split), "merge-fixes": done({ fixes: extra }) })).toEqual(
      unmerged,
    );
    const missing = [MERGED[0] as FixRow];
    expect(await settle({ merge: done(split), "merge-fixes": done({ fixes: missing }) })).toEqual(
      unmerged,
    );
  });

  test("a fix links a row once, and only under the metric it was handed out for", async () => {
    const twice = fix("duration", ["m3", "m3"], { file: "skills/qa/references/x.md" });
    const wrong = fix("qa-cycles", ["m1"], { file: "skills/other.md" });
    const saved = await settle({ merge: broke() }, [twice, wrong]);
    expect(saved.map((each) => each.rows)).toEqual([["m3"]]);
  });

  test("a row a fix may not link loses its proof line too", async () => {
    const saved = await settle({ merge: broke() }, [fix("duration", ["m3", "m9"])]);
    expect(saved.map((each) => each.details.proof.rows)).toEqual([[{ id: "m3", why: "slow" }]]);
  });
});
