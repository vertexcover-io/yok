import { describe, expect, test } from "bun:test";
import type { JsonObject, Metric } from "@yok/sdk";
import * as z from "zod";
import type { LoadedWeeklyAudit } from "./audits.ts";
import { buildWeeklyWorkflow, listCandidates } from "./weekly-audit.ts";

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
    const [collect, ...fixes] = nodes;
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
});

const NodesSchema = z.array(z.looseObject({ id: z.string() }));
const readNodes = (workflow: JsonObject) => NodesSchema.parse(workflow.nodes);
