import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  AUDITS_SUBSCRIBER,
  type Audit,
  AuditSchema,
  type Event,
  type IStorage,
  type JsonObject,
  JsonObjectSchema,
  loadCheckoutConfig,
  type MeasuredRun,
  type Metric,
  MetricOutputSchema,
  type NodeRun,
  NodeTypeSchema,
  type Pass,
  type Result,
  SlugSchema,
  type State,
  SUBSCRIBER_TIMEOUT_S,
  type Subscriber,
  type SubscriberRefs,
  type WeeklyAudit,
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
  WeeklyAuditInputSchema,
} from "@yok/sdk/internal";
import { parse } from "yaml";
import * as z from "zod";
import { isWorkflowFile, projectWorkflowsDir, readStage } from "./stage.ts";
import { recordWeeklyEvent } from "./weekly-audit.ts";

export type LoadedAudit = Readonly<{
  name: string;
  audit: Audit;
  metrics: readonly Metric[];
}>;

// Who fixes one stage's rows: the fix stage fixStages names, and the metrics it handles there.
export type Fixer = Readonly<{
  stage: string;
  name: string;
  dir: string;
  handles: readonly string[];
}>;

export type LoadedWeeklyAudit = Readonly<{
  name: string;
  audit: WeeklyAudit;
  // the fixFor metrics, resolved
  metrics: readonly Metric[];
  fixers: readonly Fixer[];
  // each audited workflow's stage names and exec node ids: the stage column of its rows
  workflowRows: Readonly<Record<string, readonly string[]>>;
  // the folder of every stage yok and the project have, by its name
  stageDirs: Readonly<Record<string, string>>;
}>;

// The name every metric node's output is checked under.
export const METRIC_OUTPUT_SCHEMA = "metric.output.v1";

