import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  AUDITS_SUBSCRIBER,
  type Audit,
  AuditSchema,
  type Event,
  type IStorage,
  type JsonObject,
  JsonObjectSchema,
  type MeasuredRun,
  type Metric,
  MetricOutputSchema,
  type NodeRun,
  type Pass,
  type Result,
  SlugSchema,
  type State,
  SUBSCRIBER_TIMEOUT_S,
  type Subscriber,
  type SubscriberRefs,
  type WorkflowRun,
} from "@yok/sdk";
import {
  type AuditMetric,
  type AuditRunInput,
  AuditRunInputSchema,
  type JudgedMetric,
  judgeValue,
  MetricsFileSchema,
  useStorage,
} from "@yok/sdk/internal";
import { parse } from "yaml";
import * as z from "zod";

export type LoadedAudit = Readonly<{ name: string; audit: Audit; metrics: readonly Metric[] }>;

// The function every code metric's module exports, and the name its output is checked under.
export const METRIC_FUNCTION = "measure";
export const METRIC_OUTPUT_SCHEMA = "metric.output.v1";

const parseFile = async <T>(path: string, schema: z.ZodType<T>): Promise<Result<T>> => {
  const parsed = schema.safeParse(parse(await readFile(path, "utf8")));
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, error: `${path}: ${z.prettifyError(parsed.error)}` };
};

const withAbsoluteImplementation = (metric: Metric, root: string): Metric => ({
  ...metric,
  implementation: resolve(root, metric.implementation),
});

// ROOT/metrics/metrics.yaml with its implementations made absolute; none when it is absent.
const readMetricsAt = async (root: string): Promise<Result<readonly Metric[]>> => {
  const path = join(root, "metrics", "metrics.yaml");
  if (!existsSync(path)) return { ok: true, value: [] };
  const parsed = await parseFile(path, MetricsFileSchema);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    value: parsed.value.map((metric) => withAbsoluteImplementation(metric, root)),
  };
};

// The project roots minus yok's own: yok's repo is both when yok audits itself.
const projectOnly = async (roots: readonly string[], yokRoot: string): Promise<string[]> => {
  const yok = await realpath(yokRoot);
  const real = await Promise.all(roots.map((root) => realpath(root)));
  return [...new Set(real)].filter((root) => root !== yok);
};

// Project roots first: a project metric wins over yok's of the same name, and one name in two
// project roots is refused.
const loadMetrics = async (
  projectRoots: readonly string[],
  yokRoot: string,
): Promise<Result<ReadonlyMap<string, Metric>>> => {
  const found = new Map<string, Readonly<{ metric: Metric; root: string }>>();
  for (const root of projectRoots) {
    const read = await readMetricsAt(root);
    if (!read.ok) return read;
    for (const metric of read.value) {
      const held = found.get(metric.name);
      if (held !== undefined) {
        return {
          ok: false,
          error: `metric ${metric.name} is defined in both ${held.root} and ${root}`,
        };
      }
      found.set(metric.name, { metric, root });
    }
  }
  const yok = await readMetricsAt(yokRoot);
  if (!yok.ok) return yok;
  const own = yok.value.filter((metric) => !found.has(metric.name));
  const all = [...[...found.values()].map(({ metric }) => metric), ...own];
  return { ok: true, value: new Map(all.map((metric) => [metric.name, metric])) };
};

type MetricRef = Audit["metrics"][number];

const resolveMetric = (
  ref: MetricRef,
  metrics: ReadonlyMap<string, Metric>,
  root: string,
  audit: string,
): Result<Metric> => {
  if (typeof ref !== "string" && !("id" in ref)) {
    return { ok: true, value: withAbsoluteImplementation(ref, root) };
  }
  const id = typeof ref === "string" ? ref : ref.id;
  const metric = metrics.get(id);
  if (metric === undefined)
    return { ok: false, error: `audit ${audit} names unknown metric ${id}` };
  return { ok: true, value: typeof ref === "string" ? metric : { ...metric, limit: ref.limit } };
};

