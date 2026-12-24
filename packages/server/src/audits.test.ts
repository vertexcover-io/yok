import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRunName, loadStartEnv, summarize } from "@yok/core";
import {
  createGit,
  type Event,
  type IPullRequests,
  type IStorage,
  noopLogger,
  type Result,
  runDirOf,
  type State,
  type WorkflowRun,
} from "@yok/sdk";
import { memorySessionStore, memoryStorage, openStorage } from "@yok/sdk/internal";
import { createApi } from "./app.ts";
import { endedTodayOrYesterday, fireAuditCron, fireRunEndTriggers } from "./audits.ts";
import {
  fakeHost,
  fakePane,
  fakeProvider,
  fakePullRequests,
  seedRun,
  seedState,
} from "./fake-host.ts";
import type { CheckCheckout } from "./server.ts";

const AT = "2026-11-19T10:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

const readyCheckout: CheckCheckout = async ({ cwd, config, plan }) => ({
  env: await loadStartEnv(config ?? null, cwd, plan ?? { env: {}, agent: "claude" }),
  report: summarize([]),
});

const buildDeps = (
  storage: IStorage,
  gitHost: (cwd: string) => Promise<Result<IPullRequests>> = async () => ({
    ok: true,
    value: fakePullRequests([]),
  }),
) => ({
  gitHost,
  providerFor: (agent: "claude" | "codex" | "pi") =>
    fakeProvider(agent, () =>
      Promise.resolve({ ok: true, value: { terminalName: "s1", terminal: fakePane("s1") } }),
    ),
  host: fakeHost("", false).host,
  log: noopLogger,
  home: mkdtempSync(join(tmpdir(), "yok-home-")),
  storage,
  sessions: memorySessionStore(),
  publicOrigin: "http://localhost:1",
  pid: 4242,
  version: "0.0.0-test",
  startedAt: 1_700_000_000_000,
  stopping: new AbortController().signal,
  git: createGit(),
  checkCheckout: readyCheckout,
  now: () => new Date(),
});

const node = (
  seq: number,
  type: Event["type"],
  nodeRunId: string,
  minutes: number,
  payload: Event["payload"],
): Event => ({
  schemaVersion: 1,
  seq,
  id: `e${seq}`,
  ts: at(minutes),
  type,
  source: "test",
  runId: "r-101",
  nodeId: nodeRunId.startsWith("d") ? "design" : "qa",
  nodeRunId,
  payload,
});

const EVENTS: readonly Event[] = [
  node(1, "workflow.node.started", "d1", 0, { nodeType: "agent", stage: "design" }),
  node(2, "workflow.node.completed", "d1", 5, { nodeType: "agent", attempts: 1 }),
  node(3, "workflow.node.started", "q1", 6, { nodeType: "agent", stage: "qa" }),
  node(4, "workflow.node.completed", "q1", 9, { nodeType: "agent", attempts: 1 }),
];

const run = (cwd: string, extra: Partial<WorkflowRun>): WorkflowRun => ({
  id: "r-101",
  project: "demo",
  workflow: "task",
  workflowPath: join(cwd, "task.yaml"),
  inputs: {},
  cwd,
  sessions: [],
  name: "feat-x",
  terminal: null,
  config: null,
  tiers: null,
  createdAt: AT,
  ...extra,
});

// The project's own audit file, which a start names by its path.
const STANDARD = "audits/standard.yaml";

// A project with its own standard audit and a measured run r-101 with a design and a qa pass.
const setup = async (extra: Partial<WorkflowRun> = {}, status: State["status"] = "completed") => {
  const storage = memoryStorage();
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-audit-app-")));
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, "audits"));
  writeFileSync(
    join(cwd, "audits", "standard.yaml"),
    "name: standard\ntype: per-run\nworkflows: [task]\nmetrics: [duration, qa-cycles]\n",
  );
  const state: State = {
    ...seedState(cwd, {}),
    runId: "r-101",
    runName: "feat-x",
    workflow: { name: extra.workflow ?? "task", path: "workflow.yaml" },
    startedAt: AT,
    status,
    completedAt: status === "running" ? null : at(10),
  };
  await seedRun(storage, run(cwd, extra), state);
  if (status !== "running") {
    for (const [index, event] of EVENTS.entries()) {
      await storage.runs.appendEvent("r-101", { event, state, expectedSeq: index });
    }
  }
  return { app: createApi(buildDeps(storage)), storage, cwd };
};

