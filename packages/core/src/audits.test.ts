import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type Event,
  type IStorage,
  type JsonObject,
  JsonObjectSchema,
  type MeasuredRun,
  type Metric,
  type State,
} from "@yok/sdk";
import { type AuditRun, type AuditRunInput, memoryStorage } from "@yok/sdk/internal";
import * as z from "zod";
import {
  AUDITS_MODULE,
  buildAuditSubscribers,
  buildAuditWorkflow,
  type LoadedAudit,
  listPasses,
  listRunEndAudits,
  loadAudit,
  readMeasuredRun,
  recordEvent,
} from "./audits.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "yok-audits-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const write = (root: string, file: string, text: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};

const METRICS = `
- name: duration
  scope: { type: stage, name: "*" }
  description: Minutes the stage took
  category: time
  kind: code
  limit: 30
  prefer: lower
  implementation: metrics/duration.ts
- name: qa-cycles
  scope: { type: stage, name: qa }
  description: How many times qa ran
  category: quality
  kind: code
  limit: 2
  prefer: lower
  implementation: metrics/qa-cycles.ts
`;

const yokRoot = (): string => {
  const root = tmp();
  write(root, "metrics/metrics.yaml", METRICS);
  write(root, "metrics/duration.ts", "export const measure = () => ({ value: 1 });");
  write(root, "metrics/qa-cycles.ts", "export const measure = () => ({ value: 1 });");
  write(
    root,
    "audits/standard.yaml",
    "type: per-run\nworkflows: [task]\nmetrics:\n  - duration\n  - qa-cycles\n",
  );
  return root;
};

const projectDuration = (limit: number): string =>
  METRICS.split("- name: qa-cycles")[0]?.replace("limit: 30", `limit: ${limit}`) ?? "";

describe("loadAudit", () => {
  test("SC5: an { id, limit } reference overrides the limit and keeps yok's absolute implementation", async () => {
    const yok = yokRoot();
    const project = tmp();
    write(
      project,
      "audits/standard.yaml",
      "type: per-run\nworkflows: [task]\nmetrics:\n  - { id: duration, limit: 45 }\n",
    );
    const loaded = await loadAudit("standard", [project], yok);
    if (!loaded.ok) throw new Error(loaded.error);
    const [duration] = loaded.value.metrics;
    expect(duration).toMatchObject({ name: "duration", limit: 45 });
    expect(duration?.implementation.startsWith(join(yok, "metrics"))).toBe(true);
  });

  test("SC5: a project metric of the same name wins over yok's, with the project's implementation", async () => {
    const yok = yokRoot();
    const project = tmp();
    write(project, "metrics/metrics.yaml", projectDuration(10));
    write(project, "metrics/duration.ts", "export const measure = () => ({ value: 2 });");
    const loaded = await loadAudit("standard", [project], yok);
    if (!loaded.ok) throw new Error(loaded.error);
    const duration = loaded.value.metrics.find((metric) => metric.name === "duration");
    expect(duration?.limit).toBe(10);
    expect(duration?.implementation.startsWith(join(project, "metrics"))).toBe(true);
  });

  test("SC6: an audit naming an unknown metric is refused with its name", async () => {
    const yok = yokRoot();
    write(yok, "audits/standard.yaml", "type: per-run\nworkflows: [task]\nmetrics: [nope]\n");
    const loaded = await loadAudit("standard", [tmp()], yok);
    expect(loaded).toEqual({ ok: false, error: "audit standard names unknown metric nope" });
  });

  test("SC6: a metric with no implementation file is refused", async () => {
    const yok = yokRoot();
    rmSync(join(yok, "metrics/duration.ts"));
    const loaded = await loadAudit("standard", [tmp()], yok);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error).toStartWith("metric duration has no implementation at ");
    }
  });

  test("SC6: one metric defined in two project roots is refused", async () => {
    const yok = yokRoot();
    const [a, b] = [tmp(), tmp()];
    for (const root of [a, b]) write(root, "metrics/metrics.yaml", projectDuration(10));
    const loaded = await loadAudit("standard", [a, b], yok);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error).toStartWith("metric duration is defined in both ");
    }
  });

  test("SC6: a missing audit file is refused naming the audit", async () => {
    const loaded = await loadAudit("ghost", [tmp()], yokRoot());
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toStartWith("no audit ghost: ");
  });
});

