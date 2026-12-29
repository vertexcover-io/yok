import {
  AgentTypeSchema,
  EnvLayerSchema,
  JsonObjectSchema,
  type JsonValue,
  McpServersSchema,
  NameSchema,
  NodeTypeSchema,
  NonEmptyStringSchema,
  type Notifier,
  NotifierSchema,
  PermissionModeSchema,
  type PolicyLayer,
  PolicyLayerSchema,
  type ProcessRecord,
  ProcessRecordSchema,
  type Samskara,
  SamskaraSchema,
  SubscribersSchema,
  SystemPromptSettingSchema,
  type TiersConfig,
  TiersConfigSchema,
} from "@yok/sdk";
import { AgentModeSchema, PullRequestSettingsSchema, TriggerKindSchema } from "@yok/sdk/internal";
import { Cron } from "croner";
import { parse } from "yaml";
import { z } from "zod";
import type { ArtifactDeclaration, ProducedArtifact, ProducedFiles, Stage } from "../stage.ts";

export const NodeIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, "ids may use letters, digits, _ and - only")
  .refine((id) => !["__proto__", "prototype", "constructor"].includes(id), "id is reserved");

const ExpressionSchema = z.string().regex(/^\{\{.*\}\}$/s, 'must be one quoted "{{ expression }}"');

export const ScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const RetrySchema = z.strictObject({
  maxAttempts: z.number().int().min(1),
  delayMs: z.number().int().min(0).optional(),
});

const baseFields = {
  id: NodeIdSchema,
  input: z.json(),
  allowFailure: z.boolean().default(false),
  // starts even after an earlier node in its scope failed
  always: z.boolean().default(false),
  // false refuses `yok run --skip` and `yok orchestrate skip` for this node and its containers
  skippable: z.boolean().default(true),
};

const guardedFields = { ...baseFields, when: ExpressionSchema.optional() };

// A container with no input hands its children the inputs it sees; one with input replaces them.
const containerFields = { ...guardedFields, input: z.json().optional() };

const leafFields = {
  ...guardedFields,
  // false keeps the node out of the run's Slack thread
  notify: z.boolean().default(true),
  cwd: NonEmptyStringSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
  retry: RetrySchema.optional(),
};

// Json is the built-in schema for any JSON value; every other schema is an export of `module`.
const OutputSchemaRefSchema = z
  .strictObject({ module: NonEmptyStringSchema.optional(), zodSchema: NonEmptyStringSchema })
  .refine((ref) => ref.module !== undefined || ref.zodSchema === "Json", {
    path: ["module"],
    message: "output.module is required unless zodSchema is Json",
  });

export const ExecNodeSchema = z
  .strictObject({
    ...leafFields,
    type: NodeTypeSchema.extract(["exec"]),
    mode: z.enum(["inline", "background"]).default("inline"),
    runtime: z.enum(["sh", "bun"]).optional(),
    script: NonEmptyStringSchema.optional(),
    module: NonEmptyStringSchema.optional(),
    functionName: NonEmptyStringSchema.optional(),
    output: OutputSchemaRefSchema.optional(),
    // the line the thread shows when the node ends, e.g. "Lint found {{ nodes.lint.output.errors }} errors"
    summary: NonEmptyStringSchema.optional(),
  })
  .superRefine((node, ctx) => {
    const scriptKeys = [node.runtime, node.script].filter((v) => v !== undefined).length;
    const moduleKeys = [node.module, node.functionName].filter((v) => v !== undefined).length;
    const isScript = scriptKeys === 2 && moduleKeys === 0;
    const isModule = moduleKeys === 2 && scriptKeys === 0;
    if (!isScript && !isModule) {
      ctx.addIssue({
        code: "custom",
        message: "exec needs runtime + script, or module + functionName",
      });
    }
  });

// A setting checked as the config checks it but kept as written, since a saved plan is compiled
// again.
const keepAsWritten = (setting: z.ZodType) =>
  z.string().superRefine((text, ctx) => {
    for (const { message } of setting.safeParse(text).error?.issues ?? []) {
      ctx.addIssue({ code: "custom", message });
    }
  });

