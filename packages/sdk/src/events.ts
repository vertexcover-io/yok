import { join } from "node:path";
import * as z from "zod";
import { AgentTypeSchema } from "./agent.ts";
import {
  AbsolutePathSchema,
  AgentCloserSchema,
  AgentModeSchema,
  AgentStateSchema,
  AnsweredQuestionSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  ArtifactUpdateSchema,
  AskedQuestionSchema,
  type Blocker,
  BlockerSchema,
  ERROR_MESSAGE_LIMIT,
  ErrorSchema,
  type Event,
  EventSchema,
  EventTypeSchema,
  FileArtifactSchema,
  isRunLive,
  JsonObjectSchema,
  type JsonValue,
  LayoutSchema,
  LinkArtifactSchema,
  MergeMethodSchema,
  type NodeRun,
  NodeTypeSchema,
  NonEmptyStringSchema,
  pickTierModel,
  QuestionGateSchema,
  type ResolvedTiers,
  type Result,
  SessionRefSchema,
  ShaSchema,
  SkipOutputSchema,
  SlugSchema,
  StartRunRequestSchema,
  type State,
  type TierModel,
  TierModelSchema,
  TriggerKindSchema,
} from "./contracts.ts";
import { PoliciesSchema } from "./policies.ts";
import type { EventHandler, EventHandlers } from "./state.ts";
import { VerifierRunSchema } from "./verifier.ts";

// The thrown error's own stack says where it broke; a wrapper's stack only says who caught it.
export const stackOf = (error: Error): string | undefined =>
  error.cause instanceof Error ? error.cause.stack : error.stack;

// Built without an undefined stack key, so the error stays a JSON value an event payload can carry.
export const eventError = (kind: string, message: string, stack: string | undefined) => {
  const error = { kind, message: message.slice(0, ERROR_MESSAGE_LIMIT) };
  return stack === undefined ? error : { ...error, stack };
};
export type EventError = ReturnType<typeof eventError>;
const attempts = z.int().nonnegative();
// The ids of the loops, switches and includes a node sits inside, outermost first. Top-level nodes
// leave it out. State is a tree keyed by node ids, so this says where in the tree the node goes.
const placement = { parents: z.array(NonEmptyStringSchema).min(1).optional() };

// Each event family adds the top-level fields its events must carry; other envelope
// fields pass through, since EventSchema checks them when the store appends.
const nodeEvent = <P extends z.ZodType>(payload: P) =>
  z.object({ nodeId: NonEmptyStringSchema, nodeRunId: NonEmptyStringSchema, payload });

export const NodeStartedEvent = nodeEvent(
  z.strictObject({
    nodeType: NodeTypeSchema,
    input: z.json().optional(),
    branch: NonEmptyStringSchema.optional(),
    notify: z.boolean().optional(),
    stage: SlugSchema.optional(),
    agentState: AgentStateSchema.optional(),
    // an agent node: whether the session runs it itself or in a background subagent
    mode: AgentModeSchema.optional(),
    ...placement,
  }),
);
// A script's process record stays in the event log; the run's state keeps only the node's output value.
export const ProcessRecordSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  exitCode: z.int(),
});
export type ProcessRecord = z.infer<typeof ProcessRecordSchema>;

const endFields = { nodeType: NodeTypeSchema, attempts, ...placement };

// Keyed by how the node ended; each payload refuses the fields another ending carries.
const nodeEndedEvents = {
  completed: nodeEvent(
    z.strictObject({
      ...endFields,
      output: z.json().optional(),
      summary: NonEmptyStringSchema.optional(),
      process: ProcessRecordSchema.optional(),
      artifacts: z.array(ArtifactRefSchema).optional(),
      // the session the node ran in, which a detached subscriber cannot read off the later state
      session: SessionRefSchema.optional(),
    }),
  ),
  failed: nodeEvent(
    z.strictObject({ ...endFields, error: ErrorSchema, process: ProcessRecordSchema.optional() }),
  ),
  skipped: nodeEvent(z.strictObject({ ...endFields, skip: SkipOutputSchema })),
  cancelled: nodeEvent(z.strictObject({ ...endFields, error: ErrorSchema.optional() })),
  // the session working on the node died; next starts the node again
  interrupted: nodeEvent(z.strictObject(endFields)),
};

// A failed node that retry reopens. `previous` is what a loop's failed pass read as
// iteration.previous: the failure replaced the loop's output with its error.
export const NodeRetriedEvent = nodeEvent(
  z.strictObject({ ...endFields, previous: z.json().optional() }),
);

// A loop starting its next pass: the pass number, and the result of the pass that just ended.
export const NodeIteratedEvent = nodeEvent(
  z.strictObject({
    nodeType: NodeTypeSchema,
    iteration: z.int().min(2),
    output: z.json(),
    ...placement,
  }),
);

export const WorkflowStartedEvent = z.object({
  payload: z.strictObject({
    workflow: SlugSchema,
    inputs: JsonObjectSchema,
    activeSessions: z.array(SessionRefSchema).optional(),
  }),
});

export const WorkflowEndedEvent = z.object({ payload: z.strictObject({}) });

export const WorkflowSkipAddedEvent = z.object({
  payload: z.strictObject({ path: NonEmptyStringSchema }),
});

// Why the Stop hook answered as it did. node-not-done, next-not-run and unanswered-stop send the
// agent back to work; the rest let the turn end.
export const StopReasonSchema = z.enum([
  "run-finished",
  "user-chat",
  "max-blocks-reached",
  "node-not-done",
  "next-not-run",
  "unanswered-stop",
  "context-node",
  "model-switch",
  "awaiting-approval",
  "trigger-wait",
  "background-task",
  "chat",
]);
export type StopReason = z.infer<typeof StopReasonSchema>;

// nodeRunId rides in the payload: the envelope's nodeRunId needs a nodeId beside it.
export const StopCalledEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    // null when the hook did not need the transcript, or could not read it
    touchedRun: z.boolean().nullable(),
    decision: z.enum(["allow", "continue"]),
    reason: StopReasonSchema,
    blockStreak: z.int().nonnegative(),
    // the text the agent was sent back with
    message: z.string().optional(),
    nodeRunId: NonEmptyStringSchema.optional(),
    // tool calls in the session's transcript at this check, when the hook read it
    toolCalls: z.int().nonnegative().optional(),
  }),
});

export const SessionStartCalledEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    // why the session started: startup, clear, compact or resume
    source: NonEmptyStringSchema,
  }),
});

export const PreToolUseCalledEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    // the agent's own name for the tool, e.g. Bash or Write
    tool: NonEmptyStringSchema,
    // the registered handler that answered, e.g. record-guard or bash-antipatterns
    handler: NonEmptyStringSchema,
    decision: z.enum(["allow", "deny"]),
    // the text the agent was refused with
    message: z.string().optional(),
    path: z.string().optional(),
  }),
});

// The helper began a context node's action: for `new`, the session id it is starting; for
// `compact`, the session it is compacting. The SessionStart hook matches against it.
export const ContextStartedEvent = z.object({
  payload: z.strictObject({
    nodeRunId: NonEmptyStringSchema,
    action: z.enum(["new", "compact"]),
    sessionId: NonEmptyStringSchema,
  }),
});

// A context node's new session took over from the old one, so it replaces it in activeSessions.
export const SessionReplacedEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    previousSessionId: NonEmptyStringSchema,
    sessionId: NonEmptyStringSchema,
  }),
});

// next asks for the model a stage's tier maps to; node is the stage's path (nodePath).
const ModelRequestSchema = TierModelSchema.extend({ node: NonEmptyStringSchema });
export const ModelRequestedEvent = z.object({ payload: ModelRequestSchema });

// The helper switched the session to the model of request requestSeq, or says why it could not.
const ModelAnswerSchema = ModelRequestSchema.extend({ requestSeq: z.int().positive() });
export const ModelAppliedEvent = z.object({
  payload: z.discriminatedUnion("applied", [
    ModelAnswerSchema.extend({ applied: z.literal(true) }),
    ModelAnswerSchema.extend({ applied: z.literal(false), reason: NonEmptyStringSchema }),
  ]),
});

// The agent hit its plan's usage limit; message is its error text, which may name the reset time.
export const LimitReachedEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    error: NonEmptyStringSchema,
    message: z.string().optional(),
  }),
});

// from: where the reset time was read.
export const LimitWaitingEvent = z.object({
  payload: z.strictObject({
    sessionId: NonEmptyStringSchema,
    limitEventId: NonEmptyStringSchema,
    resumeAt: z.iso.datetime(),
    from: z.enum(["message", "screen", "fallback"]),
  }),
});