// The audit NAME: the first project root holding audits/NAME.yaml, else yok's.
export const loadAudit = async (
  name: string,
  roots: readonly string[],
  yokRoot: string,
): Promise<Result<LoadedAudit>> => {
  const projectRoots = await projectOnly(roots, yokRoot);
  const path = [...projectRoots, yokRoot]
    .map((root) => join(root, "audits", `${name}.yaml`))
    .find((candidate) => existsSync(candidate));
  if (path === undefined) {
    return {
      ok: false,
      error: `no audit ${name}: no audits/${name}.yaml in the project or in yok`,
    };
  }
  const audit = await parseFile(path, AuditSchema);
  if (!audit.ok) return audit;
  const metrics = await loadMetrics(projectRoots, yokRoot);
  if (!metrics.ok) return metrics;
  const root = dirname(dirname(path));
  const resolved = audit.value.metrics.map((ref) => resolveMetric(ref, metrics.value, root, name));
  const refused = resolved.find((result) => !result.ok);
  if (refused !== undefined && !refused.ok) return refused;
  const list = resolved.flatMap((result) => (result.ok ? [result.value] : []));
  const missing = list.find((metric) => !existsSync(metric.implementation));
  if (missing !== undefined) {
    return {
      ok: false,
      error: `metric ${missing.name} has no implementation at ${missing.implementation}`,
    };
  }
  return { ok: true, value: { name, audit: audit.value, metrics: list } };
};

// The names of ROOT/audits/*.yaml; none when the folder is absent.
const listAuditNames = async (root: string): Promise<readonly string[]> => {
  const dir = join(root, "audits");
  if (!existsSync(dir)) return [];
  const files = await readdir(dir);
  return files.filter((file) => file.endsWith(".yaml")).map((file) => file.slice(0, -5));
};

const describeBadName = (name: string): string =>
  `audit file audits/${name}.yaml is not started: its name must be lowercase words joined by -`;

export type RunEndAudits = Readonly<{ names: readonly string[]; errors: readonly string[] }>;

// Every per-run audit that starts on run-end for a run of WORKFLOW, and an error for each audit
// file that does not load.
export const listRunEndAudits = async (
  workflow: string,
  roots: readonly string[],
  yokRoot: string,
): Promise<RunEndAudits> => {
  const found = await Promise.all([...roots, yokRoot].map(listAuditNames));
  const all = [...new Set(found.flat())];
  // an audit's name is part of its runs' names, which must be slugs
  const names = all.filter((name) => SlugSchema.safeParse(name).success);
  const badNames = all.filter((name) => !names.includes(name)).map(describeBadName);
  const loaded = await Promise.all(names.map((name) => loadAudit(name, roots, yokRoot)));
  const starts = loaded.flatMap((result) => {
    if (!result.ok) return [];
    const { type, trigger, workflows } = result.value.audit;
    const fits = type === "per-run" && trigger?.on === "run-end" && workflows.includes(workflow);
    return fits ? [result.value.name] : [];
  });
  const errors = loaded.flatMap((result) => (result.ok ? [] : [result.error]));
  return { names: starts, errors: [...badNames, ...errors] };
};

const ENDINGS: Readonly<Record<string, string>> = {
  "workflow.node.completed": "completed",
  "workflow.node.failed": "failed",
  "workflow.node.skipped": "skipped",
  "workflow.node.cancelled": "cancelled",
  "workflow.node.interrupted": "interrupted",
};

const StartedPayloadSchema = z.looseObject({
  stage: SlugSchema.optional(),
  parents: z.array(z.string()).optional(),
});

// Every pass of every node: each workflow.node.started event, ended by the next end event that
// carries its nodeRunId.
export const listPasses = (events: readonly Event[]): readonly Pass[] =>
  events
    .filter((event) => event.type === "workflow.node.started" && event.nodeId !== undefined)
    .map((start) => {
      const { stage, parents = [] } = StartedPayloadSchema.parse(start.payload);
      const end = events.find(
        (event) =>
          event.seq > start.seq &&
          event.nodeRunId === start.nodeRunId &&
          Object.hasOwn(ENDINGS, event.type),
      );
      return {
        path: [...parents, start.nodeId ?? ""].join("."),
        ...(stage === undefined ? {} : { stage }),
        status: end === undefined ? "running" : (ENDINGS[end.type] ?? "running"),
        start: start.ts,
        end: end?.ts ?? null,
      };
    });

