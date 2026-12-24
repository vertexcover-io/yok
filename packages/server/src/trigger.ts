import { relative, resolve } from "node:path";
import {
  isAuditRef,
  isWorkflowFile,
  loadAudit,
  pluginRoot,
  unwrap,
  WorkflowError,
} from "@yok/core";
import type { ILogger, IPullRequests, Result } from "@yok/sdk";
import { SlugSchema } from "@yok/sdk";
import type {
  AuditCronTrigger,
  AuditWeeklyTrigger,
  CronTrigger,
  Fire,
  ScheduledTrigger,
  Trigger,
  TriggerDraft,
} from "@yok/sdk/internal";
import { Cron } from "croner";
import type { Context } from "hono";
import { Hono } from "hono";
import { errorResponse, jsonBody, queryParams, type Vars } from "./api.ts";
import { fireAuditCron, fireAuditWeekly, fireRunEndTriggers } from "./audits.ts";
import { isRunGoing } from "./delivery.ts";
import { pickProject } from "./projects.ts";
import {
  type AddTriggerBody,
  AddTriggerBodySchema,
  type TriggerRef,
  TriggerRefSchema,
} from "./protocol.ts";
import { compileWorkflow, type GitDeps, type RunDeps, startProjectRun } from "./run.ts";

type Schedule = Readonly<{ cron: string; timezone: string }>;

// A slot more than 6h old is skipped, not fired: a 9am digest is no use at 6pm.
const LATE_AFTER_MS = 6 * 60 * 60 * 1000;

const parseSchedule = ({ cron, timezone }: Schedule): Cron =>
  new Cron(cron, { mode: "5-part", timezone, paused: true });

export const nextSlot = (schedule: Schedule, after: Date): Date => {
  const next = parseSchedule(schedule).nextRun(after);
  // Can't happen for a saved trigger: compile rejects a cron that never fires.
  if (next === null) throw new Error(`cron "${schedule.cron}" has no next run`);
  return next;
};

export type DueSlot = Readonly<{
  slot: Date;
  // the first slot we slept through, or null if none were missed
  missedFrom: Date | null;
  tooLate: boolean;
  next: Date;
}>;

// Null until nextFireAt has passed. After a sleep, only the latest passed slot fires; the
// skipped ones are reported through missedFrom.
export const dueSlot = (
  trigger: Schedule & Readonly<{ nextFireAt: string }>,
  now: Date,
): DueSlot | null => {
  const due = new Date(trigger.nextFireAt);
  if (now < due) return null;
  // previousRuns only finds slots strictly before the time given, ignoring milliseconds. The
  // extra second lets a slot at exactly `now` count; slots are a minute apart, so it can't
  // reach the next one.
  const [latest] = parseSchedule(trigger).previousRuns(1, new Date(now.getTime() + 1000));
  const slot = latest !== undefined && latest > due ? latest : due;
  return {
    slot,
    missedFrom: slot > due ? due : null,
    tooLate: now.getTime() - slot.getTime() > LATE_AFTER_MS,
    next: nextSlot(trigger, now),
  };
};

export type TriggerRouteDeps = RunDeps &
  GitDeps &
  Readonly<{
    // the project's git host, which an audit-cron trigger reads each run's PR through
    gitHost: (cwd: string) => Promise<Result<IPullRequests>>;
  }>;
export type TriggerDeps = TriggerRouteDeps & Readonly<{ log: ILogger; now: () => Date }>;

type Outcome = Pick<Fire, "status" | "reason" | "runId" | "runName">;

// NAME-YYYYMMDD-HHMMSS in the trigger's timezone. `orchestrate init` refuses a run folder that
// already exists, so every firing needs a new name.
const runNameFor = (trigger: CronTrigger, slot: Date): string => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: trigger.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(slot)
      .map((part) => [part.type, part.value]),
  );
  return `${trigger.name}-${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}`;
};

const isLastRunGoing = async (trigger: CronTrigger, deps: TriggerDeps): Promise<boolean> => {
  const fires = await deps.storage.triggers.readFires(trigger.id, Number.MAX_SAFE_INTEGER);
  const started = fires.findLast((fire) => fire.status === "started");
  if (started?.runId === undefined) return false;
  const run = await deps.storage.runs.findRun(started.runId);
  return run !== undefined && (await isRunGoing(run, started.at, deps));
};