export const LimitResumedEvent = z.object({
  payload: z.strictObject({ sessionId: NonEmptyStringSchema, limitEventId: NonEmptyStringSchema }),
});

// The agent's turn ended on an API error that may pass, such as a dropped connection.
// progressed: the agent called a tool after the last message it was sent, read from its transcript;
// absent where the hook could not tell.
export const ApiErrorReachedEvent = z.object({
  payload: LimitReachedEvent.shape.payload.extend({ progressed: z.boolean().optional() }),
});

export const ApiErrorWaitingEvent = z.object({
  payload: z.strictObject({
    sessionId: NonEmptyStringSchema,
    errorEventId: NonEmptyStringSchema,
    error: NonEmptyStringSchema,
    resumeAt: z.iso.datetime(),
  }),
});

export const ApiErrorResumedEvent = z.object({
  payload: z.strictObject({ sessionId: NonEmptyStringSchema, errorEventId: NonEmptyStringSchema }),
});

// One call of one subscriber for one stored event.
export const SubscriberCalledEvent = z.object({
  payload: z.strictObject({
    subscriber: SlugSchema,
    eventId: NonEmptyStringSchema,
    eventSeq: z.int().positive(),
    eventType: EventTypeSchema,
    blocking: z.boolean(),
    status: z.enum(["ok", "failed"]),
    durationMs: z.int().nonnegative(),
    output: z.json().optional(),
    error: ErrorSchema.optional(),
  }),
});

const questionCall = {
  agent: AgentTypeSchema,
  sessionId: NonEmptyStringSchema,
  // Claude's id for the AskUserQuestion call; links an answer to its question
  toolUseId: NonEmptyStringSchema.optional(),
};

// The agent asked the person something and is waiting for the answer.
export const QuestionAskedEvent = z.object({
  payload: z.strictObject({ ...questionCall, questions: z.array(AskedQuestionSchema).min(1) }),
});

// An agent hook waits beside the agent's own menu to hand over an answer sent to yok.
export const QuestionWaitingEvent = z.object({
  payload: z.strictObject({
    ...questionCall,
    toolUseId: NonEmptyStringSchema,
    pid: z.int().positive(),
  }),
});

// A person sent answers to yok, or yok wrote them itself when nobody did in time. The agent has them
// only once agent.question.answered says so.
export const QuestionSubmittedEvent = z.object({
  payload: z.strictObject({
    toolUseId: NonEmptyStringSchema,
    answers: z.array(AnsweredQuestionSchema).min(1),
    // absent on a server with no sign-in, and on yok's own answer
    userId: NonEmptyStringSchema.optional(),
    // set on yok's own answer: how long nobody had answered
    autoAfterMinutes: z.int().positive().optional(),
  }),
});

// The waiting hook is handing the submitted answers to the agent. Without it, a hook that is gone
// died with them.
export const QuestionDeliveredEvent = z.object({
  payload: z.strictObject({ toolUseId: NonEmptyStringSchema }),
});

// The agent has the answers, from its own menu or from yok.
export const QuestionAnsweredEvent = z.object({
  payload: z.strictObject({
    ...questionCall,
    answers: z.array(AnsweredQuestionSchema).min(1),
    // who sent them to yok, where the server knew the person
    userId: NonEmptyStringSchema.optional(),
    // set on yok's own answer: how long nobody had answered
    autoAfterMinutes: z.int().positive().optional(),
  }),
});

// yok closed the agent's open menu so the agent could read these comments. menu is the text it
// showed, reason the small model's.
export const MenuCancelledEvent = z.object({
  payload: z.strictObject({
    ids: z.array(NonEmptyStringSchema).min(1),
    menu: NonEmptyStringSchema,
    reason: z.string(),
  }),
});

// A turn an API error ended that waiting will not clear, such as authentication or billing, or
// one the wait helper gave up on.
export const AgentStoppedEvent = z.object({ payload: LimitReachedEvent.shape.payload });

// The Stop hook let the agent's turn end after sending it back too many times in a row.
export const AgentStuckEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    message: z.string().optional(),
  }),
});

// The agent's input box showed in its pane on no try at the resume line, so yok typed
// nothing and nobody drives the run; the notifier pings a person to type line. step is the node
// the line was meant for.
export const AgentInputUnreachableEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    step: NonEmptyStringSchema,
    line: NonEmptyStringSchema,
  }),
});

// A step waits on someone outside the session, so its end clears these and the agent's work does not.
const STEP_BLOCKERS: ReadonlySet<Blocker["reason"]> = new Set([
  "approval",
  "trigger",
  "run-request",
]);
export const isStepBlocker = (reason: Blocker["reason"]): boolean => STEP_BLOCKERS.has(reason);

// The agent is working again after a block of this reason; tool is the call that showed it.
export const AgentResumedEvent = z.object({
  payload: z.strictObject({
    agent: AgentTypeSchema,
    sessionId: NonEmptyStringSchema,
    reason: z.enum(
      BlockerSchema.options
        .map((option) => option.shape.reason.value)
        .filter((reason) => !isStepBlocker(reason)),
    ),
    tool: NonEmptyStringSchema,
    // The one question call that is over; without it every blocker of the reason is.
    toolUseId: NonEmptyStringSchema.optional(),
  }),
});

export const AgentClosedEvent = z.object({ payload: z.strictObject({ by: AgentCloserSchema }) });

// A chat's agent asks yok to start a run; the person confirms it on the Chats page.
export const RunRequestedEvent = z.object({ payload: StartRunRequestSchema });

// The person's answer to that request. message is what yok tells the agent.
const runAnswerFields = {
  message: NonEmptyStringSchema,
  userId: NonEmptyStringSchema.optional(),
};
export const RunAnsweredEvent = z.object({
  payload: z.discriminatedUnion("outcome", [
    z.strictObject({
      outcome: z.literal("started"),
      runId: NonEmptyStringSchema,
      ...runAnswerFields,
    }),
    z.strictObject({ outcome: z.literal("cancelled"), ...runAnswerFields }),
  ]),
});

// The chat's agent took those messages; answers holds the seq of each answer's event.
export const RunAnswerDeliveredEvent = z.object({
  payload: z.strictObject({ answers: z.array(z.int().positive()).min(1) }),
});

// next found a stage it cannot hand out until the artifacts it consumes exist.
export const WorkflowBlockedEvent = z.object({
  payload: z.strictObject({
    nodeId: NonEmptyStringSchema,
    stage: NonEmptyStringSchema,
    missing: z.array(NonEmptyStringSchema).min(1),
  }),
});

// A wait step waits on its trigger with the session closed; the settings say how the server checks it.
export const TriggerWaitingEvent = nodeEvent(
  z.strictObject({
    ...placement,
    trigger: TriggerKindSchema,
    checkEveryMs: z.int().positive(),
    waitAfterCommentMs: z.int().nonnegative(),
  }),
);

// What a waiting run is woken for, one item each. The id is built from what the host or the run's page
// shows, so the same failure, comment, conflict or request is never sent twice, and a new push,
// re-run or follow-up is new.
const pullRequestItemFields = {
  id: NonEmptyStringSchema,
  pr: z.url(),
  url: z.url().nullable(),
};
export const PullRequestItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...pullRequestItemFields,
    type: z.literal("check"),
    name: NonEmptyStringSchema,
    commit: NonEmptyStringSchema,
    // failures in a row, this one included
    failures: z.int().positive(),
    // at every third failure in a row
    stuck: z.boolean(),
  }),
  z.strictObject({
    ...pullRequestItemFields,
    type: z.literal("conflict"),
    base: NonEmptyStringSchema,
  }),
  z.strictObject({
    ...pullRequestItemFields,
    type: z.literal("comment"),
    author: NonEmptyStringSchema,
    bot: z.boolean(),
    body: z.string(),
    path: z.string().nullable(),
    line: z.int().nullable(),
  }),
  // a change a person asked for on the run's page, which is on none of the pull requests
  z.strictObject({
    id: NonEmptyStringSchema,
    type: z.literal("request"),
    // the page comment's id, which the run's reply names
    comment: NonEmptyStringSchema,
    // where the comment is, and its thread up to the request
    body: NonEmptyStringSchema,
  }),
]);
export type PullRequestItem = z.infer<typeof PullRequestItemSchema>;