// The YAML at PATH, or why it is not YAML.
const readYamlFile = async (path: string): Promise<Result<unknown>> => {
  try {
    return { ok: true, value: parse(await readFile(path, "utf8")) };
  } catch (error) {
    return {
      ok: false,
      error: `${path}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
};

const parseFile = async <T>(path: string, schema: z.ZodType<T>): Promise<Result<T>> => {
  const yaml = await readYamlFile(path);
  if (!yaml.ok) return yaml;
  const parsed = schema.safeParse(yaml.value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, error: `${path}: ${z.prettifyError(parsed.error)}` };
};

// The file a stage folder holds, which tells a stage from code.
const SKILL_FILE = "SKILL.md";

// True when PATH is a stage folder, so its metric runs that stage, not measure-metric.
export const isStageFolder = (path: string): boolean => existsSync(join(path, SKILL_FILE));

// A bare name, such as review-misses, is yok's stage skills/NAME; anything else is a path from ROOT,
// to a code file or the project's own stage folder.
const resolveImplementation = (implementation: string, root: string, yokRoot: string): string =>
  SlugSchema.safeParse(implementation).success
    ? join(yokRoot, "skills", implementation)
    : resolve(root, implementation);

const withAbsoluteImplementation = (metric: Metric, root: string, yokRoot: string): Metric => ({
  ...metric,
  implementation: resolveImplementation(metric.implementation, root, yokRoot),
});

// ROOT/metrics/metrics.yaml with its implementations made absolute; none when it is absent.
const readMetricsAt = async (root: string, yokRoot: string): Promise<Result<readonly Metric[]>> => {
  const path = join(root, "metrics", "metrics.yaml");
  if (!existsSync(path)) return { ok: true, value: [] };
  const parsed = await parseFile(path, MetricsFileSchema);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    value: parsed.value.map((metric) => withAbsoluteImplementation(metric, root, yokRoot)),
  };
};

// True when the project is yok itself, so its metrics are yok's own.
const isYok = async (projectRoot: string, yokRoot: string): Promise<boolean> =>
  (await realpath(projectRoot)) === (await realpath(yokRoot));

// The project's metrics win over yok's of the same name. A project keeps one metrics/metrics.yaml,
// next to its orchestrate.config.yaml.
const loadMetrics = async (
  projectRoot: string,
  yokRoot: string,
): Promise<Result<ReadonlyMap<string, Metric>>> => {
  const project = (await isYok(projectRoot, yokRoot))
    ? { ok: true as const, value: [] }
    : await readMetricsAt(projectRoot, yokRoot);
  if (!project.ok) return project;
  const yok = await readMetricsAt(yokRoot, yokRoot);
  if (!yok.ok) return yok;
  const named = new Set(project.value.map((metric) => metric.name));
  const all = [...project.value, ...yok.value.filter((metric) => !named.has(metric.name))];
  return { ok: true, value: new Map(all.map((metric) => [metric.name, metric])) };
};

const NamedSchema = z.looseObject({ name: z.string() });

// The YAML files in DIR; none when the folder is absent.
const listYaml = async (dir: string): Promise<readonly string[]> =>
  existsSync(dir)
    ? (await readdir(dir)).filter((file) => /\.ya?ml$/.test(file)).map((file) => join(dir, file))
    : [];

// For finding names: a file that is not YAML names nothing, and loading it says why.
const readYaml = async (path: string): Promise<unknown> => {
  const yaml = await readYamlFile(path);
  return yaml.ok ? yaml.value : undefined;
};

// Every stage a workflow file names by path, found through loops and switches.
const listStageRefs = (nodes: unknown): readonly string[] =>
  z
    .array(z.looseObject({}))
    .catch([])
    .parse(nodes)
    .flatMap((node) => [
      ...(typeof node.stage === "string" ? [node.stage] : []),
      ...listStageRefs(node.nodes),
      ...listStageRefs(node.default),
      ...z
        .array(z.looseObject({ nodes: z.unknown() }))
        .catch([])
        .parse(node.cases)
        .flatMap((each) => listStageRefs(each.nodes)),
    ]);

// A workflow's stage names and exec node ids through loops and switches: what its rows name.
const listRowNames = (nodes: unknown): readonly string[] =>
  z
    .array(z.looseObject({}))
    .catch([])
    .parse(nodes)
    .flatMap((node) => [
      ...(typeof node.stage === "string" ? [basename(node.stage)] : []),
      ...(node.type === "exec" && typeof node.id === "string" ? [node.id] : []),
      ...listRowNames(node.nodes),
      ...listRowNames(node.default),
      ...z
        .array(z.looseObject({ nodes: z.unknown() }))
        .catch([])
        .parse(node.cases)
        .flatMap((each) => listRowNames(each.nodes)),
    ]);

type KnownNames = Readonly<{
  workflows: ReadonlySet<string>;
  stages: ReadonlySet<string>;
  rows: Readonly<Record<string, readonly string[]>>;
  stageDirs: Readonly<Record<string, string>>;
}>;

// The workflow names a run can carry and the stage names a pass can carry, in yok and the project.
const listKnownNames = async (projectRoot: string, yokRoot: string): Promise<KnownNames> => {
  const checkout = await loadCheckoutConfig(projectRoot);
  const projectDir = checkout.ok ? projectWorkflowsDir(checkout.value) : null;
  const files = [
    ...(await listYaml(join(yokRoot, "workflows"))),
    ...(projectDir === null ? [] : await listYaml(projectDir)),
  ];
  const workflows = await Promise.all(files.map(readYaml));
  const named = workflows.flatMap((workflow) => {
    const parsed = NamedSchema.safeParse(workflow);
    return parsed.success ? [parsed.data] : [];
  });
  const skillsDir = join(yokRoot, "skills");
  const skills = existsSync(skillsDir) ? await readdir(skillsDir) : [];
  const yokStages = skills.filter((dir) => existsSync(join(skillsDir, dir, "SKILL.md")));
  // a project stage's pass carries its folder's name
  const projectRefs = workflows
    .flatMap((workflow) => listStageRefs(z.looseObject({}).catch({}).parse(workflow).nodes))
    .filter((ref) => ref.includes("/"));
  const stageDirs = Object.fromEntries([
    ...projectRefs.map((ref) => [basename(ref), resolve(projectRoot, ref)]),
    ...yokStages.map((dir) => [dir, join(skillsDir, dir)]),
  ]);
  const rows = Object.fromEntries(
    named.map((workflow) => [workflow.name, [...new Set(listRowNames(workflow.nodes))]]),
  );
  return {
    workflows: new Set(named.map((workflow) => workflow.name)),
    stages: new Set(Object.keys(stageDirs)),
    rows,
    stageDirs,
  };
};

// Why the audit or one of its metrics names something yok and the project lack; null when not.
const findUnknownName = (
  audit: Audit,
  metrics: readonly Metric[],
  known: KnownNames,
): string | null => {
  const workflow = audit.workflows.find((name) => !known.workflows.has(name));
  if (workflow !== undefined) {
    return `audit ${audit.name}: workflows names unknown workflow ${workflow}`;
  }
  for (const metric of metrics) {
    const { scope } = metric;
    const limited = scope.workflowLimit.find((name) => !known.workflows.has(name));
    if (limited !== undefined) {
      return `metric ${metric.name}: scope.workflowLimit names unknown workflow ${limited}`;
    }
    if (scope.type === "stage" && scope.stageName !== "*" && !known.stages.has(scope.stageName)) {
      return `metric ${metric.name}: scope.stageName names unknown stage ${scope.stageName}`;
    }
  }
  return null;
};

// A path is the project's own audit file; a bare name is the yok audit whose name: it is.
const findAuditFile = async (
  ref: string,
  projectRoot: string,
  yokRoot: string,
): Promise<Result<string>> => {
  if (isWorkflowFile(ref)) {
    const path = resolve(projectRoot, ref);
    return existsSync(path)
      ? { ok: true, value: path }
      : { ok: false, error: `no audit file ${path}` };
  }
  for (const path of await listYaml(join(yokRoot, "audits"))) {
    const named = NamedSchema.safeParse(await readYaml(path));
    if (named.success && named.data.name === ref) return { ok: true, value: path };
  }
  return {
    ok: false,
    error: `no audit ${ref} in yok; a project's own audit is started by its path, such as audits/${ref}.yaml`,
  };
};

// True when REF names an audit rather than a workflow: yok's audit by name, or a project file
// with metrics: or fixFor:. No workflow yok ships shares an audit's name.
export const isAuditRef = async (
  ref: string,
  projectRoot: string,
  yokRoot: string,
): Promise<boolean> => {
  if (!isWorkflowFile(ref)) return (await findAuditFile(ref, projectRoot, yokRoot)).ok;
  const path = resolve(projectRoot, ref);
  if (!existsSync(path)) return false;
  const yaml = await readYaml(path);
  return [z.looseObject({ metrics: z.unknown() }), z.looseObject({ fixFor: z.unknown() })].some(
    (schema) => schema.safeParse(yaml).success,
  );
};

type MetricRef = Extract<Audit, { type: "per-run" }>["metrics"][number];

const resolveMetric = (
  ref: MetricRef,
  metrics: ReadonlyMap<string, Metric>,
  root: string,
  yokRoot: string,
  audit: string,
): Result<Metric> => {
  if (typeof ref !== "string" && !("id" in ref)) {
    return { ok: true, value: withAbsoluteImplementation(ref, root, yokRoot) };
  }
  const id = typeof ref === "string" ? ref : ref.id;
  const metric = metrics.get(id);
  if (metric === undefined)
    return { ok: false, error: `audit ${audit} names unknown metric ${id}` };
  return { ok: true, value: typeof ref === "string" ? metric : { ...metric, limit: ref.limit } };
};

// Why the metric's implementation cannot run: missing, or a folder that is not a stage.
const findMissingImplementation = ({ name, implementation }: Metric): string | null => {
  if (!existsSync(implementation))
    return `metric ${name} has no implementation at ${implementation}`;
  if (statSync(implementation).isDirectory() && !isStageFolder(implementation)) {
    return `metric ${name}: ${implementation} is a folder with no ${SKILL_FILE}, so it is neither code nor a stage`;
  }
  return null;
};

// The audit REF: a yok audit by its name, or the project's own by its path from the project root.
export const loadAudit = async (
  ref: string,
  projectRoot: string,
  yokRoot: string,
): Promise<Result<LoadedAudit>> => {
  const path = await findAuditFile(ref, projectRoot, yokRoot);
  if (!path.ok) return path;
  const audit = await parseFile(path.value, AuditSchema);
  if (!audit.ok) return audit;
  const { name } = audit.value;
  const metrics = await loadMetrics(projectRoot, yokRoot);
  if (!metrics.ok) return metrics;
  // an inline metric's implementation is a path from the root its audit belongs to
  const root = isWorkflowFile(ref) ? projectRoot : yokRoot;
  const refs = audit.value.type === "per-run" ? audit.value.metrics : audit.value.fixFor;
  const resolved = refs.map((ref) => resolveMetric(ref, metrics.value, root, yokRoot, name));
  const refused = resolved.find((result) => !result.ok);
  if (refused !== undefined && !refused.ok) return refused;
  const list = resolved.flatMap((result) => (result.ok ? [result.value] : []));
  const unknown = findUnknownName(audit.value, list, await listKnownNames(projectRoot, yokRoot));
  if (unknown !== null) return { ok: false, error: unknown };
  const missing = list.map(findMissingImplementation).find((reason) => reason !== null);
  if (missing !== undefined && missing !== null) return { ok: false, error: missing };
  return { ok: true, value: { name, audit: audit.value, metrics: list } };
};

// Why one fixStages entry cannot fix its stage, or the fixer it names.
const readFixer = async (
  audit: WeeklyAudit,
  [stage, ref]: readonly [string, string],
  known: KnownNames,
  root: string,
  yokRoot: string,
): Promise<Result<Fixer>> => {
  const where = `audit ${audit.name}: fixStages.${stage}`;
  if (!known.stages.has(stage)) {
    return { ok: false, error: `${where} names stage ${stage}, which yok and the project lack` };
  }
  const dir = resolveImplementation(ref, root, yokRoot);
  if (!isStageFolder(dir)) return { ok: false, error: `${where}: ${dir} is not a stage folder` };
  const read = await readStage(dir);
  if (!read.ok) return read;
  const handles = read.value.handles ?? [];
  if (handles.length === 0) {
    return {
      ok: false,
      error: `${where}: ${read.value.name} declares no handles: [metrics] in its frontmatter`,
    };
  }
  const outside = handles.find((metric) => !audit.fixFor.includes(metric));
  if (outside !== undefined) {
    return {
      ok: false,
      error: `${where}: ${read.value.name} handles ${outside}, which fixFor does not name`,
    };
  }
  return { ok: true, value: { stage, name: read.value.name, dir, handles } };
};

const findFixers = async (
  audit: WeeklyAudit,
  known: KnownNames,
  root: string,
  yokRoot: string,
): Promise<Result<readonly Fixer[]>> => {
  const read = await Promise.all(
    Object.entries(audit.fixStages).map((entry) => readFixer(audit, entry, known, root, yokRoot)),
  );
  const refused = read.find((result) => !result.ok);
  if (refused !== undefined && !refused.ok) return refused;
  return { ok: true, value: read.flatMap((result) => (result.ok ? [result.value] : [])) };
};

// A weekly audit with what its builder needs; a per-run audit is refused, saying how to start it.
export const loadWeeklyAudit = async (
  ref: string,
  projectRoot: string,
  yokRoot: string,
): Promise<Result<LoadedWeeklyAudit>> => {
  const loaded = await loadAudit(ref, projectRoot, yokRoot);
  if (!loaded.ok) return loaded;
  const { name, audit, metrics } = loaded.value;
  if (audit.type !== "weekly") {
    return { ok: false, error: `audit ${name} is per-run; start it with --run RUN` };
  }
  const known = await listKnownNames(projectRoot, yokRoot);
  const root = isWorkflowFile(ref) ? projectRoot : yokRoot;
  const fixers = await findFixers(audit, known, root, yokRoot);
  if (!fixers.ok) return fixers;
  const workflowRows = Object.fromEntries(
    audit.workflows.map((workflow) => [workflow, known.rows[workflow] ?? []]),
  );
  return {
    ok: true,
    value: { name, audit, metrics, fixers: fixers.value, workflowRows, stageDirs: known.stageDirs },
  };
};

const ENDINGS: Readonly<Record<string, string>> = {
  "workflow.node.completed": "completed",
  "workflow.node.failed": "failed",
  "workflow.node.skipped": "skipped",
  "workflow.node.cancelled": "cancelled",
  "workflow.node.interrupted": "interrupted",
};

const StartedPayloadSchema = z.looseObject({
  nodeType: NodeTypeSchema,
  stage: SlugSchema.optional(),
  parents: z.array(z.string()).optional(),
});

// Every pass of every node: each workflow.node.started event, ended by the next end event that
// carries its nodeRunId.
export const listPasses = (events: readonly Event[]): readonly Pass[] =>
  events
    .filter((event) => event.type === "workflow.node.started" && event.nodeId !== undefined)
    .map((start) => {
      const { nodeType, stage, parents = [] } = StartedPayloadSchema.parse(start.payload);
      const end = events.find(
        (event) =>
          event.seq > start.seq &&
          event.nodeRunId === start.nodeRunId &&
          Object.hasOwn(ENDINGS, event.type),
      );
      return {
        path: [...parents, start.nodeId ?? ""].join("."),
        nodeType,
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
  if (scope.workflowLimit.length > 0 && !scope.workflowLimit.includes(run.workflow)) {
    return `it measures only ${scope.workflowLimit.join(", ")} runs`;
  }
  if (scope.type === "workflow") return null;
  const stages = new Set(
    run.passes.flatMap((pass) => (pass.stage === undefined ? [] : [pass.stage])),
  );
  if (scope.stageName === "*") return stages.size > 0 ? null : "no stage ran";
  return stages.has(scope.stageName) ? null : `stage ${scope.stageName} did not run`;
};

// Why no metric of the audit fits the run, or null when one does.
export const findNoFit = (loaded: LoadedAudit, run: MeasuredRun): string | null => {
  const reasons = loaded.metrics.map((metric) => findMisfit(metric, run));
  if (reasons.some((reason) => reason === null)) return null;
  return [...new Set(reasons)].join("; ");
};

// The stage a metric scoped to one named stage measures.
const findNamedStage = (metric: Metric): Readonly<{ stage?: string }> =>
  metric.scope.type === "stage" && metric.scope.stageName !== "*"
    ? { stage: metric.scope.stageName }
    : {};

// A needed stage's node id: the stage's last path part, so .yok/stages/build-app is build-app.
const findNeedId = (stage: string): string => basename(stage);

// The first node of every audit run. A node with no dependsOn waits for the node written before
// it (ADR 0022), so each node that waits on nothing else names this one, and they start together.
export const AUDIT_START = "audit-start";
const START_NODE: JsonObject = {
  id: AUDIT_START,
  type: "exec",
  runtime: "sh",
  script: "true",
  input: {},
  notify: false,
};

// The node ids a metric waits for: its needed stages, else the start node.
const findWaits = (metric: Metric): readonly string[] => {
  const waits = metric.needs.map(({ stage }) => findNeedId(stage));
  return waits.length > 0 ? waits : [AUDIT_START];
};

// The stage every metric node runs: it has the agent run the metric's code as it is and spells
// out the row shape, so a metric's author writes their code any way they like and never learns
// yok's rows.
export const MEASURE_METRIC = "measure-metric";

// The file in the audit run's folder that holds the measured run, so the run reaches each
// metric's code as it was saved, not as an agent copied it.
const measuredRunFile = (runDir: string): string => join(runDir, "measured-run.json");

// What a metric's own stage is told about the rows, so its author never writes the shape.
export const METRIC_ROWS_PROMPT = [
  "Finish with the metric's rows as your output, in metric.output.v1: one row, or a list of one row per stage or repo it measured:",
  '  { "stage"?: string, "repo"?: string, "value": number | null, "reason"?: string, "skip"?: true, "details"?: any JSON }',
  "A measured row has a number for value and no reason. A row that could not be measured has a null value and a reason.",
  'A row with nothing to measure has a null value, "skip": true and a reason. Never make a number up.',
].join("\n");

// measure-metric's schema module, which every metric node's output is checked against.
const metricSchemaModule = (yokRoot: string): string =>
  join(yokRoot, "skills", MEASURE_METRIC, "scripts", "schemas.ts");

const metricInput = (metric: Metric, runFile: string): JsonObject => ({
  name: metric.name,
  description: metric.description,
  limit: metric.limit,
  prefer: metric.prefer,
  runFile,
  needs: Object.fromEntries(
    metric.needs.map(({ stage }) => [findNeedId(stage), `{{ nodes.${findNeedId(stage)}.output }}`]),
  ),
});

// One node per metric, side by side: a code metric runs the measure-metric stage as a subagent;
// a metric whose implementation is a stage folder runs that stage, told the row shape and checked
// against it.
const metricNode = (metric: Metric, runFile: string, yokRoot: string): JsonObject => {
  const shared = {
    id: metric.name,
    type: "agent",
    dependsOn: [...findWaits(metric)],
    // one metric that fails leaves the others to run
    allowFailure: true,
  };
  if (!isStageFolder(metric.implementation)) {
    return {
      ...shared,
      stage: MEASURE_METRIC,
      mode: "subagent",
      input: { ...metricInput(metric, runFile), implementation: metric.implementation },
    };
  }
  return {
    ...shared,
    stage: metric.implementation,
    input: metricInput(metric, runFile),
    prompt: METRIC_ROWS_PROMPT,
    output: { module: metricSchemaModule(yokRoot), zodSchema: METRIC_OUTPUT_SCHEMA },
  };
};

// The stage the builder runs as code: its script checks the repos out, so no agent is needed.
export const AUDIT_WORKSPACE = "audit-workspace";
export const AUDIT_CLEANUP = "audit-cleanup";

export type BuildOptions = Readonly<{
  // the folder holding yok's metrics/ and skills/
  yokRoot: string;
  // the audit run's folder, .yok/RUN
  runDir: string;
}>;

const checkoutScript = (yokRoot: string): string =>
  join(yokRoot, "skills", AUDIT_WORKSPACE, "scripts", "checkout.ts");

// One node per needed stage, the first metric's input winning when two give one: audit-workspace
// as an exec node that checks out into the run's checkout/ folder, any other as an agent stage.
const needNodes = (metrics: readonly Metric[], options: BuildOptions): readonly JsonObject[] => {
  const needs = metrics.flatMap((metric) => metric.needs);
  const first = needs.filter(
    (need, index) => needs.findIndex((other) => other.stage === need.stage) === index,
  );
  const script = checkoutScript(options.yokRoot);
  return first.map(({ stage, input }) =>
    stage === AUDIT_WORKSPACE
      ? {
          id: AUDIT_WORKSPACE,
          type: "exec",
          module: script,
          functionName: "checkOutRepos",
          input: { ...input, dir: join(options.runDir, "checkout") },
          // the project's setup, such as bun install, takes longer than an inline exec's 10 minutes
          mode: "background",
          output: { module: script, zodSchema: "audit-workspace.output.v1" },
          dependsOn: [AUDIT_START],
          allowFailure: true,
        }
      : {
          id: findNeedId(stage),
          type: "agent",
          stage,
          input,
          dependsOn: [AUDIT_START],
          allowFailure: true,
        },
  );
};

// Removes the checkouts once every other node has ended, passed or failed. An always node may not
// read another node's output, so it is handed the folder itself.
const cleanupNode = (waits: readonly string[], options: BuildOptions): JsonObject => ({
  id: AUDIT_CLEANUP,
  type: "exec",
  module: checkoutScript(options.yokRoot),
  functionName: "removeCheckouts",
  input: { dir: join(options.runDir, "checkout") },
  dependsOn: [...waits],
  always: true,
  allowFailure: true,
  notify: false,
});

const STRING_INPUTS = ["audit", "forRun", "workflow", "periodStart", "periodEnd"] as const;

export type BuiltAudit = Readonly<{ workflow: JsonObject; input: AuditRunInput }>;

// The audit run's workflow and inputs. Every metric starts as soon as the stages it needs end,
// so metrics run side by side. The workflow is null when no metric fits the run.
export const buildAuditWorkflow = (
  loaded: LoadedAudit,
  run: MeasuredRun,
  options: BuildOptions,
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
  const needs = needNodes(fitted, options);
  const runFile = measuredRunFile(options.runDir);
  const metrics = fitted.map((metric) => metricNode(metric, runFile, options.yokRoot));
  const checksOut = needs.some((node) => node.id === AUDIT_WORKSPACE);
  const waits = [...needs, ...metrics].map((node) => String(node.id));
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
    nodes: [START_NODE, ...needs, ...metrics, ...(checksOut ? [cleanupNode(waits, options)] : [])],
  });
  return { workflow, input };
};

// e.g. standard-r-101-20261212-101010 (UTC): init refuses a taken name, so each audit of a run
// gets its own, and the name stays a slug.
export const auditRunName = (audit: string, run: string, at: Date): string =>
  `${audit}-${run}-${at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;

// Writes the workflow to RUN_DIR/workflow.yaml, where init copies it to anyway (JSON is YAML),
// and RUN, the run it measures, to the file every metric node names.
export const writeAuditWorkflow = async (
  runDir: string,
  workflow: JsonObject,
  run?: MeasuredRun,
): Promise<string> => {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "workflow.yaml");
  await writeFile(path, `${JSON.stringify(workflow, null, 2)}\n`);
  if (run !== undefined) {
    await writeFile(measuredRunFile(runDir), `${JSON.stringify(run, null, 2)}\n`);
  }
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
    status: row.skip === true ? "skipped" : judgeValue(row.value, metric.limit, metric.prefer),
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
  // a metric that does not fit the run had nothing to measure
  const skipped = input.skipped.map((s) => ({
    ...notMeasured(input, s.metric, s.stage, s.reason),
    status: "skipped" as const,
  }));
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
  const weekly = WeeklyAuditInputSchema.safeParse(state.input);
  if (weekly.success) return recordWeeklyEvent(storage, state, weekly.data, type, nodeId);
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
  if (type === "workflow.node.completed") {
    return storage.audits.saveMetrics(audit.id, toMetrics(input, metric, node?.output));
  }
  // A metric whose needed stage failed was never handed its output: that failure is its reason.
  const neededFailed = (metric.needs ?? []).some((id) => state.nodeRuns[id]?.status === "failed");
  const reason =
    type === "workflow.node.failed" && neededFailed
      ? describeNeverRan(metric, state.nodeRuns)
      : describeEnd(type, node);
  await storage.audits.saveMetrics(audit.id, [
    notMeasured(input, metric.name, metric.stage, reason),
  ]);
};

// The audit run's subscriber, served as yok:audits. Metrics and stages never touch the DB.
export const record: Subscriber = ({ event, state }) =>
  useStorage(undefined, process.env, (storage) =>
    recordEvent(storage, state, event.type, event.nodeId),
  );
