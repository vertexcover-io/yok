import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
import { isWorkflowFile, projectWorkflowsDir } from "./stage.ts";

// The wrapper the audit run calls in place of a project's own metric: absolute path, and whether
// it was already written for the metric's file as it is now.
export type Wrapper = Readonly<{ path: string; written: boolean }>;

export type LoadedAudit = Readonly<{
  name: string;
  audit: Audit;
  metrics: readonly Metric[];
  // by metric name; yok's own metrics have none
  wrappers: ReadonlyMap<string, Wrapper>;
}>;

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
    : await readMetricsAt(projectRoot);
  if (!project.ok) return project;
  const yok = await readMetricsAt(yokRoot);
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

const readYaml = async (path: string): Promise<unknown> => parse(await readFile(path, "utf8"));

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

type KnownNames = Readonly<{ workflows: ReadonlySet<string>; stages: ReadonlySet<string> }>;

// The workflow names a run can carry and the stage names a pass can carry, in yok and the project.
const listKnownNames = async (projectRoot: string, yokRoot: string): Promise<KnownNames> => {
  const checkout = await loadCheckoutConfig(projectRoot);
  const projectDir = checkout.ok ? projectWorkflowsDir(checkout.value) : null;
  const files = [
    ...(await listYaml(join(yokRoot, "workflows"))),
    ...(projectDir === null ? [] : await listYaml(projectDir)),
  ];
  const workflows = await Promise.all(files.map(readYaml));
  const names = workflows.flatMap((workflow) => {
    const named = NamedSchema.safeParse(workflow);
    return named.success ? [named.data.name] : [];
  });
  const skillsDir = join(yokRoot, "skills");
  const skills = existsSync(skillsDir) ? await readdir(skillsDir) : [];
  const yokStages = skills.filter((dir) => existsSync(join(skillsDir, dir, "SKILL.md")));
  // a project stage's pass carries its folder's name
  const projectStages = workflows
    .flatMap((workflow) => listStageRefs(z.looseObject({}).catch({}).parse(workflow).nodes))
    .filter((ref) => ref.includes("/"))
    .map((ref) => basename(ref));
  return { workflows: new Set(names), stages: new Set([...yokStages, ...projectStages]) };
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
// with metrics:. No workflow yok ships shares an audit's name.
export const isAuditRef = async (
  ref: string,
  projectRoot: string,
  yokRoot: string,
): Promise<boolean> => {
  if (!isWorkflowFile(ref)) return (await findAuditFile(ref, projectRoot, yokRoot)).ok;
  const path = resolve(projectRoot, ref);
  if (!existsSync(path)) return false;
  return z.looseObject({ metrics: z.unknown() }).safeParse(await readYaml(path)).success;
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

// .yok/wrappers/NAME-HASH.ts, HASH from the metric's file and yok's side of the contract the
// agent writes to, so an edit to either gives a new wrapper.
const findWrapper = async (metric: Metric, projectRoot: string): Promise<Wrapper> => {
  const hash = createHash("sha256")
    .update(`${METRIC_OUTPUT_SCHEMA}\n${WRAP_PROMPT}\n`)
    .update(await readFile(metric.implementation))
    .digest("hex");
  const path = join(projectRoot, ".yok", "wrappers", `${metric.name}-${hash.slice(0, 12)}.ts`);
  return { path, written: existsSync(path) };
};

// By where each file really is, so yok auditing itself calls its own metrics directly, and a
// project metric that shadows one of yok's by name is still wrapped.
const findWrappers = async (
  metrics: readonly Metric[],
  projectRoot: string,
  yokRoot: string,
): Promise<ReadonlyMap<string, Wrapper>> => {
  const yokMetrics = `${await realpath(join(yokRoot, "metrics"))}/`;
  const wrapped = await Promise.all(
    metrics.map(async (metric) =>
      (await realpath(metric.implementation)).startsWith(yokMetrics)
        ? []
        : [[metric.name, await findWrapper(metric, projectRoot)] as const],
    ),
  );
  return new Map(wrapped.flat());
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
  const resolved = audit.value.metrics.map((ref) => resolveMetric(ref, metrics.value, root, name));
  const refused = resolved.find((result) => !result.ok);
  if (refused !== undefined && !refused.ok) return refused;
  const list = resolved.flatMap((result) => (result.ok ? [result.value] : []));
  const judgement = list.find((metric) => metric.kind === "judgement");
  if (judgement !== undefined) {
    return {
      ok: false,
      error: `metric ${judgement.name}: judgement metrics are not supported yet`,
    };
  }
  const unknown = findUnknownName(audit.value, list, await listKnownNames(projectRoot, yokRoot));
  if (unknown !== null) return { ok: false, error: unknown };
  const missing = list.find((metric) => !existsSync(metric.implementation));
  if (missing !== undefined) {
    return {
      ok: false,
      error: `metric ${missing.name} has no implementation at ${missing.implementation}`,
    };
  }
  const wrappers = await findWrappers(list, projectRoot, yokRoot);
  return { ok: true, value: { name, audit: audit.value, metrics: list, wrappers } };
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

// The two nodes an audit run gets when a project metric's wrapper is missing: one agent writes
// every missing wrapper as a draft, then one exec node moves each finished draft into place.
export const WRAP_METRICS = "wrap-metrics";
export const INSTALL_WRAPPERS = "install-wrappers";

// The node ids a metric waits for: its needed stages and its wrapper's install, else the start node.
const findWaits = (metric: Metric, wrapper: Wrapper | undefined): readonly string[] => {
  const waits = [
    ...metric.needs.map(({ stage }) => findNeedId(stage)),
    ...(wrapper !== undefined && !wrapper.written ? [INSTALL_WRAPPERS] : []),
  ];
  return waits.length > 0 ? waits : [AUDIT_START];
};

const metricNode = (
  metric: Metric,
  schemasModule: string,
  wrapper: Wrapper | undefined,
): JsonObject => ({
  id: metric.name,
  type: "exec",
  module: wrapper?.path ?? metric.implementation,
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
  dependsOn: [...findWaits(metric, wrapper)],
  output: { module: schemasModule, zodSchema: METRIC_OUTPUT_SCHEMA },
  // one metric that fails leaves the others to run
  allowFailure: true,
});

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

const WRAP_PROMPT = `Write the wrappers that let yok call a project's own metrics.

input.metrics lists each metric that needs one. For each, read the metric's code at its
implementation, and its description, limit and prefer. Write its draft, a TypeScript module
that imports the code from its implementation by a relative import and exports one function:

  export const measure = async (input: { run, needs }, context: { cwd: string }) => rows

input.run is the measured run (its passes, workflow, startedAt and completedAt) and input.needs
the outputs of the stages the metric needs. measure calls the metric's own function with what it
needs from them and returns an array of rows { repo?, stage?, value, reason?, skip?, details? }
that matches input.outputSchema (a module path and the name of the Zod schema in it); a row with
nothing to measure has a null value, skip: true and a reason. Change nothing in the metrics' code.

Copy each draft to its artifact, and finish with each copy as an artifact of type
"metric-wrapper", named after its metric, by its path under the run folder: artifacts/wrappers/
and the wrapper's file name. yok then moves each draft to its wrapper, in the same folder. A
metric whose draft you could not write is not measured, and the others still run.`;

// The wrapper's draft beside it, named by the audit run, so two audits writing at once never share
// a file, and a rename in one folder puts it in place whole.
const draftOf = (wrapper: Wrapper, options: BuildOptions): string =>
  wrapper.path.replace(/\.ts$/, `.${basename(options.runDir)}.ts`);

type MissingWrapper = Readonly<{ metric: Metric; wrapper: Wrapper }>;

// Writes every missing wrapper before its metric's first audit, one draft each; later audits
// reuse the files.
const wrapMetricsNode = (
  missing: readonly MissingWrapper[],
  schemasModule: string,
  options: BuildOptions,
): JsonObject => ({
  id: WRAP_METRICS,
  type: "agent",
  prompt: WRAP_PROMPT,
  input: {
    metrics: missing.map(({ metric, wrapper }) => ({
      name: metric.name,
      description: metric.description,
      limit: metric.limit,
      prefer: metric.prefer,
      implementation: metric.implementation,
      wrapper: wrapper.path,
      draft: draftOf(wrapper, options),
      artifact: join(options.runDir, "artifacts", "wrappers", basename(wrapper.path)),
    })),
    outputSchema: `${schemasModule} ${METRIC_OUTPUT_SCHEMA}`,
  },
  dependsOn: [AUDIT_START],
  // a metric whose draft is missing then fails alone, and the others still run
  allowFailure: true,
});

const INSTALL_SCRIPT = `import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
const { moves } = await Bun.stdin.json();
for (const { from, to } of moves) if (existsSync(from)) await rename(from, to);
`;

// Moves each draft wrap-metrics finished into place and skips the rest. Always, so a wrap-metrics
// that failed part way still installs what it wrote; an always node may not read another node's
// output (ADR 0008), so it is handed the paths.
const installWrappersNode = (
  missing: readonly MissingWrapper[],
  options: BuildOptions,
): JsonObject => ({
  id: INSTALL_WRAPPERS,
  type: "exec",
  runtime: "bun",
  script: INSTALL_SCRIPT,
  input: {
    moves: missing.map(({ wrapper }) => ({ from: draftOf(wrapper, options), to: wrapper.path })),
  },
  dependsOn: [WRAP_METRICS],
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
  const schemasModule = join(options.yokRoot, "metrics", "schemas.ts");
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
    metrics: fitted.map((metric) => {
      const wrapper = loaded.wrappers.get(metric.name);
      return {
        name: metric.name,
        limit: metric.limit,
        prefer: metric.prefer,
        ...findNamedStage(metric),
        ...(metric.needs.length > 0
          ? { needs: metric.needs.map(({ stage }) => findNeedId(stage)) }
          : {}),
        ...(wrapper === undefined ? {} : { wrapper: wrapper.path }),
      };
    }),
    skipped,
  };
  const needs = needNodes(fitted, options);
  const missing = fitted.flatMap((metric) => {
    const wrapper = loaded.wrappers.get(metric.name);
    return wrapper === undefined || wrapper.written ? [] : [{ metric, wrapper }];
  });
  const wraps =
    missing.length === 0
      ? []
      : [wrapMetricsNode(missing, schemasModule, options), installWrappersNode(missing, options)];
  const metrics = fitted.map((metric) =>
    metricNode(metric, schemasModule, loaded.wrappers.get(metric.name)),
  );
  const checksOut = needs.some((node) => node.id === AUDIT_WORKSPACE);
  const waits = [...needs, ...wraps, ...metrics].map((node) => String(node.id));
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
      START_NODE,
      ...needs,
      ...wraps,
      ...metrics,
      ...(checksOut ? [cleanupNode(waits, options)] : []),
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
  // A metric whose needed stage failed never called its wrapper: that failure is its reason.
  const neededFailed = (metric.needs ?? []).some((id) => state.nodeRuns[id]?.status === "failed");
  // wrap-metrics never wrote this metric's wrapper, so the metric failed on the missing file
  const { wrapper } = metric;
  const wrap = state.nodeRuns[WRAP_METRICS];
  const missing = wrapper !== undefined && !existsSync(wrapper);
  if (type === "workflow.node.failed" && !neededFailed && wrap !== undefined && missing) {
    const how =
      wrap.status === "failed"
        ? describeEnd("workflow.node.failed", wrap)
        : "wrote no draft for it";
    const reason = `its wrapper ${wrapper} was not written: ${WRAP_METRICS} ${how}`;
    return storage.audits.saveMetrics(audit.id, [
      notMeasured(input, metric.name, metric.stage, reason),
    ]);
  }
  // a wrapper the agent got wrong would fail every later audit; removed, the next one rewrites it.
  // One never called, because a needed stage failed, stays.
  const removed = type === "workflow.node.failed" && !neededFailed ? metric.wrapper : undefined;
  if (removed !== undefined) await rm(removed, { force: true });
  const reason =
    removed === undefined
      ? describeEnd(type, node)
      : `${describeEnd(type, node)}; yok removed its wrapper ${removed}, so the next audit writes it again`;
  await storage.audits.saveMetrics(audit.id, [
    notMeasured(input, metric.name, metric.stage, reason),
  ]);
};

// The audit run's subscriber, served as yok:audits. Metrics and stages never touch the DB.
export const record: Subscriber = ({ event, state }) =>
  useStorage(undefined, process.env, (storage) =>
    recordEvent(storage, state, event.type, event.nodeId),
  );