const PullRequestStateSchema = z.enum(["open", "merged", "closed", "none"]);
export const PullRequestUpdateSchema = z.strictObject({
  // open while any is open; merged when none is and at least one merged; else closed
  state: PullRequestStateSchema,
  prs: z.array(z.strictObject({ url: z.url(), state: PullRequestStateSchema.exclude(["none"]) })),
  items: z.array(PullRequestItemSchema),
  // set when a person said how it ended, instead of GitHub; user is their yok user, if any
  setBy: z.strictObject({ user: z.string().nullable() }).exactOptional(),
});
export type PullRequestUpdate = z.infer<typeof PullRequestUpdateSchema>;

// What ended the wait; its payload becomes the wait step's output.
export const TriggerFiredEvent = nodeEvent(PullRequestUpdateSchema);

// A check that had failed passes now, so its failures are counted afresh. It wakes nothing.
export const TriggerCheckPassedEvent = z.object({
  payload: z.strictObject({ pr: z.url(), name: NonEmptyStringSchema }),
});

// The notifier opened the run's conversation; its later posts reply in this thread. A run started
// from a chat thread also keeps the thread's channel and whoever typed the command, so every later
// post goes to that channel and tags them, whatever the session's env names.
export const NotificationThreadStartedEvent = z.object({
  payload: z.strictObject({
    provider: NonEmptyStringSchema,
    threadId: NonEmptyStringSchema,
    channel: NonEmptyStringSchema.optional(),
    user: NonEmptyStringSchema.optional(),
  }),
});

// Values a subscriber or skill keeps between calls. Each top-level key replaces the one in state.custom,
// so a writer keeps its values under its own key.
export const CustomStateUpdatedEvent = z.object({ payload: JsonObjectSchema });

// One id per event and subscriber, so a call is recorded at most once.
export const buildSubscriberCallId = (eventId: string, subscriber: string): string =>
  `subscriber:${eventId}:${subscriber}`;

const workspaceEvent = <P extends z.ZodType>(payload: P) => z.object({ payload });

const WorkspaceRepositorySchema = z.strictObject({
  name: NonEmptyStringSchema,
  worktreeDir: AbsolutePathSchema,
  checkoutDir: AbsolutePathSchema,
  repo: NonEmptyStringSchema.optional(),
  baseBranch: NonEmptyStringSchema,
  startSha: ShaSchema,
});

const located = { workspaceDir: AbsolutePathSchema, branch: NonEmptyStringSchema };

const nonEmpty = (record: Readonly<Record<string, unknown>>): boolean =>
  Object.keys(record).length > 0;

const WorkspaceCreatedPayload = z
  .strictObject({
    ...located,
    layout: LayoutSchema,
    repositories: z
      .record(SlugSchema, WorkspaceRepositorySchema)
      .refine(nonEmpty, "At least one repository is required"),
  })
  .refine(
    (payload) => payload.layout === "multi" || Object.keys(payload.repositories).length === 1,
    {
      path: ["repositories"],
      message: "Mono has one repository",
    },
  );

const RepositoryAddedPayload = z.strictObject({
  ...located,
  repoId: SlugSchema,
  repository: WorkspaceRepositorySchema,
});

const RepositoryAddFailedPayload = z.strictObject({
  ...located,
  repoId: SlugSchema,
  name: NonEmptyStringSchema,
  worktreeDir: AbsolutePathSchema,
  checkoutDir: AbsolutePathSchema,
  error: ErrorSchema,
});

const RepositoryRemovedPayload = z.strictObject({
  ...located,
  repoId: SlugSchema,
  name: NonEmptyStringSchema,
  worktreeDir: AbsolutePathSchema,
});

const RepositoryRemoveFailedPayload = RepositoryRemovedPayload.extend({
  error: ErrorSchema,
});

const WorkspaceRemovedPayload = z.strictObject({
  ...located,
  repositories: z.array(SlugSchema).min(1),
});

// A check that fails before any repo is touched records no event, so every error names its repo.
const WorkspaceFailedPayload = z.strictObject({
  ...located,
  errors: z.array(ErrorSchema.extend({ repoId: SlugSchema })).min(1),
});

export const WorkspaceCreatedEvent = workspaceEvent(WorkspaceCreatedPayload);
export const WorkspaceCreateFailedEvent = workspaceEvent(WorkspaceFailedPayload);
export const WorkspaceRepositoryAddedEvent = workspaceEvent(RepositoryAddedPayload);
export const WorkspaceRepositoryAddFailedEvent = workspaceEvent(RepositoryAddFailedPayload);
export const WorkspaceRepositoryRemovedEvent = workspaceEvent(RepositoryRemovedPayload);
export const WorkspaceRepositoryRemoveFailedEvent = workspaceEvent(RepositoryRemoveFailedPayload);
export const WorkspaceRemovedEvent = workspaceEvent(WorkspaceRemovedPayload);
export const WorkspaceRemoveFailedEvent = workspaceEvent(WorkspaceFailedPayload);

// What orchestrate exec and done print.
const StepReportSchema = z.strictObject({
  nodeRunId: NonEmptyStringSchema,
  nodeId: NonEmptyStringSchema,
  status: z.enum(["completed", "failed"]),
  attempts,
  error: z.strictObject({ kind: z.string(), message: z.string() }).optional(),
});
export type StepReport = z.infer<typeof StepReportSchema>;
// exec may also leave its step open, waiting on a trigger.
export const ExecReportSchema = StepReportSchema.extend({
  status: z.enum([...StepReportSchema.shape.status.options, "waiting"]),
});

// A call of orchestrate next, exec or done: what it was called with, and the reply it printed, or
// the error it failed with. The run's state takes nothing from them.
const callEvent = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O) =>
  z.object({ payload: z.strictObject({ input, output }) });
const reportOrError = z.union([StepReportSchema, ErrorSchema.extend({ kind: z.literal("error") })]);

const OrchestrateNextEvent = callEvent(z.strictObject({}), z.json());
const OrchestrateResumeEvent = callEvent(z.strictObject({}), z.json());
const OrchestrateRetryEvent = callEvent(z.strictObject({ answered: z.boolean() }), z.json());
const OrchestrateExecEvent = callEvent(
  z.strictObject({ nodeRunId: NonEmptyStringSchema }),
  z.union([ExecReportSchema, reportOrError]),
);
const OutputOutcomeSchema = z.strictObject({
  output: z.string(),
  summary: NonEmptyStringSchema.optional(),
});
const ErrorOutcomeSchema = z.strictObject({ error: z.string() });
const StepOutcomeSchema = z.union([OutputOutcomeSchema, ErrorOutcomeSchema]);
export type StepOutcome = z.infer<typeof StepOutcomeSchema>;

const doneInput = { nodeRunId: NonEmptyStringSchema, artifacts: z.array(ArtifactRefSchema) };
// What a done call did to its node: completed or failed it, rejected it and left it open for
// another try, or broke before it could do either.
export const DoneStatusSchema = z.enum(["completed", "failed", "rejected", "error"]);
export type DoneStatus = z.infer<typeof DoneStatusSchema>;
const OrchestrateDoneEvent = z.object({
  payload: z.strictObject({
    input: z.union([OutputOutcomeSchema.extend(doneInput), ErrorOutcomeSchema.extend(doneInput)]),
    output: reportOrError,
    status: DoneStatusSchema,
  }),
});

const OrchestrateVerifierEvent = z.object({ payload: VerifierRunSchema });

// Where a comment points: the quote with the words around it, plus the Markdown source lines and
// section, or the element path inside an HTML artifact.
export const AnchorSchema = z.strictObject({
  quote: NonEmptyStringSchema,
  before: z.string(),
  after: z.string(),
  lines: z.tuple([z.int().positive(), z.int().positive()]).optional(),
  heading: z.string().optional(),
  selector: z.string().optional(),
});
export type Anchor = z.infer<typeof AnchorSchema>;

// Lines of a pull request's code on one side of its diff at commit, with the code as it read then;
// or a whole file of it. repo is the repository's key in workspace.repositories.
const CodeLinesAnchorSchema = z.strictObject({
  repo: NonEmptyStringSchema,
  path: NonEmptyStringSchema,
  side: z.enum(["old", "new"]),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  snippet: z.string(),
});
const CodeFileAnchorSchema = CodeLinesAnchorSchema.pick({ repo: true, path: true, commit: true });
// What a person can point at. A question on a whole repository has no anchor in its draft.
const DraftAnchorSchema = z.union([AnchorSchema, CodeLinesAnchorSchema, CodeFileAnchorSchema]);
// A whole repository, with the branch the run worked on when the question was asked.
const RepoAnchorSchema = CodeLinesAnchorSchema.pick({ repo: true }).extend({
  branch: NonEmptyStringSchema,
});
export const CommentAnchorSchema = z.union([...DraftAnchorSchema.options, RepoAnchorSchema]);

