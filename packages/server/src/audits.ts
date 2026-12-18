import { mkdir, rm } from "node:fs/promises";
import {
  auditRunName,
  buildAuditWorkflow,
  loadAudit,
  pluginRoot,
  readMeasuredRun,
  writeAuditWorkflow,
} from "@yok/core";
import { type ILogger, JsonObjectSchema, type Result, runDirOf, type WorkflowRun } from "@yok/sdk";
import type { Fire, RunEndTrigger } from "@yok/sdk/internal";
import { Hono } from "hono";
import { errorResponse, jsonBody, type Vars } from "./api.ts";
import { StartAuditBodySchema } from "./protocol.ts";
import { type GitDeps, type LaunchError, type RunDeps, refused, startProjectRun } from "./run.ts";
import type { TriggerDeps } from "./trigger.ts";

export type StartedAudit = Readonly<{ audit: string; runId: string; name: string; view: string }>;

// Builds the audit's workflow for a run that passed or failed, writes it to the audit run's
// folder and starts it there as an audit run. From a trigger, the audit file must still ask for
// it, as a cron trigger's workflow is re-read each firing.
export const startAudit = async (
  ref: string,
  measured: WorkflowRun,
  deps: RunDeps & GitDeps,
  log: ILogger,
  from: "api" | "trigger" = "api",
): Promise<Result<StartedAudit, LaunchError>> => {
  const project = await deps.storage.projects.find(measured.project);
  if (project === undefined) return refused(400, "bad-request", `no project ${measured.project}`);
  const run = await readMeasuredRun(deps.storage, measured.id);
  if (!run.ok) return refused(400, "bad-request", run.error);
  const yokRoot = pluginRoot();
  const loaded = await loadAudit(ref, project.path, yokRoot);
  if (!loaded.ok) return refused(400, "bad-request", loaded.error);
  const audit = loaded.value.name;
  const { type, workflows, trigger } = loaded.value.audit;
  if (from === "trigger" && trigger === undefined) {
    return refused(400, "bad-request", `audit ${audit} has no trigger: { on: run-end } any more`);
  }
  if (type !== "per-run")
    return refused(400, "bad-request", `audit ${audit} is ${type}, not per-run`);
  if (!workflows.includes(run.value.workflow)) {
    const message = `audit ${audit} measures ${workflows.join(", ")} runs; ${run.value.name} is ${run.value.workflow}`;
    return refused(400, "bad-request", message);
  }
  const name = auditRunName(audit, run.value.name, new Date());
  const runDir = runDirOf(project.path, name);
  const built = buildAuditWorkflow(loaded.value, run.value, { yokRoot, runDir });
  if (built === null) {
    return refused(400, "bad-request", `no metric of audit ${audit} fits run ${run.value.name}`);
  }
  // names have one-second resolution: a folder that is already there is another start's to keep
  if ((await mkdir(runDir, { recursive: true })) === undefined) {
    return refused(409, "conflict", `audit run name ${name} is taken; try again in a second`);
  }
  const workflow = await writeAuditWorkflow(runDir, built.workflow);
  // the run is never stored when its start is refused or throws, so nothing else owns its folder
  const removeRunDir = () => rm(runDir, { recursive: true, force: true });
  const launched = await startProjectRun(
    {
      project: measured.project,
      workflow,
      inputs: JsonObjectSchema.parse(built.input),
      name,
      policies: { interaction: false },
    },
    deps,
    log,
    { source: "audit", permissionMode: "auto" },
  ).catch(async (error: unknown) => {
    await removeRunDir();
    throw error;
  });
  if (!launched.ok) {
    await removeRunDir();
    return launched;
  }
  return {
    ok: true,
    value: { audit, runId: launched.value.run.id, name, view: launched.value.view },
  };
};

