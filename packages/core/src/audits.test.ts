import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  scope: { type: stage, stageName: "*" }
  description: Minutes the stage took
  category: time
  kind: code
  limit: 30
  prefer: lower
  implementation: metrics/duration.ts
- name: qa-cycles
  scope: { type: stage, stageName: qa }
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
  write(root, "audits/standard.yaml", STANDARD);
  write(root, "workflows/task.yaml", "name: task\nnodes: []\n");
  write(root, "workflows/quick.yaml", "name: quick\nnodes: []\n");
  for (const stage of ["design", "qa"]) write(root, `skills/${stage}/SKILL.md`, `# ${stage}\n`);
  return root;
};

const STANDARD =
  "name: standard\ntype: per-run\nworkflows: [task]\nmetrics:\n  - duration\n  - qa-cycles\n";

// A project checkout: a git repo, so its orchestrate.config.yaml is found.
const project = (): string => {
  const root = tmp();
  spawnSync("git", ["init", "-q"], { cwd: root });
  return root;
};

const projectDuration = (limit: number): string =>
  METRICS.split("- name: qa-cycles")[0]?.replace("limit: 30", `limit: ${limit}`) ?? "";

const YOK_REPO = join(import.meta.dir, "..", "..", "..");

const LEAD_TIME = `
- name: lead-time
  scope: { type: workflow }
  description: Hours from start to end
  category: time
  kind: code
  limit: 24
  prefer: lower
  implementation: metrics/lead-time.ts
`;

// PROJECT/.yok/wrappers/NAME-HASH.ts as an earlier yok named it: HASH from the metric's file alone.
const fileOnlyWrapperOf = (root: string, name: string): string => {
  const code = readFileSync(join(root, "metrics", `${name}.ts`));
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  return join(root, ".yok", "wrappers", `${name}-${hash}.ts`);
};

describe("loadAudit wrappers", () => {
  const leadTimeProject = (): string => {
    const root = project();
    write(root, "metrics/metrics.yaml", LEAD_TIME);
    write(root, "metrics/lead-time.ts", "export const leadHours = () => 3;\n");
    write(
      root,
      "audits/mine.yaml",
      "name: mine\ntype: per-run\nworkflows: [task]\nmetrics: [lead-time, duration]\n",
    );
    return root;
  };
  const wrappersOf = async (root: string, ref = "audits/mine.yaml", yok = yokRoot()) => {
    const loaded = await loadAudit(ref, root, yok);
    if (!loaded.ok) throw new Error(loaded.error);
    return loaded.value.wrappers;
  };
  const leadWrapperOf = async (root: string): Promise<string> => {
    const wrapper = (await wrappersOf(root)).get("lead-time");
    if (wrapper === undefined) throw new Error("lead-time has no wrapper");
    return wrapper.path;
  };

  test("SC9728: project metric lead-time gets an unwritten wrapper .yok/wrappers/lead-time-HASH.ts, and yok's duration none", async () => {
    const root = leadTimeProject();
    const wrappers = await wrappersOf(root);
    expect([...wrappers.keys()]).toEqual(["lead-time"]);
    const wrapper = wrappers.get("lead-time");
    expect(wrapper?.written).toBe(false);
    expect(wrapper?.path).toStartWith(join(root, ".yok", "wrappers", "lead-time-"));
    expect(wrapper?.path).toMatch(/-[0-9a-f]{12}\.ts$/);
  });

  test("SC9728: a wrapper named by lead-time.ts's hash alone, as before yok's contract was hashed in, is not reused", async () => {
    const root = leadTimeProject();
    const old = fileOnlyWrapperOf(root, "lead-time");
    write(root, old.slice(root.length + 1), "export const measure = () => [];\n");

    const wrapper = (await wrappersOf(root)).get("lead-time");
    expect(wrapper?.path).not.toBe(old);
    expect(wrapper?.written).toBe(false);
  });

  test("SC9728: a wrapper on disk is written, and an edit to lead-time.ts gives a new path not yet written", async () => {
    const root = leadTimeProject();
    const first = await leadWrapperOf(root);
    write(root, first.slice(root.length + 1), "export const measure = () => [];\n");
    expect((await wrappersOf(root)).get("lead-time")).toEqual({ path: first, written: true });

    write(root, "metrics/lead-time.ts", "export const leadHours = () => 4;\n");
    const second = (await wrappersOf(root)).get("lead-time");
    expect(second?.path).not.toBe(first);
    expect(second?.written).toBe(false);
  });

  test("SC9728: a project duration shadowing yok's gets a wrapper, and yok auditing itself wraps none", async () => {
    const root = project();
    write(root, "metrics/metrics.yaml", projectDuration(10));
    write(root, "metrics/duration.ts", "export const measure = () => ({ value: 2 });");
    expect([...(await wrappersOf(root, "standard")).keys()]).toEqual(["duration"]);
    expect((await wrappersOf(YOK_REPO, "standard", YOK_REPO)).size).toBe(0);
  });
});