// A run that passed or failed, as every metric reads it. Stages and metrics never read the DB.
export const readMeasuredRun = async (
  storage: IStorage,
  runId: string,
): Promise<Result<MeasuredRun>> => {
  const run = await storage.runs.findRun(runId);
  const state = await storage.runs.readState(runId);
  if (run === undefined || state === null) return { ok: false, error: `no run ${runId}` };
  const { status, completedAt } = state;
  if ((status !== "completed" && status !== "failed") || completedAt === null) {
    return {
      ok: false,
      error: `run ${state.runName} is ${status}: only a run that passed or failed is audited`,
    };
  }
  const nodes = Object.fromEntries(
    Object.entries(state.nodeRuns).map(([id, node]) => [
      id,
      {
        status: node.status,
        ...(node.stage === undefined ? {} : { stage: node.stage }),
        ...(node.output === undefined ? {} : { output: node.output }),
      },
    ]),
  );
  const passes = [...listPasses(await storage.runs.readEvents(runId))];
  return {
    ok: true,
    value: {
      id: runId,
      name: state.runName,
      workflow: run.workflow,
      status,
      startedAt: state.startedAt,
      completedAt,
      nodes,
      passes,
    },
  };
};

// Why a metric's scope does not fit the run, or null when it does.
const findMisfit = (metric: Metric, run: MeasuredRun): string | null => {
  const { scope } = metric;
  if (scope.type === "workflow") {
    if (scope.name === "*" || scope.name === run.workflow) return null;
    return `it measures ${scope.name} runs, and this run is ${run.workflow}`;
  }
  if (scope.limit.length > 0 && !scope.limit.includes(run.workflow)) {
    return `it measures only ${scope.limit.join(", ")} runs`;
  }
  const stages = new Set(
    run.passes.flatMap((pass) => (pass.stage === undefined ? [] : [pass.stage])),
  );
  if (scope.name === "*") return stages.size > 0 ? null : "no stage ran";
  return stages.has(scope.name) ? null : `stage ${scope.name} did not run`;
};

// The stage a metric scoped to one named stage measures.
const findNamedStage = (metric: Metric): Readonly<{ stage?: string }> =>
  metric.scope.type === "stage" && metric.scope.name !== "*" ? { stage: metric.scope.name } : {};

// A needed stage's node id: the stage's last path part, so .yok/stages/build-app is build-app.
const findNeedId = (stage: string): string => basename(stage);

const metricNode = (
  metric: Metric,
  schemasModule: string,
  dependsOn: readonly string[] = [],
): JsonObject => ({
  id: metric.name,
  type: "exec",
  module: metric.implementation,
  functionName: METRIC_FUNCTION,
  input: {
    run: "{{ inputs.run }}",
    needs: Object.fromEntries(
      metric.needs.map(({ stage }) => [
        findNeedId(stage),
        `{{ nodes.${findNeedId(stage)}.output }}`,
      ]),
    ),
  },
  // a metric after a needed stage runs test suites: longer than the 10 minutes an inline exec gets
  ...(metric.needs.length > 0 ? { mode: "background" } : {}),
  ...(dependsOn.length > 0 ? { dependsOn: [...dependsOn] } : {}),
  output: { module: schemasModule, zodSchema: METRIC_OUTPUT_SCHEMA },
  // one metric that fails leaves the others to run
  allowFailure: true,
});

// The metrics that read a stage's output depend on it, which a reference requires, and on the one
// before them, so they still run one at a time.
const needyNodes = (metrics: readonly Metric[], schemasModule: string): readonly JsonObject[] =>
  metrics.map((metric, index) =>
    metricNode(metric, schemasModule, [
      ...metric.needs.map(({ stage }) => findNeedId(stage)),
      ...(index > 0 ? [metrics[index - 1]?.name ?? ""] : []),
    ]),
  );

// One agent node per needed stage, the first metric's input winning when two give one.
const needNodes = (metrics: readonly Metric[]): readonly JsonObject[] => {
  const needs = metrics.flatMap((metric) => metric.needs);
  const first = needs.filter(
    (need, index) => needs.findIndex((other) => other.stage === need.stage) === index,
  );
  return first.map(({ stage, input }) => ({
    id: findNeedId(stage),
    type: "agent",
    stage,
    input,
    allowFailure: true,
  }));
};

const STRING_INPUTS = ["audit", "forRun", "workflow", "periodStart", "periodEnd"] as const;