// requested: it asks a waiting run for a change, which the run has still to answer.
export const CommentStatusSchema = z.enum([
  "sent",
  "delivered",
  "requested",
  "answered",
  "changed",
  "declined",
]);
// what the run's own agent may give one
export const AgentStatusSchema = CommentStatusSchema.extract(["answered", "changed", "declined"]);

export const CommentFieldsSchema = z.strictObject({
  // relative to the run folder (.yok/NAME), always under artifacts/: "artifacts/design.md"
  file: NonEmptyStringSchema,
  kind: z.enum(["comment", "delete", "replace", "global", "approve"]),
  text: z.string(),
  anchor: AnchorSchema.optional(),
});

// Where a comment is written: an artifact by its path under artifacts/, a repository by its key in
// workspace.repositories, whether or not it has a pull request yet, or the whole run.
export const CommentPlaceSchema = z.union([
  z.strictObject({ artifact: NonEmptyStringSchema }),
  z.strictObject({ repo: NonEmptyStringSchema }),
  z.strictObject({ run: z.literal(true) }),
]);
export type CommentPlace = z.infer<typeof CommentPlaceSchema>;

export const CommentDraftSchema = z
  .strictObject({
    place: CommentPlaceSchema,
    audience: z.enum(["agent", "team"]),
    kind: CommentFieldsSchema.shape.kind,
    text: z.string(),
    anchor: DraftAnchorSchema.optional(),
  })
  .refine(
    (c) => c.kind === "global" || c.kind === "approve" || c.anchor !== undefined,
    "a comment on part of a file needs an anchor",
  )
  .refine((c) => c.kind === "delete" || c.text.trim() !== "", "the comment has no text")
  .refine(
    (c) =>
      c.audience === "agent" || ("artifact" in c.place && ["comment", "global"].includes(c.kind)),
    "a comment for the team is a plain comment on an artifact",
  )
  .refine((c) => c.kind !== "approve" || "artifact" in c.place, "an approval is on an artifact")
  .refine(
    (c) =>
      !("repo" in c.place) ||
      c.anchor === undefined ||
      ("repo" in c.anchor && c.anchor.repo === c.place.repo),
    "a comment on part of a repository names its code",
  );
export type CommentDraft = z.infer<typeof CommentDraftSchema>;

// What a comment event says beyond a yok comment's own fields. platform is where the comment lives
// (yok when missing); audience is who it is for (agent when missing, always team on GitHub). A
// GitHub event holds GitHub's id, link, author and time, never the words. file is the PR's url for
// a PR comment and missing for the whole run.
const commentEventFields = {
  file: NonEmptyStringSchema.optional(),
  anchor: CommentAnchorSchema.optional(),
  platform: z.enum(["github", "yok"]).optional(),
  audience: z.enum(["agent", "team"]).optional(),
  url: z.url().optional(),
  author: z.string().optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  userId: NonEmptyStringSchema.optional(),
  sessions: z.array(SessionRefSchema).optional(),
};

const CommentAddedEvent = z.object({
  payload: z.strictObject({
    comments: z
      .array(
        CommentFieldsSchema.extend({
          id: NonEmptyStringSchema,
          text: z.string().optional(),
          ...commentEventFields,
        }),
      )
      .min(1),
  }),
});
const CommentDeliveredEvent = z.object({
  payload: z.strictObject({
    ids: z.array(NonEmptyStringSchema).min(1),
    sessions: z.array(SessionRefSchema).optional(),
  }),
});
const CommentRepliedEvent = z.object({
  payload: z.strictObject({
    id: NonEmptyStringSchema,
    by: z.enum(["user", "agent"]),
    status: CommentStatusSchema.exclude(["delivered"]).optional(),
    text: NonEmptyStringSchema.optional(),
    ...commentEventFields,
  }),
});
export const CommentResolvedEvent = z.object({
  payload: z.strictObject({
    id: NonEmptyStringSchema,
    resolved: z.boolean(),
    userId: NonEmptyStringSchema.optional(),
  }),
});

// A person pressed Start on these requests: "request c1 0" is the change comment c1's first message
// asks for. Until then a waiting run does nothing about one.
export const RequestsStartedEvent = z.object({
  payload: z.strictObject({
    requests: z.array(NonEmptyStringSchema).min(1),
    userId: NonEmptyStringSchema.optional(),
  }),
});

// GitHub took a merge a person sent from the PR tab: merged it, or put it in a merge queue.
const PullRequestMergeAcceptedEvent = z.object({
  payload: z.strictObject({
    repo: NonEmptyStringSchema,
    url: z.url(),
    method: MergeMethodSchema,
    head: ShaSchema,
    userId: NonEmptyStringSchema.optional(),
  }),
});

// A running agent step says in one line what it is doing, with the files and links it names. Only a record: no handler folds it into
// the run's state.
const NodeProgressedEvent = nodeEvent(
  z.strictObject({
    text: z
      .string()
      .trim()
      .min(1, "the progress line is empty")
      .max(200, "the progress line is over 200 characters")
      .regex(/^[^\r\n]*$/, "the progress line has more than one line"),
    files: z.array(FileArtifactSchema.shape.path).min(1).exactOptional(),
    links: z
      .array(LinkArtifactSchema.omit({ type: true }))
      .min(1)
      .exactOptional(),
    ...placement,
  }),
);

export type ProgressAttachments = Pick<
  z.infer<typeof NodeProgressedEvent>["payload"],
  "files" | "links"
>;

// A step asks for a file's approval, or records that the person typed approve; the viewer's
// approval is an approve comment.
const ApprovalEvent = nodeEvent(
  z.strictObject({ path: FileArtifactSchema.shape.path, ...placement }),
);

// A run policy changed what would have happened: a question refused, an approval given without a
// person, a node failed because its agent stopped with no one to answer, or the learn offer's
// question let through after the PR, or that offer closed at the stop after it.
export const PolicyAppliedEvent = z.object({
  payload: z.strictObject({
    policy: PoliciesSchema.keyof(),
    effect: z.enum([
      "question-refused",
      "auto-approved",
      "unanswered-stop",
      "learn-offer-asked",
      "learn-offer-closed",
    ]),
    nodeId: NonEmptyStringSchema.optional(),
    path: FileArtifactSchema.shape.path.optional(),
  }),
});

const QuestionAllowedEvent = z.object({ payload: QuestionGateSchema });

// The server changed an artifacts row's metadata, such as the commits a pull request's PR tab
// diffs. The store copies it onto the row in the write that stores the event.
const ArtifactUpdatedEvent = z.object({ payload: ArtifactUpdateSchema });

// The files a step is to write: the ones its SKILL.md gives a path, as the step starts, and each one
// the agent names with `artifact add`. The store adds a draft row for each in the same write.
export const ArtifactRegisteredEvent = nodeEvent(
  z.strictObject({ artifacts: z.array(FileArtifactSchema).min(1), ...placement }),
);