const post = (app: ReturnType<typeof createApi>, body: unknown) =>
  app.request("/audits/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const errorOf = async (res: Response): Promise<string> =>
  ((await res.json()) as { error: { message: string } }).error.message;

describe("POST /audits/runs", () => {
  test.each([["r-101"], ["feat-x"]])(
    "SC12: auditing a completed task run by %s starts an audit run with its workflow written",
    async (ref) => {
      const { app, storage, cwd } = await setup();

      const res = await post(app, { run: ref, audit: STANDARD });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { runId: string; name: string; view: string };
      expect(body.name).toMatch(/^standard-feat-x-\d{8}-\d{6}$/);
      expect(body.view).toContain("http");
      const stored = await storage.runs.findRun(body.runId);
      expect(stored).toMatchObject({
        source: "audit",
        policies: { values: { interaction: false } },
        inputs: { audit: "standard", forRun: "r-101", workflow: "task" },
      });
      const file = join(runDirOf(cwd, body.name), "workflow.yaml");
      expect(existsSync(file)).toBe(true);
      const written = JSON.parse(readFileSync(file, "utf8"));
      expect(written.nodes.map((n: { id: string }) => n.id)).toEqual([
        "audit-start",
        "duration",
        "qa-cycles",
      ]);
      expect(written.inputs.run.default.id).toBe("r-101");
      const runFile = join(runDirOf(cwd, body.name), "measured-run.json");
      expect(JSON.parse(readFileSync(runFile, "utf8"))).toMatchObject({
        id: "r-101",
        name: "feat-x",
      });
      expect(written.nodes[1].input.runFile).toBe(runFile);
    },
  );

  test("SC9708: a project audit started by its path is named by its file's name:", async () => {
    const { app, storage, cwd } = await setup();
    writeFileSync(
      join(cwd, "audits", "mine.yaml"),
      "name: nightly\ntype: per-run\nworkflows: [task]\nmetrics: [duration]\n",
    );

    const res = await post(app, { run: "r-101", audit: "audits/mine.yaml" });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { audit: string; runId: string; name: string };
    expect(body.audit).toBe("nightly");
    expect(body.name).toStartWith("nightly-feat-x-");
    // the recorder copies inputs.audit into the audit_runs row
    expect((await storage.runs.findRun(body.runId))?.inputs).toMatchObject({ audit: "nightly" });
  });

  test("a start whose run name is taken this second is 409 and leaves the other run's folder", async () => {
    const { app, cwd } = await setup();
    // the names of the next few seconds, so the start's own second is among them
    const start = Date.now();
    const taken = [0, 1, 2, 3, 4, 5].map((s) =>
      runDirOf(cwd, auditRunName("standard", "feat-x", new Date(start + s * 1000))),
    );
    for (const dir of taken) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "workflow.yaml"), "the other run's\n");
    }

    const res = await post(app, { run: "r-101", audit: STANDARD });

    expect(res.status).toBe(409);
    expect(await errorOf(res)).toContain("is taken");
    for (const dir of taken) {
      expect(readFileSync(join(dir, "workflow.yaml"), "utf8")).toBe("the other run's\n");
    }
  });

  // A second project, other, with its own newer run named feat-x.
  const otherFeatX = async (storage: IStorage) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-audit-other-")));
    const state: State = {
      ...seedState(cwd, {}),
      runId: "r-202",
      runName: "feat-x",
      workflow: { name: "task", path: "workflow.yaml" },
      startedAt: at(20),
      status: "completed",
      completedAt: at(30),
    };
    await seedRun(storage, run(cwd, { id: "r-202", project: "other", createdAt: at(20) }), state);
  };

  test("xhawk: a run name is looked up in the project the start names, not the newest run of that name anywhere", async () => {
    const { app, storage } = await setup();
    await otherFeatX(storage);

    const res = await post(app, { run: "feat-x", project: "demo", audit: STANDARD });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { runId: string };
    expect((await storage.runs.findRun(body.runId))?.inputs).toMatchObject({ forRun: "r-101" });
  });

  test("xhawk: a run name two projects share, with no project named, is refused asking for one", async () => {
    const { app, storage } = await setup();
    await otherFeatX(storage);

    const res = await post(app, { run: "feat-x", audit: STANDARD });

    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe(
      "run feat-x is in more than one project (demo, other); name the project or the run's id",
    );
  });

  test("xhawk: a run name the named project lacks is 404 naming both", async () => {
    const { app, storage } = await setup();
    await otherFeatX(storage);
    await storage.projects.add("empty", { path: "/e", addedBy: { channel: "cli" }, addedAt: AT });

    const res = await post(app, { run: "feat-x", project: "empty", audit: STANDARD });

    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("no run feat-x in project empty");
  });

  test("SC12: an unknown run is 404 naming it", async () => {
    const { app } = await setup();
    const res = await post(app, { run: "r-nope", audit: STANDARD });
    expect(res.status).toBe(404);
    expect(await errorOf(res)).toBe("no run r-nope");
  });

  test.each([
    ["a running run", {}, "running" as const, STANDARD, "only a run that passed or failed"],
    [
      "an audit run",
      { source: "audit" as const },
      "completed" as const,
      STANDARD,
      "is an audit run",
    ],
    ["a quick run", { workflow: "quick" }, "completed" as const, STANDARD, "measures task runs"],
    ["an unknown audit", {}, "completed" as const, "nope", "no audit nope"],
  ])("SC12: %s is 400 and says why", async (_label, extra, status, audit, message) => {
    const { app } = await setup(extra, status);
    const res = await post(app, { run: "r-101", audit });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain(message);
  });
});

