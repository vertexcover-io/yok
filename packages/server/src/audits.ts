import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  auditRunName,
  buildAuditWorkflow,
  listRunEndAudits,
  loadAudit,
  pluginRoot,
  readMeasuredRun,
  writeAuditWorkflow,
} from "@yok/core";
import { type ILogger, JsonObjectSchema, type Result, runDirOf, type WorkflowRun } from "@yok/sdk";
import { Hono } from "hono";
import * as z from "zod";
import { errorResponse, jsonBody, type Vars } from "./api.ts";
import { StartAuditBodySchema } from "./protocol.ts";
import { type GitDeps, type LaunchError, type RunDeps, refused, startProjectRun } from "./run.ts";
import type { TriggerDeps } from "./trigger.ts";

export type StartedAudit = Readonly<{ audit: string; runId: string; name: string; view: string }>;

// Builds the audit's workflow for a run that passed or failed, writes it to the audit run's
// folder and starts it there as an audit run.
export const startAudit = async (
  ref: string,
  measured: WorkflowRun,
  deps: RunDeps & GitDeps,
  log: ILogger,
): Promise<Result<StartedAudit, LaunchError>> => {
  const project = await deps.storage.projects.find(measured.project);
  if (project === undefined) return refused(400, "bad-request", `no project ${measured.project}`);
  const run = await readMeasuredRun(deps.storage, measured.id);
  if (!run.ok) return refused(400, "bad-request", run.error);
  const yokRoot = pluginRoot();
  const loaded = await loadAudit(ref, project.path, yokRoot);
  if (!loaded.ok) return refused(400, "bad-request", loaded.error);
  const audit = loaded.value.name;
  const { type, workflows } = loaded.value.audit;
  if (type !== "per-run")
    return refused(400, "bad-request", `audit ${audit} is ${type}, not per-run`);
  if (!workflows.includes(run.value.workflow)) {
    const message = `audit ${audit} measures ${workflows.join(", ")} runs; ${run.value.name} is ${run.value.workflow}`;
    return refused(400, "bad-request", message);
  }
  const built = buildAuditWorkflow(loaded.value, run.value, join(yokRoot, "metrics", "schemas.ts"));
  if (built === null) {
    return refused(400, "bad-request", `no metric of audit ${audit} fits run ${run.value.name}`);
  }
  const name = auditRunName(audit, run.value.name, new Date());
  const runDir = runDirOf(project.path, name);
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

// A run that ended longer ago is not audited: a server down for a day starts none of that
// day's audits when it comes back. Six hours, as for a trigger's late slot.
const RUN_END_WINDOW_MS = 6 * 60 * 60 * 1000;

const StartedForSchema = z.looseObject({ forRun: z.string(), audit: z.string() });

const auditKey = (runId: string, audit: string): string => `${runId}:${audit}`;

// The run and audit every audit run was started for, from its own inputs.
const findStartedAudits = (runs: readonly WorkflowRun[]): ReadonlySet<string> =>
  new Set(
    runs.flatMap((run) => {
      if (run.source !== "audit") return [];
      const parsed = StartedForSchema.safeParse(run.inputs);
      return parsed.success ? [auditKey(parsed.data.forRun, parsed.data.audit)] : [];
    }),
  );

const ENDED = new Set(["completed", "failed", "cancelled"]);

// "audit" for a run that passed or failed within the window, "skip" for any other run that is
// over, and "wait" for a run still going or never started, which is looked at again next tick.
const judgeRun = async (
  run: WorkflowRun,
  deps: TriggerDeps,
): Promise<"audit" | "skip" | "wait"> => {
  const state = await deps.storage.runs.readState(run.id);
  if (state === null || !ENDED.has(state.status)) return "wait";
  if (state.status === "cancelled" || state.completedAt === null) return "skip";
  const age = deps.now().getTime() - Date.parse(state.completedAt);
  return age <= RUN_END_WINDOW_MS ? "audit" : "skip";
};

const startForRun = async (
  run: WorkflowRun,
  started: ReadonlySet<string>,
  deps: TriggerDeps,
): Promise<void> => {
  const project = await deps.storage.projects.find(run.project);
  if (project === undefined) return;
  const log = deps.log.child({ component: "audits", runId: run.id });
  const { audits, errors } = await listRunEndAudits(run.workflow, project.path, pluginRoot());
  for (const error of errors) log.warn({ error }, "audit file not loaded");
  const unstarted = audits.filter(({ name }) => !started.has(auditKey(run.id, name)));
  for (const { name: audit, ref } of unstarted) {
    // one audit that throws leaves the run's other audits to start
    const outcome = await startAudit(ref, run, deps, log).catch((error: unknown) =>
      refused(502, "agent-failed", String(error)),
    );
    if (outcome.ok) log.info({ audit, auditRun: outcome.value.runId }, "run-end audit started");
    else log.warn({ audit, reason: outcome.error.message }, "run-end audit not started");
  }
};

// Starts the run-end audits of every run that passed or failed in the last six hours. SEEN holds
// the runs this server process already looked at, so each is looked at once.
export const startRunEndAudits = async (deps: TriggerDeps, seen: Set<string>): Promise<void> => {
  const runs = await deps.storage.runs.listRuns();
  const started = findStartedAudits(runs);
  for (const run of runs.filter((each) => each.source !== "audit" && !seen.has(each.id))) {
    const judged = await judgeRun(run, deps);
    if (judged === "wait") continue;
    if (judged === "audit") await startForRun(run, started, deps);
    // after the start, so a run whose audits could not be listed is looked at again
    seen.add(run.id);
  }
};
