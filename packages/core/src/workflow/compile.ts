import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { type CheckoutConfig, type JsonValue, type Result, runDirOf } from "@yok/sdk";
import { nodePath } from "@yok/sdk/internal";
import { parseDocument } from "yaml";
import { z } from "zod";
import {
  findWorkflowPath,
  loadProjectConfig,
  loadSkill,
  noProjectConfig,
  own,
  projectWorkflowsDir,
  yokWorkflowsDir,
} from "../stage.ts";
import {
  expressionPaths,
  expressionsIn,
  findUnguardedReads,
  isWholeExpression,
  nodeChain,
} from "./evaluate.ts";
import { importModule } from "./executors.ts";
import {
  type AgentNode,
  type DoctorDeclaration,
  type IncludeNode,
  type LoopNode,
  listStepPaths,
  NodeFailure,
  type PlanNode,
  type PlanStage,
  resolveWorkflowInputs,
  type SwitchNode,
  type Workflow,
  WorkflowError,
  type WorkflowNode,
  type WorkflowPlan,
  WorkflowSchema,
} from "./types.ts";
import { loadVerifiers } from "./verifiers.ts";

const DEPENDS_ON_GONE = `dependsOn is gone: nodes run in the order they are written. Put nodes that run side by side in a parallel block, and a lane of several steps in a group:
  - id: prep
    type: parallel
    nodes:
      - id: baseline
      - id: plan
        type: group
        nodes:
          - id: design
          - id: planning`;

// The path of the first node that still names dependsOn; the schema would only call it an
// unknown key.
const findDependsOn = (value: unknown, path: string): string | undefined => {
  if (Array.isArray(value)) {
    return value
      .map((item, index) => findDependsOn(item, `${path}${index}.`))
      .find((found) => found !== undefined);
  }
  if (value === null || typeof value !== "object") return undefined;
  if (Object.hasOwn(value, "id") && Object.hasOwn(value, "dependsOn")) return `${path}dependsOn`;
  return Object.entries(value)
    .map(([key, item]) => findDependsOn(item, `${path}${key}.`))
    .find((found) => found !== undefined);
};

const parseWorkflow = (source: string): Workflow => {
  const document = parseDocument(source);
  const [yamlError] = document.errors;
  if (yamlError) throw new WorkflowError("yaml", yamlError.message);
  const raw: unknown = document.toJS();
  const stale = findDependsOn(raw, "");
  if (stale !== undefined) throw new WorkflowError("schema", `${stale}: ${DEPENDS_ON_GONE}`, stale);
  const parsed = WorkflowSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const path = issue?.path.join(".") ?? "";
  throw new WorkflowError("schema", `${path}: ${issue?.message ?? "invalid workflow"}`, path);
};

const checkIds = (nodes: readonly WorkflowNode[], scope: string): void => {
  const ids = nodes.map((node) => node.id);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  if (duplicate !== undefined) {
    throw new WorkflowError("duplicate-id", `duplicate id "${duplicate}"`, scope + duplicate);
  }
};

const variableValues = (node: WorkflowNode | PlanNode): string[] =>
  node.type === "agent" ? Object.values(node.variables ?? {}) : [];

const expressionFields = (node: WorkflowNode | PlanNode): JsonValue[] => [
  ...(node.input === undefined ? [] : [node.input]),
  ...(node.type === "switch" ? [node.expression] : node.when === undefined ? [] : [node.when]),
  ...variableValues(node),
];

// A variable is plain text or one whole expression, never text around an expression.
const checkSingleExpressions = (node: WorkflowNode, scope: string): void => {
  const guard = node.type === "switch" ? node.expression : node.when;
  const templated = variableValues(node).filter((value) => expressionsIn(value).length > 0);
  const text = [guard, ...templated].find(
    (value) => value !== undefined && !isWholeExpression(value),
  );
  if (text !== undefined) {
    throw new WorkflowError(
      "invalid-expression",
      `${node.id}: "${text}" must be exactly one {{ expression }}`,
      scope + node.id,
    );
  }
};