const launchFiring = async (
  trigger: CronTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<Outcome> => {
  if (await isLastRunGoing(trigger, deps)) {
    return { status: "skipped", reason: "previous run still running" };
  }
  // Compiled here only to read the trigger block; startProjectRun compiles it again after the pull.
  const root = unwrap(await pickProject(deps.storage, deps.home, trigger.project)).path;
  const { plan } = unwrap(await compileWorkflow(trigger.workflow, root, trigger.config));
  if (plan.trigger === undefined) {
    return { status: "failed", reason: `${trigger.workflow} has no trigger block any more` };
  }
  if (!("cron" in plan.trigger)) {
    return { status: "failed", reason: `${trigger.workflow}'s trigger has no cron any more` };
  }
  const runName = runNameFor(trigger, slot);
  const launched = await startProjectRun(
    {
      project: trigger.project,
      workflow: trigger.workflow,
      ...(trigger.config === null ? {} : { config: trigger.config }),
      inputs: plan.trigger.inputs,
      name: runName,
      // nobody is attached to answer a question
      policies: { interaction: false },
    },
    deps,
    deps.log,
    {
      source: "trigger",
      permissionMode: plan.trigger.permissionMode,
      // `yok trigger rm` may have run while the doctor was checking; don't start a removed trigger.
      // The id, not the name: a trigger removed and re-added meanwhile is another trigger.
      stillWanted: async () =>
        (await deps.storage.triggers.find(trigger.project, trigger.name))?.id === trigger.id,
    },
  );
  // Only the registration step refuses with a conflict, and a project with triggers cannot be
  // removed, so a conflict means the trigger was.
  if (!launched.ok && launched.error.code === "conflict") {
    return { status: "skipped", reason: "removed" };
  }
  if (!launched.ok) return { status: "failed", reason: launched.error.message };
  return { status: "started", runId: launched.value.run.id, runName };
};

const describeError = (error: unknown): string => {
  if (error instanceof WorkflowError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
};

const recordFire = async (
  trigger: Trigger,
  slot: Date,
  outcome: Outcome,
  deps: TriggerDeps,
): Promise<Fire> => {
  const fire: Fire = {
    triggerId: trigger.id,
    slot: slot.toISOString(),
    ...outcome,
    at: deps.now().toISOString(),
  };
  await deps.storage.triggers.appendFire(fire);
  deps.log.info(
    { trigger: trigger.name, project: trigger.project, ...fire },
    `trigger ${fire.status}`,
  );
  return fire;
};

// Never throws: every outcome, an error included, becomes a row in the fire log, unless the
// trigger was removed meanwhile and its log went with it.
export const fireTrigger = async (
  trigger: CronTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<Fire> => {
  const outcome = await launchFiring(trigger, slot, deps).catch(
    (error: unknown): Outcome => ({ status: "failed", reason: describeError(error) }),
  );
  return recordFire(trigger, slot, outcome, deps);
};

const fireAudit = (
  trigger: AuditCronTrigger | AuditWeeklyTrigger,
  slot: Date,
  deps: TriggerDeps,
): Promise<Fire> =>
  trigger.kind === "audit-weekly"
    ? fireAuditWeekly(trigger, slot, deps)
    : fireAuditCron(trigger, slot, deps);

// The run-end trigger and run pairs the tick has decided since this server started.
const decidedRuns = new Set<string>();

export const tick = async (deps: TriggerDeps): Promise<void> => {
  const now = deps.now();
  const triggers = await deps.storage.triggers.list();
  const scheduled = triggers.filter(
    (trigger): trigger is ScheduledTrigger => trigger.kind !== "run-end",
  );
  for (const trigger of scheduled) {
    const due = dueSlot(trigger, now);
    if (due === null) continue;
    // Move nextFireAt on before firing, so a crash mid-firing can't fire this slot again.
    // False means the trigger was removed or re-added meanwhile: leave it alone.
    if (!(await deps.storage.triggers.setNextFireAt(trigger, due.next.toISOString()))) continue;
    if (due.missedFrom !== null) {
      const reason = `missed: slept through the slots up to ${due.slot.toISOString()}`;
      await recordFire(trigger, due.missedFrom, { status: "skipped", reason }, deps);
    }
    if (due.tooLate) {
      const reason = "too late: more than 6h past its slot";
      await recordFire(trigger, due.slot, { status: "skipped", reason }, deps);
      continue;
    }
    if (trigger.kind === "cron") await fireTrigger(trigger, due.slot, deps);
    else {
      await fireAudit(trigger, due.slot, deps).catch((error: unknown) =>
        deps.log.error({ err: error, trigger: trigger.name }, `${trigger.kind} trigger failed`),
      );
    }
  }
  await fireRunEndTriggers(deps, decidedRuns).catch((error: unknown) =>
    deps.log.error({ err: error }, "run-end triggers failed"),
  );
};

// One check every 15s for what is due, rather than a timer per trigger, so slots missed while
// the laptop slept or the server restarted are caught at the next check.
const TICK_MS = 15_000;
let timer: Timer | undefined;
let scheduling = false;
let firing: Promise<unknown> = Promise.resolve();

// A one-slot lock: jobs run one at a time, in order. Ticks and `yok trigger fire` both go
// through it. If two firings overlapped, both could see "no run going" and each start one.
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const done = firing.then(work);
  firing = done.catch(() => undefined);
  return done;
};

// The next tick is scheduled only after this one ends, so a slow tick never stacks up behind
// another (setInterval would).
const tickThenWait = (deps: TriggerDeps): void => {
  void inTurn(() => tick(deps))
    .catch((error: unknown) => deps.log.error({ err: error }, "trigger tick failed"))
    .then(() => {
      if (scheduling) timer = setTimeout(tickThenWait, TICK_MS, deps);
    });
};

export const startScheduler = (deps: TriggerDeps): void => {
  scheduling = true;
  tickThenWait(deps);
};

export const stopScheduler = (): Promise<void> => {
  scheduling = false;
  clearTimeout(timer);
  timer = undefined;
  return firing.then(() => undefined);
};

const LOG_LIMIT = 20;

// Saves the trigger unless the project was removed meanwhile or the name or target is taken.
const saveDraft = async (
  c: Context<{ Variables: Vars }>,
  deps: TriggerRouteDeps,
  root: string,
  draft: TriggerDraft,
) => {
  // Checked again just before the save: the project may have been removed during the compile.
  // A removal after the check deletes the saved trigger with its project.
  const saved =
    (await deps.storage.projects.find(draft.project))?.path === root
      ? await deps.storage.triggers.save(draft)
      : null;
  if (saved === null) {
    return errorResponse(c, 409, "conflict", `project ${draft.project} was removed`);
  }
  if (!saved.ok) {
    const clash = saved.error;
    const target = clash.kind === "cron" ? clash.workflow : clash.audit;
    return errorResponse(
      c,
      409,
      "conflict",
      `trigger ${clash.name} already runs ${target} in project ${draft.project}; run yok trigger rm ${clash.name} --project ${draft.project} first`,
    );
  }
  const trigger = saved.value;
  c.get("log").info({ trigger }, "trigger saved");
  return c.json({ trigger }, 201);
};

const addAuditTrigger = async (
  c: Context<{ Variables: Vars }>,
  deps: TriggerRouteDeps,
  { project, workflow: ref }: AddTriggerBody,
  root: string,
) => {
  const loaded = await loadAudit(ref, root, pluginRoot());
  if (!loaded.ok) return errorResponse(c, 400, "bad-request", loaded.error);
  const { name, audit } = loaded.value;
  if (audit.trigger === undefined) {
    const message = `audit ${name} has no trigger: { on: run-end } or { cron }, so nothing would start it`;
    return errorResponse(c, 400, "bad-request", message);
  }
  const target = {
    name,
    project,
    // a file by its one absolute spelling; yok's audit by name, so it follows `yok update`
    audit: isWorkflowFile(ref) ? resolve(root, ref) : ref,
    workflows: audit.workflows,
  };
  if ("on" in audit.trigger) return saveDraft(c, deps, root, { kind: "run-end", ...target });
  const schedule = {
    cron: audit.trigger.cron,
    timezone: audit.trigger.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  const next = (() => {
    try {
      return nextSlot(schedule, new Date()).toISOString();
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  })();
  if (next instanceof Error) {
    return errorResponse(
      c,
      400,
      "bad-request",
      `audit ${name}: cron "${schedule.cron}": ${next.message}`,
    );
  }
  // a weekly audit runs once per slot; a per-run one audits each run that ended near it
  const kind = audit.type === "weekly" ? "audit-weekly" : "audit-cron";
  return saveDraft(c, deps, root, { kind, ...target, ...schedule, nextFireAt: next });
};

const addTrigger = async (
  c: Context<{ Variables: Vars }>,
  deps: TriggerRouteDeps,
  body: AddTriggerBody,
) => {
  const { project, workflow, config } = body;
  const picked = await pickProject(deps.storage, deps.home, project);
  if (!picked.ok) return errorResponse(c, 400, "bad-request", picked.error);
  const root = picked.value.path;
  if (await isAuditRef(workflow, root, pluginRoot())) return addAuditTrigger(c, deps, body, root);
  const configPath = config === undefined ? null : resolve(root, config);
  const compiled = await compileWorkflow(workflow, root, configPath);
  if (!compiled.ok) return errorResponse(c, 400, "bad-request", compiled.error);
  const { plan, workflowPath } = compiled.value;
  if (plan.trigger === undefined) {
    return errorResponse(c, 400, "bad-request", `${workflow} has no trigger block`);
  }
  if (!("cron" in plan.trigger)) {
    const message = `${workflow}: a workflow's trigger needs a cron; trigger: { on: run-end } belongs in an audit file`;
    return errorResponse(c, 400, "bad-request", message);
  }
  const name = SlugSchema.safeParse(plan.name);
  if (!name.success) {
    return errorResponse(
      c,
      400,
      "bad-request",
      `workflow name "${plan.name}" must be lowercase words joined by - to name a trigger`,
    );
  }
  const schedule = {
    cron: plan.trigger.cron,
    timezone: plan.trigger.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  return saveDraft(c, deps, root, {
    kind: "cron",
    ...schedule,
    name: name.data,
    project,
    // a file by its one absolute spelling; a shipped name as typed, so it follows `yok update`
    workflow: isWorkflowFile(workflow) ? workflowPath : workflow,
    config: configPath,
    nextFireAt: nextSlot(schedule, new Date()).toISOString(),
  });
};

const notFound = (c: Context<{ Variables: Vars }>, { project, name }: TriggerRef) =>
  errorResponse(c, 404, "not-found", `no trigger named ${name} in project ${project}`);

// Mounted at /triggers by app.ts. Chained, so each route's input and output types reach ApiType.
export const triggerRoutes = (deps: TriggerRouteDeps) =>
  new Hono<{ Variables: Vars }>()
    .post("/", jsonBody(AddTriggerBodySchema), (c) => addTrigger(c, deps, c.req.valid("json")))
    .get("/", async (c) => {
      const triggers = await Promise.all(
        (await deps.storage.triggers.list()).map(async (trigger) => ({
          ...trigger,
          lastFire: (await deps.storage.triggers.readFires(trigger.id, 1))[0] ?? null,
        })),
      );
      return c.json({ triggers }, 200);
    })
    .post("/fire", jsonBody(TriggerRefSchema), async (c) => {
      const ref = c.req.valid("json");
      const trigger = await deps.storage.triggers.find(ref.project, ref.name);
      if (trigger === undefined) return notFound(c, ref);
      if (trigger.kind === "run-end") {
        const workflows = trigger.workflows.join(", ");
        // a project's audit is started by its path, given from the project root
        const root = (await deps.storage.projects.find(trigger.project))?.path;
        const audit =
          isWorkflowFile(trigger.audit) && root !== undefined
            ? relative(root, trigger.audit)
            : trigger.audit;
        const message = `${trigger.name} fires when a run of ${workflows} passes or fails; to audit one run now, run yok audit ${audit} --run RUN`;
        return errorResponse(c, 400, "bad-request", message);
      }
      const fireDeps: TriggerDeps = {
        ...deps,
        log: c.get("log").child({ component: "triggers" }),
        now: () => new Date(),
      };
      const fire = await inTurn(() =>
        trigger.kind === "cron"
          ? fireTrigger(trigger, new Date(), fireDeps)
          : fireAudit(trigger, new Date(), fireDeps),
      );
      return c.json({ fire }, 200);
    })
    .get("/log", queryParams(TriggerRefSchema), async (c) => {
      const ref = c.req.valid("query");
      const trigger = await deps.storage.triggers.find(ref.project, ref.name);
      if (trigger === undefined) return notFound(c, ref);
      return c.json({ fires: await deps.storage.triggers.readFires(trigger.id, LOG_LIMIT) }, 200);
    })
    .delete("/", queryParams(TriggerRefSchema), async (c) => {
      const ref = c.req.valid("query");
      const trigger = await deps.storage.triggers.find(ref.project, ref.name);
      if (trigger === undefined || !(await deps.storage.triggers.remove(trigger.id))) {
        return notFound(c, ref);
      }
      c.get("log").info({ trigger }, "trigger removed");
      return c.json({ trigger }, 200);
    });
