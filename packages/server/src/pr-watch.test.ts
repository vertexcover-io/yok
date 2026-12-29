import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeFiredUpdate, summarize, unwrap } from "@yok/core";
import {
  createGit,
  type Event,
  type IStorage,
  type LaunchOptions,
  noopLogger,
  type PRCheck,
  type PRSnapshot,
  type PullRequest,
  type Result,
  type RunRef,
  runDirOf,
  type WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  memorySessionStore,
  memoryStorage,
  openStorage,
  type PullRequestItem,
  type PullRequestUpdate,
} from "@yok/sdk/internal";
import { Hono } from "hono";
import { agentAdapters } from "../../core/src/agents/index.ts";
import { execStep, interruptOpenSteps, nextStep } from "../../core/src/runs.ts";
import type { Vars } from "./api.ts";
import { stopDeliveries } from "./delivery.ts";
import {
  fakeHost,
  fakePane,
  fakeProvider,
  fakePullRequests,
  seedRun,
  seedState,
  seedUser,
} from "./fake-host.ts";
import { checkWaitingRuns, decideUpdate } from "./pr-watch.ts";
import { runRoutes, startProjectRun } from "./run.ts";
import { startScheduler, stopScheduler, type TriggerDeps, triggerRoutes } from "./trigger.ts";
import { viewerRoutes } from "./viewer.ts";

const WORKFLOW = `name: merge-wait
nodes:
  - { id: open, type: agent, prompt: Open the pull request., input: null }
  - { id: pr-update, type: wait, trigger: pull-request }
  - { id: after, type: exec, runtime: sh, script: "true", input: null }
`;

// As in task and quick: a round's work, here the step work, then the wait again.
const LOOP_WORKFLOW = `name: merge-wait
nodes:
  - { id: open, type: agent, prompt: Open the pull request., input: null }
  - id: merge-loop
    type: loop
    until: "{{ iteration.nodes.pr-update.output.state != 'open' }}"
    maxIterations: 5
    nodes:
      - { id: pr-update, type: wait, trigger: pull-request }
      - id: work
        type: exec
        runtime: sh
        script: "true"
        input: null
        when: "{{ nodes.pr-update.output.state == 'open' }}"
  - { id: after, type: exec, runtime: sh, script: "true", input: null }
`;

const START = Date.parse("2026-12-27T10:00:00.000Z");
const PR_URL = "https://github.com/o/r/pull/1";
const SECOND_URL = "https://github.com/o/r/pull/2";

type PRState = PRSnapshot["state"];
type Check = PRSnapshot["checks"][number];
type Comment = PRSnapshot["comments"][number];

const HEAD = "a".repeat(40);
const BASE_HEAD = "b".repeat(40);

const timeAt = (minutes: number): string => new Date(START + minutes * 60_000).toISOString();

// An open pull request with nothing to do on it, unless FIELDS says otherwise.
const snapshot = (url: string, fields: Partial<PRSnapshot> = {}): PRSnapshot => ({
  url,
  state: "open",
  head: HEAD,
  base: "main",
  baseHead: BASE_HEAD,
  conflicting: false,
  checks: [],
  headAt: timeAt(-60),
  comments: [],
  ...fields,
});

const check = (name: string, state: PRCheck["state"], fields: Partial<Check> = {}): Check => ({
  name,
  state,
  url: `https://ci.test/${name}/1`,
  tookMs: null,
  at: state === "pending" ? null : timeAt(-1),
  ...fields,
});

const comment = (id: string, author: string, fields: Partial<Comment> = {}): Comment => ({
  id,
  author,
  bot: false,
  trusted: false,
  byYok: false,
  body: "Please rename this.",
  url: `${PR_URL}#issuecomment-${id}`,
  createdAt: timeAt(-20),
  path: null,
  line: null,
  ...fields,
});

const pullRequest = (url: string): PullRequest => ({
  repo: "o/r",
  number: Number(url.split("/").at(-1)),
  url,
  state: "open",
  title: "Add a sum",
  body: "",
  branch: "feat",
  base: "main",
  head: HEAD,
  draft: false,
  fromFork: false,
});

// A server's view of the world: its GitHub holds the pull requests in STATES, each with what SHOWN
// adds, any other link fails, and a run's agent session is alive while its terminal's name is in
// LIVE. ACCESS answers who may write to a pull request's repo.
const startWorld = (storage: IStorage = memoryStorage()) => {
  const home = mkdtempSync(join(tmpdir(), "yok-watch-home-"));
  const states = new Map<string, PRState>();
  const shown = new Map<string, Partial<PRSnapshot>>();
  const access: { answer: (url: string, login: string) => Result<boolean> } = {
    answer: () => ({ ok: true, value: false }),
  };
  const live = new Set<string>();
  const launches: LaunchOptions[] = [];
  // each agent launch and each pull request GitHub was asked for, in order
  const calls: string[] = [];
  // the env GitHub was asked with
  const envs: (Record<string, string> | undefined)[] = [];
  const typed: string[] = [];
  const deps = (seconds = 0): TriggerDeps => ({
    storage,
    home,
    host: fakeHost("", (name) => live.has(name)).host,
    providerFor: (agent) => ({
      ...fakeProvider(agent, async (options) => {
        launches.push(options);
        calls.push("launch");
        const terminalName = options.continueSession?.terminalName ?? "new";
        live.add(terminalName);
        return { ok: true, value: { terminalName, terminal: fakePane(terminalName) } };
      }),
      promptWhenReady: async (_pane, text) => {
        typed.push(text);
        return { ok: true, value: "sent" };
      },
    }),
    publicOrigin: "http://localhost:1",
    git: createGit(),
    gitHost: async (_cwd, env) => {
      envs.push(env);
      const snapshots = [...states].map(([url, state]) =>
        snapshot(url, { state, ...shown.get(url) }),
      );
      const fake = fakePullRequests([], "github", undefined, snapshots);
      // as gh does, by number or by any link under the pull request
      const view = async (pr: string): Promise<Result<PullRequest>> => {
        const number = /^\d+$/.test(pr) ? pr : /\/pull\/(\d+)/.exec(pr)?.[1];
        const url = [...states.keys()].find((one) => one.endsWith(`/pull/${number}`));
        if (url === undefined) return { ok: false, error: `no pull request ${pr}` };
        return { ok: true, value: pullRequest(url) };
      };
      const watch = (url: string) => {
        calls.push(`watch ${url}`);
        return fake.watch(url);
      };
      const hasPermission = async (url: string, login: string, level: "read" | "write") => {
        calls.push(`${level} ${url} ${login}`);
        return access.answer(url, login);
      };
      return { ok: true, value: { ...fake, view, watch, hasPermission } };
    },
    checkCheckout: async () => ({ env: { ok: true, value: {} }, report: summarize([]) }),
    log: noopLogger,
    now: () => new Date(START + seconds * 1000),
  });
  return { storage, home, states, shown, access, live, launches, calls, envs, typed, deps };
};
type World = ReturnType<typeof startWorld>;