const checkCases = (node: SwitchNode, scope: string): void => {
  const ids = node.cases.map((c) => c.id);
  const values = node.cases.map((c) => JSON.stringify(c.value));
  const repeated = (list: string[]) => list.find((item, index) => list.indexOf(item) !== index);
  const bad = ids.includes("default")
    ? "case id default is reserved"
    : (repeated(ids) ?? repeated(values));
  if (bad !== undefined)
    throw new WorkflowError(
      "schema",
      `${node.id}: duplicate or reserved case ${bad}`,
      scope + node.id,
    );
};

const collectExpressionPaths = (
  node: WorkflowNode,
  scope: string,
  fields: JsonValue[] = expressionFields(node),
): string[][] => {
  try {
    return fields.flatMap(expressionPaths);
  } catch (error) {
    if (error instanceof NodeFailure) {
      throw new WorkflowError(
        "invalid-expression",
        `${node.id}: ${error.message}`,
        scope + node.id,
      );
    }
    throw error;
  }
};

// The nodes a path can walk into; undefined for an include, whose file compiles later.
const innerNodes = (node: WorkflowNode): readonly WorkflowNode[] | undefined => {
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") return node.nodes;
  if (node.type === "switch") {
    return [...node.cases.flatMap((c) => c.nodes), ...(node.default ?? [])];
  }
  return undefined;
};

const findMissingInner = (node: WorkflowNode, ids: readonly string[]): string | undefined => {
  const [id, ...rest] = ids;
  if (id === undefined) return undefined;
  const inner = innerNodes(node);
  if (inner === undefined) {
    return node.type === "include" ? undefined : `"${node.id}" holds no nodes`;
  }
  const child = inner.find((n) => n.id === id);
  return child === undefined ? `"${node.id}" has no node "${id}"` : findMissingInner(child, rest);
};

// Why a node with `above` before it in its list cannot read `path`; undefined when it can.
const explainBadPath = (
  path: readonly string[],
  above: readonly WorkflowNode[],
  ordered: boolean,
  inLoop: boolean,
): string | undefined => {
  const [root, id] = path;
  if (root === "iteration") {
    return !inLoop || id === "nodes" ? "iteration is read only inside a loop" : undefined;
  }
  if (root !== "nodes") return undefined;
  const [first = "", ...inner] = nodeChain(path.slice(1)).ids;
  const start = above.find((n) => n.id === first);
  if (start !== undefined) return findMissingInner(start, inner);
  return ordered
    ? `"${first}" is not above it in its list`
    : `"${first}" runs beside it in a parallel`;
};

const checkReferences = (
  nodes: readonly WorkflowNode[],
  scope: string,
  inLoop: boolean,
  ordered: boolean,
): void => {
  nodes.forEach((node, index) => {
    const above = ordered ? nodes.slice(0, index) : [];
    for (const path of collectExpressionPaths(node, scope)) {
      const problem = explainBadPath(path, above, ordered, inLoop);
      if (problem === undefined) continue;
      const message = `${node.id} reads ${path.join(".")}: ${problem}`;
      throw new WorkflowError("invalid-reference", message, scope + node.id);
    }
    checkAlwaysReads(node, scope);
  });
};

// Refuses an `always` node whose input, `when` or variables read `nodes.X`. Such a node can start
// after X never ran (a failure before X stopped it, and a node that never ran has no result), so
// the read would fail the `always` node at start, in the one case it exists for.
const checkAlwaysReads = (node: WorkflowNode, scope: string): void => {
  if (!node.always) return;
  const read = collectExpressionPaths(node, scope).find(([root]) => root === "nodes");
  if (read === undefined) return;
  throw new WorkflowError(
    "invalid-reference",
    `${node.id} is always: true, so it can start when "${read[1]}" never ran; it cannot read ${read.join(".")}`,
    scope + node.id,
  );
};