describe("SC9906: POST /audits/runs for a weekly audit", () => {
  const WEEK = { from: "2026-12-19", to: "2026-12-25" };

  test("a weekly start covers whole days in the server's zone, to included, and replies with the run", async () => {
    const { app, storage } = await setup();
    const res = await post(app, { audit: "weekly", project: "demo", ...WEEK });

    expect(res.status).toBe(201);
    const body = (await res.json()) as { audit: string; runId: string; name: string };
    expect(body.audit).toBe("weekly");
    expect(body.name).toStartWith("weekly-week-");
    expect((await storage.runs.findRun(body.runId))?.inputs).toMatchObject({
      type: "weekly",
      periodStart: new Date("2026-12-19T00:00:00").toISOString(),
      periodEnd: new Date("2026-12-26T00:00:00").toISOString(),
    });
  });

  test.each([
    [
      "a per-run audit given dates",
      { audit: "standard", project: "demo", ...WEEK },
      "per-run; start it with --run RUN",
    ],
    [
      "a weekly audit given a run",
      { audit: "weekly", project: "demo", run: "r-101" },
      "weekly; start it with --from DATE --to DATE",
    ],
    [
      "dates in reverse",
      { audit: "weekly", project: "demo", from: "2026-12-25", to: "2026-12-19" },
      "--to 2026-12-19 is before --from 2026-12-25",
    ],
  ])("%s is 400 and says how to start it", async (_label, body, message) => {
    const { app } = await setup();
    const res = await post(app, body);
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain(message);
  });
});

type Ended = Readonly<{
  id: string;
  workflow?: string;
  status: State["status"];
  // whether the run ended before or after the run-end trigger was added
  ended: "before" | "after";
  source?: WorkflowRun["source"];
  project?: string;
  // the url of the run's pull-request artifact, or of each of its pull-request artifacts
  pr?: string | readonly string[];
}>;

const RUN_END_AUDIT =
  "name: standard\ntype: per-run\ntrigger:\n  on: run-end\nworkflows: [task]\nmetrics: [duration, qa-cycles]\n";

// Seeds run ROW in CWD, or for another project in a folder of its own, ended at ENDED_AT unless
// it is still running, with a design and qa pass.
const seedEnded = async (storage: IStorage, demo: string, row: Ended, endedAt: string) => {
  const cwd =
    row.project === undefined ? demo : realpathSync(mkdtempSync(join(tmpdir(), "yok-run-end-")));
  const workflow = row.workflow ?? "task";
  const state: State = {
    ...seedState(cwd, {}),
    runId: row.id,
    runName: row.id,
    workflow: { name: workflow, path: "workflow.yaml" },
    startedAt: AT,
    status: row.status,
    completedAt: row.status === "running" ? null : endedAt,
    nodeRuns:
      row.pr === undefined
        ? {}
        : {
            pr: {
              nodeRunId: "pr",
              nodeType: "agent",
              status: "completed",
              startedAt: null,
              completedAt: null,
              artifacts: [row.pr].flat().map((url, index) => ({
                type: "pull-request",
                name: `app-${index}`,
                url,
              })),
            },
          },
  };
  await seedRun(
    storage,
    {
      ...run(cwd, { workflow, source: row.source, project: row.project ?? "demo" }),
      id: row.id,
      name: row.id,
    },
    state,
  );
  if (row.status === "running") return;
  for (const [index, event] of EVENTS.entries()) {
    await storage.runs.appendEvent(row.id, {
      event: { ...event, runId: row.id },
      state,
      expectedSeq: index,
    });
  }
};

// A project with its own audits/standard.yaml, a run-end trigger on it added at T, and one run per
// ENDED row, ended ten minutes before T or just after it.
const setupEnded = async (rows: readonly Ended[]) => {
  const storage = memoryStorage();
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-end-")));
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, "audits"));
  writeFileSync(join(cwd, "audits", "standard.yaml"), RUN_END_AUDIT);
  await seedRun(storage, { ...run(cwd, {}), id: "r-seed", name: null });
  const trigger = await addRunEndTrigger(storage, join(cwd, "audits", "standard.yaml"));
  await Bun.sleep(5);
  const before = new Date(Date.parse(trigger.createdAt) - 10 * 60_000).toISOString();
  for (const row of rows) {
    await seedEnded(storage, cwd, row, row.ended === "before" ? before : new Date().toISOString());
  }
  return { storage, cwd, trigger, deps: buildDeps(storage) };
};