describe("loadAudit", () => {
  test("SC5: an { id, limit } reference overrides the limit and keeps yok's absolute implementation", async () => {
    const yok = yokRoot();
    const root = project();
    write(
      root,
      "audits/mine.yaml",
      "name: mine\ntype: per-run\nworkflows: [task]\nmetrics:\n  - { id: duration, limit: 45 }\n",
    );
    const loaded = await loadAudit("audits/mine.yaml", root, yok);
    if (!loaded.ok) throw new Error(loaded.error);
    const [duration] = loaded.value.metrics;
    expect(duration).toMatchObject({ name: "duration", limit: 45 });
    expect(duration?.implementation.startsWith(join(yok, "metrics"))).toBe(true);
  });

  test("SC5, SC9706: a project metric of the same name wins over yok's, with the project's limit and implementation", async () => {
    const yok = yokRoot();
    const root = project();
    write(root, "metrics/metrics.yaml", projectDuration(10));
    write(root, "metrics/duration.ts", "export const measure = () => ({ value: 2 });");
    const loaded = await loadAudit("standard", root, yok);
    if (!loaded.ok) throw new Error(loaded.error);
    const duration = loaded.value.metrics.find((metric) => metric.name === "duration");
    expect(duration?.limit).toBe(10);
    expect(duration?.implementation.startsWith(join(root, "metrics"))).toBe(true);
  });

  test("SC6: an audit naming an unknown metric is refused with its name", async () => {
    const yok = yokRoot();
    write(
      yok,
      "audits/standard.yaml",
      "name: standard\ntype: per-run\nworkflows: [task]\nmetrics: [nope]\n",
    );
    const loaded = await loadAudit("standard", project(), yok);
    expect(loaded).toEqual({ ok: false, error: "audit standard names unknown metric nope" });
  });

  test("SC6: a metric with no implementation file is refused", async () => {
    const yok = yokRoot();
    rmSync(join(yok, "metrics/duration.ts"));
    const loaded = await loadAudit("standard", project(), yok);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error).toStartWith("metric duration has no implementation at ");
    }
  });

  test("SC6: an audit name yok lacks is refused naming the audit", async () => {
    const loaded = await loadAudit("ghost", project(), yokRoot());
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toStartWith("no audit ghost in yok");
  });

  test.each<[string, (yok: string) => void, string | null]>([
    [
      "an audit whose workflows name a workflow nobody has",
      (yok) => write(yok, "audits/standard.yaml", STANDARD.replace("[task]", "[tsak]")),
      "audit standard: workflows names unknown workflow tsak",
    ],
    [
      "a metric whose workflowLimit names a workflow nobody has",
      (yok) =>
        write(
          yok,
          "metrics/metrics.yaml",
          METRICS.replace('stageName: "*"', 'stageName: "*", workflowLimit: [tsak]'),
        ),
      "metric duration: scope.workflowLimit names unknown workflow tsak",
    ],
    [
      "a metric whose stageName names a stage nobody has",
      (yok) =>
        write(yok, "metrics/metrics.yaml", METRICS.replace("stageName: qa", "stageName: qaa")),
      "metric qa-cycles: scope.stageName names unknown stage qaa",
    ],
    [
      "a metric whose stageName is *",
      (yok) =>
        write(yok, "metrics/metrics.yaml", METRICS.replace("stageName: qa", 'stageName: "*"')),
      null,
    ],
    [
      "a judgement metric",
      (yok) => write(yok, "metrics/metrics.yaml", METRICS.replace("kind: code", "kind: judgement")),
      "metric duration: judgement metrics are not supported yet",
    ],
  ])("SC9703: %s", async (_label, edit, error) => {
    const yok = yokRoot();
    edit(yok);
    const loaded = await loadAudit("standard", project(), yok);
    expect(loaded.ok ? null : loaded.error).toBe(error);
  });

  test.each<[string, string, string, string]>([
    ["an audit file without name:", STANDARD.replace("name: standard\n", ""), METRICS, "name"],
    [
      "an audit name that is not a slug",
      STANDARD.replace("name: standard", "name: Standard Audit"),
      METRICS,
      "name",
    ],
    [
      "a metric with the old scope.name field",
      STANDARD,
      METRICS.replace('stageName: "*"', 'name: "*"'),
      'Unrecognized key: "name"',
    ],
  ])("SC9703: %s is refused naming the field", async (_label, audit, metrics, field) => {
    const root = project();
    write(root, "audits/mine.yaml", audit);
    write(root, "metrics/metrics.yaml", metrics);
    const loaded = await loadAudit("audits/mine.yaml", root, yokRoot());
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain(field);
  });

  test("SC9704: a workflow and a stage the project's own workflows name are known, and a stage none names is refused", async () => {
    const yok = yokRoot();
    const root = project();
    write(root, "orchestrate.config.yaml", "version: 2\nworkflowPath: flows\n");
    write(
      root,
      "flows/release.yaml",
      "name: release\nnodes:\n  - { id: build, type: agent, stage: .yok/stages/build-app, input: {} }\n",
    );
    const buildTime = (stage: string): string =>
      `- name: build-time\n  scope: { type: stage, stageName: ${stage} }\n  description: Minutes the build took\n  category: time\n  kind: code\n  limit: 5\n  prefer: lower\n  implementation: metrics/build-time.ts\n`;
    write(root, "metrics/build-time.ts", "export const measure = () => ({ value: 1 });");
    write(
      root,
      "audits/release.yaml",
      "name: release\ntype: per-run\nworkflows: [release]\nmetrics: [build-time]\n",
    );

    write(root, "metrics/metrics.yaml", buildTime("build-app"));
    const loaded = await loadAudit("audits/release.yaml", root, yok);
    expect(loaded.ok ? null : loaded.error).toBeNull();

    write(root, "metrics/metrics.yaml", buildTime("deploy-app"));
    const refused = await loadAudit("audits/release.yaml", root, yok);
    expect(refused).toEqual({
      ok: false,
      error: "metric build-time: scope.stageName names unknown stage deploy-app",
    });
  });

  test("SC9705: yok's audit is found by its name:, the project's by its path, and a project audit's bare name is refused", async () => {
    const yok = yokRoot();
    const root = project();
    write(root, "audits/mine.yaml", STANDARD.replace("name: standard", "name: nightly"));

    const standard = await loadAudit("standard", root, yok);
    expect(standard.ok && standard.value.name).toBe("standard");
    const mine = await loadAudit("audits/mine.yaml", root, yok);
    expect(mine.ok && mine.value.name).toBe("nightly");
    const bare = await loadAudit("mine", root, yok);
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.error).toContain("audits/mine.yaml");
  });

  test.each([["nightly.yaml"], ["ci/audits/nightly.yaml"], ["audits/nightly.yaml"]])(
    "SC9705: an inline metric in project audit %s finds metrics/lead.ts from the project root",
    async (file) => {
      const root = project();
      write(root, "metrics/lead.ts", "export const measure = () => ({ value: 1 });");
      const inline = `  - name: lead
    scope: { type: workflow }
    description: Hours from start to end
    category: time
    kind: code
    limit: 24
    prefer: lower
    implementation: metrics/lead.ts
`;
      write(root, file, `name: nightly\ntype: per-run\nworkflows: [task]\nmetrics:\n${inline}`);

      const loaded = await loadAudit(file, root, yokRoot());
      expect(loaded.ok ? loaded.value.metrics[0]?.implementation : loaded.error).toBe(
        join(root, "metrics", "lead.ts"),
      );
    },
  );

  test("SC9705: yok auditing itself loads its shipped standard audit and metrics", async () => {
    const loaded = await loadAudit("standard", YOK_REPO, YOK_REPO);
    expect(loaded.ok ? loaded.value.name : loaded.error).toBe("standard");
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
      nodeType: "agent",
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

  test("SC9802: each pass carries the node type its started event recorded: loop, agent, exec", () => {
    const passes = listPasses([
      started(1, "review-loop", "n1", 0, { nodeType: "loop" }),
      started(2, "code-review", "n2", 1, {
        nodeType: "agent",
        stage: "code-review",
        parents: ["review-loop"],
      }),
      ended(3, "workflow.node.completed", "code-review", "n2", 6),
      ended(4, "workflow.node.completed", "review-loop", "n1", 7),
      started(5, "build", "n3", 8, { nodeType: "exec" }),
      ended(6, "workflow.node.completed", "build", "n3", 9),
    ]);
    expect(passes).toEqual([
      { path: "review-loop", nodeType: "loop", status: "completed", start: at(0), end: at(7) },
      {
        path: "review-loop.code-review",
        nodeType: "agent",
        stage: "code-review",
        status: "completed",
        start: at(1),
        end: at(6),
      },
      { path: "build", nodeType: "exec", status: "completed", start: at(8), end: at(9) },
    ]);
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
    nodeType: "agent",
    stage,
    status: "completed",
    start: AT,
    end: at(1),
  })),
});