const checkUntil = (node: LoopNode, scope: string): void => {
  const readsNodes = collectExpressionPaths(node, scope, [node.until]).some(
    ([root]) => root === "nodes",
  );
  if (!isWholeExpression(node.until) || readsNodes) {
    throw new WorkflowError(
      "invalid-reference",
      `${node.id}: until may read only inputs and iteration`,
      scope + node.id,
    );
  }
};

const compileChildren = (node: WorkflowNode, scope: string, inLoop: boolean): WorkflowNode => {
  const prefix = `${scope}${node.id}.`;
  if (node.type === "loop") {
    checkUntil(node, scope);
    return { ...node, nodes: validateScope(node.nodes, prefix, true) };
  }
  if (node.type === "parallel") {
    return { ...node, nodes: validateScope(node.nodes, prefix, inLoop, false) };
  }
  if (node.type === "group") return { ...node, nodes: validateScope(node.nodes, prefix, inLoop) };
  if (node.type !== "switch") return node;
  checkCases(node, scope);
  return {
    ...node,
    cases: node.cases.map((c) => ({
      ...c,
      nodes: validateScope(c.nodes, `${prefix}${c.id}.`, inLoop),
    })),
    ...(node.default === undefined
      ? {}
      : { default: validateScope(node.default, `${prefix}default.`, inLoop) }),
  };
};

function validateScope(
  nodes: readonly WorkflowNode[],
  scope: string,
  inLoop = false,
  ordered = true,
): WorkflowNode[] {
  checkIds(nodes, scope);
  for (const node of nodes) checkSingleExpressions(node, scope);
  checkReferences(nodes, scope, inLoop, ordered);
  return nodes.map((node) => compileChildren(node, scope, inLoop));
}

const readWorkflow = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkflowError("missing-workflow", `cannot read workflow ${path}: ${reason}`, path);
  }
};

export const readWorkflowFile = async (path: string): Promise<Workflow> =>
  parseWorkflow(await readWorkflow(path));

export type ListedWorkflow = Readonly<{
  name: string;
  description: string;
  // what yok run takes: a shipped workflow's name, or a project file's path from the repo root
  workflow: string;
  path: string;
  steps: number;
  // inputs a run cannot start without
  required: readonly string[];
}>;
export type WorkflowList = Readonly<{
  workflows: readonly ListedWorkflow[];
  warnings: readonly string[];
}>;

const readListed = async (path: string, workflow: string): Promise<Result<ListedWorkflow>> => {
  try {
    const { description, nodes, inputs } = await readWorkflowFile(path);
    const required = Object.entries(inputs ?? {}).flatMap(([key, input]) =>
      input.required === true ? [key] : [],
    );
    const name = basename(path, extname(path));
    const about = { description: description ?? "", steps: listStepPaths(nodes).length, required };
    return { ok: true, value: { name, workflow, path, ...about } };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `${basename(path)} is left out: ${why}` };
  }
};

const listWorkflowsIn = async (
  dir: string,
  nameForRun: (path: string) => string,
): Promise<readonly Result<ListedWorkflow>[]> => {
  const files = (await readdir(dir)).filter((file) => /\.ya?ml$/.test(file)).sort();
  return Promise.all(
    files.map((file) => join(dir, file)).map((path) => readListed(path, nameForRun(path))),
  );
};

// The project's workflow folder and the root its files are named from; null when it has none.
export const findProjectWorkflows = async (
  cwd: string,
): Promise<Result<Readonly<{ root: string; dir: string }> | null>> => {
  const checkout = await loadProjectConfig(null, cwd);
  if (!checkout.ok) return checkout;
  const dir = projectWorkflowsDir(checkout.value);
  if (dir === null) return { ok: true, value: null };
  if (!existsSync(dir)) return { ok: false, error: `workflowPath ${dir} does not exist` };
  return { ok: true, value: { root: checkout.value.root, dir } };
};

// The workflow behind a chat; the Chats page starts it, never a person or an agent by its name.
export const CHAT_WORKFLOW = "chat";

