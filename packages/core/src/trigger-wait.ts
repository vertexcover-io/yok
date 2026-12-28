import type { Config, IStorage, NodeRun, Result, RunRef, State } from "@yok/sdk";
import {
  appendRunEventIf,
  type ExecReportSchema,
  findNewestArtifacts,
  findTriggerWait,
  nodePath,
  PullRequestSettingsSchema,
  type PullRequestUpdate,
  TriggerFiredEvent,
  type TriggerKind,
  TriggerWaitingEvent,
} from "@yok/sdk/internal";
import type * as z from "zod";
import { own } from "./stage.ts";
import { listChildren } from "./workflow/compile.ts";
import { isSettled } from "./workflow/next.ts";
import type { PlanNode, WaitNode, WorkflowPlan } from "./workflow/types.ts";

// What orchestrate exec prints: how the step ended, or that it waits on a trigger.
export type ExecReport = z.infer<typeof ExecReportSchema>;

// The pull requests a run waits on: those its newest step that registered any listed.
export const listRunPullRequests = (state: State): readonly string[] =>
  findNewestArtifacts("pull-request", state.nodeRuns).flatMap((ref) =>
    "url" in ref ? [ref.url] : [],
  );

// inLoop: the list sits in a loop still going, so what ended on this pass can run on the next.
const canStillWait = (
  nodes: readonly PlanNode[],
  nodeRuns: Readonly<Record<string, NodeRun>>,
  skips: readonly string[],
  inLoop: boolean,
): boolean =>
  nodes.some((node) => {
    if (skips.includes(nodePath(node.parents, node.id))) return false;
    if (!inLoop && isSettled(node, nodes, nodeRuns)) return false;
    if (node.type === "wait") return node.trigger !== undefined;
    const inside = own(nodeRuns, node.id)?.nodes ?? {};
    return listChildren(node).some((children) =>
      canStillWait(children, inside, skips, inLoop || node.type === "loop"),
    );
  });

// Whether the run will still wait on a trigger, now or later, and so take what comes up meanwhile.
export const hasTriggerWaitAhead = (plan: WorkflowPlan, state: State): boolean =>
  canStillWait(plan.nodes, state.nodeRuns, state.skips ?? [], false);

export type TriggerSettings = Readonly<{ checkEveryMs: number; waitAfterCommentMs: number }>;
const DEFAULT_TRIGGER_SETTINGS: TriggerSettings = {
  checkEveryMs: 2 * 60_000,
  waitAfterCommentMs: 5 * 60_000,
};

// null when there is nothing yok can watch; the step then ends at once with state "none".
export const buildWaitingPayload = (
  node: WaitNode,
  state: State,
  config: Pick<Config, "gitHost" | "pullRequest">,
): (TriggerSettings & Readonly<{ trigger: TriggerKind }>) | null => {
  const { trigger, checkEvery, waitAfterComment } = node;
  if (trigger === undefined || config.gitHost !== "github") return null;
  if (listRunPullRequests(state).length === 0) return null;
  const step = PullRequestSettingsSchema.parse({ checkEvery, waitAfterComment });
  const project = config.pullRequest;
  return {
    trigger,
    checkEveryMs: step.checkEvery ?? project?.checkEvery ?? DEFAULT_TRIGGER_SETTINGS.checkEveryMs,
    waitAfterCommentMs:
      step.waitAfterComment ??
      project?.waitAfterComment ??
      DEFAULT_TRIGGER_SETTINGS.waitAfterCommentMs,
  };
};

// Each id names the wait, so a second write of the event finds the first.
export const buildWaitingId = (nodeRunId: string): string => `trigger-waiting:${nodeRunId}`;
const buildFiredId = (nodeRunId: string): string => `trigger-fired:${nodeRunId}`;

// What ended the wait, when that was stored but the step may not have ended yet.
export const readFiredUpdate = async (
  storage: IStorage,
  runId: string,
  nodeRunId: string,
): Promise<PullRequestUpdate | undefined> => {
  const fired = await storage.runs.readEvent(runId, buildFiredId(nodeRunId));
  return fired === undefined ? undefined : TriggerFiredEvent.parse(fired).payload;
};

// Stores the event that ends a wait and gives its payload; called again for the same wait, it gives
// the payload stored first.
export const storeFiredUpdate = async (
  storage: IStorage,
  run: RunRef,
  nodeRunId: string,
  update: PullRequestUpdate,
): Promise<Result<PullRequestUpdate>> => {
  const waiting = TriggerWaitingEvent.safeParse(
    await storage.runs.readEvent(run.id, buildWaitingId(nodeRunId)),
  );
  if (!waiting.success) return { ok: false, error: `${nodeRunId} never waited on a trigger` };
  const stored = await appendRunEventIf(
    storage,
    run,
    {
      id: buildFiredId(nodeRunId),
      type: "workflow.trigger.fired",
      source: "workflow",
      nodeId: waiting.data.nodeId,
      nodeRunId,
      payload: update,
    },
    (state) => state !== null && findTriggerWait(state)?.details.nodeRunId === nodeRunId,
  );
  if (!stored.ok) return { ok: false, error: `${nodeRunId} did not end its wait: ${stored.error}` };
  return { ok: true, value: TriggerFiredEvent.parse(stored.value.event).payload };
};