export const WaitNodeSchema = z
  .strictObject({
    ...guardedFields,
    input: z.json().default(null),
    type: NodeTypeSchema.extract(["wait"]),
    durationMs: z.number().int().positive().optional(),
    // what ends the wait from outside the session, in place of a set time
    trigger: TriggerKindSchema.optional(),
    checkEvery: keepAsWritten(PullRequestSettingsSchema.shape.checkEvery).optional(),
    waitAfterComment: keepAsWritten(PullRequestSettingsSchema.shape.waitAfterComment).optional(),
  })
  .refine((node) => (node.durationMs === undefined) !== (node.trigger === undefined), {
    message: "wait needs durationMs or trigger, not both",
  })
  .refine(
    (node) =>
      node.trigger !== undefined ||
      (node.checkEvery === undefined && node.waitAfterComment === undefined),
    { message: "checkEvery and waitAfterComment need trigger" },
  );

// A step that gives the agent a fresh context: `new` replaces its session with a new one in the
// same pane, `compact` compacts the session it has, steered by `prompt` when given. It takes no
// input.
export const ContextNodeSchema = z
  .strictObject({
    ...guardedFields,
    input: z.json().default(null),
    type: NodeTypeSchema.extract(["context"]),
    action: z.enum(["new", "compact"]),
    prompt: NonEmptyStringSchema.optional(),
  })
  .superRefine((node, ctx) => {
    if (node.action === "new" && node.prompt !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: "prompt steers a compact; a new session takes none",
      });
    }
  });

const SwitchCaseFieldsSchema = z.strictObject({ id: NodeIdSchema, value: ScalarSchema });

const SwitchNodeFieldsSchema = z.strictObject({
  ...baseFields,
  input: z.json().optional(),
  type: NodeTypeSchema.extract(["switch"]),
  expression: ExpressionSchema,
});

export type SwitchCase = z.infer<typeof SwitchCaseFieldsSchema> & { nodes: WorkflowNode[] };
export type SwitchNode = z.infer<typeof SwitchNodeFieldsSchema> & {
  cases: SwitchCase[];
  default?: WorkflowNode[] | undefined;
};

export const IncludeNodeSchema = z.strictObject({
  ...containerFields,
  type: NodeTypeSchema.extract(["include"]),
  workflow: NonEmptyStringSchema,
});

const LoopNodeFieldsSchema = z.strictObject({
  ...containerFields,
  type: NodeTypeSchema.extract(["loop"]),
  until: ExpressionSchema,
  maxIterations: z.number().int().min(1).max(1000),
});

export type LoopNode = z.infer<typeof LoopNodeFieldsSchema> & { nodes: WorkflowNode[] };

const ParallelNodeFieldsSchema = z.strictObject({
  ...containerFields,
  type: NodeTypeSchema.extract(["parallel"]),
});
export type ParallelNode = z.infer<typeof ParallelNodeFieldsSchema> & { nodes: WorkflowNode[] };

const GroupNodeFieldsSchema = z.strictObject({
  ...containerFields,
  type: NodeTypeSchema.extract(["group"]),
});
export type GroupNode = z.infer<typeof GroupNodeFieldsSchema> & { nodes: WorkflowNode[] };

export const AgentNodeSchema = z
  .strictObject({
    ...leafFields,
    type: NodeTypeSchema.extract(["agent"]),
    // over the stage's SKILL.md mode; with neither, the node runs inline
    mode: AgentModeSchema.optional(),
    stage: NonEmptyStringSchema.optional(),
    prompt: NonEmptyStringSchema.optional(),
    output: OutputSchemaRefSchema.optional(),
    variables: z.record(z.string(), z.string()).optional(),
    // over the stage's SKILL.md tier; with neither, the node runs on the run's default tier
    tier: NameSchema.optional(),
  })
  .superRefine((node, ctx) => {
    if (node.stage === undefined && node.prompt === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: "agent needs a prompt when it has no stage",
      });
    }
    if (node.stage === undefined && node.variables !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["variables"],
        message: "only a stage node sets variables",
      });
    }
  });

export type WorkflowNode =
  | ExecNode
  | AgentNode
  | ContextNode
  | SwitchNode
  | IncludeNode
  | LoopNode
  | WaitNode
  | ParallelNode
  | GroupNode;

export const NodeSchema: z.ZodType<WorkflowNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    ExecNodeSchema,
    AgentNodeSchema,
    ContextNodeSchema,
    SwitchNodeSchema,
    IncludeNodeSchema,
    LoopNodeSchema,
    WaitNodeSchema,
    ParallelNodeSchema,
    GroupNodeSchema,
  ]),
);

const LoopNodeSchema = LoopNodeFieldsSchema.extend({ nodes: z.array(NodeSchema).min(1) });

