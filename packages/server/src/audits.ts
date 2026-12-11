import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  auditRunName,
  buildAuditWorkflow,
  loadAudit,
  pluginRoot,
  readMeasuredRun,
  writeAuditWorkflow,
} from "@yok/core";
import { type ILogger, JsonObjectSchema, type Result, runDirOf, type WorkflowRun } from "@yok/sdk";
import { Hono } from "hono";
import { errorResponse, jsonBody, type Vars } from "./api.ts";
import { StartAuditBodySchema } from "./protocol.ts";
import { type GitDeps, type LaunchError, type RunDeps, refused, startProjectRun } from "./run.ts";

export type StartedAudit = Readonly<{ audit: string; runId: string; name: string; view: string }>;

// Builds the audit's workflow for a run that passed or failed, writes it to the audit run's
// folder and starts it there as an audit run.
export const startAudit = async (
  audit: string,
  measured: WorkflowRun,
  deps: RunDeps & GitDeps,
  log: ILogger,
): Promise<Result<StartedAudit, LaunchError>> => {
  const project = await deps.storage.projects.find(measured.project);
  if (project === undefined) return refused(400, "bad-request", `no project ${measured.project}`);
  const run = await readMeasuredRun(deps.storage, measured.id);
  if (!run.ok) return refused(400, "bad-request", run.error);
  const yokRoot = pluginRoot();
  const loaded = await loadAudit(audit, [project.path], yokRoot);
  if (!loaded.ok) return refused(400, "bad-request", loaded.error);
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
  const workflow = await writeAuditWorkflow(runDir, built.workflow);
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
  );
  if (!launched.ok) {
    // the run was never stored, so nothing else owns its folder
    await rm(runDir, { recursive: true, force: true });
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