export type BuiltAudit = Readonly<{ workflow: JsonObject; input: AuditRunInput }>;

// The audit run's workflow and inputs. Each node waits for the one before it, so the session
// runs one metric at a time. The workflow is null when no metric fits the run.
export const buildAuditWorkflow = (
  loaded: LoadedAudit,
  run: MeasuredRun,
  schemasModule: string,
): BuiltAudit | null => {
  const fitted = loaded.metrics.filter((metric) => findMisfit(metric, run) === null);
  if (fitted.length === 0) return null;
  const skipped = loaded.metrics.flatMap((metric) => {
    const reason = findMisfit(metric, run);
    return reason === null ? [] : [{ metric: metric.name, ...findNamedStage(metric), reason }];
  });
  const input: AuditRunInput = {
    audit: loaded.name,
    forRun: run.id,
    workflow: run.workflow,
    periodStart: run.startedAt,
    periodEnd: run.completedAt,
    metrics: fitted.map((metric) => ({
      name: metric.name,
      limit: metric.limit,
      prefer: metric.prefer,
      ...findNamedStage(metric),
      ...(metric.needs.length > 0
        ? { needs: metric.needs.map(({ stage }) => findNeedId(stage)) }
        : {}),
    })),
    skipped,
  };
  // parsed, so the run, which carries no undefined, is known to be plain JSON
  const workflow = JsonObjectSchema.parse({
    name: `audit-${loaded.name}`,
    description: `The ${loaded.name} audit of run ${run.name}`,
    // a thread per audit run would drown the runs it measures
    notifier: { enabled: false },
    inputs: {
      ...Object.fromEntries(STRING_INPUTS.map((key) => [key, { type: "string", required: true }])),
      metrics: { type: "array", required: true },
      skipped: { type: "array", required: true },
      run: { type: "object", default: run },
    },
    nodes: [
      ...fitted.filter((m) => m.needs.length === 0).map((m) => metricNode(m, schemasModule)),
      ...needNodes(fitted),
      ...needyNodes(
        fitted.filter((m) => m.needs.length > 0),
        schemasModule,
      ),
    ],
  });
  return { workflow, input };
};