// yok's own workflows, then the project's. What cannot be read becomes a warning, so one broken
// file or config never hides the rest.
export const listWorkflows = async (cwd: string): Promise<WorkflowList> => {
  const shipped = (
    await listWorkflowsIn(yokWorkflowsDir(), (path) => basename(path, extname(path)))
  ).filter((found) => !found.ok || found.value.name !== CHAT_WORKFLOW);
  const project = await findProjectWorkflows(cwd);
  const folder = project.ok ? project.value : null;
  const listed =
    folder === null ? [] : await listWorkflowsIn(folder.dir, (path) => relative(folder.root, path));
  const read = [...shipped, ...listed];
  return {
    workflows: read.flatMap((found) => (found.ok ? [found.value] : [])),
    warnings: [
      ...(project.ok ? [] : [project.error]),
      ...read.flatMap((found) => (found.ok ? [] : [found.error])),
    ],
  };
};

const MAX_INCLUDE_DEPTH = 8;
const MAX_EXPANDED_NODES = 1000;

// chain is the include path so far, used to stop cycles and deep nesting.
type Compiling = Readonly<{
  chain: readonly string[];
  cwd: string;
  parents: readonly string[];
  config: CheckoutConfig;
}>;

const resolveOutputSchema = async (
  ref: Readonly<{ module?: string | undefined; zodSchema: string }>,
  cwd: string,
  location: string,
): Promise<z.ZodType> => {
  if (ref.module === undefined) {
    if (ref.zodSchema === "Json") return z.json();
    throw new WorkflowError("missing-schema", `${location}: output.module is required`, location);
  }
  const loaded = await importModule(ref.module, cwd);
  const registry = z.record(z.string(), z.unknown()).safeParse(loaded.schemas);
  const schema = registry.success ? registry.data[ref.zodSchema] : undefined;
  if (schema instanceof z.ZodType) return schema;
  throw new WorkflowError(
    "missing-schema",
    `${location}: ${ref.module} has no schemas["${ref.zodSchema}"]`,
    location,
  );
};

const loadPlanStage = async (ref: string, at: Compiling): Promise<PlanStage> => {
  const skill = await loadSkill(ref, { root: at.cwd, config: at.config });
  if (!skill.ok) throw new WorkflowError("missing-stage", `stage ${ref}: ${skill.error}`, ref);
  const { dir, frontmatter } = skill.value;
  const { outputs, produces = [] } = frontmatter;
  if (outputs !== undefined && outputs.module === undefined) {
    throw new WorkflowError("missing-schema", `stage ${ref}: outputs.module is required`, ref);
  }
  const output =
    outputs?.module === undefined
      ? undefined
      : {
          name: outputs.schema,
          schema: await resolveOutputSchema(
            { module: outputs.module, zodSchema: outputs.schema },
            dir,
            `stage ${ref}`,
          ),
        };
  const skillPath = join(dir, "SKILL.md");
  return {
    ref,
    name: skill.value.name,
    skill: skillPath,
    tier: frontmatter.tier,
    mode: frontmatter.mode,
    consumes: frontmatter.consumes ?? [],
    produces,
    variables: frontmatter.variables,
    summary: frontmatter.summary,
    ...(output === undefined ? {} : { output }),
    verifiers: await loadVerifiers(frontmatter.verifiers, dir),
    requires: frontmatter.requires,
  };
};

// A stage node sets only the variables its skill declares, and every one the skill gives no default.
const checkVariables = (node: AgentNode, stage: PlanStage): void => {
  const set = node.variables ?? {};
  const unknown = Object.keys(set).find((name) => own(stage.variables, name) === undefined);
  if (unknown !== undefined) {
    const known = Object.keys(stage.variables).join(", ") || "none";
    throw new WorkflowError(
      "schema",
      `${node.id}: stage ${stage.ref} has no variable "${unknown}"; it has: ${known}`,
      node.id,
    );
  }
  const unset = Object.keys(stage.variables).find(
    (name) => stage.variables[name]?.default === undefined && own(set, name) === undefined,
  );
  if (unset !== undefined) {
    throw new WorkflowError(
      "schema",
      `${node.id}: stage ${stage.ref} needs variable "${unset}", which has no default; set it in variables`,
      node.id,
    );
  }
};