const addRunEndTrigger = async (storage: IStorage, audit: string) => {
  const saved = await storage.triggers.save({
    kind: "run-end",
    name: "standard",
    project: "demo",
    audit,
    workflows: ["task"],
  });
  if (!saved.ok) throw new Error(`clashes with ${saved.error.name}`);
  return saved.value;
};

const auditRunsOf = async (storage: IStorage) =>
  (await storage.runs.listRuns())
    .filter((each) => each.source === "audit" && each.id !== "r-audit")
    .map((each) => String(each.inputs.forRun))
    .toSorted();

describe("fireRunEndTriggers", () => {
  test("SC9722: audits each run of the trigger's workflows that passed or failed after it was added, once, across restarts too", async () => {
    const { storage, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
      { id: "r-failed", status: "failed", ended: "after" },
      { id: "r-cancelled", status: "cancelled", ended: "after" },
      { id: "r-earlier", status: "completed", ended: "before" },
      { id: "r-going", status: "running", ended: "after" },
      { id: "r-audit", status: "completed", ended: "after", source: "audit" },
      { id: "r-quick", workflow: "quick", status: "completed", ended: "after" },
    ]);
    const seen = new Set<string>();

    await fireRunEndTriggers(deps, seen);

    expect(await auditRunsOf(storage)).toEqual(["r-done", "r-failed"]);
    const fires = await storage.triggers.readFires(trigger.id, 20);
    expect(
      fires
        .map(({ forRun, status }) => ({ forRun, status }))
        .toSorted((a, b) => String(a.forRun).localeCompare(String(b.forRun))),
    ).toEqual([
      { forRun: "r-done", status: "started" },
      { forRun: "r-failed", status: "started" },
    ]);
    expect(fires.every((fire) => fire.runId !== undefined && fire.runName !== undefined)).toBe(
      true,
    );

    await fireRunEndTriggers(deps, seen);
    await fireRunEndTriggers(deps, new Set());
    expect(await auditRunsOf(storage)).toEqual(["r-done", "r-failed"]);

    const going = await storage.runs.readState("r-going");
    if (going === null) throw new Error("r-going has no state");
    const ended: State = { ...going, status: "completed", completedAt: new Date().toISOString() };
    for (const [index, event] of EVENTS.entries()) {
      await storage.runs.appendEvent("r-going", {
        event: { ...event, runId: "r-going" },
        state: ended,
        expectedSeq: index,
      });
    }
    await fireRunEndTriggers(deps, seen);
    expect(await auditRunsOf(storage)).toEqual(["r-done", "r-failed", "r-going"]);
  });

  test("SC9722: a task run of another project, ended after the trigger was added, gets no audit and no fire", async () => {
    const { storage, trigger, deps } = await setupEnded([
      { id: "r-other", status: "completed", ended: "after", project: "other" },
    ]);

    await fireRunEndTriggers(deps, new Set());

    expect(await auditRunsOf(storage)).toEqual([]);
    expect(await storage.triggers.readFires(trigger.id, 20)).toEqual([]);
  });

  test("SC9722: an audit that cannot start is logged failed with why, and is not tried again", async () => {
    const { storage, cwd, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
    ]);
    rmSync(join(cwd, "audits", "standard.yaml"));

    await fireRunEndTriggers(deps, new Set());
    writeFileSync(join(cwd, "audits", "standard.yaml"), RUN_END_AUDIT);
    await fireRunEndTriggers(deps, new Set());

    expect(await auditRunsOf(storage)).toEqual([]);
    expect(await storage.triggers.readFires(trigger.id, 20)).toEqual([
      expect.objectContaining({
        forRun: "r-done",
        status: "failed",
        reason: expect.stringContaining("no audit file"),
      }),
    ]);
  });

  test("SC9722: a trigger removed and added again leaves the runs that ended before the re-add alone", async () => {
    const { storage, cwd, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
    ]);
    await storage.triggers.remove(trigger.id);
    await Bun.sleep(5);
    await addRunEndTrigger(storage, join(cwd, "audits", "standard.yaml"));

    await fireRunEndTriggers(deps, new Set());

    expect(await auditRunsOf(storage)).toEqual([]);
  });

  test("SC9723: an audit file whose trigger: { on: run-end } was removed starts nothing from its trigger, and the fire is logged failed with why", async () => {
    const { storage, cwd, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
    ]);
    writeFileSync(
      join(cwd, "audits", "standard.yaml"),
      RUN_END_AUDIT.replace("trigger:\n  on: run-end\n", ""),
    );

    await fireRunEndTriggers(deps, new Set());

    expect(await auditRunsOf(storage)).toEqual([]);
    expect(await storage.triggers.readFires(trigger.id, 20)).toEqual([
      expect.objectContaining({
        forRun: "r-done",
        status: "failed",
        reason: "audit standard has no trigger block any more",
      }),
    ]);
  });

  test("SC9723: an audit file with trigger: { on: run-end } starts nothing without a run-end trigger", async () => {
    const { storage, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
    ]);
    await storage.triggers.remove(trigger.id);

    await fireRunEndTriggers(deps, new Set());

    expect(await auditRunsOf(storage)).toEqual([]);
  });

  test("SC9811: while its audit is starting a run-end fire reads starting with no reason, never failed, and the start then settles it started with the audit run's id", async () => {
    const { storage, trigger, deps } = await setupEnded([
      { id: "r-done", status: "completed", ended: "after" },
    ]);
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = {
      ...deps,
      checkCheckout: async (args: Parameters<CheckCheckout>[0]) => {
        checking.resolve();
        await release.promise;
        return readyCheckout(args);
      },
    };

    const firing = fireRunEndTriggers(held, new Set());
    await checking.promise;
    expect(await storage.triggers.readFires(trigger.id, 20)).toEqual([
      expect.objectContaining({ forRun: "r-done", status: "starting" }),
    ]);
    expect((await storage.triggers.readFires(trigger.id, 20))[0]?.reason).toBeUndefined();
    release.resolve();
    await firing;

    const [fire] = await storage.triggers.readFires(trigger.id, 20);
    const audit = (await storage.runs.listRuns()).find(
      (each) => each.source === "audit" && each.inputs.forRun === "r-done",
    );
    expect(audit).toBeDefined();
    expect(fire).toMatchObject({ forRun: "r-done", status: "started", runId: audit?.id });
    expect(fire?.reason).toBeUndefined();
  });

  test("an audit whose start throws leaves no folder, is logged failed, and the other trigger's audit still starts", async () => {
    const { storage, cwd, deps } = await setupEnded([]);
    writeFileSync(
      join(cwd, "audits", "second.yaml"),
      RUN_END_AUDIT.replace("name: standard", "name: second").replace(", qa-cycles", ""),
    );
    const second = await storage.triggers.save({
      kind: "run-end",
      name: "second",
      project: "demo",
      audit: join(cwd, "audits", "second.yaml"),
      workflows: ["task"],
    });
    if (!second.ok) throw new Error("second not saved");
    await Bun.sleep(5);
    const done: Ended = { id: "r-done", status: "completed", ended: "after" };
    await seedEnded(storage, cwd, done, new Date().toISOString());
    let checks = 0;
    const crashing = {
      ...deps,
      checkCheckout: (args: Parameters<CheckCheckout>[0]) => {
        checks += 1;
        if (checks === 1) throw new Error("checkout check crashed");
        return readyCheckout(args);
      },
    };

    await fireRunEndTriggers(crashing, new Set());
    await fireRunEndTriggers(crashing, new Set());

    const started = (await storage.runs.listRuns()).filter((each) => each.source === "audit");
    expect(started).toHaveLength(1);
    const audit = String(started[0]?.inputs.audit);
    const folders = readdirSync(join(cwd, ".yok"));
    expect(folders).toHaveLength(1);
    expect(folders[0]).toStartWith(`${audit}-r-done-`);
    const failed = await Promise.all(
      (await storage.triggers.list()).map((each) => storage.triggers.readFires(each.id, 20)),
    );
    expect(
      failed
        .flat()
        .map((fire) => fire.status)
        .toSorted(),
    ).toEqual(["failed", "started"]);
  });
});