export const EVENT_SCHEMAS = {
  "workflow.trigger.waiting": TriggerWaitingEvent,
  "workflow.trigger.fired": TriggerFiredEvent,
  "workflow.trigger.check-passed": TriggerCheckPassedEvent,
  "workflow.started": WorkflowStartedEvent,
  "workflow.completed": WorkflowEndedEvent,
  "workflow.failed": WorkflowEndedEvent,
  "workflow.cancelled": WorkflowEndedEvent,
  "workflow.resumed": WorkflowEndedEvent,
  "workflow.skip.added": WorkflowSkipAddedEvent,
  "workflow.node.started": NodeStartedEvent,
  "workflow.node.completed": nodeEndedEvents.completed,
  "workflow.node.skipped": nodeEndedEvents.skipped,
  "workflow.node.cancelled": nodeEndedEvents.cancelled,
  "workflow.node.interrupted": nodeEndedEvents.interrupted,
  "workflow.node.retried": NodeRetriedEvent,
  "workflow.node.failed": nodeEndedEvents.failed,
  "workflow.node.iterated": NodeIteratedEvent,
  "workflow.node.progressed": NodeProgressedEvent,
  "workflow.session.replaced": SessionReplacedEvent,
  "workflow.context.started": ContextStartedEvent,
  "workflow.blocked": WorkflowBlockedEvent,
  "workflow.model.requested": ModelRequestedEvent,
  "workflow.model.applied": ModelAppliedEvent,
  "workspace.created": WorkspaceCreatedEvent,
  "workspace.create-failed": WorkspaceCreateFailedEvent,
  "workspace.repository.added": WorkspaceRepositoryAddedEvent,
  "workspace.repository.add-failed": WorkspaceRepositoryAddFailedEvent,
  "workspace.repository.removed": WorkspaceRepositoryRemovedEvent,
  "workspace.repository.remove-failed": WorkspaceRepositoryRemoveFailedEvent,
  "workspace.removed": WorkspaceRemovedEvent,
  "workspace.remove-failed": WorkspaceRemoveFailedEvent,
  "orchestrate.next": OrchestrateNextEvent,
  "orchestrate.exec": OrchestrateExecEvent,
  "orchestrate.done": OrchestrateDoneEvent,
  "orchestrate.verifier": OrchestrateVerifierEvent,
  "orchestrate.resume": OrchestrateResumeEvent,
  "orchestrate.retry": OrchestrateRetryEvent,
  "orchestrate.question.allowed": QuestionAllowedEvent,
  "hooks.stop.called": StopCalledEvent,
  "hooks.pre-tool-use.called": PreToolUseCalledEvent,
  "hooks.session-start.called": SessionStartCalledEvent,
  "agent.limit.reached": LimitReachedEvent,
  "agent.limit.waiting": LimitWaitingEvent,
  "agent.limit.resumed": LimitResumedEvent,
  "agent.error.reached": ApiErrorReachedEvent,
  "agent.error.waiting": ApiErrorWaitingEvent,
  "agent.error.resumed": ApiErrorResumedEvent,
  "agent.question.asked": QuestionAskedEvent,
  "agent.question.waiting": QuestionWaitingEvent,
  "agent.question.submitted": QuestionSubmittedEvent,
  "agent.question.delivered": QuestionDeliveredEvent,
  "agent.question.answered": QuestionAnsweredEvent,
  "agent.menu.cancelled": MenuCancelledEvent,
  "agent.stopped": AgentStoppedEvent,
  "agent.stuck": AgentStuckEvent,
  "agent.input.unreachable": AgentInputUnreachableEvent,
  "agent.resumed": AgentResumedEvent,
  "agent.closed": AgentClosedEvent,
  "agent.run.requested": RunRequestedEvent,
  "agent.run.answered": RunAnsweredEvent,
  "agent.run.answer.delivered": RunAnswerDeliveredEvent,
  "subscriber.called": SubscriberCalledEvent,
  "notification.thread.started": NotificationThreadStartedEvent,
  "custom.state.updated": CustomStateUpdatedEvent,
  "artifact.comment.added": CommentAddedEvent,
  "artifact.comment.delivered": CommentDeliveredEvent,
  "artifact.comment.replied": CommentRepliedEvent,
  "artifact.comment.resolved": CommentResolvedEvent,
  "artifact.comment.started": RequestsStartedEvent,
  "artifact.approval.requested": ApprovalEvent,
  "artifact.approval.granted": ApprovalEvent,
  "policy.applied": PolicyAppliedEvent,
  "artifact.updated": ArtifactUpdatedEvent,
  "artifact.registered": ArtifactRegisteredEvent,
  "forge.pull-request.merge-accepted": PullRequestMergeAcceptedEvent,
} as const satisfies Readonly<Record<string, z.ZodType>>;
const catalog: Readonly<Record<string, z.ZodType>> = EVENT_SCHEMAS;

// An event before the emitter fills runId, ts and (when not given) id. Built from the shape,
// since EventSchema's refinements rule out omit(); the store checks the whole event on append.
const { id, type, source, nodeId, nodeRunId, stage, payload } = EventSchema.shape;
export const EmitInputSchema = z.strictObject({
  type,
  payload,
  source,
  id: id.optional(),
  nodeId,
  nodeRunId,
  stage,
});
export type EmitInput = z.input<typeof EmitInputSchema>;

const checkCatalog = (input: EmitInput): Result<EmitInput> => {
  const schema = catalog[input.type];
  if (!schema) return { ok: true, value: input };
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: `${input.type}: ${z.prettifyError(parsed.error)}` };
  }
  return { ok: true, value: input };
};

export const buildEvent = (
  runId: string,
  draft: EmitInput & Readonly<{ id: string }>,
  seq: number,
): Result<Event> => {
  const checked = checkCatalog(draft);
  if (!checked.ok) return checked;
  const ts = new Date().toISOString();
  const parsed = EventSchema.safeParse({ ...draft, schemaVersion: 1, seq, runId, ts });
  if (!parsed.success) {
    return { ok: false, error: `Event ${draft.id} is invalid: ${z.prettifyError(parsed.error)}` };
  }
  return { ok: true, value: parsed.data };
};

export const runDirOf = (cwd: string, name: string): string => join(cwd, ".yok", name);

export type RunRef = Readonly<{ id: string; cwd: string; name: string }>;

type Nodes = Readonly<Record<string, NodeRun>>;

// A node's path in the workflow: the containers above it, then its own id.
export const nodePath = (parents: readonly string[], id: string): string =>
  [...parents, id].join(".");

// Where the run's model switches stand, folded from its events in order.
export type ModelSwitch = Readonly<{
  // the model the session is on: its launch model until a switch is applied
  current: TierModel | null;
  // the request no helper has answered yet; seq is its event's
  pending: (z.infer<typeof ModelRequestSchema> & Readonly<{ seq: number }>) | null;
  // a switch that failed; it stands until next fails the stage at that node
  failed: Readonly<{ node: string; reason: string }> | null;
}>;

const stepModelSwitch = (progress: ModelSwitch, event: Event): ModelSwitch => {
  switch (event.type) {
    case "workflow.model.requested": {
      const parsed = ModelRequestedEvent.safeParse(event);
      if (!parsed.success) return progress;
      return { ...progress, pending: { ...parsed.data.payload, seq: event.seq } };
    }
    case "workflow.model.applied": {
      const parsed = ModelAppliedEvent.safeParse(event);
      // an answer to an earlier request than the open one is stale
      if (!parsed.success || parsed.data.payload.requestSeq !== progress.pending?.seq) {
        return progress;
      }
      const { payload } = parsed.data;
      if (payload.applied) return { ...progress, current: pickTierModel(payload), pending: null };
      return { ...progress, pending: null, failed: { node: payload.node, reason: payload.reason } };
    }
    case "workflow.node.failed": {
      const parsed = nodeEndedEvents.failed.safeParse(event);
      if (!parsed.success) return progress;
      const { nodeId, payload } = parsed.data;
      const path = nodePath(payload.parents ?? [], nodeId);
      return path === progress.failed?.node ? { ...progress, failed: null } : progress;
    }
    default:
      return progress;
  }
};

// The session starts on the default tier's model.
export const foldModelSwitch = (
  events: readonly Event[],
  tiers: ResolvedTiers | null,
): ModelSwitch => {
  const current = tiers === null ? null : (tiers.models[tiers.default] ?? null);
  return events.reduce(stepModelSwitch, { current, pending: null, failed: null });
};

// The node runs inside the containers named by `parents`: the read side of updateNode.
export const findNodeRuns = (nodeRuns: Nodes, parents: readonly string[]): Nodes =>
  parents.reduce<Nodes>(
    (runs, id) => (Object.hasOwn(runs, id) ? (runs[id]?.nodes ?? {}) : {}),
    nodeRuns,
  );

const completedRuns = (runs: Nodes): readonly NodeRun[] =>
  Object.values(runs).flatMap((run) => [
    ...(run.status === "completed" ? [run] : []),
    ...completedRuns(run.nodes ?? {}),
  ]);

const sortNewestFirst = (nodeRuns: Nodes): readonly NodeRun[] =>
  [...completedRuns(nodeRuns)].sort((a, b) =>
    (b.completedAt ?? "").localeCompare(a.completedAt ?? ""),
  );

// Every artifact of TYPE that any completed node listed, the newest node's first.
export const listArtifactsNewestFirst = (type: string, nodeRuns: Nodes): readonly ArtifactRef[] =>
  sortNewestFirst(nodeRuns).flatMap((run) => run.artifacts.filter((ref) => ref.type === type));

// Every artifact of TYPE that the newest completed node listing one listed, such as visual-pr's
// pull-request for each repo; an older node's refs of that type are superseded.
export const findNewestArtifacts = (type: string, nodeRuns: Nodes): readonly ArtifactRef[] => {
  const owner = sortNewestFirst(nodeRuns).find((run) =>
    run.artifacts.some((ref) => ref.type === type),
  );
  return owner === undefined ? [] : owner.artifacts.filter((ref) => ref.type === type);
};