const ParallelNodeSchema = ParallelNodeFieldsSchema.extend({ nodes: z.array(NodeSchema).min(1) });

const GroupNodeSchema = GroupNodeFieldsSchema.extend({ nodes: z.array(NodeSchema).min(1) });

const SwitchCaseSchema = SwitchCaseFieldsSchema.extend({ nodes: z.array(NodeSchema).min(1) });

export const SwitchNodeSchema = SwitchNodeFieldsSchema.extend({
  cases: z.array(SwitchCaseSchema).min(1),
  default: z.array(NodeSchema).min(1).optional(),
});

const InputDeclarationSchema = z.strictObject({
  type: z.enum(["string", "number", "boolean", "object", "array"]),
  required: z.boolean().default(false),
  default: z.json().optional(),
});

// Advice for the user, never a command the doctor runs.
export const DoctorDeclarationSchema = z.strictObject({
  check: z.enum(["env", "binary", "package", "file"]),
  key: NonEmptyStringSchema,
  fix: NonEmptyStringSchema,
});

// Only the agents that have a provider; AgentTypeSchema also lists ones that do not.
export const WorkflowAgentSchema = AgentTypeSchema.extract(["claude", "codex", "pi"]);
export type WorkflowAgent = z.infer<typeof WorkflowAgentSchema>;

const succeeds = (attempt: () => boolean): boolean => {
  try {
    return attempt();
  } catch {
    return false;
  }
};

// Five fields, no seconds: the scheduler fires at most once a minute. A pattern with no next
// run (February 30) would never fire, so it is refused here rather than stored.
export const CronSchema = z
  .string()
  .refine(
    (pattern) =>
      succeeds(() => new Cron(pattern, { mode: "5-part", paused: true }).nextRun() !== null),
    "must be a 5-part cron expression that fires, like 0 9 * * 1-5",
  );

export const TimeZoneSchema = z
  .string()
  .refine(
    (zone) => succeeds(() => new Intl.DateTimeFormat("en-US", { timeZone: zone }) !== null),
    "must be an IANA time zone, like Asia/Kolkata",
  );

export const TriggerBlockSchema = z.strictObject({
  cron: CronSchema,
  // the server's own zone when left out
  timezone: TimeZoneSchema.optional(),
  // a firing has nobody to answer a permission menu
  permissionMode: PermissionModeSchema.default("auto"),
  inputs: JsonObjectSchema.default({}),
});
export type TriggerBlock = z.infer<typeof TriggerBlockSchema>;

export const WorkflowSchema = z.strictObject({
  name: NonEmptyStringSchema,
  // one line on what the workflow is for, shown by `yok orchestrate workflows`
  description: z.string().optional(),
  version: z.union([z.string(), z.number()]).optional(),
  agent: WorkflowAgentSchema.default("claude"),
  // over the yok's and the config's agents.AGENT.tiers, for this workflow's agent. Only the
  // top workflow's apply; an included one's are ignored.
  tiers: TiersConfigSchema.default({}),
  // over the config's policies; `yok run --NAME VALUE` overrides these. Only the top workflow's
  // apply; an included one's are ignored.
  policies: PolicyLayerSchema.default({}),
  // set in every agent session of the run, over the config's; envFile is relative to the folder
  // the run starts in (the repo root). Only the top workflow's apply; an included one's are ignored.
  ...EnvLayerSchema.shape,
  // over the config's, and none skips the config's; file is relative to the folder the run starts
  // in. Only the top workflow's applies; an included one's is ignored.
  systemPrompt: z.union([z.literal("none"), SystemPromptSettingSchema]).optional(),
  // joined by name over the config's, this entry winning a clash. Only the top workflow's apply.
  mcpServers: McpServersSchema.optional(),
  doctor: z.array(DoctorDeclarationSchema).default([]),
  inputs: z.record(NodeIdSchema, InputDeclarationSchema).default({}),
  subscribers: SubscribersSchema,
  notifier: NotifierSchema.optional(),
  samskara: SamskaraSchema.optional(),
  // the cron schedule `yok trigger add` registers; only the top workflow's applies
  trigger: TriggerBlockSchema.optional(),
  nodes: z.array(NodeSchema).min(1),
});

export const FailureKindSchema = z.enum([
  "exit",
  "timeout",
  "resolution",
  "validation",
  "exception",
  "exhausted",
  // a container the engine stopped because a node beside it failed; retry reopens it
  "drained",
  // a stage stopped because only a person can answer; it stops the run even under allowFailure
  "needs-input",
]);

