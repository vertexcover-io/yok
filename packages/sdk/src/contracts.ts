import { isAbsolute } from "node:path";
import * as z from "zod";
import { AgentTypeSchema, EffortSchema } from "./agent.ts";
import { SavedPoliciesSchema } from "./policies.ts";

export const NonEmptyStringSchema = z.string().min(1);
export const NameSchema = z.string().regex(/^[a-z][a-zA-Z0-9]*$/, "Expected a camelCase name");

export const TierModelSchema = z.strictObject({
  model: NonEmptyStringSchema,
  effort: EffortSchema.optional(),
});
export type TierModel = z.infer<typeof TierModelSchema>;
// The model and effort out of a wider object (a request, an applied event). The inferred return
// has no `effort: undefined`, which launch options and event payloads reject.
export const pickTierModel = ({ model, effort }: TierModel) => ({
  model,
  ...(effort === undefined ? {} : { effort }),
});
// The model and effort a session launches with; none leaves the agent's defaults.
export const tierLaunch = (tier: TierModel | null) => (tier === null ? {} : pickTierModel(tier));
// A run's merged tiers, resolved by the server at launch: the model each tier runs on and the
// tier it launches on.
export const ResolvedTiersSchema = z.strictObject({
  default: NameSchema,
  models: z.record(NameSchema, TierModelSchema),
});
export type ResolvedTiers = z.infer<typeof ResolvedTiersSchema>;
export const SessionRefSchema = z.strictObject({
  agent: AgentTypeSchema,
  sessionId: NonEmptyStringSchema,
});
export const SlugSchema = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const SkillNameSchema = z
  .string()
  .regex(/^(?:[a-z][a-z0-9-]*:)?[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const JsonObjectSchema = z.record(z.string(), z.json());
export const AbsolutePathSchema = NonEmptyStringSchema.refine(
  isAbsolute,
  "Expected an absolute path",
);
export const isNormalizedRelativePath = (value: string): boolean =>
  !value.startsWith("/") &&
  !/^[A-Za-z]:/.test(value) &&
  !value.includes("\\") &&
  value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
// Whether a path names a group of files: a * in its last part and in no folder's.
export const isGroupPattern = (value: string): boolean => /^[^*]*\*[^/]*$/.test(value);
const RunPathSchema = NonEmptyStringSchema.refine(
  isNormalizedRelativePath,
  "Expected a normalized path relative to the run folder",
);
const ArtifactPathSchema = RunPathSchema.refine(
  (value) => value.startsWith("artifacts/"),
  "Artifact paths must be inside artifacts/",
);

// type says what the artifact is (plan, pr-description, pull-request); produces and consumes match
// on it. In one step a path names one file, or with a * in its last part the files of one folder as a
// group, such as every screenshot. title is what the run page calls it, and internal folds it away.
export const FileArtifactSchema = z.strictObject({
  type: SlugSchema,
  path: ArtifactPathSchema.refine(
    (path) => !path.includes("*") || isGroupPattern(path),
    "a path may have a * only in its file name, such as artifacts/phases/*",
  ),
  title: NonEmptyStringSchema.exactOptional(),
  internal: z.literal(true).exactOptional(),
});
// A link to something outside the run, such as a pull request. name says which one: the repo, or the
// type again when there is only one.
export const LinkArtifactSchema = z.strictObject({
  type: SlugSchema,
  name: NonEmptyStringSchema,
  url: z.url({ protocol: /^https$/ }),
});

type RawObject = Record<string, unknown>;
const isRawObject = (value: unknown): value is RawObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Up to v0.0.33 a file had a name, which nothing but its step read, and a group was { type: "files",
// name, files }. Stored states and events, and agents that began under that yok, still hold both.
export const fromOlderArtifact = (raw: unknown): unknown => {
  if (!isRawObject(raw)) return raw;
  const { name, files, ...artifact } = raw;
  if (files !== undefined) return { ...artifact, path: files, title: name };
  return "path" in raw ? artifact : raw;
};
export const ArtifactRefSchema = z.preprocess(
  fromOlderArtifact,
  z.union([FileArtifactSchema, LinkArtifactSchema]),
);

// The single files among a step's artifacts: no link, and no group.
export const listFilePaths = (
  artifacts: readonly z.infer<typeof ArtifactRefSchema>[],
): readonly string[] =>
  artifacts.flatMap((artifact) =>
    "path" in artifact && !isGroupPattern(artifact.path) ? [artifact.path] : [],
  );

export const TokenUsageSchema = z.strictObject({
  input: z.int().nonnegative(),
  output: z.int().nonnegative(),
  cachedInput: z.int().nonnegative().optional(),
  cachedOutput: z.int().nonnegative().optional(),
});

// How the session runs an agent node: itself, or by handing it whole to a subagent.
export const AgentModeSchema = z.enum(["inline", "subagent"]);

export const AgentStateSchema = z.strictObject({
  agent: NonEmptyStringSchema,
  // null when the run cannot switch models and has no tiers, so the model is unknown
  tier: NonEmptyStringSchema.nullable(),
  model: NonEmptyStringSchema.nullable(),
  // missing when the tier names none, and in runs of older versions
  effort: EffortSchema.optional(),
  sessionId: NonEmptyStringSchema.nullable(),
  tokens: TokenUsageSchema.nullable(),
});

export const AskedQuestionSchema = z.strictObject({
  question: NonEmptyStringSchema,
  header: z.string().optional(),
  options: z.array(z.string()),
  // what each option means, in the order of options; "" for one the agent did not describe
  descriptions: z.array(z.string()).exactOptional(),
  multiSelect: z.boolean().exactOptional(),
});
export type AskedQuestion = z.infer<typeof AskedQuestionSchema>;

// What can end a wait from outside the run's session.
export const TriggerKindSchema = z.enum(["pull-request"]);
export type TriggerKind = z.infer<typeof TriggerKindSchema>;

export const AnsweredQuestionSchema = z.strictObject({
  question: NonEmptyStringSchema,
  answer: z.string(),
  notes: z.string().optional(),
});
export type AnsweredQuestion = z.infer<typeof AnsweredQuestionSchema>;

// A run an agent asks to have started. project is a registered project's name, and name, when the
// agent chose one, is what the run will be called.
export const StartRunRequestSchema = z.strictObject({
  workflow: NonEmptyStringSchema,
  project: NonEmptyStringSchema,
  prompt: NonEmptyStringSchema,
  name: SlugSchema.optional(),
});
export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

// Why a running run waits on the person. node is the step that was running, when one was.
const blockerFields = { node: NonEmptyStringSchema.optional(), since: z.iso.datetime() };
export const BlockerSchema = z.discriminatedUnion("reason", [
  z.strictObject({
    ...blockerFields,
    reason: z.literal("question"),
    details: z.strictObject({
      questions: z.array(AskedQuestionSchema).min(1),
      toolUseId: NonEmptyStringSchema.optional(),
      // the hook process that takes an answer sent to yok, and when it began to wait
      waiting: z.strictObject({ pid: z.int().positive(), since: z.iso.datetime() }).optional(),
      // what was sent to the agent, which has not confirmed it yet
      submitted: z
        .strictObject({
          answers: z.array(AnsweredQuestionSchema).min(1),
          userId: NonEmptyStringSchema.optional(),
          // yok sent these itself, as nobody had answered for this many minutes
          autoAfterMinutes: z.int().positive().optional(),
          at: z.iso.datetime(),
        })
        .optional(),
      // when the waiting hook handed those answers to the agent
      delivered: z.strictObject({ at: z.iso.datetime() }).optional(),
    }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("usage-limit"),
    details: z.strictObject({ resumeAt: z.iso.datetime() }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("stuck"),
    details: z.strictObject({ message: z.string().nullable() }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("agent-error"),
    details: z.strictObject({ error: NonEmptyStringSchema, message: z.string().nullable() }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("api-error"),
    details: z.strictObject({ error: NonEmptyStringSchema, resumeAt: z.iso.datetime() }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("trigger"),
    details: z.strictObject({ trigger: TriggerKindSchema, nodeRunId: NonEmptyStringSchema }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("approval"),
    details: z.strictObject({ nodeRunId: NonEmptyStringSchema, file: ArtifactPathSchema }),
  }),
  z.strictObject({
    ...blockerFields,
    reason: z.literal("run-request"),
    details: StartRunRequestSchema,
  }),
]);
export type Blocker = z.infer<typeof BlockerSchema>;

export const LayoutSchema = z.enum(["mono", "multi"]);
export const NodeTypeSchema = z.enum([
  "exec",
  "wait",
  "agent",
  "context",
  "loop",
  "switch",
  "include",
  "parallel",
  "group",
]);

export const ERROR_MESSAGE_LIMIT = 500;
export const ErrorSchema = z.strictObject({
  kind: z.string(),
  message: z.string().max(ERROR_MESSAGE_LIMIT),
  stack: z.string().optional(),
});
const FailedOutputSchema = ErrorSchema.omit({ stack: true });

// Why the engine skipped a node, with the values it decided on, so a reader need not re-evaluate.
export const SkipOutputSchema = z.discriminatedUnion("reason", [
  z.strictObject({
    reason: z.literal("when-false"),
    proof: z.strictObject({ expression: NonEmptyStringSchema, value: z.literal(false) }),
  }),
  z.strictObject({
    reason: z.literal("dependency-skipped"),
    proof: z.strictObject({ dependencies: z.array(NonEmptyStringSchema).min(1) }),
  }),
  z.strictObject({
    reason: z.literal("no-matching-case"),
    proof: z.strictObject({ expression: NonEmptyStringSchema, value: z.json() }),
  }),
  z.strictObject({
    reason: z.literal("user-skipped"),
    proof: z.strictObject({ path: NonEmptyStringSchema }),
  }),
]);

// What a context step ends with: the action it took, or why the action did not happen.
export const ContextOutputSchema = z.discriminatedUnion("applied", [
  z.strictObject({
    action: z.enum(["new", "compact"]),
    applied: z.literal(true),
    sessionId: NonEmptyStringSchema,
  }),
  z.strictObject({
    action: z.enum(["new", "compact"]),
    applied: z.literal(false),
    reason: NonEmptyStringSchema,
  }),
]);
export type ContextOutput = z.infer<typeof ContextOutputSchema>;

// A node's current run: the run's state is the graph as it stands now, not its history (that is
// the event log). A container holds its children in `nodes`, keyed by the ids workflow.yaml
// gives them; a loop holds only its current pass, numbered by `iteration`, with the
// last finished pass's result in `output`.
const NodeRunFieldsSchema = z.strictObject({
  nodeRunId: NonEmptyStringSchema,
  nodeType: NodeTypeSchema,
  status: z.enum(["running", "completed", "failed", "skipped", "cancelled", "interrupted"]),
  startedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  artifacts: z.array(ArtifactRefSchema),
  input: z.json().optional(),
  output: z.json().optional(),
  // one sentence for people about what the node did; the notifier posts it when the node ends
  summary: NonEmptyStringSchema.optional(),
  // whether the node posts its lines to the run's thread
  notify: z.boolean().optional(),
  branch: NonEmptyStringSchema.optional(),
  iteration: z.int().positive().optional(),
  stage: SlugSchema.optional(),
  agentState: AgentStateSchema.optional(),
  // an agent node: whether the session runs it itself or in a background subagent
  mode: AgentModeSchema.optional(),
});

// `nodes` is spelled out because the type contains itself. zod's getter pattern infers it under
// TypeScript 5.9, but TypeScript 7 types it as unknown in every package that imports the sdk.
export type NodeRun = z.infer<typeof NodeRunFieldsSchema> & {
  nodes?: Record<string, NodeRun> | undefined;
};

export const NodeRunSchema: z.ZodType<NodeRun> = NodeRunFieldsSchema.extend({
  nodes: z.lazy(() => z.record(NonEmptyStringSchema, NodeRunSchema)).optional(),
}).superRefine((run, context) => {
  if (run.stage !== undefined && run.agentState === undefined) {
    context.addIssue({
      code: "custom",
      path: ["agentState"],
      message: "A stage step needs its agentState",
    });
  }
  if (run.status === "skipped" && !SkipOutputSchema.safeParse(run.output).success) {
    context.addIssue({ code: "custom", path: ["output"], message: "A skipped run needs a reason" });
  }
  if (run.status === "failed" && !FailedOutputSchema.safeParse(run.output).success) {
    context.addIssue({ code: "custom", path: ["output"], message: "A failed run needs its error" });
  }
});

export const ShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "Expected a full commit SHA");

export const MergeMethodSchema = z.enum(["merge", "squash", "rebase"]);
export type MergeMethod = z.infer<typeof MergeMethodSchema>;

// What an artifact.updated event carries: an artifacts row of the run and the metadata that
// replaces whatever the row held.
export const ArtifactUpdateSchema = z.strictObject({
  artifactId: NonEmptyStringSchema,
  metadata: JsonObjectSchema,
});

// A pull-request row's metadata holds its repo (OWNER/NAME on the git host) from the start, and
// the commits the run page's PR tab diffs once the tab was shown.
export const PullRequestRepoSchema = z.object({ repo: NonEmptyStringSchema });
export const PullRequestCommitsSchema = z.object({ mergeBase: ShaSchema, head: ShaSchema });

export const GitStateSchema = z.strictObject({
  branch: NonEmptyStringSchema,
  baseBranch: NonEmptyStringSchema,
  startSha: NonEmptyStringSchema,
  pr: z.strictObject({ id: NonEmptyStringSchema, url: z.url() }).optional(),
});

export const RepositorySchema = z.strictObject({
  path: NonEmptyStringSchema,
  // OWNER/NAME on the git host; missing when origin is on no known host, and on older runs
  repo: NonEmptyStringSchema.optional(),
  git: GitStateSchema,
});

export const WorkspaceSchema = z.strictObject({
  type: LayoutSchema,
  path: NonEmptyStringSchema,
  repositories: z
    .record(SlugSchema, RepositorySchema)
    .refine(
      (repositories) => Object.keys(repositories).length > 0,
      "At least one repository is required",
    ),
});

export const TicketSchema = z.record(NonEmptyStringSchema, z.json());
export const NotificationSchema = z.record(NonEmptyStringSchema, z.json());

// One thing a stage hands the fix stage: qa's bugs and code-review's findings both extend this shape.
export const FixRequestSchema = z.strictObject({
  id: NonEmptyStringSchema,
  // file is relative to the repo's checkout; repo names that repo in a multi-repo workspace
  repo: NonEmptyStringSchema.optional(),
  file: NonEmptyStringSchema.refine(
    isNormalizedRelativePath,
    "Expected a path relative to the repo",
  ).optional(),
  line: z.int().positive().optional(),
  summary: NonEmptyStringSchema,
  trigger: NonEmptyStringSchema,
  hint: NonEmptyStringSchema,
  severity: z.enum(["Critical", "High", "Medium", "Low"]).optional(),
  size: z.enum(["small", "medium", "large"]).optional(),
  askUser: z.boolean().optional(),
});

// What the fix stage did with one fix request, in artifacts/fixes/SOURCE-ROUND.json. When the request
// had askUser, decision is the user's answer, or assumption is what the stage took as given because
// nobody answered in time.
const fixResultBase = {
  id: NonEmptyStringSchema,
  decision: NonEmptyStringSchema.optional(),
  assumption: NonEmptyStringSchema.optional(),
};
export const FixResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...fixResultBase, status: z.literal("closed"), commit: NonEmptyStringSchema }),
  z.strictObject({ ...fixResultBase, status: z.literal("left"), reason: NonEmptyStringSchema }),
]);
export const FixResultsSchema = z
  .array(FixResultSchema)
  .refine((items) => new Set(items.map((item) => item.id)).size === items.length, {
    message: "each id appears once",
  });

export const WorkflowRefSchema = z.strictObject({
  name: SlugSchema,
  path: RunPathSchema,
});

export const EventTypeSchema = z
  .string()
  .refine(
    (value) =>
      /^(workflow|artifact|hooks|workspace|forge|learning|agent|orchestrate|notification|subscriber|policy)(\.[a-z][a-z0-9_-]*)+$/.test(
        value,
      ) ||
      /^stage\.[a-z][a-z0-9-]*\.[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/.test(value) ||
      /^custom\.[a-z][a-z0-9-]*\.[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/.test(value),
    "Unknown event namespace or invalid event name",
  );

// Frozen from the config at init, so later config edits never change which handlers a run uses.
export const EventHandlerRefSchema = z.strictObject({
  module: AbsolutePathSchema,
  handler: NonEmptyStringSchema,
});
export const EventHandlerRefsSchema = z.record(EventTypeSchema, z.array(EventHandlerRefSchema));

const subscriberFields = {
  name: SlugSchema,
  // awaited before the append returns; false runs it in a detached runner
  blocking: z.boolean(),
  timeoutSeconds: z.int().positive(),
};

// A module the running program serves itself, such as the built-in notifier: it has no file on
// disk, so it is a name, never a path.
export const BuiltinModuleSchema = z.string().regex(/^yok:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);

// One subscriber as init froze it: a module's export, or a shell command that reads the subscriber
// input as JSON on stdin. Paths are absolute by then; a built-in module keeps its yok: name.
export const SubscriberRefSchema = z.union([
  z.strictObject({
    ...subscriberFields,
    module: z.union([AbsolutePathSchema, BuiltinModuleSchema]),
    handler: NonEmptyStringSchema,
  }),
  z.strictObject({ ...subscriberFields, command: NonEmptyStringSchema, cwd: AbsolutePathSchema }),
]);
export const SubscriberRefsSchema = z.record(EventTypeSchema, z.array(SubscriberRefSchema));

// With interaction off, the step that may ask the person one AskUserQuestion call now, and why.
export const QuestionGateSchema = z.strictObject({
  nodeRunId: NonEmptyStringSchema,
  reason: NonEmptyStringSchema,
});

// Who closed a chat's agent: the person, or yok to make room for another chat. The run goes on.
export const AgentCloserSchema = z.enum(["person", "yok"]);

export const StateSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    lastEventSeq: z.int().nonnegative(),
    runId: NonEmptyStringSchema,
    runName: SlugSchema,
    runDir: AbsolutePathSchema,
    version: NonEmptyStringSchema,
    workflow: WorkflowRefSchema,
    input: JsonObjectSchema,
    scope: z.null(),
    startedAt: z.iso.datetime(),
    completedAt: z.iso.datetime().nullable(),
    status: z.enum(["running", "blocked", "completed", "failed", "cancelled"]),
    // what the run waits on, oldest first; non-empty exactly while status is "blocked"
    blockers: z.array(BlockerSchema).default([]),
    workspace: WorkspaceSchema,
    ticket: TicketSchema.optional(),
    notification: NotificationSchema.optional(),
    nodeRuns: z.record(NonEmptyStringSchema, NodeRunSchema),
    // The Stop hook's last check. blockStreak: times in a row it sent the agent back at this spot.
    // seq: that check's own event; with no progress after it, the agent is still at that spot.
    stopHook: z
      .strictObject({ blockStreak: z.int().nonnegative(), seq: z.int().positive() })
      .optional(),
    // agent sessions working on the run now; a context node's new session replaces the old one
    activeSessions: z.array(SessionRefSchema).default([]),
    // Written once by init; null when the run's agent has no tiers.
    tiers: ResolvedTiersSchema.nullable(),
    // Written once by init from the registry entry. Absent in runs saved before policies; read it
    // with readPolicies, which gives those runs the defaults.
    policies: SavedPoliciesSchema.optional(),
    // the node paths a person asked to skip: from `yok run --skip`, then `yok orchestrate skip`
    skips: z.array(NonEmptyStringSchema).optional(),
    // the files a run with interaction off approved with no one to review them
    autoApproved: z.array(ArtifactPathSchema).optional(),
    questionAllowed: QuestionGateSchema.optional(),
    closedBy: AgentCloserSchema.optional(),
    custom: JsonObjectSchema.optional(),
    eventHandlers: EventHandlerRefsSchema.default({}),
    subscribers: SubscriberRefsSchema.default({}),
    // Set by init: the config file (null = the default config) and the folder its paths resolve
    // against. Optional because older runs lack it; they search their checkout instead.
    config: z
      .strictObject({ path: AbsolutePathSchema.nullable(), root: AbsolutePathSchema })
      .optional(),
  })
  .superRefine((state, context) => {
    if ((state.status === "blocked") !== state.blockers.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["blockers"],
        message: "A blocked run has at least one blocker, and only a blocked run has any",
      });
    }
  });

// A blocked run is still going: its agent is mid-step, waiting on the person or a limit.
export const isRunLive = (
  status: z.infer<typeof StateSchema>["status"],
): status is "running" | "blocked" => status === "running" || status === "blocked";

export const EventSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    seq: z.int().positive(),
    id: NonEmptyStringSchema,
    ts: z.iso.datetime(),
    type: EventTypeSchema,
    source: NonEmptyStringSchema,
    runId: NonEmptyStringSchema,
    nodeId: NonEmptyStringSchema.optional(),
    nodeRunId: NonEmptyStringSchema.optional(),
    stage: SlugSchema.optional(),
    payload: z.json(),
  })
  .superRefine((event, context) => {
    if ((event.nodeId === undefined) !== (event.nodeRunId === undefined)) {
      context.addIssue({
        code: "custom",
        path: ["nodeRunId"],
        message: "Node IDs must appear together",
      });
    }
    if (event.stage !== undefined && event.nodeId === undefined) {
      context.addIssue({ code: "custom", path: ["stage"], message: "A stage needs node IDs" });
    }
    const isStageEvent = event.type.startsWith("stage.");
    if (isStageEvent && (event.stage !== event.type.split(".")[1] || event.nodeId === undefined)) {
      context.addIssue({
        code: "custom",
        path: ["stage"],
        message: "Stage events need matching stage and node IDs",
      });
    }
  });