let seeded = 0;

// The step the run's agent gets from next.
const takeStep = async (world: World, run: RunRef) => {
  const reply = unwrap(await nextStep(world.storage, run, agentAdapters));
  const step = reply.kind === "steps" ? reply.steps[0] : undefined;
  if (step === undefined) throw new Error(`next gave ${JSON.stringify(reply)}`);
  return step;
};

// Runs the wait step as the run's agent does: next hands it out, exec starts the wait.
const startWait = async (world: World, run: RunRef): Promise<string> => {
  const step = await takeStep(world, run);
  expect(unwrap(await execStep(world.storage, run, step.nodeRunId)).status).toBe("waiting");
  return step.nodeRunId;
};

// A run that opened pull requests URLS and has nothing else started, its session closed. A fresh id
// each time: the server keeps a waiting run's next check under it. CONFIG is its checkout's config.
const openedRun = async (
  world: World,
  urls: readonly string[] = [PR_URL],
  extra: Partial<WorkflowRun> = {},
  config = "",
  workflow = WORKFLOW,
) => {
  seeded += 1;
  const name = `watched-${seeded}`;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "yok-watch-")));
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, "orchestrate.config.yaml"), `version: 2\n${config}`);
  const runDir = runDirOf(cwd, name);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "workflow.yaml"), workflow);
  const at = "2026-12-27T09:00:00.000Z";
  const run: WorkflowRun = {
    id: `r-${name}`,
    project: name,
    workflow: "merge-wait",
    workflowPath: join(cwd, "merge-wait.yaml"),
    inputs: {},
    cwd,
    sessions: [{ agent: "claude", sessionId: `s-${seeded}` }],
    name,
    terminal: `t-${name}`,
    config: null,
    tiers: null,
    createdAt: at,
    ...extra,
  };
  const opened = {
    nodeRunId: "nr-open",
    nodeType: "agent" as const,
    status: "completed" as const,
    startedAt: at,
    completedAt: at,
    artifacts: urls.map((url) => ({ type: "pull-request" as const, name: "r", url })),
  };
  const state = seedState(runDir, { open: opened });
  await seedRun(world.storage, run, { ...state, runId: run.id, runName: name });
  return { id: run.id, cwd, name, terminal: `t-${name}` };
};

// The same run once it waits on them.
const waitingRun = async (...input: Parameters<typeof openedRun>) => {
  const run = await openedRun(...input);
  return { ...run, nodeRunId: await startWait(input[0], run) };
};

const stateIn = async (world: World, run: RunRef) => {
  const state = await world.storage.runs.readState(run.id);
  if (state === null) throw new Error("no state");
  return state;
};

const firedEvents = async (world: World, run: RunRef) =>
  (await world.storage.runs.readEvents(run.id)).filter(
    (event) => event.type === "workflow.trigger.fired",
  );

