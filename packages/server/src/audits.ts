import { mkdir, rm } from "node:fs/promises";
import {
  auditRunName,
  buildAuditWorkflow,
  buildWeeklyWorkflow,
  findNoFit,
  loadAudit,
  loadWeeklyAudit,
  type Period,
  pluginRoot,
  readMeasuredRun,
  writeAuditWorkflow,
} from "@yok/core";
import {
  type ILogger,
  type IPullRequests,
  type JsonObject,
  JsonObjectSchema,
  type MeasuredRun,
  type Result,
  runDirOf,
  type WorkflowRun,
} from "@yok/sdk";
import type { AuditCronTrigger, AuditWeeklyTrigger, Fire, RunEndTrigger } from "@yok/sdk/internal";
import { Hono } from "hono";
import { errorResponse, jsonBody, queryParams, type Vars } from "./api.ts";
import { ListFixesQuerySchema, type StartAuditBody, StartAuditBodySchema } from "./protocol.ts";
import { type GitDeps, type LaunchError, type RunDeps, refused, startProjectRun } from "./run.ts";
import type { TriggerDeps } from "./trigger.ts";

export type StartedAudit = Readonly<{ audit: string; runId: string; name: string; view: string }>;

type Launch = Readonly<{
  project: Readonly<{ name: string; path: string }>;
  audit: string;
  name: string;
  workflow: JsonObject;
  input: unknown;
  run?: MeasuredRun;
}>;