const AT = "2026-11-19T10:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

const started = (
  seq: number,
  nodeId: string,
  nodeRunId: string,
  minutes: number,
  payload: JsonObject,
): Event => ({
  schemaVersion: 1,
  seq,
  id: `e${seq}`,
  ts: at(minutes),
  type: "workflow.node.started",
  source: "test",
  runId: "r-m",
  nodeId,
  nodeRunId,
  payload,
});
const ended = (
  seq: number,
  type: string,
  nodeId: string,
  nodeRunId: string,
  minutes: number,
): Event => ({
  ...started(seq, nodeId, nodeRunId, minutes, {}),
  type: type as Event["type"],
});

describe("listPasses", () => {
  test("SC7: loop passes become one pass each, with path, stage, times and how each ended", () => {
    const events = [
      started(1, "review-loop", "n1", 0, { nodeType: "loop" }),
      started(2, "code-review", "n2", 1, {
        nodeType: "agent",
        stage: "code-review",
        parents: ["review-loop"],
      }),
      ended(3, "workflow.node.completed", "code-review", "n2", 6),
      started(4, "code-review", "n3", 7, {
        nodeType: "agent",
        stage: "code-review",
        parents: ["review-loop"],
      }),
      ended(5, "workflow.node.completed", "code-review", "n3", 11),
      started(6, "qa", "n4", 12, { nodeType: "agent", stage: "qa", parents: ["qa-loop"] }),
      ended(7, "workflow.node.interrupted", "qa", "n4", 13),
      started(8, "qa", "n5", 14, { nodeType: "agent", stage: "qa", parents: ["qa-loop"] }),
      ended(9, "workflow.node.completed", "qa", "n5", 30),
    ];
    const passes = listPasses(events);
    expect(passes.filter((pass) => pass.path === "review-loop.code-review")).toHaveLength(2);
    expect(passes.filter((pass) => pass.path === "qa-loop.qa").map((pass) => pass.status)).toEqual([
      "interrupted",
      "completed",
    ]);
    expect(passes.find((pass) => pass.path === "review-loop.code-review")).toEqual({
      path: "review-loop.code-review",
      stage: "code-review",
      status: "completed",
      start: at(1),
      end: at(6),
    });
    expect(passes.find((pass) => pass.path === "review-loop")).toMatchObject({
      status: "running",
      end: null,
    });
  });
});