// The server's routes a person on this machine uses: yok resume and stop, and the run's page.
// CALLER is who signed in to send it, if anyone.
const request = (
  deps: TriggerDeps,
  method: "GET" | "POST",
  path: string,
  body?: object,
  caller?: Vars["caller"],
) => {
  const all = {
    ...deps,
    sessions: memorySessionStore(),
    stopping: new AbortController().signal,
    openInEditor: () => ({ ok: true as const, value: null }),
    gitExec: async () => ({ code: 1, stdout: "", stderr: "no git here" }),
    gated: false,
  };
  return new Hono<{ Variables: Vars }>()
    .use(async (c, next) => {
      c.set("log", noopLogger);
      c.set("caller", caller);
      await next();
    })
    .route("/api/runs", runRoutes(all))
    .route("/api/triggers", triggerRoutes(all))
    .route("/", viewerRoutes(all))
    .request(path, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
};

const resume = (deps: TriggerDeps, run: RunRef) =>
  request(deps, "POST", "/api/runs/resume", { run: { id: run.id } });

const waitStatus = async (world: World, run: RunRef): Promise<readonly unknown[]> => {
  const state = await stateIn(world, run);
  return [state.status, state.nodeRuns["pr-update"]?.status];
};
const WAITING = ["blocked", "running"];
const ENDED = ["running", "completed"];

const oneUpdate = (state: "merged" | "closed"): PullRequestUpdate => ({
  state,
  prs: [{ url: PR_URL, state }],
  items: [],
});

// The run's check named test failed on its open pull request, for the given time in a row.
const oneFailure = (failures: number): PullRequestUpdate => ({
  state: "open",
  prs: [{ url: PR_URL, state: "open" }],
  items: [
    {
      type: "check",
      id: `check test ${HEAD} https://ci.test/test/${failures}`,
      pr: PR_URL,
      url: `https://ci.test/test/${failures}`,
      name: "test",
      commit: HEAD,
      failures,
      stuck: false,
    },
  ],
});

afterEach(stopDeliveries);

describe("a run waiting on its pull requests", () => {
  test.each<[string, readonly PRState[], "merged" | "closed" | "open"]>([
    ["one merged pull request", ["merged"], "merged"],
    ["one closed pull request", ["closed"], "closed"],
    ["one merged and one open", ["merged", "open"], "open"],
    ["one merged and one closed", ["merged", "closed"], "merged"],
  ])(
    "SC9009: a waiting run with %s, in states %j, counts as %s",
    async (_name, prStates, result) => {
      const world = startWorld();
      const urls = [PR_URL, SECOND_URL].slice(0, prStates.length);
      const prs = urls.map((url, i) => ({ url, state: prStates[i] ?? "open" }));
      for (const pr of prs) world.states.set(pr.url, pr.state);
      const run = await waitingRun(world, urls);

      await checkWaitingRuns(world.deps());

      const state = await stateIn(world, run);
      const wait = state.nodeRuns["pr-update"];
      const payload = { state: result, prs, items: [] };
      if (result === "open") {
        expect([state.status, wait?.status]).toEqual(["blocked", "running"]);
        expect(world.launches).toEqual([]);
        expect(await firedEvents(world, run)).toEqual([]);
        return;
      }
      expect(await firedEvents(world, run)).toMatchObject([
        { id: `trigger-fired:${run.nodeRunId}`, nodeId: "pr-update", payload },
      ]);
      if (result === "closed") {
        expect([state.status, wait?.status]).toEqual(["cancelled", "interrupted"]);
        expect(world.launches).toEqual([]);
        return;
      }
      expect([state.status, wait?.status]).toEqual(["running", "completed"]);
      expect(wait?.output).toEqual(payload);
      expect(world.launches.map((options) => options.prompt)).toEqual([
        `/orchestrate --resume ${run.name}`,
      ]);
    },
  );

  test("SC9010: a run whose pull request merged while no server ran is ended and its session opened by the first tick of the next server", async () => {
    const world = startWorld(openStorage(mkdtempSync(join(tmpdir(), "yok-watch-db-"))));
    world.states.set(PR_URL, "merged");
    const run = await waitingRun(world);

    startScheduler(world.deps());
    await stopScheduler();

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect(world.launches).toHaveLength(1);
    await world.storage.close();
  });

  test("SC9011: a wait whose fired event was stored before a crash ends with that event's payload, asking GitHub nothing and storing no second event", async () => {
    const world = startWorld();
    const run = await waitingRun(world);
    const update = oneUpdate("merged");
    unwrap(await storeFiredUpdate(world.storage, run, run.nodeRunId, update));
    world.states.set(PR_URL, "open");

    await checkWaitingRuns(world.deps());

    expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toEqual(update);
    expect(await firedEvents(world, run)).toHaveLength(1);
    expect(world.calls).toEqual(["launch"]);
  });

  test("SC9049: a wait whose fired event says closed, stored before a crash, cancels the run and does not complete the wait", async () => {
    const world = startWorld();
    const run = await waitingRun(world);
    unwrap(await storeFiredUpdate(world.storage, run, run.nodeRunId, oneUpdate("closed")));

    await checkWaitingRuns(world.deps());

    expect(await waitStatus(world, run)).toEqual(["cancelled", "interrupted"]);
    expect(await firedEvents(world, run)).toHaveLength(1);
    expect(world.calls).toEqual([]);
  });

  test("SC9012: ticks 15 seconds apart for 4 minutes ask GitHub about an open pull request at 0, 2 and 4 minutes", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    await waitingRun(world);

    const seen: [number, string][] = [];
    for (let seconds = 0; seconds <= 240; seconds += 15) {
      const before = world.calls.length;
      await checkWaitingRuns(world.deps(seconds));
      seen.push(...world.calls.slice(before).map((call): [number, string] => [seconds, call]));
    }

    expect(seen).toEqual([
      [0, `watch ${PR_URL}`],
      [120, `watch ${PR_URL}`],
      [240, `watch ${PR_URL}`],
    ]);
  });

  // The world's deps, whose GitHub answers about RUN only once ANSWER is called.
  const slowFor = (world: World, run: RunRef) => {
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const deps = (seconds = 0): TriggerDeps => {
      const usual = world.deps(seconds);
      return {
        ...usual,
        gitHost: async (cwd, env) => {
          if (cwd === run.cwd) await answered;
          return usual.gitHost(cwd, env);
        },
      };
    };
    return { answer, deps };
  };

  test("SC9061: while GitHub is slow to answer about one run, the others are checked on time and that run is not asked about twice", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open").set(SECOND_URL, "open");
    const slow = await waitingRun(world, [PR_URL]);
    await waitingRun(world, [SECOND_URL]);
    const { answer, deps } = slowFor(world, slow);

    const first = checkWaitingRuns(deps());
    // the other run's own check ends meanwhile
    await Bun.sleep(50);
    await checkWaitingRuns(deps(120));
    answer();
    await first;

    expect(world.calls.toSorted()).toEqual([
      `watch ${PR_URL}`,
      `watch ${SECOND_URL}`,
      `watch ${SECOND_URL}`,
    ]);
  });

  test("SC9061: while GitHub is slow, yok trigger fire answers, and stopping the server waits for the check", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "merged");
    const run = await waitingRun(world);
    const { answer, deps } = slowFor(world, run);
    const trigger = { project: run.name, name: "digest" };
    const saved = await world.storage.triggers.save({
      ...trigger,
      workflow: "gone.yaml",
      config: null,
      cron: "0 10 * * *",
      timezone: "UTC",
      nextFireAt: timeAt(60),
    });
    expect(saved.ok).toBe(true);

    startScheduler(deps());
    expect((await request(deps(), "POST", "/api/triggers/fire", trigger)).status).toBe(200);
    const stopped = stopScheduler();
    answer();
    await stopped;

    expect(await waitStatus(world, run)).toEqual(ENDED);
  });

  test("SC9013: a run GitHub fails for leaves the other run's merge handled, and is asked about again 2 minutes later", async () => {
    const world = startWorld();
    const failing = await waitingRun(world, [PR_URL]);
    const other = await waitingRun(world, [SECOND_URL]);
    world.states.set(SECOND_URL, "merged");

    await checkWaitingRuns(world.deps());

    expect(await waitStatus(world, failing)).toEqual(WAITING);
    expect(await waitStatus(world, other)).toEqual(ENDED);

    world.states.set(PR_URL, "merged");
    await checkWaitingRuns(world.deps(105));
    expect(await waitStatus(world, failing)).toEqual(WAITING);
    await checkWaitingRuns(world.deps(120));
    expect(await waitStatus(world, failing)).toEqual(ENDED);
  });

  test("SC9014: a merge whose session the doctor refuses leaves the wait completed, and yok resume then opens the session on the next step", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "merged");
    const run = await waitingRun(world);
    const failed = { name: "gh", optional: false, status: "fail" as const, detail: "", fix: [] };

    await checkWaitingRuns({
      ...world.deps(),
      checkCheckout: async () => ({ env: { ok: true, value: {} }, report: summarize([failed]) }),
    });

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect(world.launches).toEqual([]);

    expect((await resume(world.deps(), run)).status).toBe(200);
    expect(world.launches).toHaveLength(1);
    expect(unwrap(await interruptOpenSteps(world.storage, run)).interrupted).toEqual([]);
    expect((await takeStep(world, run)).nodeId).toBe("after");
  });

  test("SC9015: a merge seen while yok stop holds the run's lock changes nothing, and the run ends cancelled", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "merged");
    const run = await waitingRun(world);
    const deps = world.deps();
    const { promise: stopHoldsLock, resolve: reportLock } = Promise.withResolvers<void>();
    const { promise: paneAlive, resolve: answerPane } = Promise.withResolvers<boolean>();
    const isAlive = () => {
      reportLock();
      return paneAlive;
    };
    const host = { ...deps.host, find: (name: string) => ({ ...deps.host.find(name), isAlive }) };
    const stopping: (Response | Promise<Response>)[] = [];

    await checkWaitingRuns({
      ...deps,
      gitHost: async (cwd, env) => {
        stopping.push(request({ ...deps, host }, "POST", `/api/runs/${run.id}/stop`));
        await stopHoldsLock;
        return deps.gitHost(cwd, env);
      },
    });

    expect(await waitStatus(world, run)).toEqual(WAITING);
    expect(await firedEvents(world, run)).toEqual([]);
    answerPane(false);
    expect((await stopping[0])?.status).toBe(200);
    expect((await stateIn(world, run)).status).toBe("cancelled");
    expect(world.launches).toEqual([]);
  });

  test.each<[string, string, PRState, boolean]>([
    ["merge", "resumed the run", "merged", false],
    ["close", "resumed the run, whose agent then waits again", "closed", true],
  ])(
    "SC9051: a %s seen by a check during which a person %s changes nothing",
    async (_seen, _name, prState, waitsAgain) => {
      const world = startWorld();
      world.states.set(PR_URL, prState);
      const run = await waitingRun(world);
      const deps = world.deps();
      let open = run.nodeRunId;

      await checkWaitingRuns({
        ...deps,
        gitHost: async (cwd, env) => {
          expect((await resume(world.deps(), run)).status).toBe(200);
          if (waitsAgain) {
            unwrap(await interruptOpenSteps(world.storage, run));
            open = await startWait(world, run);
            world.live.delete(run.terminal);
          }
          return deps.gitHost(cwd, env);
        },
      });

      expect(await waitStatus(world, run)).toEqual(WAITING);
      expect((await stateIn(world, run)).nodeRuns["pr-update"]?.nodeRunId).toBe(open);
      expect(await firedEvents(world, run)).toEqual([]);
      expect(world.launches).toHaveLength(1);
    },
  );

  test("SC9048: a merge seen while the run's old session is still closing waits for the next tick, which opens one session", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "merged");
    const run = await waitingRun(world);
    world.live.add(run.terminal);

    await checkWaitingRuns(world.deps());
    expect(await waitStatus(world, run)).toEqual(WAITING);
    expect(world.calls).toEqual([]);

    world.live.delete(run.terminal);
    await checkWaitingRuns(world.deps(15));
    await checkWaitingRuns(world.deps(30));
    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect(world.launches).toHaveLength(1);
  });

  test("SC9050: a comment left on a waiting run's page stays sent with no failed delivery, and is typed into the session the merge opens", async () => {
    const world = startWorld();
    const run = await waitingRun(world);
    const page = `/runs/${run.id}/comments`;
    const place = { run: true };
    const comment = { place, audience: "agent", kind: "global", text: "Mention the flag" };

    const posted = await request(world.deps(), "POST", page, { comments: [comment] });
    await Bun.sleep(50);

    expect(posted.status).toBe(201);
    const shown = await (await request(world.deps(), "GET", page)).json();
    expect(shown).toMatchObject({ comments: [{ status: "sent" }], delivery: { kind: "nothing" } });

    world.states.set(PR_URL, "merged");
    await checkWaitingRuns(world.deps());
    for (let i = 0; i < 40 && world.typed.length === 0; i++) await Bun.sleep(25);
    expect(world.typed).toHaveLength(1);
    expect(world.typed[0]).toContain("Mention the flag");
  });

  test("SC9051: a waiting run resumed by hand waits again when its agent runs the step again, and the next tick after a merge ends that wait", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    await checkWaitingRuns(world.deps());

    expect((await resume(world.deps(15), run)).status).toBe(200);
    expect(unwrap(await interruptOpenSteps(world.storage, run)).interrupted).toHaveLength(1);
    await checkWaitingRuns(world.deps(15));
    const again = await startWait(world, run);
    expect(again).not.toBe(run.nodeRunId);
    world.live.delete(run.terminal);
    world.states.set(PR_URL, "merged");
    await checkWaitingRuns(world.deps(30));

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect(await firedEvents(world, run)).toMatchObject([{ nodeRunId: again }]);
    expect(world.launches).toHaveLength(2);
  });

  test("SC9024: a check that failed twice and passes now is stored as passed once, however often it is read, and does not wake the run", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    for (const failures of [1, 2]) {
      unwrap(
        await appendRunEvent(world.storage, run, {
          type: "workflow.trigger.fired",
          source: "workflow",
          nodeId: "pr-update",
          nodeRunId: `nr-earlier-${failures}`,
          payload: oneFailure(failures),
        }),
      );
    }
    world.shown.set(PR_URL, { checks: [check("test", "passed")] });

    await checkWaitingRuns(world.deps());
    await checkWaitingRuns(world.deps(120));

    expect(world.calls).toEqual([`watch ${PR_URL}`, `watch ${PR_URL}`]);
    const stored = await world.storage.runs.readEvents(run.id);
    expect(stored.filter((one) => one.type === "workflow.trigger.check-passed")).toMatchObject([
      { payload: { pr: PR_URL, name: "test" } },
    ]);
    expect(await waitStatus(world, run)).toEqual(WAITING);
    expect(world.launches).toEqual([]);
  });

  test("SC9017: a failed check on an open pull request ends the wait with it as the step's output and opens the session once", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.shown.set(PR_URL, { checks: [check("test", "failed")] });
    const run = await waitingRun(world);

    await checkWaitingRuns(world.deps());

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toEqual(oneFailure(1));
    expect(world.launches).toHaveLength(1);
  });

  test("SC9011: a wait whose fired event holds items of an open pull request, stored before a crash, ends with those items, asking GitHub nothing", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    unwrap(await storeFiredUpdate(world.storage, run, run.nodeRunId, oneFailure(1)));

    await checkWaitingRuns(world.deps());

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toEqual(oneFailure(1));
    expect(await firedEvents(world, run)).toHaveLength(1);
    expect(world.calls).toEqual(["launch"]);
  });

  test("SC9052: a person's comments whose permission lookup fails keep the run waiting, and come as items at the next check, which asks about them once", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.shown.set(PR_URL, { comments: [comment("1", "pat"), comment("2", "pat")] });
    const run = await waitingRun(world);

    world.access.answer = () => ({ ok: false, error: "HTTP 502" });
    await checkWaitingRuns(world.deps());
    expect(await waitStatus(world, run)).toEqual(WAITING);

    world.access.answer = () => ({ ok: true, value: true });
    await checkWaitingRuns(world.deps(120));
    expect(await firedEvents(world, run)).toMatchObject([
      { payload: { items: [{ id: "comment 1" }, { id: "comment 2" }] } },
    ]);
    const asked = `write ${PR_URL} pat`;
    expect(world.calls.filter((call) => call.startsWith("write"))).toEqual([asked, asked]);
  });

  test("SC9052: GitHub is asked about a stranger who commented once every 10 minutes, not at every check, so access given later counts", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.shown.set(PR_URL, { comments: [comment("1", "stranger")] });
    const run = await waitingRun(world);

    const askedAt: number[] = [];
    for (let minutes = 0; minutes <= 10; minutes += 2) {
      if (minutes === 4) world.access.answer = () => ({ ok: true, value: true });
      const before = world.calls.length;
      await checkWaitingRuns(world.deps(minutes * 60));
      if (world.calls.slice(before).includes(`write ${PR_URL} stranger`)) askedAt.push(minutes);
      expect(await waitStatus(world, run)).toEqual(minutes < 10 ? WAITING : ENDED);
    }
    expect(askedAt).toEqual([0, 10]);
  });

  test("SC9052: a person who may write to only one of the two repos they commented on gives the run no work", async () => {
    const world = startWorld();
    for (const url of [PR_URL, SECOND_URL]) {
      world.states.set(url, "open");
      world.shown.set(url, { comments: [comment(url, "pat")] });
    }
    world.access.answer = (url) => ({ ok: true, value: url === SECOND_URL });
    const run = await waitingRun(world, [PR_URL, SECOND_URL]);

    await checkWaitingRuns(world.deps());
    await checkWaitingRuns(world.deps(120));

    expect(await waitStatus(world, run)).toEqual(WAITING);
  });

  test("SC9052: a person who loses write access while the run waits for quiet gives it no work", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.shown.set(PR_URL, { comments: [comment("1", "pat")] });
    const config = "pullRequest: { checkEvery: 3m, waitAfterComment: 26m }\n";
    const run = await waitingRun(world, [PR_URL], {}, config);

    world.access.answer = () => ({ ok: true, value: true });
    await checkWaitingRuns(world.deps());
    world.access.answer = () => ({ ok: true, value: false });
    await checkWaitingRuns(world.deps(6 * 60));

    expect(await waitStatus(world, run)).toEqual(WAITING);
  });

  test("SC9026: a run whose config says checkEvery 3m and waitAfterComment 26m is checked every 3 minutes and woken once a 20-minute-old comment is 26", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.shown.set(PR_URL, { comments: [comment("1", "pat")] });
    world.access.answer = () => ({ ok: true, value: true });
    const config = "pullRequest: { checkEvery: 3m, waitAfterComment: 26m }\n";
    const run = await waitingRun(world, [PR_URL], {}, config);

    const checkedAt: number[] = [];
    for (let minutes = 0; minutes <= 6; minutes += 1) {
      const before = world.calls.length;
      await checkWaitingRuns(world.deps(minutes * 60));
      if (world.calls.length > before) checkedAt.push(minutes);
      expect(await waitStatus(world, run)).toEqual(minutes < 6 ? WAITING : ENDED);
    }
    expect(checkedAt).toEqual([0, 3, 6]);
  });

  test.each([
    ["from Slack is read with their GitHub token", "slack", "gho_pat"],
    ["on the web is read with their GitHub token", "web", "gho_pat"],
    ["through the API is read with the server's own login", "api", undefined],
  ] as const)("a run a person started %s", async (_name, source, token) => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const github = { id: 1, login: "pat", token: "gho_pat" };
    const user = await seedUser(world.storage, { name: "Pat", github });
    await waitingRun(world, [PR_URL], { source, user });

    await checkWaitingRuns(world.deps());

    expect(world.envs.map((env) => env?.GH_TOKEN)).toEqual([token]);
  });
});

