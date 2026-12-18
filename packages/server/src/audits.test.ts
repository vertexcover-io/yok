import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditRunName, loadStartEnv, summarize } from "@yok/core";
import {
  createGit,
  type Event,
  type IStorage,
  noopLogger,
  runDirOf,
  type State,
  type WorkflowRun,
} from "@yok/sdk";
import { memorySessionStore, memoryStorage } from "@yok/sdk/internal";
import { createApi } from "./app.ts";
import { startRunEndAudits } from "./audits.ts";
import { fakeHost, fakePane, fakeProvider, seedRun, seedState } from "./fake-host.ts";
import type { CheckCheckout } from "./server.ts";

const AT = "2026-11-19T10:00:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(AT) + minutes * 60_000).toISOString();

const readyCheckout: CheckCheckout = async ({ cwd, config, plan }) => ({
  env: await loadStartEnv(config ?? null, cwd, plan ?? { env: {}, agent: "claude" }),
  report: summarize([]),
});

const buildDeps = (storage: IStorage) => ({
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

type Ended = Readonly<{
  id: string;
  workflow?: string;
  status: State["status"];
  endedMinutesAgo: number;
  source?: WorkflowRun["source"];
}>;

// A project whose standard audit runs on run-end, and one run per ENDED row.
const setupEnded = async (rows: readonly Ended[]) => {
  const storage = memoryStorage();
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-run-end-")));
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, "audits"));
  writeFileSync(
    join(cwd, "audits", "standard.yaml"),
    "name: standard\ntype: per-run\ntrigger:\n  on: run-end\nworkflows: [task]\nmetrics: [duration, qa-cycles]\n",
  );
  const now = new Date();
  for (const row of rows) {
    const workflow = row.workflow ?? "task";
    const state: State = {
      ...seedState(cwd, {}),
      runId: row.id,
      runName: row.id,
      workflow: { name: workflow, path: "workflow.yaml" },
      startedAt: AT,
      status: row.status,
      completedAt:
        row.status === "running"
          ? null
          : new Date(now.getTime() - row.endedMinutesAgo * 60_000).toISOString(),
    };
    await seedRun(
      storage,
      { ...run(cwd, { workflow, source: row.source }), id: row.id, name: row.id },
      state,
    );
    if (row.status === "running") continue;
    for (const [index, event] of EVENTS.entries()) {
      await storage.runs.appendEvent(row.id, {
        event: { ...event, runId: row.id },
        state,
        expectedSeq: index,
      });
    }
  }
  return { storage, now };
};

describe("startRunEndAudits", () => {
  test("SC21: starts the run-end audit of a run that passed or failed, once, and none for any other run", async () => {
    const { storage, now } = await setupEnded([
      { id: "r-done", status: "completed", endedMinutesAgo: 10 },
      { id: "r-failed", status: "failed", endedMinutesAgo: 10 },
      { id: "r-going", status: "running", endedMinutesAgo: 0 },
      { id: "r-cancelled", status: "cancelled", endedMinutesAgo: 10 },
      { id: "r-old", status: "completed", endedMinutesAgo: 7 * 60 },
      { id: "r-quick", workflow: "quick", status: "completed", endedMinutesAgo: 10 },
      { id: "r-audit", status: "completed", endedMinutesAgo: 10, source: "audit" },
    ]);
    const stateReads: string[] = [];
    const watched: IStorage = {
      ...storage,
      runs: {
        ...storage.runs,
        readState: (id: string) => {
          stateReads.push(id);
          return storage.runs.readState(id);
        },
      },
    };
    const deps = { ...buildDeps(watched), now: () => now };
    const auditRuns = async () =>
      (await storage.runs.listRuns()).filter(
        (each) => each.source === "audit" && each.id !== "r-audit",
      );

    const seen = new Set<string>();
    await startRunEndAudits(deps, seen);
    const first = await auditRuns();
    expect(
      first
        .map((each) => each.inputs)
        .sort((a, b) => String(a.forRun).localeCompare(String(b.forRun))),
    ).toMatchObject([
      { audit: "standard", forRun: "r-done" },
      { audit: "standard", forRun: "r-failed" },
    ]);

    stateReads.length = 0;
    await startRunEndAudits(deps, seen);
    expect(await auditRuns()).toHaveLength(2);
    expect(stateReads).toEqual(["r-going"]);

    await startRunEndAudits(deps, new Set());
    expect(await auditRuns()).toHaveLength(2);
  });

  test("an audit whose start throws leaves no folder, and the run's other audits still start once", async () => {
    const { storage, now } = await setupEnded([
      { id: "r-done", status: "completed", endedMinutesAgo: 10 },
    ]);
    const cwd = (await storage.runs.findRun("r-done"))?.cwd ?? "";
    writeFileSync(
      join(cwd, "audits", "second.yaml"),
      "name: second\ntype: per-run\ntrigger:\n  on: run-end\nworkflows: [task]\nmetrics: [duration]\n",
    );
    writeFileSync(join(cwd, "audits", "broken.yaml"), "type: [not, an, audit]\n");
    let checks = 0;
    const deps = {
      ...buildDeps(storage),
      now: () => now,
      checkCheckout: (args: Parameters<CheckCheckout>[0]) => {
        checks += 1;
        if (checks === 1) throw new Error("checkout check crashed");
        return readyCheckout(args);
      },
    };
    const seen = new Set<string>();

    await startRunEndAudits(deps, seen);
    await startRunEndAudits(deps, seen);

    const started = (await storage.runs.listRuns()).filter((each) => each.source === "audit");
    expect(started).toHaveLength(1);
    const audit = String(started[0]?.inputs.audit);
    const folders = readdirSync(join(cwd, ".yok"));
    expect(folders).toHaveLength(1);
    expect(folders[0]).toStartWith(`${audit}-r-done-`);
  });
});