// Rewrites the entry for `nodeId` inside the containers named by `parents`, rebuilding each
// container on the way down. A container missing from state means an event came before the event
// that started its container, which the engines never emit, so it is refused.
const updateNode = (
  nodes: Nodes,
  parents: readonly string[],
  nodeId: string,
  update: (current: NodeRun | undefined) => NodeRun,
): Nodes => {
  const [container, ...rest] = parents;
  if (container === undefined) return { ...nodes, [nodeId]: update(nodes[nodeId]) };
  const holder = nodes[container];
  if (holder === undefined) {
    throw new Error(`${nodeId}: its container ${container} is not in the run's state`);
  }
  return {
    ...nodes,
    [container]: { ...holder, nodes: updateNode(holder.nodes ?? {}, rest, nodeId, update) },
  };
};

const CONTAINER_TYPES = new Set<z.infer<typeof NodeTypeSchema>>([
  "loop",
  "switch",
  "include",
  "parallel",
  "group",
]);

// A node started again (a new loop pass, or a re-run) replaces its entry: state keeps the latest run.
const onStarted: EventHandler = (state, event) => {
  const parsed = NodeStartedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  const run: NodeRun = {
    nodeRunId,
    nodeType: payload.nodeType,
    status: "running",
    startedAt: event.ts,
    completedAt: null,
    artifacts: [],
    ...(payload.input === undefined ? {} : { input: payload.input }),
    ...(payload.branch === undefined ? {} : { branch: payload.branch }),
    ...(payload.notify === undefined ? {} : { notify: payload.notify }),
    ...(payload.stage === undefined ? {} : { stage: payload.stage }),
    ...(payload.agentState === undefined ? {} : { agentState: payload.agentState }),
    ...(payload.mode === undefined ? {} : { mode: payload.mode }),
    ...(payload.nodeType === "loop" ? { iteration: 1 } : {}),
    ...(CONTAINER_TYPES.has(payload.nodeType) ? { nodes: {} } : {}),
  };
  const parents = payload.parents ?? [];
  const started = { ...state, nodeRuns: updateNode(state.nodeRuns, parents, nodeId, () => run) };
  return endWaitsAt(started, nodePath(parents, nodeId));
};

type EndStatus = keyof typeof nodeEndedEvents;
type NodeEndedPayload = z.infer<(typeof nodeEndedEvents)[EndStatus]>["payload"];

// A completed node's output is its value; a failed or cancelled node's is its error, without the
// stack; a skipped node's is why.
const endOutputOf = (payload: NodeEndedPayload): JsonValue | undefined => {
  if ("skip" in payload) return payload.skip;
  if ("error" in payload && payload.error !== undefined) {
    return { kind: payload.error.kind, message: payload.error.message };
  }
  return "output" in payload ? payload.output : undefined;
};

// A node that did not complete drops what a loop's earlier pass left in its output.
const withoutOutput = ({ output: _, ...run }: NodeRun): NodeRun => run;

const withoutQuestionGate = ({ questionAllowed: _, ...state }: State): State => state;

// A node can end without starting (skipped, cancelled, failed before it ran), so the end event
// creates the entry when no entry holds this run. A skipped node never runs, so it starts and ends
// at the skip.
const onEnded = (status: EndStatus, state: State, event: Event): State => {
  const parsed = nodeEndedEvents[status].safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  const output = endOutputOf(payload);
  // Only a completed node lists artifacts or a summary. Asked of the union, `in` sees neither field:
  // an interrupted payload's type is a supertype of a completed one's, so the union drops the latter.
  const completed =
    status === "completed" ? nodeEndedEvents.completed.parse(event).payload : undefined;
  const artifacts = completed?.artifacts;
  const summary = completed?.summary;
  const end = (current: NodeRun | undefined): NodeRun => {
    const run: NodeRun =
      current?.nodeRunId === nodeRunId
        ? current
        : {
            nodeRunId,
            nodeType: payload.nodeType,
            status,
            startedAt: status === "skipped" ? event.ts : null,
            completedAt: null,
            artifacts: [],
          };
    const kept = status === "completed" ? run : withoutOutput(run);
    return {
      ...kept,
      ...(output === undefined ? {} : { output }),
      ...(summary === undefined ? {} : { summary }),
      artifacts: artifacts ?? run.artifacts,
      status,
      completedAt: event.ts,
    };
  };
  const parents = payload.parents ?? [];
  const nodeRuns = updateNode(state.nodeRuns, parents, nodeId, end);
  // An ended node, and every node inside it, waits on nobody.
  const ended = endWaitsAt({ ...state, nodeRuns }, nodePath(parents, nodeId));
  return state.questionAllowed?.nodeRunId === nodeRunId ? withoutQuestionGate(ended) : ended;
};

// The next pass of a loop starts empty: the last pass's children are history now (the event log).
const onIterated: EventHandler = (state, event) => {
  const parsed = NodeIteratedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, payload } = parsed.data;
  const nextPass = (current: NodeRun | undefined): NodeRun => {
    if (current === undefined)
      throw new Error(`${nodeId}: a loop that never started cannot iterate`);
    return { ...current, iteration: payload.iteration, output: payload.output, nodes: {} };
  };
  const parents = payload.parents ?? [];
  const next = { ...state, nodeRuns: updateNode(state.nodeRuns, parents, nodeId, nextPass) };
  return endWaitsAt(next, nodePath(parents, nodeId));
};

// A retried leaf ends interrupted, so next starts it again as a new run. A retried container runs
// again in place: its pass and its finished children stay, so only what failed inside it reruns.
const onRetried: EventHandler = (state, event) => {
  const parsed = NodeRetriedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  const reopen = (current: NodeRun | undefined): NodeRun => {
    if (current === undefined)
      throw new Error(`${nodeId}: a node that never ran cannot be retried`);
    if (current.nodeRunId !== nodeRunId) return current;
    const cleared = withoutOutput(current);
    if (!CONTAINER_TYPES.has(current.nodeType)) {
      return { ...cleared, status: "interrupted", completedAt: event.ts };
    }
    const running: NodeRun = { ...cleared, status: "running", completedAt: null };
    return payload.previous === undefined ? running : { ...running, output: payload.previous };
  };
  const parents = payload.parents ?? [];
  const reopened = { ...state, nodeRuns: updateNode(state.nodeRuns, parents, nodeId, reopen) };
  return endWaitsAt(reopened, nodePath(parents, nodeId));
};

const onWorkflowResumed: EventHandler = (state) => ({
  ...state,
  status: "running",
  completedAt: null,
});

type WorkspaceRepository = z.infer<typeof WorkspaceRepositorySchema>;

// The run's state keeps its own `path` names; only payloads use the worktreeDir naming.
const toRepositoryState = (repo: WorkspaceRepository, branch: string) => ({
  path: repo.worktreeDir,
  ...(repo.repo === undefined ? {} : { repo: repo.repo }),
  git: { branch, baseBranch: repo.baseBranch, startSha: repo.startSha },
});

const onWorkspaceCreated: EventHandler = (state, event) => {
  const parsed = WorkspaceCreatedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { workspaceDir, branch, layout, repositories } = parsed.data.payload;
  const entries = Object.entries(repositories).map(
    ([key, repo]) => [key, toRepositoryState(repo, branch)] as const,
  );
  const workspace = { type: layout, path: workspaceDir, repositories: Object.fromEntries(entries) };
  return { ...state, workspace };
};

const onRepositoryAdded: EventHandler = (state, event) => {
  const parsed = WorkspaceRepositoryAddedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { payload } = parsed.data;
  const repositories = {
    ...state.workspace.repositories,
    [payload.repoId]: toRepositoryState(payload.repository, payload.branch),
  };
  return { ...state, workspace: { ...state.workspace, repositories } };
};

const onRepositoryRemoved: EventHandler = (state, event) => {
  const parsed = WorkspaceRepositoryRemovedEvent.safeParse(event);
  if (!parsed.success) return state;
  const repositories = Object.fromEntries(
    Object.entries(state.workspace.repositories).filter(
      ([key]) => key !== parsed.data.payload.repoId,
    ),
  );
  return { ...state, workspace: { ...state.workspace, repositories } };
};

const onWorkflowStarted: EventHandler = (state, event) => {
  const parsed = WorkflowStartedEvent.safeParse(event);
  if (!parsed.success) return { ...state, startedAt: event.ts };
  const { inputs, activeSessions } = parsed.data.payload;
  return {
    ...state,
    startedAt: event.ts,
    input: inputs,
    ...(activeSessions === undefined ? {} : { activeSessions }),
  };
};