// ---- what decideUpdate makes of what GitHub shows

const SETTINGS = { checkEveryMs: 2 * 60_000, waitAfterCommentMs: 5 * 60_000 };
const NODE = { nodeId: "pr-update", nodeRunId: "nr-wait" };

const event = (type: string, payload: Event["payload"], fields: Partial<Event> = {}): Event => ({
  schemaVersion: 1,
  seq: 1,
  id: crypto.randomUUID(),
  ts: timeAt(-60),
  type,
  source: "workflow",
  runId: "r-1",
  payload,
  ...fields,
});
const waitingSince = (minutes: number): Event =>
  event(
    "workflow.trigger.waiting",
    { trigger: "pull-request", ...SETTINGS },
    { ...NODE, ts: timeAt(minutes) },
  );

// Pat may write to the repo; the wait has lasted an hour unless EVENTS says otherwise.
const decide = (
  snapshots: readonly PRSnapshot[],
  events: readonly Event[] = [waitingSince(-60)],
  minutes = 0,
) =>
  decideUpdate({
    snapshots,
    events,
    settings: SETTINGS,
    trusted: new Set(["pat"]),
    now: START + minutes * 60_000,
  });

// The items the run wakes with, or null while it keeps waiting.
const itemsOf = (...input: Parameters<typeof decide>): readonly PullRequestItem[] | null =>
  decide(...input).update?.items ?? null;