const SLOT = new Date("2026-12-24T12:00:00.000Z");
const NIGHTLY_AUDIT =
  "name: review\ntype: per-run\ntrigger: { cron: '30 23 * * *', timezone: UTC }\nworkflows: [task]\nmetrics: [duration]\n";
const prUrl = (id: string): string => `https://github.com/o/app/pull/${id.length}${id}`;

describe("endedTodayOrYesterday", () => {
  test.each([
    ["10:00 on the slot's day", "2026-12-24T10:00:00.000Z", true],
    ["00:00 the day before", "2026-12-23T00:00:00.000Z", true],
    ["23:30 two days before, in Kolkata", "2026-12-22T18:00:00.000Z", false],
    ["00:01 the day before, in Kolkata", "2026-12-22T18:31:00.000Z", true],
  ])(
    "SC9832: a run that ended %s, read in Asia/Kolkata at a 23:30 slot, is %p",
    (_name, endedAt, expected) => {
      const slot = new Date("2026-12-24T18:00:00.000Z");
      expect(endedTodayOrYesterday(endedAt, slot, "Asia/Kolkata")).toBe(expected);
    },
  );
});

describe("endedTodayOrYesterday across a spring-forward day", () => {
  test("SC9839: at a slot just after midnight on the day after the clocks went forward, yesterday is the 14th", () => {
    const slot = new Date("2027-03-15T04:30:00.000Z"); // 00:30 on the 15th in New York
    const onThe14th = "2027-03-14T16:00:00.000Z"; // noon on the 14th
    const onThe13th = "2027-03-13T16:00:00.000Z";
    expect(endedTodayOrYesterday(onThe14th, slot, "America/New_York")).toBe(true);
    expect(endedTodayOrYesterday(onThe13th, slot, "America/New_York")).toBe(false);
  });
});