// Writes the audit run's workflow into its own folder and starts it as an audit run; the folder
// goes again when the start is refused or throws, since the run never stored it.
const launchAudit = async (
  launch: Launch,
  deps: RunDeps & GitDeps,
  log: ILogger,
): Promise<Result<StartedAudit, LaunchError>> => {
  const { project, audit, name } = launch;
  const runDir = runDirOf(project.path, name);
  // names have one-second resolution: a folder that is already there is another start's to keep
  if ((await mkdir(runDir, { recursive: true })) === undefined) {
    return refused(409, "conflict", `audit run name ${name} is taken; try again in a second`);
  }
  const workflow = await writeAuditWorkflow(runDir, launch.workflow, launch.run);
  const removeRunDir = () => rm(runDir, { recursive: true, force: true });
  const launched = await startProjectRun(
    {
      project: project.name,
      workflow,
      inputs: JsonObjectSchema.parse(launch.input),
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
  const stored = await deps.storage.projects.find(measured.project);
  if (stored === undefined) return refused(400, "bad-request", `no project ${measured.project}`);
  const project = { name: measured.project, path: stored.path };
  const run = await readMeasuredRun(deps.storage, measured.id);
  if (!run.ok) return refused(400, "bad-request", run.error);
  const yokRoot = pluginRoot();
  const loaded = await loadAudit(ref, project.path, yokRoot);
  if (!loaded.ok) return refused(400, "bad-request", loaded.error);
  const audit = loaded.value.name;
  const { type, workflows, trigger } = loaded.value.audit;
  if (from === "trigger" && trigger === undefined) {
    return refused(400, "bad-request", `audit ${audit} has no trigger block any more`);
  }
  if (type !== "per-run") {
    return refused(
      400,
      "bad-request",
      `audit ${audit} is weekly; start it with --from DATE --to DATE`,
    );
  }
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
  return launchAudit(
    { project, audit, name, workflow: built.workflow, input: built.input, run: run.value },
    deps,
    log,
  );
};

const dayAfter = (day: string): Date => {
  const start = new Date(`${day}T00:00:00`);
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
};

// FROM's first moment to the moment TO ends, both whole days in the server's zone.
export const readPeriod = (from: string, to: string): Result<Period> => {
  const start = new Date(`${from}T00:00:00`);
  const end = dayAfter(to);
  if (end <= start) return { ok: false, error: `--to ${to} is before --from ${from}` };
  return { ok: true, value: { start: start.toISOString(), end: end.toISOString() } };
};

// Builds the weekly audit's workflow for PERIOD and starts it as an audit run of PROJECT. From a
// trigger, the audit file must still ask for it.
export const startWeeklyAudit = async (
  ref: string,
  project: Readonly<{ name: string; path: string }>,
  period: Period,
  deps: RunDeps & GitDeps,
  log: ILogger,
  from: "api" | "trigger" = "api",
): Promise<Result<StartedAudit, LaunchError>> => {
  const yokRoot = pluginRoot();
  const loaded = await loadWeeklyAudit(ref, project.path, yokRoot);
  if (!loaded.ok) return refused(400, "bad-request", loaded.error);
  const audit = loaded.value.name;
  if (from === "trigger" && loaded.value.audit.trigger === undefined) {
    return refused(400, "bad-request", `audit ${audit} has no trigger block any more`);
  }
  const name = auditRunName(audit, "week", new Date());
  const built = buildWeeklyWorkflow(loaded.value, period, {
    yokRoot,
    runDir: runDirOf(project.path, name),
    project: project.name,
    projectRoot: project.path,
  });
  return launchAudit(
    { project, audit, name, workflow: built.workflow, input: built.input },
    deps,
    log,
  );
};

type NotFound = Readonly<{ status: 400 | 404; message: string }>;

const notFound = (status: NotFound["status"], message: string): Result<never, NotFound> => ({
  ok: false,
  error: { status, message },
});

// The run RUN names: by its id, else by its name in PROJECT, else by a name only one project has.
const findMeasured = async (
  storage: RunDeps["storage"],
  run: string,
  project: string | undefined,
): Promise<Result<WorkflowRun, NotFound>> => {
  const byId = await storage.runs.findRun(run);
  if (byId !== undefined) return { ok: true, value: byId };
  const named = await storage.runs.findRunsByName(run);
  if (project !== undefined) {
    const own = named.find((candidate) => candidate.project === project);
    return own === undefined
      ? notFound(404, `no run ${run} in project ${project}`)
      : { ok: true, value: own };
  }
  const projects = [...new Set(named.map((candidate) => candidate.project))];
  if (projects.length > 1) {
    const listed = projects.toSorted().join(", ");
    return notFound(
      400,
      `run ${run} is in more than one project (${listed}); name the project or the run's id`,
    );
  }
  const [only] = named;
  return only === undefined ? notFound(404, `no run ${run}`) : { ok: true, value: only };
};

// The weekly start: the project named, read from the store, over the period's whole days.
const startWeekly = async (
  body: StartAuditBody,
  deps: RunDeps & GitDeps,
  log: ILogger,
): Promise<Result<StartedAudit, LaunchError>> => {
  const { audit, project: name, from, to } = body;
  if (from === undefined || to === undefined) {
    return refused(400, "bad-request", "give from and to");
  }
  if (name === undefined) {
    return refused(
      400,
      "bad-request",
      "a weekly audit needs its project: run it in the project's checkout or pass --project NAME",
    );
  }
  const stored = await deps.storage.projects.find(name);
  if (stored === undefined) return refused(400, "bad-request", `no project ${name}`);
  const period = readPeriod(from, to);
  if (!period.ok) return refused(400, "bad-request", period.error);
  return startWeeklyAudit(audit, { name, path: stored.path }, period.value, deps, log);
};

// Mounted at /audits by app.ts.
export const auditRoutes = (deps: RunDeps & GitDeps) =>
  new Hono<{ Variables: Vars }>()
    .post("/runs", jsonBody(StartAuditBodySchema), async (c) => {
      const body = c.req.valid("json");
      const { run, project, audit } = body;
      if (run === undefined) {
        const started = await startWeekly(body, deps, c.get("log").child({ component: "audits" }));
        if (!started.ok) {
          const { status, code, message, details } = started.error;
          return errorResponse(c, status, code, message, details);
        }
        return c.json(started.value, 201);
      }
      const found = await findMeasured(deps.storage, run, project);
      if (!found.ok) {
        const { status, message } = found.error;
        return errorResponse(c, status, status === 404 ? "not-found" : "bad-request", message);
      }
      const measured = found.value;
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
    })
    .get("/fixes", queryParams(ListFixesQuerySchema), async (c) => {
      const fixes = await deps.storage.audits.listFixes(c.req.valid("query"));
      return c.json({ fixes }, 200);
    })
    .get("/fixes/:id", async (c) => {
      const id = c.req.param("id");
      const found = await deps.storage.audits.findFix(id);
      if (found === undefined) return errorResponse(c, 404, "not-found", `no fix ${id}`);
      // a row's free-form details are left out: their JSON type is too deep for the client's types
      const rows = found.rows.map(({ details: _details, ...row }) => row);
      return c.json({ fix: found.fix, rows }, 200);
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
  trigger: RunEndTrigger | AuditCronTrigger,
  run: WorkflowRun,
  endedAt: string,
  deps: TriggerDeps,
): Promise<Fire["status"] | null> => {
  const base = {
    triggerId: trigger.id,
    slot: endedAt,
    forRun: run.id,
    at: deps.now().toISOString(),
  };
  // Claimed once per run, so the audit is never started twice. One still starting 2 minutes on had
  // its server stop first: the log shows it failed, and the person audits the run with yok audit.
  const claimed: Fire = { ...base, status: "starting" };
  if (!(await deps.storage.triggers.claimRunEnd(claimed))) return null;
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
  return fire.status;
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

const DAY_MS = 24 * 60 * 60 * 1000;

// AT's calendar day in TIMEZONE, as YYYY-MM-DD.
const dayIn = (at: Date, timezone: string): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);

// The calendar day before DAY (YYYY-MM-DD).
const dayBefore = (day: string): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

// True when ENDED_AT falls on SLOT's day or the day before, in TIMEZONE.
export const endedTodayOrYesterday = (endedAt: string, slot: Date, timezone: string): boolean => {
  const ended = dayIn(new Date(endedAt), timezone);
  const today = dayIn(slot, timezone);
  return ended === today || ended === dayBefore(today);
};

// When the run passed or failed, if that was on the slot's day or the day before; else null.
const findEndedAt = async (
  run: WorkflowRun,
  trigger: AuditCronTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<string | null> => {
  const state = await deps.storage.runs.readState(run.id);
  if (state === null || (state.status !== "completed" && state.status !== "failed")) return null;
  const { completedAt } = state;
  if (completedAt === null) return null;
  return endedTodayOrYesterday(completedAt, slot, trigger.timezone) ? completedAt : null;
};

// True when the pull request has a comment, line comment or review body that is not yok's and
// not by the pull request's author.
export const hasOutsideComment = async (host: IPullRequests, url: string): Promise<boolean> => {
  const viewed = await host.view(url);
  if (!viewed.ok) throw new Error(viewed.error);
  const discussion = await host.discussion(url);
  if (!discussion.ok) throw new Error(discussion.error);
  const { threads, comments, reviews } = discussion.value;
  const said = [...threads.flatMap((thread) => thread.comments), ...comments, ...reviews];
  return said.some(
    (comment) =>
      !comment.byYok && comment.body.trim() !== "" && comment.author !== viewed.value.author,
  );
};

// True when one of the run's pull requests has an outside comment. An unreadable pull request
// is an error only when no readable one has a comment.
const prHasOutsideComment = async (run: WorkflowRun, deps: TriggerDeps): Promise<boolean> => {
  const urls = (await deps.storage.artifacts.list(run.id)).flatMap((row) =>
    row.type === "pull-request" && row.url !== null ? [row.url] : [],
  );
  if (urls.length === 0) return false;
  const host = await deps.gitHost(run.cwd);
  if (!host.ok) throw new Error(host.error);
  const failures: unknown[] = [];
  for (const url of urls) {
    try {
      if (await hasOutsideComment(host.value, url)) return true;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  return false;
};

type Checked = "started" | "failed" | "skipped" | "unreadable" | "passed-over";

// Why no metric of the trigger's audit fits the run; null when one fits, or when the project,
// audit or run cannot be read, which the audit's start then reports.
const findAuditMisfit = async (
  trigger: AuditCronTrigger,
  run: WorkflowRun,
  deps: TriggerDeps,
): Promise<string | null> => {
  const project = await deps.storage.projects.find(run.project);
  if (project === undefined) return null;
  const measured = await readMeasuredRun(deps.storage, run.id);
  const loaded = await loadAudit(trigger.audit, project.path, pluginRoot());
  if (!measured.ok || !loaded.ok) return null;
  return findNoFit(loaded.value, measured.value);
};

// Records the run as skipped, once, so a later slot passes it over.
const skipRun = async (
  trigger: AuditCronTrigger,
  run: WorkflowRun,
  endedAt: string,
  reason: string,
  deps: TriggerDeps,
): Promise<Checked> => {
  const fire: Fire = {
    triggerId: trigger.id,
    slot: endedAt,
    forRun: run.id,
    status: "skipped",
    reason,
    at: deps.now().toISOString(),
  };
  if (!(await deps.storage.triggers.claimRunEnd(fire))) return "passed-over";
  deps.log.info({ ...fire, trigger: trigger.name }, "audit-cron skipped a run");
  return "skipped";
};

const checkRun = async (
  trigger: AuditCronTrigger,
  run: WorkflowRun,
  slot: Date,
  deps: TriggerDeps,
): Promise<Checked> => {
  const endedAt = await findEndedAt(run, trigger, slot, deps);
  if (endedAt === null) return "passed-over";
  if (await deps.storage.audits.hasAudit(trigger.project, trigger.name, run.id)) {
    return "passed-over";
  }
  const outside = await prHasOutsideComment(run, deps).catch((error: unknown) => {
    deps.log.warn(
      { err: error, runId: run.id, trigger: trigger.name },
      "could not read the run's PR",
    );
    return null;
  });
  if (outside === null) return "unreadable";
  if (!outside) return "passed-over";
  const misfit = await findAuditMisfit(trigger, run, deps);
  if (misfit !== null) return skipRun(trigger, run, endedAt, misfit, deps);
  const status = await fireRunEnd(trigger, run, endedAt, deps);
  if (status === null) return "passed-over";
  return status === "started" ? "started" : "failed";
};

// One slot of an audit-cron trigger: audits each run that ended that day or the day before and
// whose PR has an outside comment, once per run, and logs one fire for the slot.
export const fireAuditCron = async (
  trigger: AuditCronTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<Fire> => {
  const runs = (await deps.storage.runs.listRuns()).filter(
    (run) =>
      run.source !== "audit" &&
      run.project === trigger.project &&
      trigger.workflows.includes(run.workflow),
  );
  // one after another: a night with many runs never opens many `gh` calls at once
  const checked: Checked[] = [];
  for (const run of runs) checked.push(await checkRun(trigger, run, slot, deps));
  const count = (kind: Checked) => checked.filter((each) => each === kind).length;
  const [started, failed, skipped, unreadable] = [
    count("started"),
    count("failed"),
    count("skipped"),
    count("unreadable"),
  ];
  const reason = `started ${started} audit(s); ${failed} failed to start; ${skipped} run(s) skipped as no metric fits; ${unreadable} PR(s) could not be read`;
  const status = started > 0 ? "started" : failed > 0 ? "failed" : "skipped";
  const fire: Fire = {
    triggerId: trigger.id,
    slot: slot.toISOString(),
    status,
    reason: started + failed + skipped + unreadable === 0 ? "no run to audit" : reason,
    at: deps.now().toISOString(),
  };
  await deps.storage.triggers.appendFire(fire);
  deps.log.info(
    { trigger: trigger.name, project: trigger.project, ...fire },
    `audit-cron ${fire.status}`,
  );
  return fire;
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// One slot of an audit-weekly trigger: one weekly audit of the 7 days before the slot, and one
// fire saying how its start went.
export const fireAuditWeekly = async (
  trigger: AuditWeeklyTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<Fire> => {
  const log = deps.log.child({ component: "audits", trigger: trigger.name });
  const project = await deps.storage.projects.find(trigger.project);
  const period = {
    start: new Date(slot.getTime() - WEEK_MS).toISOString(),
    end: slot.toISOString(),
  };
  const started =
    project === undefined
      ? refused(400, "bad-request", `no project ${trigger.project}`)
      : await startWeeklyAudit(
          trigger.audit,
          { name: trigger.project, path: project.path },
          period,
          deps,
          log,
          "trigger",
        ).catch((error: unknown) => refused(502, "agent-failed", String(error)));
  const fire: Fire = {
    triggerId: trigger.id,
    slot: slot.toISOString(),
    ...(started.ok
      ? { status: "started" as const, runId: started.value.runId, runName: started.value.name }
      : { status: "failed" as const, reason: started.error.message }),
    at: deps.now().toISOString(),
  };
  await deps.storage.triggers.appendFire(fire);
  log.info({ ...fire }, `audit-weekly ${fire.status}`);
  return fire;
};