// The run's log once it was woken with what decideUpdate made of SNAPSHOTS.
const afterReading = (events: readonly Event[], snapshots: readonly PRSnapshot[]): Event[] => {
  const { update, passed } = decide(snapshots, events);
  return [
    ...events,
    ...passed.map((payload) => event("workflow.trigger.check-passed", payload)),
    ...(update === null ? [] : [event("workflow.trigger.fired", update, NODE)]),
  ];
};

describe("deciding what is new on a run's pull requests", () => {
  const lintFailed = snapshot(PR_URL, { checks: [check("lint", "failed")] });

  test("SC9017: two failed checks give one update holding both, each with its id, link and pull request", () => {
    const checks = [check("lint", "failed"), check("test", "failed"), check("build", "passed")];
    const expectedItem = (name: string): PullRequestItem => ({
      type: "check",
      id: `check ${name} ${HEAD} https://ci.test/${name}/1`,
      pr: PR_URL,
      url: `https://ci.test/${name}/1`,
      name,
      commit: HEAD,
      failures: 1,
      stuck: false,
    });

    expect(decide([snapshot(PR_URL, { checks })])).toEqual({
      update: {
        state: "open",
        prs: [{ url: PR_URL, state: "open" }],
        items: [expectedItem("lint"), expectedItem("test")],
      },
      passed: [],
    });
  });

  test("SC9018: a read whose items were all sent before keeps the run waiting", () => {
    const seen = snapshot(PR_URL, {
      checks: [check("lint", "failed")],
      conflicting: true,
      comments: [comment("1", "pat")],
    });
    const log = afterReading([waitingSince(-60)], [seen]);
    expect(log).toHaveLength(2);

    expect(decide([seen], log)).toEqual({ update: null, passed: [] });
  });

  test.each<[string, Partial<PRSnapshot>, string]>([
    [
      "on a new commit",
      { head: "c".repeat(40), checks: [check("lint", "failed")] },
      `check lint ${"c".repeat(40)} https://ci.test/lint/1`,
    ],
    [
      "in a new job on the same commit",
      { checks: [check("lint", "failed", { url: "https://ci.test/lint/2" })] },
      `check lint ${HEAD} https://ci.test/lint/2`,
    ],
  ])("SC9019: a check that fails again %s is a new item", (_name, fields, id) => {
    const log = afterReading([waitingSince(-60)], [lintFailed]);
    expect(itemsOf([snapshot(PR_URL, fields)], log)).toMatchObject([{ id }]);
  });

  test.each<[string, readonly string[], number, boolean]>([
    ["a second failure", ["fail", "fail"], 2, false],
    ["a third failure", ["fail", "fail", "fail"], 3, true],
    ["a sixth failure", ["fail", "fail", "fail", "fail", "fail", "fail"], 6, true],
    ["a pass, then a failure", ["fail", "fail", "pass", "fail"], 1, false],
    ["a person's comment, then a failure", ["fail", "fail", "person", "fail"], 1, false],
    ["a person's comment with a failure", ["fail", "fail", "person+fail"], 1, false],
    ["a failure after a person's comment with one", ["fail", "person+fail", "fail"], 2, false],
    ["a bot's comment, then a failure", ["fail", "bot", "fail"], 2, false],
  ])(
    "SC9020: %s, read as %j, is failure %i in a row, stuck %p",
    (_name, reads, failures, stuck) => {
      // Each read shows the check's newest job and every comment so far, as GitHub does.
      const shows = (index: number): PRSnapshot => {
        const read = reads[index] ?? "";
        const state = read.includes("fail") ? "failed" : "passed";
        const url = `https://ci.test/test/${index}`;
        const checks = /fail|pass/.test(read) ? [check("test", state, { url })] : [];
        const comments = reads.slice(0, index + 1).flatMap((earlier, i) => {
          if (earlier.includes("person")) return [comment(`${i}`, "pat")];
          return earlier === "bot" ? [comment(`${i}`, "review-bot", { bot: true })] : [];
        });
        return snapshot(PR_URL, { checks, comments });
      };
      const log = reads
        .slice(0, -1)
        .reduce<readonly Event[]>(
          (events, _read, i) => afterReading(events, [shows(i)]),
          [waitingSince(-60)],
        );
      expect(log).toHaveLength(reads.length);

      const sent = itemsOf([shows(reads.length - 1)], log);
      expect(sent?.filter((item) => item.type === "check")).toMatchObject([{ failures, stuck }]);
    },
  );

  const failedWith = (fields: Partial<PRSnapshot>, others: readonly Check[] = []) =>
    snapshot(PR_URL, { ...fields, checks: [check("lint", "failed"), ...others] });
  const person = (minutes: number) =>
    failedWith({ comments: [comment("1", "pat", { createdAt: timeAt(minutes) })] });
  const bot = (minutes: number) =>
    failedWith({
      comments: [comment("1", "review-bot", { bot: true, createdAt: timeAt(minutes) })],
    });
  test.each<[string, PRSnapshot, PRSnapshot, readonly PullRequestItem["type"][]]>([
    [
      "another check runs",
      failedWith({}, [check("test", "pending")]),
      failedWith({}, [check("test", "failed")]),
      ["check", "check"],
    ],
    ["a person's comment is 4 minutes old, not 5", person(-4), person(-5), ["check", "comment"]],
    ["a bot's comment is 1 minute old, not 2", bot(-1), bot(-2), ["check", "comment"]],
    [
      "GitHub has not worked out whether it conflicts",
      failedWith({ conflicting: null }),
      failedWith({ conflicting: true }),
      ["check", "conflict"],
    ],
  ])(
    "SC9021: a failed check waits while %s, then one update holds everything",
    (_name, unsettled, settled, types) => {
      expect(itemsOf([unsettled])).toBeNull();
      expect(itemsOf([settled])?.map((item) => item.type)).toEqual([...types]);
    },
  );

  test.each([
    ["29 minutes ago", -29, -60, false],
    ["30 minutes ago", -30, -60, true],
    ["40 minutes ago, in a wait 5 minutes old", -40, -5, false],
  ])(
    "SC9022: with another check still running, a check that failed %s wakes the run: %p %p %p",
    (_name, failedAt, waitStart, wakes) => {
      const checks = [check("lint", "failed", { at: timeAt(failedAt) }), check("test", "pending")];
      const items = itemsOf([snapshot(PR_URL, { checks })], [waitingSince(waitStart)]);
      expect(items?.map((item) => item.type) ?? null).toEqual(wakes ? ["check"] : null);
    },
  );

  test("SC9023: a comment by a person who may write to the repo and one by an installed bot become items; a stranger's, yok's own and a /yok request never do", () => {
    const allowed = [
      comment("1", "pat", { path: "src/a.ts", line: 7 }),
      comment("2", "review-bot", { bot: true }),
      comment("6", "pat", { body: "@yok fix the tests" }),
    ];
    const others = [
      comment("3", "stranger"),
      comment("4", "pat", { byYok: true, body: "[yok]: Done." }),
      comment("5", "pat", { body: "/yok fix the tests" }),
    ];

    expect(itemsOf([snapshot(PR_URL, { comments: [...allowed, ...others] })])).toEqual([
      {
        type: "comment",
        id: "comment 1",
        pr: PR_URL,
        url: `${PR_URL}#issuecomment-1`,
        author: "pat",
        bot: false,
        body: "Please rename this.",
        path: "src/a.ts",
        line: 7,
      },
      expect.objectContaining({ id: "comment 2", author: "review-bot", bot: true }),
      expect.objectContaining({ id: "comment 6", author: "pat", body: "@yok fix the tests" }),
    ]);
    expect(itemsOf([snapshot(PR_URL, { comments: others })])).toBeNull();
  });

  type Wrote = Readonly<{ author: string; pr?: string }>;
  const bot1: Wrote = { author: "review-bot" };
  const bot2: Wrote = { author: "lint-bot" };
  const pat: Wrote = { author: "pat" };
  // The run's log once each of WROTE came in an update of its own, 10 minutes apart, and what
  // GitHub shows LAST, all written after the last update, beside them.
  const readsAfter = (wrote: readonly Wrote[], last: readonly Wrote[]) => {
    const all = [...wrote, ...last].map(({ author, pr = PR_URL }, i) => ({
      pr,
      comment: comment(`${i}`, author, { bot: author !== "pat", createdAt: timeAt(-200 + 10 * i) }),
    }));
    const showing = (count: number): PRSnapshot[] =>
      [PR_URL, SECOND_URL].map((url) =>
        snapshot(url, {
          comments: all.slice(0, count).flatMap((one) => (one.pr === url ? [one.comment] : [])),
        }),
      );
    const log = wrote.reduce<readonly Event[]>(
      (events, _one, i) =>
        afterReading(events, showing(i + 1)).map((one, at) =>
          at < events.length ? one : { ...one, ts: timeAt(-195 + 10 * i) },
        ),
      [waitingSince(-300)],
    );
    return { log, snapshots: showing(all.length) };
  };
  test.each<[string, readonly Wrote[], readonly Wrote[], readonly string[] | null]>([
    ["two rounds", [bot1, bot1], [bot1], ["comment 2"]],
    ["three rounds", [bot1, bot1, bot1], [bot1], null],
    ["three rounds, then a person's comment", [bot1, bot1, bot1, pat], [bot1], ["comment 4"]],
    ["three rounds of another bot", [bot2, bot2, bot2], [bot1], ["comment 3"]],
    ["three rounds with another bot's between", [bot1, bot2, bot1, bot1], [bot1], null],
    [
      "three rounds on two pull requests",
      [bot1, { ...bot1, pr: SECOND_URL }, bot1],
      [{ ...bot1, pr: SECOND_URL }],
      null,
    ],
    [
      "three rounds, one more comment, a person's and another",
      [bot1, bot1, bot1],
      [bot1, pat, bot1],
      ["comment 4", "comment 5"],
    ],
  ])("SC9036: after %s, a bot's next comment is sent or dropped", (_name, wrote, last, sent) => {
    const { log, snapshots } = readsAfter(wrote, last);
    expect(log).toHaveLength(wrote.length + 1);
    expect(itemsOf(snapshots, log)?.map((item) => item.id) ?? null).toEqual(
      sent === null ? null : [...sent],
    );
  });

  test("SC9025: a conflict is one item, and one with a new id once the base branch moves and it still conflicts", () => {
    const conflicting = snapshot(PR_URL, { conflicting: true });
    expect(itemsOf([conflicting])).toEqual([
      {
        type: "conflict",
        id: `conflict ${HEAD} ${BASE_HEAD}`,
        pr: PR_URL,
        url: PR_URL,
        base: "main",
      },
    ]);
    const log = afterReading([waitingSince(-60)], [conflicting]);
    const moved = { ...conflicting, baseHead: "d".repeat(40) };
    expect(itemsOf([moved], log)).toMatchObject([{ id: `conflict ${HEAD} ${"d".repeat(40)}` }]);
  });

  test("SC9053: failed checks named test on two open pull requests come in one update, each naming its pull request and counting its own failures", () => {
    const failing = (url: string, job: number) =>
      snapshot(url, { checks: [check("test", "failed", { url: `${url}/job/${job}` })] });
    const first = afterReading([waitingSince(-60)], [failing(PR_URL, 1), snapshot(SECOND_URL)]);

    expect(itemsOf([failing(PR_URL, 2), failing(SECOND_URL, 1)], first)).toMatchObject([
      { pr: PR_URL, failures: 2 },
      { pr: SECOND_URL, failures: 1 },
    ]);
  });

  test("SC9053: a merged pull request beside an open one holds nothing back and gives no items", () => {
    const merged = snapshot(SECOND_URL, {
      state: "merged",
      conflicting: null,
      checks: [check("deploy", "pending"), check("test", "failed")],
    });
    const { update } = decide([lintFailed, merged]);
    expect(update).toMatchObject({
      state: "open",
      prs: [
        { url: PR_URL, state: "open" },
        { url: SECOND_URL, state: "merged" },
      ],
      items: [{ type: "check", name: "lint" }],
    });
  });
});