type Said = Readonly<{
  author: string;
  byYok?: boolean;
  // where it was said: the PR's own comments (the default), a line comment in a thread, a review
  where?: "comment" | "thread" | "review";
  body?: string;
}>;
type PrWorld = Record<string, readonly Said[] | "unreadable">;

// A git host whose pull requests, by url, are authored by `author` and carry these comments.
const hostOf = (world: PrWorld) => {
  const comment = (said: Said, index: number) => ({
    id: `c${index}`,
    author: said.author,
    trusted: true,
    byYok: said.byYok ?? false,
    body: said.body ?? "a comment",
    url: "https://github.com/o/app/pull/1#c",
    createdAt: "2026-12-24T09:00:00.000Z",
  });
  const base = fakePullRequests([]);
  const host: IPullRequests = {
    ...base,
    view: async (url) =>
      world[url] === "unreadable" || world[url] === undefined
        ? { ok: false, error: `cannot read ${url}` }
        : {
            ok: true,
            value: {
              repo: "o/app",
              number: 1,
              url,
              state: "open",
              title: "t",
              body: "",
              branch: "feat",
              base: "main",
              head: "a".repeat(40),
              draft: false,
              fromFork: false,
              author: "author",
            },
          },
    discussion: async (url) => {
      const said = world[url];
      if (said === undefined || said === "unreadable") return { ok: false, error: "unreadable" };
      const inPlace = (where: Said["where"]) =>
        said.filter((each) => (each.where ?? "comment") === where).map(comment);
      const thread = {
        id: "T1",
        path: "a.ts",
        line: 1,
        startLine: null,
        originalLine: 1,
        side: "new" as const,
        onFile: false,
        originalCommit: "a".repeat(40),
        diffHunk: "",
        outdated: false,
        resolved: false,
        comments: inPlace("thread"),
      };
      const reviews = inPlace("review").map((each) => ({ ...each, state: "COMMENTED" as const }));
      return {
        ok: true,
        value: {
          threads: thread.comments.length === 0 ? [] : [thread],
          comments: inPlace("comment"),
          reviews,
        },
      };
    },
  };
  return async () => ({ ok: true as const, value: host });
};

const OUTSIDE: readonly Said[] = [{ author: "reviewer" }, { author: "yok", byYok: true }];
const QUIET: readonly Said[] = [{ author: "author" }, { author: "yok", byYok: true }];

const setupNightly = async (
  rows: readonly Ended[],
  world: PrWorld,
  storage: IStorage = memoryStorage(),
  audit = NIGHTLY_AUDIT,
) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-nightly-")));
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, "audits"));
  writeFileSync(join(cwd, "audits", "review.yaml"), audit);
  await seedRun(storage, { ...run(cwd, {}), id: "r-seed", name: null });
  const saved = await storage.triggers.save({
    kind: "audit-cron",
    name: "review",
    project: "demo",
    audit: join(cwd, "audits", "review.yaml"),
    workflows: ["task"],
    cron: "30 23 * * *",
    timezone: "UTC",
    nextFireAt: SLOT.toISOString(),
  });
  if (!saved.ok || saved.value.kind !== "audit-cron") throw new Error("trigger not saved");
  const hours = (h: number) => new Date(SLOT.getTime() - h * 3_600_000).toISOString();
  for (const row of rows)
    await seedEnded(storage, cwd, row, row.ended === "after" ? hours(2) : hours(72));
  return {
    storage,
    cwd,
    trigger: saved.value,
    deps: { ...buildDeps(storage, hostOf(world)), log: noopLogger, now: () => SLOT },
  };
};