export const WorkflowErrorCodeSchema = z.enum([
  "yaml",
  "schema",
  "duplicate-id",
  "invalid-expression",
  "invalid-reference",
  "input",
  "missing-module",
  "load-failed",
  "missing-export",
  "missing-workflow",
  "include-recursion",
  "include-limit",
  "missing-schema",
  "missing-stage",
  "missing-artifact",
]);

// How one exec, wait or agent node ended, as orchestrate exec and done record it. A script's
// process record goes to the event log only; output is the value the run's state keeps.
export const WorkflowCompileErrorSchema = z.strictObject({
  kind: z.literal("compile"),
  retryable: z.literal(false),
  code: WorkflowErrorCodeSchema,
  path: z.string(),
  message: z.string(),
});

export type WorkflowCompileError = z.infer<typeof WorkflowCompileErrorSchema>;

// How one exec, wait or agent node ended, as orchestrate exec and done record it.
export const NodeRecordSchema = z.object({
  path: z.string(),
  type: NodeTypeSchema,
  status: z.enum(["completed", "failed"]),
  output: z.json().optional(),
  summary: NonEmptyStringSchema.optional(),
  process: ProcessRecordSchema.optional(),
  attempts: z.number().int().min(1),
  error: z
    .object({ kind: FailureKindSchema, message: z.string(), stack: z.string().optional() })
    .optional(),
});

export type Workflow = z.infer<typeof WorkflowSchema>;
export type DoctorDeclaration = z.infer<typeof DoctorDeclarationSchema>;
export type InputDeclarations = Workflow["inputs"];
export type ExecNode = z.infer<typeof ExecNodeSchema>;
export type WaitNode = z.infer<typeof WaitNodeSchema>;
export type IncludeNode = z.infer<typeof IncludeNodeSchema>;
export type AgentNode = z.infer<typeof AgentNodeSchema>;
export type ContextNode = z.infer<typeof ContextNodeSchema>;
export type FailureKind = z.infer<typeof FailureKindSchema>;
export type WorkflowErrorCode = z.infer<typeof WorkflowErrorCodeSchema>;
export type NodeRecord = z.infer<typeof NodeRecordSchema>;

// A verifier as compile loads it: its function already imported, or the script to run.
export type PlanVerifier = Readonly<{ id: string; args: JsonValue; timeoutMs: number }> &
  (
    | Readonly<{ kind: "function"; fn: WorkflowFunction }>
    | Readonly<{ kind: "script"; runtime: "sh" | "bun"; script: string }>
  );

// A stage as compile loads it: the text the workflow wrote, the skill's name, where its SKILL.md
// is, the artifacts it needs and writes, its verifiers, and the variables it takes.
export type PlanStage = Readonly<{
  ref: string;
  name: string;
  skill: string;
  // the SKILL.md tier, which the node's own tier overrides; see pickNodeTier
  tier?: string | undefined;
  // the SKILL.md mode, which the node's own mode overrides; see pickNodeMode
  mode: Stage["mode"];
  consumes: readonly ArtifactDeclaration[];
  produces: readonly ProducedArtifact[];
  // groups of files yok lists as the stage ends, which the agent does not hand in
  producedFiles: readonly ProducedFiles[];
  variables: Stage["variables"];
  // what the stage's summary at done must cover, when its SKILL.md says
  summary?: string | undefined;
  // The schema the stage's SKILL.md names for its output; without one, its output is plain text.
  output?: Readonly<{ name: string; schema: z.ZodType }>;
  verifiers: readonly PlanVerifier[];
  requires: Stage["requires"];
}>;