const compileInclude = async (node: IncludeNode, at: Compiling): Promise<WorkflowPlan> => {
  if (at.chain.length > MAX_INCLUDE_DEPTH) {
    const chain = at.chain.join(" -> ");
    throw new WorkflowError(
      "include-limit",
      `includes nest deeper than ${MAX_INCLUDE_DEPTH}: ${chain}`,
    );
  }
  const found = findWorkflowPath(node.workflow, at.cwd, at.config);
  if (!found.ok) {
    throw new WorkflowError("missing-workflow", `${node.id}: ${found.error}`, node.workflow);
  }
  const included = found.value;
  if (at.chain.includes(included)) {
    const cycle = [...at.chain, included].join(" -> ");
    throw new WorkflowError("include-recursion", `include cycle: ${cycle}`, node.workflow);
  }
  const parents = [...at.parents, node.id];
  return compileFile(included, { ...at, chain: [...at.chain, included], parents });
};

const compileNodes = (nodes: readonly WorkflowNode[], at: Compiling): Promise<PlanNode[]> =>
  Promise.all(nodes.map((node) => compileNode(node, at)));

async function compileNode(node: WorkflowNode, at: Compiling): Promise<PlanNode> {
  const placed = { parents: at.parents };
  const inside: Compiling = { ...at, parents: [...at.parents, node.id] };
  if (node.type === "include") return { ...node, ...placed, plan: await compileInclude(node, at) };
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") {
    return { ...node, ...placed, nodes: await compileNodes(node.nodes, inside) };
  }
  if (node.type === "agent") {
    const { stage, ...rest } = node;
    if (stage === undefined) {
      const outputSchema =
        node.output === undefined
          ? undefined
          : await resolveOutputSchema(node.output, at.cwd, node.id);
      return { ...rest, ...placed, outputSchema };
    }
    if (node.output !== undefined) {
      throw new WorkflowError(
        "schema",
        `${node.id}: stage output schema is declared in SKILL.md; remove the node output override`,
        node.id,
      );
    }
    const loaded = await loadPlanStage(stage, at);
    checkVariables(node, loaded);
    return { ...rest, ...placed, stage: loaded };
  }
  if (node.type === "exec") {
    const outputSchema =
      node.output === undefined
        ? undefined
        : await resolveOutputSchema(node.output, at.cwd, node.id);
    return { ...node, ...placed, outputSchema };
  }
  if (node.type !== "switch") return { ...node, ...placed };
  const { cases, default: fallback, ...rest } = node;
  const compiled = await Promise.all(
    cases.map(async (c) => ({ ...c, nodes: await compileNodes(c.nodes, inside) })),
  );
  if (fallback === undefined) return { ...rest, ...placed, cases: compiled };
  return { ...rest, ...placed, cases: compiled, default: await compileNodes(fallback, inside) };
}

// Every case of a switch counts, since compile can't know which one runs.
const listChildren = (node: PlanNode): readonly (readonly PlanNode[])[] => {
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") {
    return [node.nodes];
  }
  if (node.type === "include") return [node.plan.nodes];
  if (node.type !== "switch") return [];
  return [...node.cases.map((c) => c.nodes), ...(node.default === undefined ? [] : [node.default])];
};

const countNodes = (nodes: readonly PlanNode[]): number =>
  nodes.reduce(
    (total, node) =>
      total +
      1 +
      listChildren(node)
        .map(countNodes)
        .reduce((a, b) => a + b, 0),
    0,
  );

// An included workflow's checks, and the tools each stage requires.
const doctorOf = (nodes: readonly PlanNode[]): readonly DoctorDeclaration[] =>
  nodes.flatMap((node) => {
    if (node.type === "include") return node.plan.doctor;
    if (node.type === "agent") return node.stage?.requires ?? [];
    return listChildren(node).flatMap(doctorOf);
  });

