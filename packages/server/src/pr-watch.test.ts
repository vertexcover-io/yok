import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeFiredUpdate, summarize, unwrap } from "@yok/core";
import {
  type AgentResult,
  createGit,
  type Event,
  type IStorage,
  type LaunchOptions,
  noopLogger,
  type PRCheck,
  type PRSnapshot,
  type Result,
  type RunRef,
  type RunRequest,
  runDirOf,
  type WorkflowRun,
} from "@yok/sdk";
import {
  appendRunEvent,
  memorySessionStore,
  memoryStorage,
  openStorage,
  type Comment as PageComment,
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
  type HeadlessCall,
  seedRun,
  seedState,
  seedUser,
} from "./fake-host.ts";
import { checkWaitingRuns, decideUpdate, pullRequestStateRoutes } from "./pr-watch.ts";
import { runRoutes } from "./run.ts";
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
  // what the headless call gives each comment of its message
  const page: { answer: HeadlessCall } = {
    answer: async () => ({ ok: false, error: new Error("no headless call here") }),
  };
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
      run: <T>(asked: RunRequest<T>) => page.answer(asked as RunRequest) as Promise<AgentResult<T>>,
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
      const watch = (url: string) => {
        calls.push(`watch ${url}`);
        return fake.watch(url);
      };
      const hasPermission = async (url: string, login: string, level: "read" | "write") => {
        calls.push(`${level} ${url} ${login}`);
        return access.answer(url, login);
      };
      return { ok: true, value: { ...fake, watch, hasPermission } };
    },
    checkCheckout: async () => ({ env: { ok: true, value: {} }, report: summarize([]) }),
    log: noopLogger,
    now: () => new Date(START + seconds * 1000),
  });
  return { storage, home, states, shown, access, live, launches, calls, envs, typed, page, deps };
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
    .route("/api/runs", pullRequestStateRoutes(all))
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

  describe("a person says how the pull request ended", () => {
    const say = (world: World, run: RunRef, body: object, caller?: Parameters<typeof request>[4]) =>
      request(world.deps(), "POST", `/api/runs/${run.id}/pull-request`, body, caller);

    test("merged ends the wait and opens the session once, with GitHub never asked and the person stored", async () => {
      const world = startWorld();
      world.states.set(PR_URL, "open");
      const run = await waitingRun(world);

      expect((await say(world, run, { state: "merged" })).status).toBe(200);

      expect(await waitStatus(world, run)).toEqual(ENDED);
      expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toEqual({
        ...oneUpdate("merged"),
        setBy: { user: null },
      });
      expect(world.calls).toEqual(["launch"]);

      await checkWaitingRuns(world.deps());
      expect(await firedEvents(world, run)).toHaveLength(1);
      expect(world.launches).toHaveLength(1);
    });

    test("closed cancels the run and opens no session", async () => {
      const world = startWorld();
      const run = await waitingRun(world);

      expect((await say(world, run, { state: "closed" })).status).toBe(200);

      expect(await waitStatus(world, run)).toEqual(["cancelled", "interrupted"]);
      expect(world.calls).toEqual([]);
    });

    test("a run that does not wait, one whose session still closes and an unknown state are refused, and nothing is stored", async () => {
      const world = startWorld();
      const working = await openedRun(world);
      const closing = await waitingRun(world);
      world.live.add(closing.terminal);

      expect((await say(world, working, { state: "merged" })).status).toBe(409);
      expect((await say(world, closing, { state: "merged" })).status).toBe(409);
      expect((await say(world, closing, { state: "open" })).status).toBe(400);
      expect((await say(world, { ...closing, id: "r-none" }, { state: "merged" })).status).toBe(
        404,
      );

      expect(await waitStatus(world, closing)).toEqual(WAITING);
      expect(world.launches).toEqual([]);
    });

    test("only the run's own starter may, since its session opens with their GitHub login", async () => {
      const world = startWorld();
      const olga = await seedUser(world.storage, {
        name: "Olga",
        github: { id: 1, login: "olga" },
      });
      const maya = await seedUser(world.storage, {
        name: "Maya",
        github: { id: 2, login: "maya" },
      });
      const run = await waitingRun(world, [PR_URL], { source: "web", user: olga });
      const as = async (userId: string) => {
        const user = await world.storage.users.find(userId);
        if (user === undefined) throw new Error("no user");
        return { userId, user, via: "cookie" } as const;
      };

      expect((await say(world, run, { state: "merged" }, await as(maya))).status).toBe(403);
      expect(await waitStatus(world, run)).toEqual(WAITING);
      expect((await say(world, run, { state: "merged" }, await as(olga))).status).toBe(200);
      expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toMatchObject({
        setBy: { user: olga },
      });
    });
  });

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