describe("fireAuditCron", () => {
  test("SC9835: audits exactly the runs that qualify, once each, and logs the slot", async () => {
    const { storage, trigger, deps } = await setupNightly(
      [
        { id: "r-a", status: "completed", ended: "after", pr: prUrl("a") },
        { id: "r-b", status: "failed", ended: "after", pr: prUrl("b") },
        { id: "r-c", status: "completed", ended: "before", pr: prUrl("c") },
        { id: "r-d", status: "cancelled", ended: "after", pr: prUrl("d") },
        { id: "r-audit", status: "completed", ended: "after", source: "audit", pr: prUrl("e") },
        { id: "r-f", workflow: "quick", status: "completed", ended: "after", pr: prUrl("f") },
        { id: "r-g", status: "completed", ended: "after" },
        { id: "r-h", status: "completed", ended: "after", pr: prUrl("h") },
        { id: "r-i", status: "completed", ended: "after", pr: prUrl("i") },
        { id: "r-j", status: "completed", ended: "after", pr: prUrl("j") },
      ],
      {
        [prUrl("a")]: OUTSIDE,
        [prUrl("b")]: OUTSIDE,
        [prUrl("c")]: OUTSIDE,
        [prUrl("d")]: OUTSIDE,
        [prUrl("e")]: OUTSIDE,
        [prUrl("f")]: OUTSIDE,
        [prUrl("h")]: QUIET,
        [prUrl("i")]: "unreadable",
        [prUrl("j")]: OUTSIDE,
      },
    );
    // J was measured by hand with yok audit
    await storage.audits.start({
      runId: "r-audit",
      project: "demo",
      audit: "review",
      forRun: "r-j",
      periodStart: AT,
      periodEnd: AT,
    });

    const first = await fireAuditCron(trigger, SLOT, deps);

    expect(await auditRunsOf(storage)).toEqual(["r-a", "r-b"]);
    expect(first.status).toBe("started");
    expect(first.reason).toContain("started 2 audit(s)");
    expect(first.reason).toContain("1 PR(s) could not be read");
    const claimed = (await storage.triggers.readFires(trigger.id, 20)).flatMap((fire) =>
      fire.forRun === undefined ? [] : [fire.forRun],
    );
    expect(claimed.toSorted()).toEqual(["r-a", "r-b"]);

    const nextSlot = new Date(SLOT.getTime() + 60_000);
    const second = await fireAuditCron(trigger, nextSlot, deps);
    const both = await Promise.all([
      fireAuditCron(trigger, new Date(SLOT.getTime() + 180_000), deps),
      fireAuditCron(trigger, new Date(SLOT.getTime() + 180_000), deps),
    ]);

    expect(await auditRunsOf(storage)).toEqual(["r-a", "r-b"]);
    for (const fire of [second, ...both]) {
      expect(fire.status).toBe("skipped");
      expect(fire.reason).toContain("1 PR(s) could not be read");
    }
  });

  test("SC9835: a run with an outside comment but no stage the audit's metrics need is skipped once, and the slot is not failed", async () => {
    const { storage, trigger, deps } = await setupNightly(
      [{ id: "r-a", status: "completed", ended: "after", pr: prUrl("a") }],
      { [prUrl("a")]: OUTSIDE },
      memoryStorage(),
      NIGHTLY_AUDIT.replace("[duration]", "[review-misses]"),
    );

    const fire = await fireAuditCron(trigger, SLOT, deps);
    await fireAuditCron(trigger, new Date(SLOT.getTime() + 60_000), deps);

    expect(await auditRunsOf(storage)).toEqual([]);
    expect(fire.status).toBe("skipped");
    expect(fire.reason).toContain("0 failed to start");
    expect(fire.reason).toContain("1 run(s) skipped");
    const perRun = (await storage.triggers.readFires(trigger.id, 20)).filter(
      (each) => each.forRun !== undefined,
    );
    expect(perRun.map(({ forRun, status, reason }) => ({ forRun, status, reason }))).toEqual([
      { forRun: "r-a", status: "skipped", reason: "stage code-review did not run" },
    ]);
  });

  test("SC9836: a run whose PR gets its outside comment later is audited the next night", async () => {
    const url = prUrl("h");
    const world: PrWorld = { [url]: QUIET };
    const { storage, trigger, deps } = await setupNightly(
      [{ id: "r-h", status: "completed", ended: "after", pr: url }],
      world,
    );

    const first = await fireAuditCron(trigger, SLOT, deps);
    expect(await auditRunsOf(storage)).toEqual([]);
    expect(await storage.triggers.readFires(trigger.id, 20)).toEqual([first]);

    world[url] = OUTSIDE;
    await fireAuditCron(trigger, new Date(SLOT.getTime() + 24 * 3_600_000), deps);

    expect(await auditRunsOf(storage)).toEqual(["r-h"]);
  });

  test("SC9837: the once-per-run claim survives a restart on a real database", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "yok-nightly-db-")));
    const world: PrWorld = { [prUrl("a")]: OUTSIDE };
    const rows: readonly Ended[] = [
      { id: "r-a", status: "completed", ended: "after", pr: prUrl("a") },
    ];
    const first = await setupNightly(rows, world, openStorage(home));
    await fireAuditCron(first.trigger, SLOT, first.deps);
    expect(await auditRunsOf(first.storage)).toEqual(["r-a"]);
    await first.storage.close();

    const reopened = openStorage(home);
    try {
      const deps = { ...first.deps, ...buildDeps(reopened, hostOf(world)), log: noopLogger };
      const again = await fireAuditCron(first.trigger, new Date(SLOT.getTime() + 60_000), deps);
      expect(again.status).toBe("skipped");
      expect(await auditRunsOf(reopened)).toEqual(["r-a"]);
    } finally {
      await reopened.close();
    }
  });

  const A = prUrl("a");
  const B = prUrl("b");
  test.each<[string, PrWorld, readonly string[], boolean]>([
    ["a line comment in a thread", { [A]: [{ author: "reviewer", where: "thread" }] }, [A], true],
    ["a line comment by the author", { [A]: [{ author: "author", where: "thread" }] }, [A], false],
    ["an outside review body", { [A]: [{ author: "reviewer", where: "review" }] }, [A], true],
    [
      "an empty outside review body",
      { [A]: [{ author: "reviewer", where: "review", body: "  " }] },
      [A],
      false,
    ],
    ["no comment on the first PR, one on the second", { [A]: QUIET, [B]: OUTSIDE }, [A, B], true],
    [
      "an unreadable first PR, a comment on the second",
      { [A]: "unreadable", [B]: OUTSIDE },
      [A, B],
      true,
    ],
    ["an unreadable first PR, a quiet second", { [A]: "unreadable", [B]: QUIET }, [A, B], false],
  ])("SC9838: %s", async (_name, world, prs, audited) => {
    const { storage, trigger, deps } = await setupNightly(
      [{ id: "r-a", status: "completed", ended: "after", pr: prs }],
      world,
    );
    await fireAuditCron(trigger, SLOT, deps);
    expect(await auditRunsOf(storage)).toEqual(audited ? ["r-a"] : []);
  });
});