// Compiled nodes carry what they need: the ids of the containers around them (the path to their
// entry in the run's state), a stage node its loaded SKILL.md, an include node the workflow it
// includes, and the other containers their compiled children.
export type PlanExecNode = ExecNode & {
  readonly parents: readonly string[];
  outputSchema?: z.ZodType | undefined;
};
export type PlanWaitNode = WaitNode & {
  readonly parents: readonly string[];
};
export type PlanContextNode = ContextNode & {
  readonly parents: readonly string[];
};
export type PlanAgentNode = Omit<AgentNode, "stage"> & {
  readonly parents: readonly string[];
  stage?: PlanStage;
  outputSchema?: z.ZodType | undefined;
};
export type PlanIncludeNode = IncludeNode & {
  readonly parents: readonly string[];
  plan: WorkflowPlan;
};
export type PlanLoopNode = Omit<LoopNode, "nodes"> & {
  readonly parents: readonly string[];
  nodes: PlanNode[];
};
export type PlanSwitchCase = Omit<SwitchCase, "nodes"> & { nodes: PlanNode[] };
export type PlanSwitchNode = Omit<SwitchNode, "cases" | "default"> & {
  readonly parents: readonly string[];
  cases: PlanSwitchCase[];
  default?: PlanNode[] | undefined;
};
export type PlanParallelNode = Omit<ParallelNode, "nodes"> & {
  readonly parents: readonly string[];
  nodes: PlanNode[];
};
export type PlanGroupNode = Omit<GroupNode, "nodes"> & {
  readonly parents: readonly string[];
  nodes: PlanNode[];
};
export type PlanNode =
  | PlanExecNode
  | PlanWaitNode
  | PlanAgentNode
  | PlanContextNode
  | PlanIncludeNode
  | PlanLoopNode
  | PlanSwitchNode
  | PlanParallelNode
  | PlanGroupNode;

export type WorkflowPlan = Readonly<{
  name: string;
  agent: WorkflowAgent;
  tiers: TiersConfig;
  policies: PolicyLayer;
  env: Readonly<Record<string, string>>;
  envFile?: string | undefined;
  systemPrompt?: Workflow["systemPrompt"];
  mcpServers?: Workflow["mcpServers"];
  inputs: InputDeclarations;
  doctor: readonly DoctorDeclaration[];
  // the workflow's own block; pickNotifier weighs it against the config's
  notifier: Notifier | undefined;
  // the workflow's own block; it replaces the config's whole
  samskara: Samskara | undefined;
  trigger: TriggerBlock | undefined;
  nodes: readonly PlanNode[];
}>;

export type NodeContext = Readonly<{
  path: string;
  cwd: string;
  attempt: number;
  signal: AbortSignal;
}>;

export type WorkflowFunction = (
  input: JsonValue,
  context: NodeContext,
) => JsonValue | Promise<JsonValue>;

export class WorkflowError extends Error {
  constructor(
    readonly code: WorkflowErrorCode,
    message: string,
    readonly path = "",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkflowError";
  }
}

export class NodeFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly process?: ProcessRecord,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NodeFailure";
  }
}

// A value given as text (`yok run --input yok=true`) is read as YAML, as a file would read it;
// text that is not YAML stays text and fails the type check with the usual message.
const fromText = (schema: z.ZodType<JsonValue>): z.ZodType<JsonValue> =>
  z.preprocess((value) => {
    if (typeof value !== "string") return value;
    try {
      return parse(value);
    } catch {
      return value;
    }
  }, schema) as z.ZodType<JsonValue>;

const INPUT_TYPES: Record<InputDeclarations[string]["type"], z.ZodType<JsonValue>> = {
  string: z.string(),
  number: fromText(z.number()),
  boolean: fromText(z.boolean()),
  object: fromText(z.record(z.string(), z.json())),
  array: fromText(z.array(z.json())),
};

// The workflow's inputs with their defaults filled in; an input that breaks its declaration throws.
export const resolveWorkflowInputs = (
  declarations: InputDeclarations,
  given: Readonly<Record<string, JsonValue>>,
): Record<string, JsonValue> => {
  const fields = Object.entries(declarations).map(([name, declaration]) => {
    const base = INPUT_TYPES[declaration.type];
    if (declaration.default !== undefined) return [name, base.prefault(declaration.default)];
    return [name, declaration.required ? base : base.optional()];
  });
  const parsed = z.strictObject(Object.fromEntries(fields)).safeParse(given);
  if (parsed.success) return parsed.data as Record<string, JsonValue>;
  const [issue] = parsed.error.issues;
  const where =
    issue === undefined || issue.path.length === 0 ? "inputs" : `inputs.${issue.path.join(".")}`;
  throw new WorkflowError("input", `${where}: ${issue?.message ?? "invalid inputs"}`);
};

// The dotted path of every step a person counts, in written order. A group or a parallel only
// orders its steps, so they stand in its place; a loop is one step, whatever its rounds hold.
export const listStepPaths = (
  nodes: readonly WorkflowNode[],
  parents: readonly string[] = [],
): readonly string[] =>
  nodes.flatMap((node) => {
    const path = [...parents, node.id];
    return node.type === "group" || node.type === "parallel"
      ? listStepPaths(node.nodes, path)
      : [path.join(".")];
  });