describe("what a person writes on a waiting run's page", () => {
  const TAKEN = "Added to the list. Press Start when you're ready.";

  // The headless call gives every comment of its message STATUS and TEXT.
  const answering =
    (status: "answered" | "requested", text: string): HeadlessCall =>
    async ({ prompt }) => {
      const ids = [...prompt.matchAll(/^(c\d+) · /gm)].map(([, id]) => id);
      const answers = ids.map((id) => ({ id, status, text }));
      return { ok: true, sessionId: "s-chat", output: JSON.stringify({ answers }) };
    };

  const listThreads = async (world: World, run: RunRef) =>
    (await world.storage.comments.list(run.id)).map((c) => [c.status, c.thread.at(-1)?.text]);

  // Waits until the call has answered every comment on the run's page.
  const settle = async (world: World, run: RunRef) => {
    const isOpen = (c: PageComment) => c.status === "sent" || c.status === "delivered";
    for (let i = 0; i < 100 && (await world.storage.comments.list(run.id)).some(isOpen); i++)
      await Bun.sleep(10);
  };

  const write = async (world: World, run: RunRef, text: string) => {
    const comment = { place: { run: true }, audience: "agent", kind: "global", text };
    const path = `/runs/${run.id}/comments`;
    const posted = await request(world.deps(), "POST", path, { comments: [comment] });
    expect(posted.status).toBe(201);
    await settle(world, run);
  };

  const followUp = async (world: World, run: RunRef, id: string, text: string) => {
    const path = `/runs/${run.id}/comments/${id}/reply`;
    expect((await request(world.deps(), "POST", path, { text })).status).toBe(200);
    await settle(world, run);
  };

  type ShownComment = Readonly<{ id: string; savedRequest: string | null }>;

  // The requests the page lists as not started.
  const listSaved = async (world: World, run: RunRef): Promise<readonly string[]> => {
    const shown = await request(world.deps(), "GET", `/runs/${run.id}/comments`);
    const { comments } = (await shown.json()) as { comments: readonly ShownComment[] };
    return comments.flatMap(({ savedRequest }) => (savedRequest === null ? [] : [savedRequest]));
  };

  const pressStart = (world: World, run: RunRef, requests: readonly string[]) =>
    request(world.deps(), "POST", `/runs/${run.id}/changes/start`, { requests });

  // Presses Start on everything the page lists.
  const start = async (world: World, run: RunRef) => {
    expect((await pressStart(world, run, await listSaved(world, run))).status).toBe(201);
  };

  // The run's session after a round's work: it takes up the wait again and closes.
  const waitAgain = async (world: World, run: RunRef & Readonly<{ terminal: string }>) => {
    const work = await takeStep(world, run);
    unwrap(await execStep(world.storage, run, work.nodeRunId));
    const nodeRunId = await startWait(world, run);
    world.live.delete(run.terminal);
    return nodeRunId;
  };

  const listUpdates = async (world: World, run: RunRef) =>
    (await firedEvents(world, run)).map(({ payload }) => payload);

  const requestItem = (position: number, body: string): PullRequestItem => ({
    type: "request",
    id: `request c1 ${position}`,
    comment: "c1",
    body,
  });
  const openUpdate = (...items: PullRequestItem[]): PullRequestUpdate => ({
    state: "open",
    prs: [{ url: PR_URL, state: "open" }],
    items,
  });

  test("a question is answered by a headless call, and the run stays waiting with no session", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("answered", "It retries.");

    await write(world, run, "Why a loop?");
    await checkWaitingRuns(world.deps());
    await checkWaitingRuns(world.deps(120));

    expect(await listThreads(world, run)).toEqual([["answered", "It retries."]]);
    expect(await waitStatus(world, run)).toEqual(WAITING);
    expect(await firedEvents(world, run)).toEqual([]);
    expect([world.launches, world.typed]).toEqual([[], []]);
  });

  test("three changes asked for leave the run waiting, and one press of Start wakes it once with all three", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
    world.page.answer = answering("requested", "");
    for (const text of ["Rename total.", "Test empty lists.", "Show the discount."])
      await write(world, run, text);
    await checkWaitingRuns(world.deps(15));
    await checkWaitingRuns(world.deps(300));
    expect(await firedEvents(world, run)).toEqual([]);
    expect(await listSaved(world, run)).toEqual(["request c1 0", "request c2 0", "request c3 0"]);

    await start(world, run);
    expect(await listSaved(world, run)).toEqual([]);
    await checkWaitingRuns(world.deps(315));
    await waitAgain(world, run);
    await checkWaitingRuns(world.deps(330));

    const items = ["request c1 0", "request c2 0", "request c3 0"].map((id) => ({ id }));
    expect(await listUpdates(world, run)).toMatchObject([{ items }]);
    expect(world.launches).toHaveLength(1);
  });

  test("a failed check wakes the run without the change nobody started, which is still listed when the run waits again", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    world.shown.set(PR_URL, { checks: [check("test", "failed")] });

    await checkWaitingRuns(world.deps());

    expect(await listUpdates(world, run)).toEqual([openUpdate(...oneFailure(1).items)]);
    const refused = await pressStart(world, run, ["request c1 0"]);
    expect([refused.status, await refused.text()]).toEqual([
      409,
      "The agent is working. You can start these when it is done.",
    ]);
    await waitAgain(world, run);
    expect(await listSaved(world, run)).toEqual(["request c1 0"]);
  });

  test("a press of Start on a list that changed since starts nothing, and a second press on one change starts it once", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await followUp(world, run, "c1", "Call it subtotal.");

    const stale = await pressStart(world, run, ["request c1 0"]);
    expect([stale.status, await stale.text()]).toEqual([
      409,
      "The list changed. Check it, then press Start again.",
    ]);
    const presses = await Promise.all([1, 2].map(() => pressStart(world, run, ["request c1 2"])));
    expect(presses.map(({ status }) => status).toSorted()).toEqual([201, 409]);
  });

  test("a change request that was started wakes the run at the next tick, before its next check is due, with CI running and a comment 1 minute old, and takes the failed check beside it", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    world.access.answer = () => ({ ok: true, value: true });
    const run = await waitingRun(world);
    await checkWaitingRuns(world.deps());
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    expect(await listThreads(world, run)).toEqual([["requested", TAKEN]]);
    await start(world, run);
    expect(await waitStatus(world, run)).toEqual(WAITING);
    world.shown.set(PR_URL, {
      checks: [check("test", "failed"), check("lint", "pending")],
      comments: [comment("1", "pat", { createdAt: timeAt(-1) })],
    });

    await checkWaitingRuns(world.deps(15));

    expect(await waitStatus(world, run)).toEqual(ENDED);
    expect((await stateIn(world, run)).nodeRuns["pr-update"]?.output).toEqual(
      openUpdate(...oneFailure(1).items, requestItem(0, "c1 · whole run\n  Rename total to sum.")),
    );
    expect(world.launches).toHaveLength(1);
    // the words are in the wait's output, so the session is not told of them again
    await Bun.sleep(50);
    expect(world.typed).toEqual([]);
  });

  test("a server that stops between the press of Start and the wake loses nothing: the next one's first tick wakes the run, once", async () => {
    const dbHome = mkdtempSync(join(tmpdir(), "yok-watch-db-"));
    const world = startWorld(openStorage(dbHome));
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    stopDeliveries();
    await world.storage.close();

    const next = startWorld(openStorage(dbHome));
    next.states.set(PR_URL, "open");
    startScheduler(next.deps());
    await stopScheduler();

    const sent = openUpdate(requestItem(0, "c1 · whole run\n  Rename total to sum."));
    expect(await listUpdates(next, run)).toEqual([sent]);
    expect(next.launches).toHaveLength(1);

    await waitAgain(next, run);
    await checkWaitingRuns(next.deps(300));
    await checkWaitingRuns(next.deps(315));
    expect(await listUpdates(next, run)).toEqual([sent]);
    await next.storage.close();
  });

  test("a follow-up on the same thread is a new item that holds the whole thread", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    await checkWaitingRuns(world.deps(15));
    const done = { status: "changed", text: "Renamed in abc1234." } as const;
    unwrap(await world.storage.comments.reply(run.id, "c1", done));
    await waitAgain(world, run);

    await followUp(world, run, "c1", "In the docs too.");
    await start(world, run);
    await checkWaitingRuns(world.deps(30));

    const first = "c1 · whole run\n  Rename total to sum.";
    const thread = `${first}\n  agent: ${TAKEN}\n  agent: Renamed in abc1234.\n  user: In the docs too.`;
    expect(await listUpdates(world, run)).toEqual([
      openUpdate(requestItem(0, first)),
      openUpdate(requestItem(3, thread)),
    ]);
  });

  test("resolving a request's thread withdraws it, and a reply that reopens the thread asks again", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    unwrap(await world.storage.comments.setResolved(run.id, "c1", true));

    await checkWaitingRuns(world.deps(15));
    expect(await firedEvents(world, run)).toEqual([]);

    await followUp(world, run, "c1", "Do rename it.");
    await start(world, run);
    await checkWaitingRuns(world.deps(30));

    expect((await listUpdates(world, run))[0]).toMatchObject({
      items: [{ id: "request c1 2" }],
    });
  });

  test("a started change that is resolved and then reopened is saved again, and does not wake the run by itself", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    for (const resolved of [true, false]) {
      const path = `/runs/${run.id}/comments/c1/resolve`;
      expect((await request(world.deps(), "POST", path, { resolved })).status).toBe(200);
    }

    await checkWaitingRuns(world.deps(15));

    expect(await firedEvents(world, run)).toEqual([]);
    expect(await listSaved(world, run)).toEqual(["request c1 0"]);
  });

  test("a follow-up on a saved change that the call fails to answer keeps the change saved", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    world.page.answer = async () => ({ ok: false, error: new Error("usage limit") });

    await followUp(world, run, "c1", "Why was it called total?");

    expect(await listThreads(world, run)).toEqual([["requested", "no answer was given"]]);
    expect(await listSaved(world, run)).toEqual(["request c1 2"]);
  });

  test("a follow-up the call fails to answer, on a change the run took and never replied to, puts nothing on the list", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    await checkWaitingRuns(world.deps(15));
    await waitAgain(world, run);
    world.page.answer = async () => ({ ok: false, error: new Error("usage limit") });

    await followUp(world, run, "c1", "Did you rename it?");

    expect(await listThreads(world, run)).toEqual([["declined", "no answer was given"]]);
    expect(await listSaved(world, run)).toEqual([]);
  });

  test("pressing Start stores who pressed it", async () => {
    const world = startWorld();
    world.states.set(PR_URL, "open");
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    const pat = await seedUser(world.storage, { name: "Pat", github: { id: 1, login: "pat" } });
    const body = { requests: ["request c1 0"] };

    const user = await world.storage.users.find(pat);
    if (user === undefined) throw new Error("no user");
    const caller = { userId: pat, user, via: "cookie" } as const;
    await request(world.deps(), "POST", `/runs/${run.id}/changes/start`, body, caller);

    const events = await world.storage.runs.readEvents(run.id);
    expect(events.find(({ type }) => type === "artifact.comment.started")?.payload).toEqual({
      ...body,
      userId: pat,
    });
  });

  test("while GitHub fails, a started request is tried at once and then only every checkEvery", async () => {
    const world = startWorld();
    const run = await waitingRun(world);
    await checkWaitingRuns(world.deps());
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    await start(world, run);
    const asked = () => world.calls.filter((call) => call === `watch ${PR_URL}`).length;
    const before = asked();

    await checkWaitingRuns(world.deps(15));
    await checkWaitingRuns(world.deps(30));
    await checkWaitingRuns(world.deps(120));
    expect(asked()).toBe(before + 1);
    await checkWaitingRuns(world.deps(135));
    expect(asked()).toBe(before + 2);
  });

  test.each([
    ["nobody started", "merged", ENDED],
    ["nobody started", "closed", ["cancelled", "interrupted"]],
    ["was started", "merged", ENDED],
  ] as const)(
    "a change that %s when the pull request is %s is declined with that reason",
    async (pressed, state, status) => {
      const world = startWorld();
      world.states.set(PR_URL, "open");
      const run = await waitingRun(world);
      world.page.answer = answering("requested", "");
      await write(world, run, "Rename total to sum.");
      if (pressed === "was started") await start(world, run);
      world.states.set(PR_URL, state);

      await checkWaitingRuns(world.deps());

      const reason = `Not done: the pull request was ${state} first.`;
      expect(await listThreads(world, run)).toEqual([["declined", reason]]);
      expect(await waitStatus(world, run)).toEqual(status);
      expect(await listUpdates(world, run)).toEqual([oneUpdate(state)]);
    },
  );

  test("a merge stored before a crash still declines the request left", async () => {
    const world = startWorld();
    const run = await waitingRun(world);
    world.page.answer = answering("requested", "");
    await write(world, run, "Rename total to sum.");
    unwrap(await storeFiredUpdate(world.storage, run, run.nodeRunId, oneUpdate("merged")));

    await checkWaitingRuns(world.deps());

    expect((await listThreads(world, run))[0]?.[0]).toBe("declined");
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

// A change asked for on the run's page MINUTES from the start, which the call passed on.
const pageRequest = (minutes: number): PageComment => ({
  id: "c1",
  artifactId: null,
  file: "",
  audience: "agent",
  kind: "global",
  text: "Rename it.",
  status: "requested",
  createdAt: timeAt(minutes),
  thread: [
    { by: "user", text: "Rename it.", at: timeAt(minutes), runState: "running" },
    { by: "agent", text: "Added to the list.", at: timeAt(minutes) },
  ],
});

// Pat may write to the repo; the wait has lasted an hour unless EVENTS says otherwise.
const decide = (
  snapshots: readonly PRSnapshot[],
  events: readonly Event[] = [waitingSince(-60)],
  minutes = 0,
  requests: readonly PageComment[] = [],
) =>
  decideUpdate({
    snapshots,
    requests: requests.map((comment) => ({ comment, startedAt: comment.createdAt })),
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

  test("SC9023: a comment by a person who may write to the repo and one by an installed bot become items, also one that starts with /yok; a stranger's and yok's own never do", () => {
    const allowed = [
      comment("1", "pat", { path: "src/a.ts", line: 7 }),
      comment("2", "review-bot", { bot: true }),
      comment("6", "pat", { body: "/yok fix the tests" }),
    ];
    const others = [
      comment("3", "stranger"),
      comment("4", "pat", { byYok: true, body: "[yok]: Done." }),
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
      expect.objectContaining({ id: "comment 6", author: "pat", body: "/yok fix the tests" }),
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

  test.each<[string, Partial<PRSnapshot>, readonly string[]]>([
    ["a conflict", { conflicting: true }, [`conflict ${HEAD} ${BASE_HEAD}`]],
    [
      "a person's comment 5 minutes old",
      { comments: [comment("1", "pat", { createdAt: timeAt(-5) })] },
      ["comment 1"],
    ],
    [
      "a person's old comment and their one of a minute ago",
      { comments: [comment("1", "pat"), comment("2", "pat", { createdAt: timeAt(-1) })] },
      [],
    ],
    [
      "a bot's old comment while a person still writes",
      {
        comments: [
          comment("1", "review-bot", { bot: true }),
          comment("2", "pat", { createdAt: timeAt(-1) }),
        ],
      },
      ["comment 1"],
    ],
    ["a running check", { checks: [check("lint", "pending")] }, []],
    [
      "a bot's comment of a minute ago",
      { comments: [comment("1", "review-bot", { bot: true, createdAt: timeAt(-1) })] },
      [],
    ],
  ])("a page request wakes the run at once beside %s", (_name, fields, beside) => {
    const { update } = decide([snapshot(PR_URL, fields)], undefined, 0, [pageRequest(-1)]);
    expect(update?.items.map((item) => item.id)).toEqual([...beside, "request c1 0"]);
  });

  test("a page request starts a check's failure count again, as a person's comment does", () => {
    const failing = (job: number) =>
      snapshot(PR_URL, {
        checks: [check("test", "failed", { url: `https://ci.test/test/${job}` })],
      });
    const twice = [1, 2].reduce<readonly Event[]>(
      (events, job) => afterReading(events, [failing(job)]),
      [waitingSince(-60)],
    );

    const { update } = decide([failing(3)], twice, 0, [pageRequest(-1)]);
    expect(update?.items).toMatchObject([{ failures: 1, stuck: false }, { type: "request" }]);

    const after = [...twice, event("workflow.trigger.fired", update ?? null, NODE)];
    expect(itemsOf([failing(4)], after)).toMatchObject([{ failures: 2 }]);
  });

  test("a bot past its three rounds is heard again after a page request", () => {
    const { log, snapshots } = readsAfter([bot1, bot1, bot1], [bot1]);
    expect(itemsOf(snapshots, log)).toBeNull();
    // written after the last round and before the bot's next comment
    const { update } = decide(snapshots, log, 0, [pageRequest(-172)]);
    expect(update?.items.map((item) => item.id)).toEqual(["comment 3", "request c1 0"]);
  });

  test("a bot comment dropped by the three rounds stays dropped when a change written before it is started after it", () => {
    const { log: events, snapshots } = readsAfter([bot1, bot1, bot1], [bot1]);
    const requests = [{ comment: pageRequest(-172), startedAt: timeAt(-1) }];
    const trusted = new Set(["pat"]);
    const input = { snapshots, requests, events, settings: SETTINGS, trusted, now: START };
    expect(decideUpdate(input).update?.items.map((item) => item.id)).toEqual(["request c1 0"]);
  });

  test("a page request the run was already sent still lets a bot past its rounds be heard", () => {
    const { log, snapshots } = readsAfter([bot1, bot1, bot1], [bot1]);
    // sent after the last round and before the bot's next comment
    const sent = event(
      "workflow.trigger.fired",
      {
        state: "open",
        prs: [{ url: PR_URL, state: "open" }],
        items: [{ type: "request", id: "request c1 0", comment: "c1", body: "Rename it." }],
      },
      { ...NODE, ts: timeAt(-172) },
    );
    expect(itemsOf(snapshots, [...log, sent])?.map((item) => item.id)).toEqual(["comment 3"]);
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

test("SC9041: a pr-fix start on a pull request a waiting run has starts its own run and leaves the waiting one alone", async () => {
  const world = startWorld();
  world.states.set(PR_URL, "open");
  const run = await waitingRun(world, [PR_URL], {}, "", LOOP_WORKFLOW);
  const before = await world.storage.runs.readEvents(run.id);

  const res = await request(world.deps(), "POST", "/api/runs", {
    project: run.name,
    workflow: "pr-fix",
    inputs: { pr: PR_URL, prompt: "rename add to sum" },
  });

  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ run: { workflow: "pr-fix" } });
  expect(await world.storage.runs.listRuns()).toHaveLength(2);
  expect(await world.storage.runs.readEvents(run.id)).toEqual(before);
});