// A run a person stopped stays stopped until workflow.resumed: an end stored late by a process
// its killed session started does not overwrite the stop.
const onWorkflowEnded = (
  status: "completed" | "failed" | "cancelled",
  state: State,
  event: Event,
): State => {
  if (state.status === "cancelled") return state;
  const { questionAllowed: _, ...rest } = state;
  return { ...rest, blockers: [], status, completedAt: event.ts };
};

const onSkipAdded: EventHandler = (state, event) => {
  const parsed = WorkflowSkipAddedEvent.safeParse(event);
  if (!parsed.success) return state;
  const skips = state.skips ?? [];
  const { path } = parsed.data.payload;
  return skips.includes(path) ? state : { ...state, skips: [...skips, path] };
};

const onStopCalled: EventHandler = (state, event) => {
  const parsed = StopCalledEvent.safeParse(event);
  if (!parsed.success) return state;
  return { ...state, stopHook: { blockStreak: parsed.data.payload.blockStreak, seq: event.seq } };
};

const onSessionReplaced: EventHandler = (state, event) => {
  const parsed = SessionReplacedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { agent, previousSessionId, sessionId } = parsed.data.payload;
  const fresh = { agent, sessionId };
  const known = state.activeSessions.some((s) => s.sessionId === previousSessionId);
  const activeSessions = known
    ? state.activeSessions.map((s) => (s.sessionId === previousSessionId ? fresh : s))
    : [...state.activeSessions, fresh];
  return { ...state, activeSessions };
};

const onThreadStarted: EventHandler = (state, event) => {
  const parsed = NotificationThreadStartedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { provider, threadId, channel, user } = parsed.data.payload;
  const thread = {
    provider,
    threadId,
    ...(channel === undefined ? {} : { channel }),
    ...(user === undefined ? {} : { user }),
  };
  return { ...state, notification: { ...state.notification, ...thread } };
};

const onCustomStateUpdated: EventHandler = (state, event) => {
  const parsed = CustomStateUpdatedEvent.safeParse(event);
  if (!parsed.success) return state;
  return { ...state, custom: { ...state.custom, ...parsed.data.payload } };
};

const onPolicyApplied: EventHandler = (state, event) => {
  const parsed = PolicyAppliedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { effect, path } = parsed.data.payload;
  const approved = state.autoApproved ?? [];
  if (effect !== "auto-approved" || path === undefined || approved.includes(path)) return state;
  return { ...state, autoApproved: [...approved, path] };
};

type StepRef = Readonly<{ parents: readonly string[]; nodeId: string; nodeRunId: string }>;

// Only the node's current run can wait, so an event of a run it replaced is refused.
const checkCurrentRun = (state: State, { parents, nodeId, nodeRunId }: StepRef): State => {
  const confirm = (current: NodeRun | undefined): NodeRun => {
    if (current?.nodeRunId !== nodeRunId) {
      throw new Error(`${nodeId}: ${nodeRunId} is not its current run`);
    }
    return current;
  };
  return { ...state, nodeRuns: updateNode(state.nodeRuns, parents, nodeId, confirm) };
};

const onApprovalRequested: EventHandler = (state, event) => {
  const parsed = ApprovalEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  const parents = payload.parents ?? [];
  return block(checkCurrentRun(state, { parents, nodeId, nodeRunId }), {
    reason: "approval",
    node: nodePath(parents, nodeId),
    since: event.ts,
    details: { nodeRunId, file: payload.path },
  });
};

const onTriggerWaiting: EventHandler = (state, event) => {
  const parsed = TriggerWaitingEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  const parents = payload.parents ?? [];
  return block(checkCurrentRun(state, { parents, nodeId, nodeRunId }), {
    reason: "trigger",
    node: nodePath(parents, nodeId),
    since: event.ts,
    details: { trigger: payload.trigger, nodeRunId },
  });
};

const onApprovalGranted: EventHandler = (state, event) => {
  const parsed = ApprovalEvent.safeParse(event);
  if (!parsed.success) return state;
  const { nodeId, nodeRunId, payload } = parsed.data;
  if (findApproval(state, nodeRunId)?.details.file !== payload.path) {
    throw new Error(`${nodeId}: ${nodeRunId} is not waiting for approval of ${payload.path}`);
  }
  return dropBlockers(state, (b) => b.reason === "approval" && b.details.nodeRunId === nodeRunId);
};

const onCommentAdded: EventHandler = (state, event) => {
  const parsed = CommentAddedEvent.safeParse(event);
  if (!parsed.success) return state;
  const approved = new Set(
    parsed.data.payload.comments.flatMap((c) =>
      c.kind === "approve" && c.file !== undefined ? [c.file] : [],
    ),
  );
  if (approved.size === 0) return state;
  return dropBlockers(state, (b) => b.reason === "approval" && approved.has(b.details.file));
};

type RunningEntry = Readonly<{ path: string; run: NodeRun }>;

// Every running node with no running node inside it, under its dotted path such as "qa-loop.qa".
const listRunningLeaves = (nodes: Nodes, parents: readonly string[]): readonly RunningEntry[] =>
  Object.entries(nodes).flatMap(([id, run]) => {
    if (run.status !== "running") return [];
    const inside = listRunningLeaves(run.nodes ?? {}, [...parents, id]);
    return inside.length > 0 ? inside : [{ path: nodePath(parents, id), run }];
  });

// The step the run is on now: the inline agent node the session works on itself, else an agent
// node, which may ask a question, else the first running step, else a container waiting between
// its children.
export const findRunningLeaf = (
  nodes: Nodes,
  parents: readonly string[] = [],
): RunningEntry | undefined => {
  const leaves = listRunningLeaves(nodes, parents);
  return (
    leaves.find(({ run }) => run.nodeType === "agent" && run.mode === "inline") ??
    leaves.find(({ run }) => run.nodeType === "agent") ??
    leaves.find(({ run }) => !CONTAINER_TYPES.has(run.nodeType)) ??
    leaves[0]
  );
};

const blockerBase = (state: State, event: Event) => {
  const leaf = findRunningLeaf(state.nodeRuns);
  return { since: event.ts, ...(leaf === undefined ? {} : { node: leaf.path }) };
};

// A run waits on one of each reason at most, except approvals, one per waiting step run, and
// questions, one per call: Claude can send two question calls in one message.
const blockerKey = (blocker: Blocker): string => {
  if (blocker.reason === "approval") return `approval ${blocker.details.nodeRunId}`;
  if (blocker.reason === "question") return `question ${blocker.details.toolUseId ?? ""}`;
  return blocker.reason;
};

// An agent event after the run ended changes nothing. A blocker of the same key replaces the
// older one and goes last, so the last blocker is the newest.
const block = (state: State, blocker: Blocker): State => {
  if (!isRunLive(state.status)) return state;
  const others = state.blockers.filter((b) => blockerKey(b) !== blockerKey(blocker));
  return { ...state, status: "blocked", blockers: [...others, blocker] };
};

const dropBlockers = (state: State, drop: (blocker: Blocker) => boolean): State => {
  if (!isRunLive(state.status) || !state.blockers.some(drop)) return state;
  const blockers = state.blockers.filter((b) => !drop(b));
  return { ...state, blockers, status: blockers.length === 0 ? "running" : "blocked" };
};

const unblock = (state: State, reason: Blocker["reason"]): State =>
  dropBlockers(state, (b) => b.reason === reason);

// A node starting or ending at a path replaces whatever ran there, so the waits at or under it end.
const endWaitsAt = (state: State, path: string): State =>
  dropBlockers(
    state,
    (b) =>
      isStepBlocker(b.reason) && (b.node === path || (b.node?.startsWith(`${path}.`) ?? false)),
  );

type ApprovalBlocker = Extract<Blocker, { reason: "approval" }>;

// The files steps wait on the person to approve, one entry per waiting step run.
export const listApprovals = (state: State): readonly ApprovalBlocker[] =>
  state.blockers.flatMap((b) => (b.reason === "approval" ? [b] : []));

export const findApproval = (state: State, nodeRunId: string): ApprovalBlocker | undefined =>
  listApprovals(state).find((b) => b.details.nodeRunId === nodeRunId);

type TriggerBlocker = Extract<Blocker, { reason: "trigger" }>;

export const findTriggerWait = (state: State): TriggerBlocker | undefined =>
  state.blockers.find((b): b is TriggerBlocker => b.reason === "trigger");