// e.g. standard-r-101-20261212-101010 (UTC): init refuses a taken name, so each audit of a run
// gets its own, and the name stays a slug.
export const auditRunName = (audit: string, run: string, at: Date): string =>
  `${audit}-${run}-${at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;

// Writes the workflow to RUN_DIR/workflow.yaml, where init copies it to anyway; JSON is YAML.
export const writeAuditWorkflow = async (runDir: string, workflow: JsonObject): Promise<string> => {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "workflow.yaml");
  await writeFile(path, `${JSON.stringify(workflow, null, 2)}\n`);
  return path;
};

// What init freezes as the recorder's module: the CLI serves this file under that name.
export const AUDITS_MODULE = "yok:audits";

const RECORDED_EVENTS = [
  "workflow.started",
  "workflow.node.completed",
  "workflow.node.failed",
  "workflow.node.skipped",
  "workflow.node.cancelled",
  "workflow.completed",
  "workflow.failed",
] as const;

// Blocking, so each node's rows are stored before the next node starts and before the run's
// status is worked out from them.
export const buildAuditSubscribers = (source: WorkflowRun["source"]): SubscriberRefs => {
  if (source !== "audit") return {};
  const subscriber = {
    name: AUDITS_SUBSCRIBER,
    blocking: true,
    timeoutSeconds: SUBSCRIBER_TIMEOUT_S.blocking,
    module: AUDITS_MODULE,
    handler: "record",
  };
  return Object.fromEntries(RECORDED_EVENTS.map((type) => [type, [subscriber]]));
};

const notMeasured = (
  input: AuditRunInput,
  metric: string,
  stage: string | undefined,
  reason: string,
): AuditMetric => ({
  repo: "",
  metric,
  workflow: input.workflow,
  stage: stage ?? "",
  value: null,
  status: "not_measured",
  reason,
  details: null,
});

const toMetrics = (
  input: AuditRunInput,
  metric: JudgedMetric,
  output: unknown,
): readonly AuditMetric[] => {
  const parsed = MetricOutputSchema.safeParse(output);
  if (!parsed.success) {
    const reason = `its output is not ${METRIC_OUTPUT_SCHEMA}: ${z.prettifyError(parsed.error)}`;
    return [notMeasured(input, metric.name, metric.stage, reason)];
  }
  const rows = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
  return rows.map((row) => ({
    repo: row.repo ?? "",
    metric: metric.name,
    workflow: input.workflow,
    stage: row.stage ?? metric.stage ?? "",
    value: row.value,
    status: judgeValue(row.value, metric.limit, metric.prefer),
    reason: row.reason ?? null,
    details: row.details ?? null,
  }));
};

const FailedOutputSchema = z.looseObject({ message: z.string() });

// Why a metric node ended with no rows.
const describeEnd = (type: string, node: NodeRun | undefined): string => {
  if (type === "workflow.node.skipped") return "skipped";
  if (type === "workflow.node.cancelled") return "cancelled";
  const failed = FailedOutputSchema.safeParse(node?.output);
  return failed.success ? `failed: ${failed.data.message}` : "failed";
};

const startAuditRow = async (storage: IStorage, state: State, input: AuditRunInput) => {
  const run = await storage.runs.findRun(state.runId);
  if (run === undefined) return;
  const { audit, forRun, periodStart, periodEnd } = input;
  const started = await storage.audits.start({
    runId: state.runId,
    project: run.project,
    audit,
    forRun,
    periodStart,
    periodEnd,
  });
  const skipped = input.skipped.map((s) => notMeasured(input, s.metric, s.stage, s.reason));
  await storage.audits.saveMetrics(started.id, skipped);
};

// Why a metric has no row when the run ends: a stage it needs failed, or the run stopped first.
const describeNeverRan = (metric: JudgedMetric, nodeRuns: State["nodeRuns"]): string => {
  const stage = metric.needs?.find((id) => nodeRuns[id]?.status === "failed");
  if (stage === undefined) return "the audit run ended before it ran";
  return `${stage} ${describeEnd("workflow.node.failed", nodeRuns[stage])}`;
};

const finishAuditRow = async (
  storage: IStorage,
  ended: Readonly<{
    auditRunId: string;
    input: AuditRunInput;
    nodeRuns: State["nodeRuns"];
    failed: boolean;
  }>,
) => {
  const { auditRunId, input, nodeRuns, failed } = ended;
  const stored = new Set((await storage.audits.listMetrics(auditRunId)).map((m) => m.metric));
  const never = input.metrics
    .filter((metric) => !stored.has(metric.name))
    .map((metric) =>
      notMeasured(input, metric.name, metric.stage, describeNeverRan(metric, nodeRuns)),
    );
  await storage.audits.saveMetrics(auditRunId, never);
  const metrics = await storage.audits.listMetrics(auditRunId);
  if (failed) return storage.audits.finish(auditRunId, "failed");
  const partial = metrics.some((metric) => metric.status === "not_measured");
  return storage.audits.finish(auditRunId, partial ? "partial" : "complete");
};

export const recordEvent = async (
  storage: IStorage,
  state: State,
  type: string,
  nodeId?: string,
) => {
  const input = AuditRunInputSchema.parse(state.input);
  if (type === "workflow.started") return startAuditRow(storage, state, input);
  const audit = await storage.audits.findByRun(state.runId);
  // a later audit of the same run replaced this one
  if (audit === undefined) return;
  if (type === "workflow.completed" || type === "workflow.failed") {
    return finishAuditRow(storage, {
      auditRunId: audit.id,
      input,
      nodeRuns: state.nodeRuns,
      failed: type === "workflow.failed",
    });
  }
  // a needed stage's node records nothing
  const metric = input.metrics.find((judged) => judged.name === nodeId);
  if (metric === undefined) return;
  const node = state.nodeRuns[metric.name];
  const rows =
    type === "workflow.node.completed"
      ? toMetrics(input, metric, node?.output)
      : [notMeasured(input, metric.name, metric.stage, describeEnd(type, node))];
  await storage.audits.saveMetrics(audit.id, rows);
};

// The audit run's subscriber, served as yok:audits. Metrics and stages never touch the DB.
export const record: Subscriber = ({ event, state }) =>
  useStorage(undefined, process.env, (storage) =>
    recordEvent(storage, state, event.type, event.nodeId),
  );