// First seen wins, so the top workflow's checks lead.
const uniqueDeclarations = (
  declarations: readonly DoctorDeclaration[],
): readonly DoctorDeclaration[] => {
  const seen = new Map(declarations.map((d) => [JSON.stringify([d.check, d.key, d.fix]), d]));
  return [...seen.values()];
};

const checkTrigger = (workflow: Workflow): void => {
  if (workflow.trigger === undefined) return;
  // An unattended run needs its permission mode. Codex launches with no sandbox or approvals, so it
  // must not run unattended from a trigger.
  if (workflow.agent !== "claude") {
    throw new WorkflowError(
      "schema",
      "trigger: a trigger runs its workflow unattended in permissionMode, which only agent: claude supports",
      "trigger",
    );
  }
  try {
    resolveWorkflowInputs(workflow.inputs, workflow.trigger.inputs);
  } catch (error) {
    if (!(error instanceof WorkflowError)) throw error;
    throw new WorkflowError("input", `trigger.${error.message}`, "trigger.inputs", {
      cause: error,
    });
  }
};

async function compileFile(path: string, at: Compiling): Promise<WorkflowPlan> {
  const workflow = await readWorkflowFile(path);
  checkTrigger(workflow);
  const nodes = await compileNodes(validateScope(workflow.nodes, ""), at);
  const size = countNodes(nodes);
  if (size > MAX_EXPANDED_NODES) {
    throw new WorkflowError("include-limit", `${path} expands to ${size} nodes`, path);
  }
  const doctor = uniqueDeclarations([...workflow.doctor, ...doctorOf(nodes)]);
  return Object.freeze({
    name: workflow.name,
    agent: workflow.agent,
    tiers: workflow.tiers,
    policies: workflow.policies,
    env: workflow.env,
    envFile: workflow.envFile,
    systemPrompt: workflow.systemPrompt,
    mcpServers: workflow.mcpServers,
    inputs: workflow.inputs,
    doctor,
    notifier: workflow.notifier,
    trigger: workflow.trigger,
    nodes,
  });
}

const guaranteedInScope = (
  nodes: readonly PlanNode[],
  guaranteedOnly: boolean,
): readonly string[] => {
  const artifacts = new Set<string>();
  for (const node of nodes) {
    const canSkip =
      (node.type !== "switch" && node.when !== undefined) ||
      (node.type === "switch" && node.default === undefined);
    if (canSkip) continue;
    for (const artifact of listProducedArtifacts(node, guaranteedOnly)) artifacts.add(artifact);
  }
  return [...artifacts];
};

// A node that allows failure guarantees no artifact.
function listProducedArtifacts(node: PlanNode, guaranteedOnly = false): readonly string[] {
  if (guaranteedOnly && node.allowFailure) return [];
  if (node.type === "agent") {
    return (node.stage?.produces ?? [])
      .filter((produced) => !guaranteedOnly || !produced.optional)
      .map((produced) => produced.artifact);
  }
  if (node.type === "switch") {
    const branches = [
      ...node.cases.map((branch) => branch.nodes),
      ...(node.default === undefined ? [] : [node.default]),
    ];
    const [first, ...rest] = branches.map((branch) => guaranteedInScope(branch, guaranteedOnly));
    return first?.filter((artifact) => rest.every((branch) => branch.includes(artifact))) ?? [];
  }
  if (node.type === "include") return guaranteedInScope(node.plan.nodes, guaranteedOnly);
  if (node.type === "loop" || node.type === "parallel" || node.type === "group") {
    return guaranteedInScope(node.nodes, guaranteedOnly);
  }
  return [];
}

const explainMissing = (nodes: readonly PlanNode[], artifact: string): string => {
  const makers = nodes.filter((n) => listProducedArtifacts(n).includes(artifact));
  if (makers.length === 0) return "no node in this scope produces it";
  if (makers.every((maker) => !listProducedArtifacts(maker, true).includes(artifact))) {
    return "every producer declares it optional or sets allowFailure; mark the consume optional or require production";
  }
  return `move ${makers.map((n) => n.id).join(" or ")} above it, outside any parallel it shares`;
};