export type JsonValue = z.infer<z.ZodJSONSchema>;
export type JsonObject = z.infer<typeof JsonObjectSchema>;
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;
export type FileArtifact = z.infer<typeof FileArtifactSchema>;
export type LinkArtifact = z.infer<typeof LinkArtifactSchema>;
export type Layout = z.infer<typeof LayoutSchema>;
export type SkipOutput = z.infer<typeof SkipOutputSchema>;

export type TokenUsage = z.infer<typeof TokenUsageSchema>;
export type AgentState = z.infer<typeof AgentStateSchema>;
export type GitState = z.infer<typeof GitStateSchema>;
export type Repository = z.infer<typeof RepositorySchema>;
export type Workspace = z.infer<typeof WorkspaceSchema>;
export type PullRequestCommits = z.infer<typeof PullRequestCommitsSchema>;
export type Ticket = z.infer<typeof TicketSchema>;
export type Notification = z.infer<typeof NotificationSchema>;
export type FixRequest = z.infer<typeof FixRequestSchema>;
export type FixResult = z.infer<typeof FixResultSchema>;
export type WorkflowRef = z.infer<typeof WorkflowRefSchema>;
export type EventHandlerRef = z.infer<typeof EventHandlerRefSchema>;
export type EventHandlerRefs = z.infer<typeof EventHandlerRefsSchema>;
export type SubscriberRef = z.infer<typeof SubscriberRefSchema>;
export type SubscriberRefs = z.infer<typeof SubscriberRefsSchema>;
export type State = z.infer<typeof StateSchema>;