type RunRequestBlocker = Extract<Blocker, { reason: "run-request" }>;

export const findRunRequest = (state: State): RunRequestBlocker | undefined =>
  state.blockers.find((b): b is RunRequestBlocker => b.reason === "run-request");

const onQuestionAsked: EventHandler = (state, event) => {
  const parsed = QuestionAskedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { questions, toolUseId } = parsed.data.payload;
  const details = { questions, ...(toolUseId === undefined ? {} : { toolUseId }) };
  return block(state, { ...blockerBase(state, event), reason: "question", details });
};

type QuestionBlocker = Extract<Blocker, { reason: "question" }>;

// The question that call asked, while the run waits on it.
export const findQuestion = (state: State, toolUseId: string): QuestionBlocker | undefined =>
  state.blockers
    .flatMap((b) => (b.reason === "question" ? [b] : []))
    .find((b) => b.details.toolUseId === toolUseId);

const updateQuestion = (
  state: State,
  toolUseId: string,
  fields: Pick<QuestionBlocker["details"], "waiting" | "submitted" | "delivered">,
): State => ({
  ...state,
  blockers: state.blockers.map((b) =>
    b.reason === "question" && b.details.toolUseId === toolUseId
      ? { ...b, details: { ...b.details, ...fields } }
      : b,
  ),
});

const onQuestionWaiting: EventHandler = (state, event) => {
  const parsed = QuestionWaitingEvent.safeParse(event);
  if (!parsed.success) return state;
  const { toolUseId, pid } = parsed.data.payload;
  return updateQuestion(state, toolUseId, { waiting: { pid, since: event.ts } });
};

const onQuestionSubmitted: EventHandler = (state, event) => {
  const parsed = QuestionSubmittedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { toolUseId, ...sent } = parsed.data.payload;
  return updateQuestion(state, toolUseId, { submitted: { ...sent, at: event.ts } });
};

const onQuestionDelivered: EventHandler = (state, event) => {
  const parsed = QuestionDeliveredEvent.safeParse(event);
  if (!parsed.success) return state;
  return updateQuestion(state, parsed.data.payload.toolUseId, { delivered: { at: event.ts } });
};

// An answer to one call leaves another call's question open.
const onQuestionAnswered: EventHandler = (state, event) => {
  const parsed = QuestionAnsweredEvent.safeParse(event);
  if (!parsed.success) return state;
  const { toolUseId } = parsed.data.payload;
  const answered = dropBlockers(
    state,
    (b) =>
      b.reason === "question" &&
      (toolUseId === undefined || [undefined, toolUseId].includes(b.details.toolUseId)),
  );
  return withoutQuestionGate(answered);
};

// Whether yok answered a question itself, because nobody did in time, during the step this node run
// belongs to. An attempt that did not complete is the same step; an earlier loop round is not.
export const wasAutoAnswered = (events: readonly Event[], nodeRunId: string): boolean => {
  const nodeId = events.find((event) => event.nodeRunId === nodeRunId)?.nodeId;
  if (nodeId === undefined) return false;
  const lastRound = events.findLastIndex(
    (event) => event.type === "workflow.node.completed" && event.nodeId === nodeId,
  );
  const round = events.slice(lastRound + 1);
  const start = round.findIndex(
    (event) => event.type === "workflow.node.started" && event.nodeId === nodeId,
  );
  return round
    .slice(start)
    .some(
      (event) =>
        event.type === "agent.question.answered" &&
        QuestionAnsweredEvent.safeParse(event).data?.payload.autoAfterMinutes !== undefined,
    );
};

const onQuestionAllowed: EventHandler = (state, event) => {
  const parsed = QuestionAllowedEvent.safeParse(event);
  return parsed.success ? { ...state, questionAllowed: parsed.data.payload } : state;
};

const onLimitWaiting: EventHandler = (state, event) => {
  const parsed = LimitWaitingEvent.safeParse(event);
  if (!parsed.success) return state;
  const { resumeAt } = parsed.data.payload;
  return block(state, {
    ...blockerBase(state, event),
    reason: "usage-limit",
    details: { resumeAt },
  });
};

const onErrorWaiting: EventHandler = (state, event) => {
  const parsed = ApiErrorWaitingEvent.safeParse(event);
  if (!parsed.success) return state;
  const { error, resumeAt } = parsed.data.payload;
  return block(state, {
    ...blockerBase(state, event),
    reason: "api-error",
    details: { error, resumeAt },
  });
};

const onAgentStuck: EventHandler = (state, event) => {
  const parsed = AgentStuckEvent.safeParse(event);
  if (!parsed.success) return state;
  const message = parsed.data.payload.message ?? null;
  return block(state, { ...blockerBase(state, event), reason: "stuck", details: { message } });
};

const onAgentStopped: EventHandler = (state, event) => {
  const parsed = AgentStoppedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { error, message } = parsed.data.payload;
  const details = { error, message: message ?? null };
  return block(state, { ...blockerBase(state, event), reason: "agent-error", details });
};

const onAgentResumed: EventHandler = (state, event) => {
  const parsed = AgentResumedEvent.safeParse(event);
  if (!parsed.success) return state;
  const { reason, toolUseId } = parsed.data.payload;
  if (toolUseId === undefined) return unblock(state, reason);
  return dropBlockers(
    state,
    (b) => b.reason === reason && b.reason === "question" && b.details.toolUseId === toolUseId,
  );
};

const onAgentClosed: EventHandler = (state, event) => {
  const parsed = AgentClosedEvent.safeParse(event);
  return parsed.success ? { ...state, closedBy: parsed.data.payload.by } : state;
};

const onSessionStarted: EventHandler = ({ closedBy: _, ...state }) => state;

const onRunRequested: EventHandler = (state, event) => {
  const parsed = RunRequestedEvent.safeParse(event);
  if (!parsed.success) return state;
  const details = parsed.data.payload;
  return block(state, { ...blockerBase(state, event), reason: "run-request", details });
};

export const builtInHandlers: EventHandlers = {
  "workflow.started": onWorkflowStarted,
  "workflow.completed": (state, event) => onWorkflowEnded("completed", state, event),
  "workflow.failed": (state, event) => onWorkflowEnded("failed", state, event),
  "workflow.cancelled": (state, event) => onWorkflowEnded("cancelled", state, event),
  "workflow.resumed": onWorkflowResumed,
  "workflow.skip.added": onSkipAdded,
  "workflow.node.started": onStarted,
  "workflow.node.completed": (state, event) => onEnded("completed", state, event),
  "workflow.node.failed": (state, event) => onEnded("failed", state, event),
  "workflow.node.skipped": (state, event) => onEnded("skipped", state, event),
  "workflow.node.cancelled": (state, event) => onEnded("cancelled", state, event),
  "workflow.node.interrupted": (state, event) => onEnded("interrupted", state, event),
  "workflow.node.retried": onRetried,
  "workflow.node.iterated": onIterated,
  "agent.question.asked": onQuestionAsked,
  "agent.question.waiting": onQuestionWaiting,
  "agent.question.submitted": onQuestionSubmitted,
  "agent.question.delivered": onQuestionDelivered,
  "agent.question.answered": onQuestionAnswered,
  // whichever menu it was, no question is open behind it any more
  "agent.menu.cancelled": (state) => unblock(state, "question"),
  "orchestrate.question.allowed": onQuestionAllowed,
  "agent.limit.waiting": onLimitWaiting,
  "agent.limit.resumed": (state) => unblock(state, "usage-limit"),
  "agent.error.waiting": onErrorWaiting,
  "agent.error.resumed": (state) => unblock(state, "api-error"),
  "agent.stuck": onAgentStuck,
  "agent.stopped": onAgentStopped,
  "agent.resumed": onAgentResumed,
  "agent.closed": onAgentClosed,
  "hooks.session-start.called": onSessionStarted,
  "agent.run.requested": onRunRequested,
  "agent.run.answered": (state) => unblock(state, "run-request"),
  "workspace.created": onWorkspaceCreated,
  "workspace.repository.added": onRepositoryAdded,
  "workspace.repository.removed": onRepositoryRemoved,
  "hooks.stop.called": onStopCalled,
  "workflow.session.replaced": onSessionReplaced,
  "notification.thread.started": onThreadStarted,
  "custom.state.updated": onCustomStateUpdated,
  "artifact.comment.added": onCommentAdded,
  "workflow.trigger.waiting": onTriggerWaiting,
  "artifact.approval.requested": onApprovalRequested,
  "artifact.approval.granted": onApprovalGranted,
  "policy.applied": onPolicyApplied,
};