const describeMissing = (
  nodes: readonly PlanNode[],
  node: PlanNode,
  artifact: string,
  underAlways: boolean,
): string => {
  const needs = `${node.id} needs artifact "${artifact}"`;
  if (!underAlways && !node.always) {
    return `${needs}, but no node above it produces it; ${explainMissing(nodes, artifact)}`;
  }
  const why = node.always ? "it is always: true" : "it is inside an always: true node";
  return `${needs}, which may never be written before it starts: ${why}, so it can start after its producers failed or never ran; mark the consume optional`;
};

// Every artifact a stage needs must come from a node above it in its list, directly or through its
// container, so it is written before the stage starts. An `always` node can start after those
// producers failed or never ran, so it and everything inside it count none of them.
const checkArtifacts = (
  nodes: readonly PlanNode[],
  written: ReadonlySet<string>,
  scope: string,
  underAlways = false,
  ordered = true,
): void => {
  nodes.forEach((node, index) => {
    const always = underAlways || node.always;
    const deps = ordered ? nodes.slice(0, index) : [];
    const before = node.always
      ? written
      : new Set([...written, ...deps.flatMap((dep) => listProducedArtifacts(dep, true))]);
    const stage = node.type === "agent" ? node.stage : undefined;
    const missing = stage?.consumes.find((c) => !c.optional && !before.has(c.artifact));
    if (missing !== undefined) {
      throw new WorkflowError(
        "missing-artifact",
        scope + describeMissing(nodes, node, missing.artifact, underAlways),
        scope + node.id,
      );
    }
    for (const children of listChildren(node)) {
      checkArtifacts(children, before, `${scope}${node.id}.`, always, node.type !== "parallel");
    }
  });
};

// Workflow and stage paths resolve against cwd. Without a config, no project extension applies.
export type CompileOptions = Readonly<{ cwd?: string; config?: CheckoutConfig }>;

export const compileWorkflow = async (
  path: string,
  options: CompileOptions = {},
): Promise<WorkflowPlan> => {
  const cwd = resolve(options.cwd ?? process.cwd());
  const absolute = resolve(cwd, path);
  const config = options.config ?? noProjectConfig(cwd);
  const plan = await compileFile(absolute, { chain: [absolute], cwd, parents: [], config });
  checkArtifacts(plan.nodes, new Set(), "");
  return plan;
};

// An explicit config file must load. A broken checkout config is the doctor's to report, so
// compile goes on without it, as `yok run` does.
export const compileWithProjectConfig = async (
  path: string,
  cwd: string,
  configFile: string | null,
): Promise<WorkflowPlan> => {
  const config = await loadProjectConfig(configFile, cwd);
  if (!config.ok && configFile !== null) throw new Error(config.error);
  return compileWorkflow(path, config.ok ? { cwd, config: config.value } : { cwd });
};

// The workflow `orchestrate init` copied into the run's folder, compiled with the run's config.
export const compileRunWorkflow = (
  run: Readonly<{ cwd: string; name: string }>,
  config: CheckoutConfig,
): Promise<WorkflowPlan> =>
  compileWorkflow(join(runDirOf(run.cwd, run.name), "workflow.yaml"), { cwd: run.cwd, config });

const planStages = (nodes: readonly PlanNode[]): readonly PlanStage[] =>
  nodes.flatMap((node): readonly PlanStage[] => {
    if (node.type !== "agent") return listChildren(node).flatMap(planStages);
    return node.stage === undefined ? [] : [node.stage];
  });

// Each stage of the run's workflow by name, for findSkill's run scope.
export const runStageDirs = async (
  run: Readonly<{ cwd: string; name: string }>,
  config: CheckoutConfig,
): Promise<Readonly<Record<string, string>>> => {
  const plan = await compileRunWorkflow(run, config);
  return Object.fromEntries(
    planStages(plan.nodes).map((stage) => [stage.name, dirname(stage.skill)]),
  );
};