const stateOf = (runId: string, name: string, status: State["status"]): State => ({
  schemaVersion: 1,
  lastEventSeq: 0,
  runId,
  runName: name,
  runDir: `/abs/repo/.yok/${name}`,
  version: "2.0.0",
  workflow: { name: "task", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: AT,
  completedAt: status === "completed" || status === "failed" ? at(40) : null,
  status,
  workspace: {
    type: "mono",
    path: "/abs/repo",
    repositories: {
      app: { path: "/abs/repo", git: { branch: "b", baseBranch: "main", startSha: "a" } },
    },
  },
  tiers: null,
  nodeRuns: {},
  activeSessions: [],
  eventHandlers: {},
  subscribers: {},
});

const seed = async (storage: IStorage, id: string, name: string, status: State["status"]) => {
  await storage.runs.addRun({
    id,
    project: "repo",
    workflow: "task",
    workflowPath: "/abs/repo/workflow.yaml",
    inputs: {},
    sessions: [],
    name: null,
    terminal: null,
    config: null,
    tiers: null,
    createdAt: AT,
  });
  await storage.runs.initRun(id, name, stateOf(id, name, status));
};

describe("readMeasuredRun", () => {
  test("SC8: a completed or failed run is read, a running or cancelled one is refused by name", async () => {
    const storage = memoryStorage();
    await storage.projects.add("repo", {
      path: "/abs/repo",
      addedBy: { channel: "cli" },
      addedAt: AT,
    });
    const statuses = ["completed", "failed", "running", "cancelled"] as const;
    for (const status of statuses) await seed(storage, `r-${status}`, `run-${status}`, status);
    const results = await Promise.all(
      statuses.map((status) => readMeasuredRun(storage, `r-${status}`)),
    );
    expect(results.map((result) => result.ok)).toEqual([true, true, false, false]);
    expect(results[0]).toMatchObject({
      ok: true,
      value: { id: "r-completed", workflow: "task", status: "completed" },
    });
    expect(results[2]).toEqual({
      ok: false,
      error: "run run-running is running: only a run that passed or failed is audited",
    });
    expect(results[3]).toMatchObject({ ok: false });
  });
});

const metric = (name: string, scope: Metric["scope"], needs: Metric["needs"] = []): Metric => ({
  name,
  scope,
  needs,
  description: name,
  category: "time",
  kind: "code",
  limit: 5,
  prefer: "lower",
  implementation: `/yok/metrics/${name}.ts`,
});

const measured = (stages: readonly string[]): MeasuredRun => ({
  id: "r-m",
  name: "feat",
  workflow: "task",
  status: "completed",
  startedAt: AT,
  completedAt: at(40),
  nodes: {},
  passes: stages.map((stage) => ({
    path: stage,
    stage,
    status: "completed",
    start: AT,
    end: at(1),
  })),
});

const LOADED: LoadedAudit = {
  name: "standard",
  audit: { type: "per-run", workflows: ["task"], metrics: ["duration"] },
  metrics: [
    metric("duration", { type: "stage", name: "*", limit: [] }),
    metric("qa-cycles", { type: "stage", name: "qa", limit: [] }),
    metric("quick-only", { type: "workflow", name: "quick" }),
  ],
};

describe("buildAuditWorkflow", () => {
  test("SC9: one exec node per fitting metric, the rest skipped with why, the run as the input default", () => {
    const built = buildAuditWorkflow(LOADED, measured(["design", "qa"]), "/yok/metrics/schemas.ts");
    expect(built?.workflow).toMatchObject({
      nodes: [
        { id: "audit-start" },
        {
          id: "duration",
          type: "exec",
          module: "/yok/metrics/duration.ts",
          functionName: "measure",
          input: { run: "{{ inputs.run }}", needs: {} },
          output: { module: "/yok/metrics/schemas.ts", zodSchema: "metric.output.v1" },
          allowFailure: true,
        },
        { id: "qa-cycles" },
      ],
      inputs: { run: { default: measured(["design", "qa"]) } },
    });
    expect(built?.input.skipped).toEqual([
      { metric: "quick-only", reason: "it measures quick runs, and this run is task" },
    ]);
  });

  test("SC9: without a qa pass qa-cycles is skipped, and with nothing fitting there is no workflow", () => {
    const built = buildAuditWorkflow(LOADED, measured(["design"]), "/yok/metrics/schemas.ts");
    expect(built?.input.skipped).toContainEqual({
      metric: "qa-cycles",
      stage: "qa",
      reason: "stage qa did not run",
    });
    const only = { ...LOADED, metrics: [LOADED.metrics[2] as Metric] };
    expect(buildAuditWorkflow(only, measured(["design"]), "/yok/metrics/schemas.ts")).toBeNull();
  });

  test("SC9701: duration and qa-cycles wait on audit-start, and two metrics needing audit-workspace wait on it alone, not on each other", () => {
    const need = {
      stage: "audit-workspace",
      input: { branch: "{{ inputs.run.nodes.create-workspace.output.branch }}" },
    };
    const workflowScope = { type: "workflow", name: "*" } as const;
    const loaded: LoadedAudit = {
      ...LOADED,
      metrics: [
        metric("cov-a", workflowScope, [need]),
        metric("duration", { type: "stage", name: "*", limit: [] }),
        metric("qa-cycles", { type: "stage", name: "qa", limit: [] }),
        metric("cov-b", workflowScope, [need]),
      ],
    };
    const built = buildAuditWorkflow(loaded, measured(["design", "qa"]), "/yok/metrics/schemas.ts");
    const nodes = z.array(JsonObjectSchema).parse(built?.workflow.nodes);
    const byId = (id: string): JsonObject | undefined => nodes.find((node) => node.id === id);
    expect(nodes[0]).toEqual({
      id: "audit-start",
      type: "exec",
      runtime: "sh",
      script: "true",
      input: {},
      notify: false,
    });
    expect(byId("duration")).toMatchObject({ dependsOn: ["audit-start"], input: { needs: {} } });
    expect(byId("duration")).not.toHaveProperty("mode");
    expect(byId("qa-cycles")).toMatchObject({ dependsOn: ["audit-start"] });
    expect(byId("audit-workspace")).toMatchObject({ dependsOn: ["audit-start"] });
    for (const id of ["cov-a", "cov-b"]) {
      expect(byId(id)).toMatchObject({
        input: { needs: { "audit-workspace": "{{ nodes.audit-workspace.output }}" } },
        mode: "background",
        dependsOn: ["audit-workspace"],
      });
    }
    // so the recorder can say which failed stage left a metric unmeasured
    const judged = built?.input.metrics ?? [];
    expect(judged.find((m) => m.name === "cov-a")).toMatchObject({ needs: ["audit-workspace"] });
    expect(judged.find((m) => m.name === "duration")).not.toHaveProperty("needs");
  });
});

describe("listRunEndAudits", () => {
  test("SC20: lists only the per-run run-end audits of the workflow, the project's file winning, and reports files that do not load", async () => {
    const yok = yokRoot();
    const project = tmp();
    const audit = (kind: string, trigger: string, workflows: string): string =>
      `type: ${kind}\n${trigger}workflows: [${workflows}]\nmetrics: [duration]\n`;
    const runEnd = "trigger:\n  on: run-end\n";
    write(yok, "audits/standard.yaml", audit("per-run", runEnd, "task"));
    write(yok, "audits/manual.yaml", audit("per-run", "", "task"));
    write(yok, "audits/quick-only.yaml", audit("per-run", runEnd, "quick"));
    write(yok, "audits/weekly.yaml", audit("weekly", runEnd, "task"));
    write(yok, "audits/broken.yaml", "type: nonsense\n");
    write(project, "audits/standard.yaml", audit("per-run", runEnd, "task, quick"));
    write(project, "audits/Bad Name.yaml", audit("per-run", runEnd, "task"));
    write(project, "metrics/metrics.yaml", projectDuration(10));
    write(project, "metrics/duration.ts", "export const measure = () => ({ value: 2 });");

    const listed = await listRunEndAudits("task", [project], yok);

    expect(listed.names).toEqual(["standard"]);
    expect(listed.errors).toHaveLength(2);
    expect(listed.errors.some((line) => line.includes("broken"))).toBe(true);
    expect(listed.errors.some((line) => line.includes("Bad Name"))).toBe(true);
    const quick = await listRunEndAudits("quick", [project], yok);
    expect(quick.names).toEqual(["standard", "quick-only"]);
  });
});

type Step = Readonly<{ type: string; nodeId?: string; node?: State["nodeRuns"][string] }>;

const AUDIT_INPUT: AuditRunInput = {
  audit: "standard",
  forRun: "r-m",
  workflow: "task",
  periodStart: AT,
  periodEnd: at(40),
  metrics: [{ name: "duration", limit: 5, prefer: "lower" }],
  skipped: [],
};

const metricNodeRun = (status: "completed" | "failed", output: unknown) => ({
  nodeRunId: "n1",
  nodeType: "exec" as const,
  status,
  startedAt: AT,
  completedAt: at(1),
  artifacts: [],
  output: JsonObjectSchema.or(z.array(JsonObjectSchema)).parse(output),
});

const WORKFLOW_DONE: Step = { type: "workflow.completed" };
const DURATION_ROW = { metric: "duration", workflow: "task", repo: "", stage: "" };

describe("recordEvent", () => {
  test.each<
    [string, Partial<AuditRunInput>, readonly Step[], AuditRun["status"], readonly object[]]
  >([
    [
      "every metric measured within its limit completes the audit",
      {},
      [
        {
          type: "workflow.node.completed",
          nodeId: "duration",
          node: metricNodeRun("completed", { value: 3, details: { design: [3] } }),
        },
        WORKFLOW_DONE,
      ],
      "complete",
      [{ ...DURATION_ROW, value: 3, status: "passed", reason: null, details: { design: [3] } }],
    ],
    [
      "a failed audit run fails, its unrun metric backfilled",
      {},
      [{ type: "workflow.failed" }],
      "failed",
      [{ ...DURATION_ROW, status: "not_measured", reason: "the audit run ended before it ran" }],
    ],
    [
      "a metric whose output is not a metric row is not measured, so the audit is partial",
      {},
      [
        {
          type: "workflow.node.completed",
          nodeId: "duration",
          node: metricNodeRun("completed", { nope: 1 }),
        },
        WORKFLOW_DONE,
      ],
      "partial",
      [{ ...DURATION_ROW, value: null, status: "not_measured" }],
    ],
    [
      "a metric that never ran is backfilled as ended before it ran",
      {},
      [WORKFLOW_DONE],
      "partial",
      [{ ...DURATION_ROW, status: "not_measured", reason: "the audit run ended before it ran" }],
    ],
    [
      "a skipped metric node reads skipped",
      {},
      [{ type: "workflow.node.skipped", nodeId: "duration" }, WORKFLOW_DONE],
      "partial",
      [{ ...DURATION_ROW, status: "not_measured", reason: "skipped" }],
    ],
    [
      "a cancelled metric node reads cancelled",
      {},
      [{ type: "workflow.node.cancelled", nodeId: "duration" }, WORKFLOW_DONE],
      "partial",
      [{ ...DURATION_ROW, status: "not_measured", reason: "cancelled" }],
    ],
    [
      "a failed metric node reads its error",
      {},
      [
        {
          type: "workflow.node.failed",
          nodeId: "duration",
          node: metricNodeRun("failed", { message: "boom" }),
        },
        WORKFLOW_DONE,
      ],
      "partial",
      [{ ...DURATION_ROW, status: "not_measured", reason: "failed: boom" }],
    ],
    [
      "a metric whose needed stage failed reads that stage's error",
      { metrics: [{ name: "coverage", limit: 80, prefer: "higher", needs: ["audit-workspace"] }] },
      [
        {
          type: "workflow.node.failed",
          nodeId: "audit-workspace",
          node: metricNodeRun("failed", { message: "no folder /gone" }),
        },
        { type: "workflow.failed" },
      ],
      "failed",
      [
        {
          metric: "coverage",
          status: "not_measured",
          reason: "audit-workspace failed: no folder /gone",
        },
      ],
    ],
    [
      "a metric the builder skipped is stored at the start with its reason",
      {
        metrics: [],
        skipped: [{ metric: "qa-cycles", stage: "qa", reason: "stage qa did not run" }],
      },
      [WORKFLOW_DONE],
      "partial",
      [
        {
          metric: "qa-cycles",
          stage: "qa",
          value: null,
          status: "not_measured",
          reason: "stage qa did not run",
        },
      ],
    ],
  ])("%s", async (_label, extra, steps, status, rows) => {
    const storage = memoryStorage();
    await storage.projects.add("repo", {
      path: "/abs/repo",
      addedBy: { channel: "cli" },
      addedAt: AT,
    });
    await seed(storage, "r-audit", "audit-run", "running");
    const input = JsonObjectSchema.parse({ ...AUDIT_INPUT, ...extra });
    const base: State = { ...stateOf("r-audit", "audit-run", "running"), input };

    await recordEvent(storage, base, "workflow.started");
    let nodeRuns: State["nodeRuns"] = {};
    for (const step of steps) {
      if (step.node !== undefined) nodeRuns = { ...nodeRuns, [step.nodeId ?? ""]: step.node };
      await recordEvent(storage, { ...base, nodeRuns }, step.type, step.nodeId);
    }

    const audit = await storage.audits.findByRun("r-audit");
    expect(audit?.status).toBe(status);
    expect(await storage.audits.listMetrics(audit?.id ?? "")).toMatchObject(rows);
  });
});

describe("buildAuditSubscribers", () => {
  test("an audit run gets the blocking recorder on every event it records", () => {
    const subscribers = buildAuditSubscribers("audit");
    expect(Object.keys(subscribers).sort()).toEqual([
      "workflow.completed",
      "workflow.failed",
      "workflow.node.cancelled",
      "workflow.node.completed",
      "workflow.node.failed",
      "workflow.node.skipped",
      "workflow.started",
    ]);
    for (const list of Object.values(subscribers)) {
      expect(list).toEqual([
        expect.objectContaining({ module: AUDITS_MODULE, handler: "record", blocking: true }),
      ]);
    }
  });

  test.each([["api" as const], ["trigger" as const], [undefined]])(
    "a %s run gets no recorder",
    (source) => {
      expect(buildAuditSubscribers(source)).toEqual({});
    },
  );
});

describe("buildAuditWorkflow scopes", () => {
  const anyWorkflow = metric("any-run", { type: "workflow", name: "*" });

  test.each<[string, Metric["scope"], readonly string[], string | null]>([
    [
      "a stage metric limited to other workflows",
      { type: "stage", name: "qa", limit: ["quick"] },
      ["qa"],
      "it measures only quick runs",
    ],
    [
      "a stage metric limited to this workflow",
      { type: "stage", name: "qa", limit: ["task"] },
      ["qa"],
      null,
    ],
    ["any stage when no stage ran", { type: "stage", name: "*", limit: [] }, [], "no stage ran"],
    ["any stage when one ran", { type: "stage", name: "*", limit: [] }, ["design"], null],
    ["any workflow", { type: "workflow", name: "*" }, [], null],
    [
      "another workflow",
      { type: "workflow", name: "quick" },
      [],
      "it measures quick runs, and this run is task",
    ],
  ])("%s", (_label, scope, stages, reason) => {
    const loaded = { ...LOADED, metrics: [anyWorkflow, metric("probe", scope)] };
    const built = buildAuditWorkflow(loaded, measured(stages), "/yok/metrics/schemas.ts");
    const skipped = built?.input.skipped.find((entry) => entry.metric === "probe");
    expect(skipped?.reason ?? null).toBe(reason);
  });
});

describe("listPasses endings", () => {
  test.each([
    ["workflow.node.skipped", "skipped"],
    ["workflow.node.cancelled", "cancelled"],
    ["workflow.node.failed", "failed"],
  ])("a pass ended by %s is %s", (type, status) => {
    const passes = listPasses([
      started(1, "qa", "n1", 0, { nodeType: "agent", stage: "qa" }),
      ended(2, type, "qa", "n1", 3),
    ]);
    expect(passes).toEqual([{ path: "qa", stage: "qa", status, start: at(0), end: at(3) }]);
  });
});