const withoutAwaitedFiles = (nodeRuns: unknown): unknown => {
  if (!isRawObject(nodeRuns)) return nodeRuns;
  return Object.fromEntries(
    Object.entries(nodeRuns).map(([id, run]) => {
      if (!isRawObject(run)) return [id, run];
      const { awaitingApproval: _, nodes, ...rest } = run;
      return [id, nodes === undefined ? rest : { ...rest, nodes: withoutAwaitedFiles(nodes) }];
    }),
  );
};

// One approval blocker per step run still running with an awaited file, nested steps included.
const awaitedApprovals = (
  nodeRuns: unknown,
  parents: readonly string[],
  runStartedAt: unknown,
): readonly RawObject[] => {
  if (!isRawObject(nodeRuns)) return [];
  return Object.entries(nodeRuns).flatMap(([id, run]) => {
    if (!isRawObject(run)) return [];
    const path = [...parents, id];
    const waits = run.status === "running" && typeof run.awaitingApproval === "string";
    const own = waits
      ? [
          {
            reason: "approval",
            node: path.join("."),
            since: typeof run.startedAt === "string" ? run.startedAt : runStartedAt,
            details: { nodeRunId: run.nodeRunId, file: run.awaitingApproval },
          },
        ]
      : [];
    return [...own, ...awaitedApprovals(run.nodes, path, runStartedAt)];
  });
};

// Older yoks stored a state in other shapes: until blockers became a list, its one blocker under
// `blocker`; from v0.0.10 to v0.0.22, a step waiting for approval as `awaitingApproval` on its
// node run, with the run still running. Both become entries of blockers, approvals first.
const fromOlderYok = (raw: unknown): unknown => {
  if (!isRawObject(raw)) return raw;
  const { blocker, ...state } = raw;
  const live = state.status === "running" || state.status === "blocked";
  const approvals = live ? awaitedApprovals(state.nodeRuns, [], state.startedAt) : [];
  const blockers = [
    ...approvals,
    ...(blocker === undefined ? [] : [blocker]),
    ...(Array.isArray(state.blockers) ? state.blockers : []),
  ];
  const status = approvals.length > 0 ? "blocked" : state.status;
  return { ...state, status, blockers, nodeRuns: withoutAwaitedFiles(state.nodeRuns) };
};

// Every read of a state saved as JSON: the runs table, or an old run folder's state.json.
export const parseStoredState = (raw: unknown): State => StateSchema.parse(fromOlderYok(raw));
export type Event = z.infer<typeof EventSchema>;

export type Result<T, E = string> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const parseJson = (text: string): Result<unknown> => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: "invalid JSON" };
  }
};