describe("a pr-fix start on a pull request another run may have", () => {
  const ASKED_IN = `${PR_URL}#issuecomment-9`;
  const PROMPT = `rename add to sum\n\nPull request: ${PR_URL}\nAsked in ${ASKED_IN}`;

  const loopRun = (world: World) => waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);

  // POST /runs in the project of RUN, as the /yok job sends it.
  const start = async (
    world: World,
    run: RunRef,
    {
      workflow = "pr-fix",
      inputs = { prompt: PROMPT },
    }: { workflow?: string; inputs?: object } = {},
  ) => {
    const body = { project: run.name, workflow, inputs, policies: { interaction: false } };
    const res = await request(world.deps(), "POST", "/api/runs", body);
    const reply = (await res.json()) as {
      run?: WorkflowRun;
      existing?: boolean;
      attach?: string[];
    };
    return { status: res.status, ...reply };
  };

  const requests = async (world: World, run: RunRef) =>
    (await world.storage.runs.readEvents(run.id)).filter(
      (event) => event.type === "workflow.trigger.requested",
    );

  // Wakes the waiting run with a failed check, and hands its agent the round's work.
  const startRound = async (world: World, run: RunRef) => {
    world.shown.set(PR_URL, { checks: [check("lint", "failed")] });
    await checkWaitingRuns(world.deps());
    return takeStep(world, run);
  };

  const mergeAndTake = async (world: World, run: RunRef) => {
    world.states.set(PR_URL, "merged");
    await checkWaitingRuns(world.deps());
    return takeStep(world, run);
  };

  test.each(["waiting", "busy in a round"])(
    "SC9041: a run that is %s takes the request: 200 with that run, no second run, and the prompt once in its next update",
    async (name) => {
      const world = startWorld();
      world.states.set(PR_URL, "open");
      const run = await loopRun(world);
      const work = name === "waiting" ? null : await startRound(world, run);
      const launches = world.launches.length;

      const reply = await start(world, run);

      expect(reply).toMatchObject({ status: 200, existing: true, run: { id: run.id }, attach: [] });
      expect(await world.storage.runs.listRuns()).toHaveLength(1);
      expect(world.launches).toHaveLength(launches);

      const finishRound = async (nodeRunId: string) => {
        unwrap(await execStep(world.storage, run, nodeRunId));
        world.live.clear();
        await startWait(world, run);
      };
      world.live.clear();
      if (work !== null) await finishRound(work.nodeRunId);
      await checkWaitingRuns(world.deps(120));
      const [asked] = await requests(world, run);
      const items = [
        { type: "request", id: `request ${asked?.id}`, pr: PR_URL, url: ASKED_IN, prompt: PROMPT },
      ];
      const fired = await firedEvents(world, run);
      expect(fired.at(-1)?.payload).toEqual({
        state: "open",
        prs: [{ url: PR_URL, state: "open" }],
        items,
      });

      await finishRound((await takeStep(world, run)).nodeRunId);
      await checkWaitingRuns(world.deps(240));
      expect(await firedEvents(world, run)).toHaveLength(fired.length);
    },
  );

  // Olga, whose GitHub is not connected, gives work from the web to a waiting run of STARTER's.
  test.each<[string, "olga" | "maya", WorkflowRun["source"], boolean]>([
    ["their own web run, which reads and pushes with their login", "olga", "web", true],
    ["their own Slack run, which does too", "olga", "slack", true],
    ["their own run with the server's login", "olga", "api", false],
    ["someone else's web run", "maya", "web", false],
  ])(
    "a person whose GitHub is not connected gives work to %s: the reply says so only when the run needs their login",
    async (_name, starter, source, isTold) => {
      const world = startWorld();
      world.states.set(PR_URL, "open");
      world.access.answer = () => ({ ok: true, value: true });
      const olga = await seedUser(world.storage, {
        name: "Olga",
        github: { id: 1, login: "olga" },
      });
      const maya = await seedUser(world.storage, {
        name: "Maya",
        github: { id: 2, login: "maya" },
      });
      const user = await world.storage.users.find(olga);
      if (user === undefined) throw new Error("no user");
      const owner = starter === "olga" ? olga : maya;
      const run = await waitingRun(world, [PR_URL], { source, user: owner }, "", LOOP_WORKFLOW);

      const body = { project: run.name, workflow: "pr-fix", inputs: { prompt: PROMPT } };
      const caller = { userId: olga, user, via: "cookie" } as const;
      const res = await request(world.deps(), "POST", "/api/runs", body, caller);

      expect(res.status).toBe(200);
      const reply = (await res.json()) as { existing?: boolean; run: WorkflowRun; note?: string };
      expect(reply).toMatchObject({ existing: true, run: { id: run.id } });
      expect(reply.note?.includes("GitHub is not connected for Olga") ?? false).toBe(isTold);
    },
  );

  test("SC9041: a request that lands while the server opens the woken run's session goes to that run", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await loopRun(world);
    world.shown.set(PR_URL, { checks: [check("lint", "failed")] });
    const deps = world.deps();
    const replies: unknown[] = [];

    await checkWaitingRuns({
      ...deps,
      checkCheckout: async (options) => {
        replies.push(await start(world, run));
        return deps.checkCheckout(options);
      },
    });

    expect(replies).toMatchObject([{ status: 200, existing: true, run: { id: run.id } }]);
    expect(await world.storage.runs.listRuns()).toHaveLength(1);
    expect(await requests(world, run)).toHaveLength(1);
  });

  test.each<[string, (world: World) => Promise<RunRef>]>([
    ["no run", (world) => openedRun(world, [SECOND_URL])],
    [
      "a finished run",
      async (world) => {
        const run = await loopRun(world);
        const last = await mergeAndTake(world, run);
        unwrap(await execStep(world.storage, run, last.nodeRunId));
        unwrap(await nextStep(world.storage, run, agentAdapters));
        expect((await stateIn(world, run)).status).toBe("completed");
        return run;
      },
    ],
    [
      "a run whose agent is gone",
      async (world) => {
        const run = await loopRun(world);
        await startRound(world, run);
        world.live.clear();
        return run;
      },
    ],
    [
      "a busy pr-fix run",
      async (world) => {
        const shipped = join(import.meta.dir, "../../../workflows/pr-fix.yaml");
        const text = readFileSync(shipped, "utf8");
        const run = await openedRun(world, [PR_URL], { workflow: "pr-fix" }, "", text);
        world.live.add(run.terminal);
        return run;
      },
    ],
    [
      "a run started with the loop skipped",
      async (world) => {
        const run = await openedRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
        const skip = {
          type: "workflow.skip.added",
          source: "server",
          payload: { path: "merge-loop" },
        };
        unwrap(await appendRunEvent(world.storage, run, skip));
        world.live.add(run.terminal);
        return run;
      },
    ],
    [
      "a run past its loop",
      async (world) => {
        const run = await loopRun(world);
        await mergeAndTake(world, run);
        return run;
      },
    ],
  ])("SC9042: a pull request with %s gets a new pr-fix run", async (_name, seed) => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await seed(world);

    const reply = await start(world, run);

    expect(reply).toMatchObject({ status: 201, run: { workflow: "pr-fix" } });
    expect(reply).not.toHaveProperty("existing");
    expect(reply.run?.id).not.toBe(run.id);
    expect(await world.storage.runs.listRuns()).toHaveLength(2);
    expect(await requests(world, run)).toEqual([]);
  });

  test("SC9043: a task whose prompt names a pull request with a waiting run starts a task run", async () => {
    const world = startWorld();
    const run = await loopRun(world);

    const reply = await start(world, run, { workflow: "task" });

    expect(reply).toMatchObject({ status: 201, run: { workflow: "task" } });
    expect(await requests(world, run)).toEqual([]);
  });

  const CAN_WRITE = { ok: true, value: true } as const;
  const CANNOT_WRITE = { ok: true, value: false } as const;
  const NO_ANSWER = { ok: false, error: "gh: (HTTP 502)" } as const;
  test.each([
    ["the run's owner", "olga", CANNOT_WRITE, null],
    ["another person who may write to the repo", "sam", CAN_WRITE, null],
    ["another person who may not", "sam", CANNOT_WRITE, 403],
    ["another person GitHub gives no answer about", "sam", NO_ANSWER, 502],
    ["a person with no GitHub account", "kim", CAN_WRITE, 403],
    ["a Slack member yok does not know", null, CAN_WRITE, 403],
  ])(
    "SC9041: a pr-fix start by %s, asked for as %s, on a waiting run's pull request starts no second run",
    async (_name, asker, answer, refusal) => {
      const world = startWorld();
      world.states.set(PR_URL, "open");
      world.access.answer = () => answer;
      const olga = await seedUser(world.storage, {
        name: "Olga",
        github: { id: 1, login: "olga" },
      });
      const sam = await seedUser(world.storage, { name: "Sam", github: { id: 2, login: "sam" } });
      const kim = await seedUser(world.storage, { name: "Kim", github: { id: 3, login: "kim" } });
      await world.storage.users.removeUserAccount(kim, "github");
      const user = asker === null ? undefined : { olga, sam, kim }[asker];
      const run = await waitingRun(
        world,
        [PR_URL],
        { source: "slack", user: olga },
        "",
        LOOP_WORKFLOW,
      );

      const started = await startProjectRun(
        { project: run.name, workflow: "pr-fix", inputs: { prompt: PROMPT } },
        world.deps(),
        noopLogger,
        { source: "slack", ...(user === undefined ? {} : { user }) },
      );

      expect(await world.storage.runs.listRuns()).toHaveLength(1);
      const stored = await requests(world, run);
      if (refusal === null) {
        expect(started).toMatchObject({ ok: true, value: { existing: true, run: { id: run.id } } });
        expect(stored).toMatchObject([{ payload: { prompt: PROMPT, user } }]);
        return;
      }
      expect(started).toMatchObject({ ok: false, error: { status: refusal } });
      expect(stored).toEqual([]);
    },
  );

  const [prompt, upper] = ["rename add to sum", PR_URL.toUpperCase().replace("HTTPS", "https")];
  test.each<[string, { pr: string; prompt: string }, string | null]>([
    ["a pr input with its link", { pr: PR_URL, prompt }, null],
    ["a pr input with its number", { pr: "1", prompt }, null],
    ["a pr input with the link of its files tab", { pr: `${PR_URL}/files`, prompt }, null],
    ["the prompt's line alone", { pr: "", prompt: `${prompt}\n\nPull request: ${PR_URL}` }, null],
    ["a pr input in other letter case", { pr: upper, prompt }, null],
    [
      "the last of the prompt's lines, below an earlier request it quotes,",
      {
        pr: "",
        prompt: `${prompt}\n\nPull request: ${SECOND_URL}\nAsked in ${SECOND_URL}#issuecomment-1\n\nPull request: ${PR_URL}\nAsked in ${ASKED_IN}`,
      },
      ASKED_IN,
    ],
  ])("SC9058: %s reaches the run that waits on that pull request", async (_name, inputs, url) => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await loopRun(world);

    expect(await start(world, run, { inputs })).toMatchObject({
      status: 200,
      run: { id: run.id },
    });

    await checkWaitingRuns(world.deps());
    const item = { type: "request", pr: PR_URL, url, prompt: inputs.prompt };
    expect(await firedEvents(world, run)).toMatchObject([{ payload: { items: [item] } }]);
  });
});