type Located = Readonly<{ node: PlanNode; path: string }>;

// Every node of the plan with its dotted path, a container before its children.
const listLocated = (nodes: readonly PlanNode[]): readonly Located[] =>
  nodes.flatMap((node) => [
    { node, path: nodePath(node.parents, node.id) },
    ...listChildren(node).flatMap(listLocated),
  ]);

const stringsIn = (value: JsonValue): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
};

// The reads in a node's expressions that would fail on a skipped node, each as the path of the
// node read and the text of the read. A loop's until reads its own body through iteration.nodes.
const listUnguardedReads = ({
  node,
  path,
}: Located): readonly Readonly<{ target: string; text: string }>[] =>
  [...expressionFields(node), ...(node.type === "loop" ? [node.until] : [])]
    .flatMap(stringsIn)
    .flatMap(findUnguardedReads)
    .map((read) => ({
      target: [...(read.iteration ? [path] : node.parents), ...read.ids].join("."),
      text: `${read.iteration ? "iteration.nodes" : "nodes"}.${read.ids.join(".nodes.")}.${read.field}`,
    }));

const explainSkip = (
  plan: WorkflowPlan,
  path: string,
  skipped: readonly string[],
): string | undefined => {
  const located = listLocated(plan.nodes);
  const target = located.find((entry) => entry.path === path);
  if (target === undefined) {
    const ids = plan.nodes.map((node) => node.id).join(", ");
    return `${plan.name} has no stage "${path}"; name it by its id, or by the container ids around it (prep.baseline). Its top-level ids: ${ids}`;
  }
  const isInside = (other: string) => other === path || other.startsWith(`${path}.`);
  const locked = located.find((entry) => isInside(entry.path) && !entry.node.skippable);
  if (locked !== undefined) {
    return `${locked.path} is skippable: false, so ${path} cannot be skipped`;
  }
  // Nodes inside any path of the request never run, so their reads and needs do not count.
  const willRun = (entry: Located) =>
    !skipped.some((p) => entry.path === p || entry.path.startsWith(`${p}.`));
  const outside = located.filter(willRun);
  const reader = outside
    .flatMap((entry) => listUnguardedReads(entry).map((read) => ({ ...read, by: entry.path })))
    .find((read) => isInside(read.target));
  if (reader !== undefined) {
    return `cannot skip ${path}: ${reader.by} reads ${reader.text} without checking its status first or falling back with ??`;
  }
  // Every non-optional consume counts, even when another stage also writes the artifact: that
  // over-refuses a rare case, but a skip never leaves a later stage blocked mid-run.
  const written = listProducedArtifacts(target.node, true);
  const needer = outside
    .flatMap(({ node, path: by }) =>
      node.type === "agent"
        ? (node.stage?.consumes ?? [])
            .filter((c) => !c.optional && written.includes(c.artifact))
            .map((c) => ({ by, artifact: c.artifact }))
        : [],
    )
    .at(0);
  if (needer === undefined) return undefined;
  return `cannot skip ${path}: ${needer.by} needs artifact "${needer.artifact}", which ${path} writes`;
};

// The first reason one of `paths` cannot be skipped in this plan; undefined when all can.
export const checkSkips = (plan: WorkflowPlan, paths: readonly string[]): string | undefined =>
  paths.map((path) => explainSkip(plan, path, paths)).find((why) => why !== undefined);

// A broken checkout config is the doctor's to report, so compile goes on without it; a config
// file the caller named must load.
export const compilePlan = async (
  path: string,
  cwd: string,
  configFile: string | null,
): Promise<Result<WorkflowPlan>> => {
  const config = await loadProjectConfig(configFile, cwd);
  if (!config.ok && configFile !== null) return config;
  const options = config.ok ? { cwd, config: config.value } : { cwd };
  try {
    return { ok: true, value: await compileWorkflow(path, options) };
  } catch (error) {
    if (error instanceof WorkflowError) {
      return { ok: false, error: `${error.code}: ${error.message}` };
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
};