// Mounted at /audits by app.ts.
export const auditRoutes = (deps: RunDeps & GitDeps) =>
  new Hono<{ Variables: Vars }>().post("/runs", jsonBody(StartAuditBodySchema), async (c) => {
    const { run, audit } = c.req.valid("json");
    const measured =
      (await deps.storage.runs.findRun(run)) ?? (await deps.storage.runs.findRunsByName(run))[0];
    if (measured === undefined) return errorResponse(c, 404, "not-found", `no run ${run}`);
    if (measured.source === "audit") {
      return errorResponse(
        c,
        400,
        "bad-request",
        `run ${run} is an audit run; audits measure other runs`,
      );
    }
    const started = await startAudit(
      audit,
      measured,
      deps,
      c.get("log").child({ component: "audits" }),
    );
    if (!started.ok) {
      const { status, code, message, details } = started.error;
      return errorResponse(c, status, code, message, details);
    }
    return c.json(started.value, 201);
  });

const ENDED = new Set(["completed", "failed", "cancelled"]);

// The time the run passed or failed after the trigger was added; "skip" for any other run that
// is over, and "wait" for a run still going, which is looked at again next tick. Both times are
// toISOString's UTC with milliseconds, so they compare as strings.
const judgeRun = async (
  run: WorkflowRun,
  trigger: RunEndTrigger,
  deps: TriggerDeps,
): Promise<string> => {
  const state = await deps.storage.runs.readState(run.id);
  if (state === null || !ENDED.has(state.status)) return "wait";
  if (state.status === "cancelled" || state.completedAt === null) return "skip";
  return state.completedAt > trigger.createdAt ? state.completedAt : "skip";
};

const fireRunEnd = async (
  trigger: RunEndTrigger,
  run: WorkflowRun,
  endedAt: string,
  deps: TriggerDeps,
): Promise<void> => {
  const base = {
    triggerId: trigger.id,
    slot: endedAt,
    forRun: run.id,
    at: deps.now().toISOString(),
  };
  // claimed as failed, so a server that dies before the audit starts leaves no fire reading started;
  // the reason is read while the audit starts too, so it says so
  const claimed: Fire = {
    ...base,
    status: "failed",
    reason: "starting the audit; stays failed only if the server stopped before it started",
  };
  if (!(await deps.storage.triggers.claimRunEnd(claimed))) return;
  const log = deps.log.child({ component: "audits", runId: run.id, trigger: trigger.name });
  // one audit that throws leaves the other triggers to fire
  const outcome = await startAudit(trigger.audit, run, deps, log, "trigger").catch(
    (error: unknown) => refused(502, "agent-failed", String(error)),
  );
  const fire: Fire = outcome.ok
    ? { ...base, status: "started", runId: outcome.value.runId, runName: outcome.value.name }
    : { ...base, status: "failed", reason: outcome.error.message };
  await deps.storage.triggers.settleRunEnd(fire);
  log.info(fire, `run-end trigger ${fire.status}`);
};

// Starts each run-end trigger's audit for every run of its workflows that passed or failed after
// it was added. SEEN holds the trigger and run pairs this server process already decided.
export const fireRunEndTriggers = async (deps: TriggerDeps, seen: Set<string>): Promise<void> => {
  const triggers = (await deps.storage.triggers.list()).filter(
    (trigger): trigger is RunEndTrigger => trigger.kind === "run-end",
  );
  if (triggers.length === 0) return;
  const runs = (await deps.storage.runs.listRuns()).filter((run) => run.source !== "audit");
  for (const trigger of triggers) {
    const mine = runs.filter(
      (run) => run.project === trigger.project && trigger.workflows.includes(run.workflow),
    );
    for (const run of mine.filter((each) => !seen.has(`${trigger.id}:${each.id}`))) {
      const judged = await judgeRun(run, trigger, deps);
      if (judged === "wait") continue;
      if (judged !== "skip") await fireRunEnd(trigger, run, judged, deps);
      seen.add(`${trigger.id}:${run.id}`);
    }
  }
};