const LOADED: LoadedAudit = {
  name: "standard",
  audit: { name: "standard", type: "per-run", workflows: ["task"], metrics: ["duration"] },
  metrics: [
    metric("duration", { type: "stage", stageName: "*", workflowLimit: [] }),
    metric("qa-cycles", { type: "stage", stageName: "qa", workflowLimit: [] }),
    metric("quick-only", { type: "workflow", workflowLimit: ["quick"] }),
  ],
  wrappers: new Map(),
};

const BUILD = { yokRoot: "/yok", runDir: "/p/.yok/audit-x" };

describe("buildAuditWorkflow", () => {
  test("SC9: one exec node per fitting metric, the rest skipped with why, the run as the input default", () => {
    const built = buildAuditWorkflow(LOADED, measured(["design", "qa"]), BUILD);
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
      { metric: "quick-only", reason: "it measures only quick runs" },
    ]);
  });

  test("SC9: without a qa pass qa-cycles is skipped, and with nothing fitting there is no workflow", () => {
    const built = buildAuditWorkflow(LOADED, measured(["design"]), BUILD);
    expect(built?.input.skipped).toContainEqual({
      metric: "qa-cycles",
      stage: "qa",
      reason: "stage qa did not run",
    });
    const only = { ...LOADED, metrics: [LOADED.metrics[2] as Metric] };
    expect(buildAuditWorkflow(only, measured(["design"]), BUILD)).toBeNull();
  });

  test("SC9701: duration and qa-cycles wait on audit-start, and two metrics needing audit-workspace wait on it alone, not on each other", () => {
    const need = {
      stage: "audit-workspace",
      input: { branch: "{{ inputs.run.nodes.create-workspace.output.branch }}" },
    };
    const workflowScope: Metric["scope"] = { type: "workflow", workflowLimit: [] };
    const loaded: LoadedAudit = {
      ...LOADED,
      metrics: [
        metric("cov-a", workflowScope, [need]),
        metric("duration", { type: "stage", stageName: "*", workflowLimit: [] }),
        metric("qa-cycles", { type: "stage", stageName: "qa", workflowLimit: [] }),
        metric("cov-b", workflowScope, [need]),
      ],
    };
    const built = buildAuditWorkflow(loaded, measured(["design", "qa"]), BUILD);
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

describe("buildAuditWorkflow checkouts", () => {
  const workspace = {
    stage: "audit-workspace",
    input: {
      branch: "{{ inputs.run.nodes.create-workspace.output.branch }}",
      repos: "{{ inputs.run.nodes.create-workspace.output.repos }}",
    },
  };
  const workflowScope: Metric["scope"] = { type: "workflow", workflowLimit: [] };
  const anyStage: Metric["scope"] = { type: "stage", stageName: "*", workflowLimit: [] };
  const nodesOf = (metrics: readonly Metric[]) =>
    z
      .array(JsonObjectSchema)
      .parse(
        buildAuditWorkflow({ ...LOADED, metrics }, measured(["design"]), BUILD)?.workflow.nodes,
      );

  test("SC9709: audit-workspace is a background exec node of the checkout script, and audit-cleanup comes last, always, removing the checkouts", () => {
    const nodes = nodesOf([
      metric("duration", anyStage),
      metric("coverage", workflowScope, [workspace]),
    ]);
    const script = "/yok/skills/audit-workspace/scripts/checkout.ts";
    expect(nodes.find((node) => node.id === "audit-workspace")).toEqual({
      id: "audit-workspace",
      type: "exec",
      module: script,
      functionName: "checkOutRepos",
      input: { ...workspace.input, dir: "/p/.yok/audit-x/checkout" },
      mode: "background",
      output: { module: script, zodSchema: "audit-workspace.output.v1" },
      dependsOn: ["audit-start"],
      allowFailure: true,
    });
    expect(nodes.at(-1)).toEqual({
      id: "audit-cleanup",
      type: "exec",
      module: script,
      functionName: "removeCheckouts",
      input: { dir: "/p/.yok/audit-x/checkout" },
      dependsOn: ["audit-workspace", "duration", "coverage"],
      always: true,
      allowFailure: true,
      notify: false,
    });
  });

  test("SC9709: an audit with no audit-workspace need has no cleanup, and a need on another stage stays an agent stage", () => {
    const build = { stage: ".yok/stages/build-app", input: {} };
    const nodes = nodesOf([metric("duration", anyStage), metric("size", workflowScope, [build])]);
    expect(nodes.map((node) => node.id)).not.toContain("audit-cleanup");
    expect(nodes.find((node) => node.id === "build-app")).toEqual({
      id: "build-app",
      type: "agent",
      stage: ".yok/stages/build-app",
      input: {},
      dependsOn: ["audit-start"],
      allowFailure: true,
    });
  });
});

type Step = Readonly<{ type: string; nodeId?: string; node?: State["nodeRuns"][string] }>;

describe("buildAuditWorkflow wrappers", () => {
  const LEAD = "/p/.yok/wrappers/lead-time-0123456789ab.ts";
  const CYCLE = "/p/.yok/wrappers/cycle-time-0123456789ab.ts";
  const projectMetric = (name: string): Metric => ({
    ...metric(name, { type: "workflow", workflowLimit: [] }),
    description: `${name} in hours`,
    implementation: `/p/metrics/${name}.ts`,
  });
  const coverage = metric("coverage", { type: "workflow", workflowLimit: [] }, [
    { stage: "audit-workspace", input: {} },
  ]);
  // duration, lead-time and cycle-time, with lead-time's and cycle-time's wrappers written or not
  const nodesOf = (lead: boolean, cycle: boolean, extra: readonly Metric[] = []) => {
    const loaded: LoadedAudit = {
      ...LOADED,
      metrics: [
        metric("duration", { type: "stage", stageName: "*", workflowLimit: [] }),
        projectMetric("lead-time"),
        projectMetric("cycle-time"),
        ...extra,
      ],
      wrappers: new Map([
        ["lead-time", { path: LEAD, written: lead }],
        ["cycle-time", { path: CYCLE, written: cycle }],
      ]),
    };
    const nodes = buildAuditWorkflow(loaded, measured(["design"]), BUILD)?.workflow.nodes;
    return z.array(JsonObjectSchema).parse(nodes);
  };
  const byId = (nodes: readonly JsonObject[], id: string) => nodes.find((node) => node.id === id);
  const ids = (nodes: readonly JsonObject[]) => nodes.map((node) => node.id);
  const entry = (name: string, wrapper: string) => ({
    name,
    description: `${name} in hours`,
    limit: 5,
    prefer: "lower",
    implementation: `/p/metrics/${name}.ts`,
    wrapper,
    draft: wrapper.replace(/\.ts$/, ".audit-x.ts"),
    artifact: `/p/.yok/audit-x/artifacts/wrappers/${name}-0123456789ab.ts`,
  });

  test("SC9806: two missing wrappers get one wrap-metrics agent and one always-run install-wrappers, and both metrics wait on the install", () => {
    const nodes = nodesOf(false, false, [coverage]);
    expect(byId(nodes, "wrap-metrics")).toMatchObject({
      type: "agent",
      input: { metrics: [entry("lead-time", LEAD), entry("cycle-time", CYCLE)] },
      dependsOn: ["audit-start"],
      allowFailure: true,
    });
    expect(byId(nodes, "install-wrappers")).toMatchObject({
      type: "exec",
      runtime: "bun",
      input: {
        moves: [
          { from: entry("lead-time", LEAD).draft, to: LEAD },
          { from: entry("cycle-time", CYCLE).draft, to: CYCLE },
        ],
      },
      dependsOn: ["wrap-metrics"],
      always: true,
      allowFailure: true,
    });
    expect(byId(nodes, "lead-time")).toMatchObject({
      module: LEAD,
      dependsOn: ["install-wrappers"],
    });
    expect(byId(nodes, "cycle-time")).toMatchObject({
      module: CYCLE,
      dependsOn: ["install-wrappers"],
    });
    expect(byId(nodes, "duration")).toMatchObject({
      module: "/yok/metrics/duration.ts",
      dependsOn: ["audit-start"],
    });
    expect(ids(nodes).filter((id) => id === "wrap-metrics")).toHaveLength(1);
    expect(ids(nodes)).not.toContain("wrap-lead-time");
    expect(ids(nodes)).not.toContain("install-lead-time");
    expect(byId(nodes, "audit-cleanup")?.dependsOn).toEqual(
      expect.arrayContaining(["wrap-metrics", "install-wrappers"]),
    );
  });

  test("SC9807: wrap-metrics lists only the missing wrapper, and the written one is called after audit-start", () => {
    const nodes = nodesOf(true, false);
    expect(byId(nodes, "wrap-metrics")?.input).toMatchObject({
      metrics: [entry("cycle-time", CYCLE)],
    });
    expect(byId(nodes, "install-wrappers")?.input).toEqual({
      moves: [{ from: entry("cycle-time", CYCLE).draft, to: CYCLE }],
    });
    expect(byId(nodes, "lead-time")).toMatchObject({ module: LEAD, dependsOn: ["audit-start"] });
  });

  test("SC9807: no missing wrapper adds neither wrap-metrics nor install-wrappers", () => {
    const nodes = nodesOf(true, true);
    expect(ids(nodes)).not.toContain("wrap-metrics");
    expect(ids(nodes)).not.toContain("install-wrappers");
    expect(byId(nodes, "lead-time")).toMatchObject({ module: LEAD, dependsOn: ["audit-start"] });
    expect(byId(nodes, "cycle-time")).toMatchObject({ module: CYCLE, dependsOn: ["audit-start"] });
  });

  test("SC9732: the audit run's input gives lead-time its wrapper's path, and duration none", () => {
    const loaded: LoadedAudit = {
      ...LOADED,
      metrics: [
        metric("duration", { type: "workflow", workflowLimit: [] }),
        projectMetric("lead-time"),
      ],
      wrappers: new Map([["lead-time", { path: LEAD, written: true }]]),
    };
    const metrics = buildAuditWorkflow(loaded, measured(["design"]), BUILD)?.input.metrics;
    expect(metrics?.map((each) => each.wrapper)).toEqual([undefined, LEAD]);
  });
});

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
      "SC9803: a metric row with skip: true is saved skipped with its reason, and the audit completes",
      {},
      [
        {
          type: "workflow.node.completed",
          nodeId: "duration",
          node: metricNodeRun("completed", { value: null, skip: true, reason: "no stage ran" }),
        },
        WORKFLOW_DONE,
      ],
      "complete",
      [{ ...DURATION_ROW, value: null, status: "skipped", reason: "no stage ran" }],
    ],
    [
      "SC9803: a metric the builder skipped is stored skipped at the start, and the audit completes, not partial",
      { skipped: [{ metric: "qa-cycles", stage: "qa", reason: "stage qa did not run" }] },
      [
        {
          type: "workflow.node.completed",
          nodeId: "duration",
          node: metricNodeRun("completed", { value: 3 }),
        },
        WORKFLOW_DONE,
      ],
      "complete",
      [
        { ...DURATION_ROW, value: 3, status: "passed" },
        {
          metric: "qa-cycles",
          stage: "qa",
          value: null,
          status: "skipped",
          reason: "stage qa did not run",
        },
      ],
    ],
    [
      "SC9803: a builder-skipped metric beside a failed one leaves the audit partial",
      { skipped: [{ metric: "qa-cycles", stage: "qa", reason: "stage qa did not run" }] },
      [
        {
          type: "workflow.node.failed",
          nodeId: "duration",
          node: metricNodeRun("failed", { message: "boom" }),
        },
        WORKFLOW_DONE,
      ],
      "partial",
      [
        { ...DURATION_ROW, status: "not_measured", reason: "failed: boom" },
        { metric: "qa-cycles", status: "skipped" },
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

describe("recordEvent wrappers", () => {
  // A started audit run of lead-time through its wrapper, a file in a temp project unless
  // unwritten, which ends NODE; others are node runs besides it, such as wrap-metrics.
  const endLeadTime = async ({
    type,
    node,
    needs = {},
    others = {},
    written = true,
  }: {
    type: string;
    node: State["nodeRuns"][string];
    needs?: State["nodeRuns"];
    others?: State["nodeRuns"];
    written?: boolean;
  }) => {
    const storage = memoryStorage();
    await storage.projects.add("repo", {
      path: "/abs/repo",
      addedBy: { channel: "cli" },
      addedAt: AT,
    });
    await seed(storage, "r-audit", "audit-run", "running");
    const wrapper = join(project(), ".yok", "wrappers", "lead-time-0123456789ab.ts");
    if (written) {
      write(dirname(wrapper), "lead-time-0123456789ab.ts", "export const measure = () => [];\n");
    }
    const needed = Object.keys(needs);
    const metrics = [
      {
        name: "lead-time",
        limit: 24,
        prefer: "lower",
        wrapper,
        ...(needed.length > 0 ? { needs: needed } : {}),
      },
    ];
    const input = JsonObjectSchema.parse({ ...AUDIT_INPUT, metrics });
    const base: State = { ...stateOf("r-audit", "audit-run", "running"), input };
    await recordEvent(storage, base, "workflow.started");
    const nodeRuns = { ...needs, ...others, "lead-time": node };
    await recordEvent(storage, { ...base, nodeRuns }, type, "lead-time");
    const audit = await storage.audits.findByRun("r-audit");
    return { wrapper, rows: await storage.audits.listMetrics(audit?.id ?? "") };
  };

  test("SC9732: lead-time failing through its wrapper removes the wrapper and its reason names it, so the next audit writes it again", async () => {
    const { wrapper, rows } = await endLeadTime({
      type: "workflow.node.failed",
      node: metricNodeRun("failed", { message: "leadHours is not a function" }),
    });
    expect(existsSync(wrapper)).toBe(false);
    expect(rows).toMatchObject([
      {
        metric: "lead-time",
        status: "not_measured",
        reason: `failed: leadHours is not a function; yok removed its wrapper ${wrapper}, so the next audit writes it again`,
      },
    ]);
  });

  test("SC9732: lead-time failing because its needed audit-workspace failed keeps its wrapper, and its reason blames the checkout alone", async () => {
    const { wrapper, rows } = await endLeadTime({
      type: "workflow.node.failed",
      node: metricNodeRun("failed", {
        message: 'nodes.audit-workspace.output: "audit-workspace" failed and has no output',
      }),
      needs: { "audit-workspace": metricNodeRun("failed", { message: "no branch" }) },
    });
    expect(existsSync(wrapper)).toBe(true);
    expect(rows).toMatchObject([
      {
        metric: "lead-time",
        status: "not_measured",
        reason: 'failed: nodes.audit-workspace.output: "audit-workspace" failed and has no output',
      },
    ]);
  });

  test("SC9732: lead-time measured through its wrapper keeps the wrapper", async () => {
    const { wrapper } = await endLeadTime({
      type: "workflow.node.completed",
      node: metricNodeRun("completed", { value: 3 }),
    });
    expect(existsSync(wrapper)).toBe(true);
  });

  test.each<[string, State["nodeRuns"][string], string]>([
    [
      "failed",
      metricNodeRun("failed", { message: "the agent timed out" }),
      "wrap-metrics failed: the agent timed out",
    ],
    ["completed", metricNodeRun("completed", {}), "wrap-metrics wrote no draft for it"],
  ])(
    "SC9808: lead-time whose wrapper was never written, after wrap-metrics %s, is not measured and names the missing wrapper",
    async (_label, wrap, how) => {
      const { wrapper, rows } = await endLeadTime({
        type: "workflow.node.failed",
        node: metricNodeRun("failed", { message: "Cannot find module lead-time-0123456789ab.ts" }),
        others: { "wrap-metrics": wrap },
        written: false,
      });
      expect(rows).toEqual([
        expect.objectContaining({
          metric: "lead-time",
          status: "not_measured",
          reason: `its wrapper ${wrapper} was not written: ${how}`,
        }),
      ]);
      expect(rows[0]?.reason).not.toContain("removed");
    },
  );

  test("defects-4: lead-time whose wrapper vanished in an audit with no wrap-metrics step gives its own failure, not wrap-metrics", async () => {
    const { rows } = await endLeadTime({
      type: "workflow.node.failed",
      node: metricNodeRun("failed", { message: "Cannot find module lead-time-0123456789ab.ts" }),
      written: false,
    });
    expect(rows[0]?.reason).toStartWith("failed: Cannot find module lead-time-0123456789ab.ts");
    expect(rows[0]?.reason).not.toContain("wrap-metrics");
  });

  test("testing-1: lead-time with no wrapper whose needed audit-workspace failed blames the checkout, not wrap-metrics", async () => {
    const message = 'nodes.audit-workspace.output: "audit-workspace" failed and has no output';
    const { rows } = await endLeadTime({
      type: "workflow.node.failed",
      node: metricNodeRun("failed", { message }),
      needs: { "audit-workspace": metricNodeRun("failed", { message: "no branch" }) },
      others: { "wrap-metrics": metricNodeRun("completed", {}) },
      written: false,
    });
    expect(rows).toMatchObject([
      { metric: "lead-time", status: "not_measured", reason: `failed: ${message}` },
    ]);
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
  const anyWorkflow = metric("any-run", { type: "workflow", workflowLimit: [] });

  test.each<[string, Metric["scope"], readonly string[], string | null]>([
    [
      "a stage metric limited to other workflows",
      { type: "stage", stageName: "qa", workflowLimit: ["quick"] },
      ["qa"],
      "it measures only quick runs",
    ],
    [
      "a stage metric limited to this workflow",
      { type: "stage", stageName: "qa", workflowLimit: ["task"] },
      ["qa"],
      null,
    ],
    [
      "any stage when no stage ran",
      { type: "stage", stageName: "*", workflowLimit: [] },
      [],
      "no stage ran",
    ],
    [
      "any stage when one ran",
      { type: "stage", stageName: "*", workflowLimit: [] },
      ["design"],
      null,
    ],
    ["a workflow metric with no limit", { type: "workflow", workflowLimit: [] }, [], null],
    [
      "a workflow metric limited to other workflows",
      { type: "workflow", workflowLimit: ["quick"] },
      [],
      "it measures only quick runs",
    ],
  ])("SC9707: %s", (_label, scope, stages, reason) => {
    const loaded = { ...LOADED, metrics: [anyWorkflow, metric("probe", scope)] };
    const built = buildAuditWorkflow(loaded, measured(stages), BUILD);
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
    expect(passes).toEqual([
      { path: "qa", nodeType: "agent", stage: "qa", status, start: at(0), end: at(3) },
    ]);
  });
});