describe("SC9913: GET /audits/fixes and GET /audits/fixes/:id", () => {
  const WINDOW = { from: "2026-11-19T00:00:00.000Z", to: "2026-11-20T00:00:00.000Z" };

  // A project's failed row of METRIC, measured by a per-run audit, and a weekly audit's fix on it.
  const saveFix = async (
    storage: IStorage,
    cwd: string,
    project: string,
    metric: string,
    state: "need approval" | "not clear",
  ) => {
    const id = (kind: string) => `${kind}-${project}-${metric}`;
    for (const kind of ["m", "pr", "wk"]) {
      await seedRun(storage, run(cwd, { id: id(kind), project, name: null }));
    }
    const measured = await storage.audits.start({
      runId: id("pr"),
      project,
      audit: "standard",
      forRun: id("m"),
      periodStart: "2026-11-19T09:00:00.000Z",
      periodEnd: "2026-11-19T11:00:00.000Z",
    });
    await storage.audits.saveMetrics(measured.id, [
      {
        repo: "",
        metric,
        workflow: "task",
        stage: "qa",
        value: 9,
        status: "failed",
        reason: null,
        details: null,
      },
    ]);
    const weekly = await storage.audits.start({
      runId: id("wk"),
      project,
      audit: "weekly",
      forRun: "",
      periodStart: WINDOW.from,
      periodEnd: WINDOW.to,
    });
    const rows = await storage.audits.listFailedRows({
      project,
      workflows: ["task"],
      metrics: [metric],
      ...WINDOW,
    });
    await storage.audits.saveFixes(weekly.id, [
      {
        metric,
        repo: "yok",
        rows: rows.map((row) => row.id),
        kind: "skill",
        state,
        details: {
          problem: `${metric} in ${project}`,
          proof: {
            rows: rows.map((row) => ({ id: row.id, why: "slow" })),
            runs: [],
            sessions: [],
            comments: [],
          },
          solution: null,
        },
      },
    ]);
    await Bun.sleep(5);
  };

  const get = async (app: ReturnType<typeof createApi>, path: string) => {
    const res = await app.request(`/audits/fixes${path}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const problems = (body: Record<string, unknown>): string[] =>
    (body.fixes as { details: { problem: string } }[]).map((fix) => fix.details.problem);

  test("the list is by project, newest first, narrowed by state or metric; a bad state is 400 and an unknown id is 404 naming it", async () => {
    const { app, storage, cwd } = await setup();
    await storage.projects.add("other", { path: "/o", addedBy: { channel: "cli" }, addedAt: AT });
    await saveFix(storage, cwd, "demo", "duration", "need approval");
    await saveFix(storage, cwd, "demo", "review-misses", "not clear");
    await saveFix(storage, cwd, "other", "duration", "need approval");

    expect(problems((await get(app, "?project=demo")).body)).toEqual([
      "review-misses in demo",
      "duration in demo",
    ]);
    expect(problems((await get(app, "?project=demo&state=not%20clear")).body)).toEqual([
      "review-misses in demo",
    ]);
    expect(problems((await get(app, "?project=demo&metric=duration")).body)).toEqual([
      "duration in demo",
    ]);
    expect((await get(app, "?state=bogus")).status).toBe(400);

    const [first] = (await get(app, "?project=other")).body.fixes as { id: string }[];
    const one = await get(app, `/${first?.id}`);
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({
      fix: { id: first?.id },
      rows: [{ metric: "duration", run: "m-other-duration", value: 9 }],
    });
    const missing = await get(app, "/f-missing");
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.body)).toContain("f-missing");
  });
});
