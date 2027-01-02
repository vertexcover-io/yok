import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type Workflow, WorkflowSchema } from "@yok/core";
import type {
  Blocker,
  Event,
  JsonValue,
  NodeRun,
  SavedPolicies,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import { builtInHandlers, memoryStorage } from "@yok/sdk/internal";
import { MERGE_WAIT } from "./fake-host.ts";
import {
  foldRounds,
  listSteps,
  ownerMatches,
  readAnswering,
  readRunFiles,
  summarizeRun,
} from "./overview.ts";
import { describeStatus, describeSteps, stepCells } from "./page-shared.ts";

const runRecord = (overrides: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: "r-1",
  project: "acme",
  workflow: "task",
  workflowPath: "/w.yaml",
  inputs: {},
  cwd: "/x/acme",
  sessions: [],
  name: "feat-x",
  terminal: null,
  config: null,
  tiers: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const nodeRun = (status: NodeRun["status"], extra: Partial<NodeRun> = {}): NodeRun => ({
  nodeRunId: "n",
  nodeType: "exec",
  status,
  startedAt: null,
  completedAt: null,
  artifacts: [],
  ...extra,
});

const stateOf = (overrides: Partial<State> = {}): State => ({
  schemaVersion: 1,
  lastEventSeq: 1,
  runId: "r-1",
  runName: "feat-x",
  runDir: "/x/acme/.yok/feat-x",
  version: "0.0.0",
  workflow: { name: "task", path: "workflow.yaml" },
  input: {},
  scope: null,
  startedAt: "2026-01-01T00:01:00.000Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: {
    type: "mono",
    path: "/x/acme",
    repositories: {
      acme: { path: "/x/acme", git: { branch: "main", baseBranch: "main", startSha: "abc" } },
    },
  },
  nodeRuns: {},
  activeSessions: [],
  tiers: null,
  eventHandlers: {},
  subscribers: {},
  ...overrides,
});

const workflowOf = (ids: readonly string[]): Workflow =>
  WorkflowSchema.parse({
    name: "task",
    nodes: ids.map((id) => ({ id, type: "exec", input: {}, runtime: "sh", script: "true" })),
  });

describe("summarizeRun", () => {
  test("SC101: a completed run with 3 ended nodes reads 3 of 3 steps, no current step, its state's times, prompt, folder and project shop", () => {
    const state = stateOf({
      status: "completed",
      completedAt: "2026-01-01T00:41:00.000Z",
      nodeRuns: {
        a: nodeRun("completed"),
        b: nodeRun("skipped", {
          output: { reason: "when-false", proof: { expression: "x", value: false } },
        }),
        c: nodeRun("completed"),
      },
    });
    const summary = summarizeRun(
      runRecord({ project: "shop", inputs: { prompt: "Add CSV export" } }),
      {
        state,
        workflow: workflowOf(["a", "b", "c"]),
        hasRunDir: true,
      },
      false,
      {},
    );
    expect(summary).toMatchObject({
      status: "completed",
      steps: { done: 3, total: 3 },
      current: null,
      startedAt: "2026-01-01T00:01:00.000Z",
      completedAt: "2026-01-01T00:41:00.000Z",
      prompt: "Add CSV export",
      folder: "acme",
      cwd: "/x/acme",
      project: "shop",
    });
  });

  test("a finished run came to what its last step before the retro said", () => {
    const said = (summary: string, minute: number, stage: string) =>
      nodeRun("completed", {
        stage,
        agentState: { agent: "claude", tier: null, model: null, sessionId: null, tokens: null },
        summary,
        completedAt: `2026-01-01T00:0${minute}:00.000Z`,
      });
    const state = stateOf({
      status: "completed",
      nodeRuns: {
        pr: said("Opened PR 140.", 1, "visual-pr"),
        retro: said("yok's branch tracks main.", 2, "retro"),
      },
    });
    const files = { state, workflow: workflowOf(["pr", "retro"]), hasRunDir: true };
    expect(summarizeRun(runRecord(), files, false, {}).result).toBe("Opened PR 140.");
  });
});

const ritesh = {
  u_1: {
    name: "Ritesh",
    email: "ritesh@example.com",
    accounts: { github: { id: 8675309, login: "ritesh-gh" } },
  },
};

const startedByOf = (started: Partial<Pick<WorkflowRun, "source" | "user">>) =>
  summarizeRun(runRecord(started), { state: null, workflow: null, hasRunDir: false }, null, ritesh)
    .startedBy;

describe("summarizeRun startedBy", () => {
  test("SC37: an API run is null, a Slack run with no user is an unlinked Slack member, u_1 carries GitHub login, id and email, and a removed user keeps its id", () => {
    const runs = [
      { source: "api" },
      { source: "slack" },
      { source: "slack", user: "u_1" },
      { source: "slack", user: "u_gone" },
    ] as const;
    expect(runs.map(startedByOf)).toEqual([
      null,
      { user: null, name: "unlinked Slack member", login: null, githubId: null, email: null },
      {
        user: "u_1",
        name: "Ritesh",
        login: "ritesh-gh",
        githubId: 8675309,
        email: "ritesh@example.com",
      },
      { user: "u_gone", name: "u_gone", login: null, githubId: null, email: null },
    ]);
  });
});

describe("ownerMatches", () => {
  test("SC38: u_1 matches by yok id, GitHub login, GitHub id and email in any case; someone-else and a null owner do not", () => {
    const owner = startedByOf({ source: "slack", user: "u_1" }) ?? null;
    const byKey = ["u_1", "Ritesh-GH", "8675309", "RITESH@example.com", "someone-else"].map((by) =>
      ownerMatches(owner, by),
    );
    expect(byKey).toEqual([true, true, true, true, false]);
    expect(ownerMatches(null, "ritesh-gh")).toBe(false);
  });
});

describe("summarizeRun on a stopped run", () => {
  const ids = ["plan", "review-loop", "publish", "retro"];
  const stopped = (status: "failed" | "cancelled", loop: NodeRun["status"]) =>
    stateOf({
      status,
      nodeRuns: {
        plan: nodeRun("completed"),
        "review-loop": nodeRun(loop, {
          nodeType: "loop",
          nodes: { review: nodeRun(status) },
        }),
        retro: nodeRun("completed"),
      },
    });

  test.each([
    ["failed", "failed"],
    ["cancelled", "running"],
  ] as const)("a run %s at step 2 of 4 is at step 2, though retro ran after it", (status, loop) => {
    const state = stopped(status, loop);
    const files = { state, workflow: workflowOf(ids), hasRunDir: true };
    const summary = summarizeRun(runRecord(), files, false, {});
    expect(summary).toMatchObject({
      current: "review-loop.review",
      steps: { total: 4, stoppedAt: 2 },
    });
    expect(describeSteps(summary)).toBe("Step 2 of 4");
    expect(stepCells(summary)).toEqual([
      "done",
      status === "failed" ? "now" : "todo",
      "todo",
      "todo",
    ]);
  });

  test("a failed run says the first line of why its step failed, and a cancelled one nothing", () => {
    const resultOf = (status: "failed" | "cancelled") => {
      const baseline = nodeRun(status, {
        output: { kind: "exit", message: "3 tests already fail\nsee the log" },
      });
      const state = stateOf({ status, nodeRuns: { baseline } });
      return summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, false, {})
        .result;
    };
    expect(resultOf("failed")).toBe("3 tests already fail");
    expect(resultOf("cancelled")).toBeNull();
  });

  test("with no workflow to read, its place is not known", () => {
    const files = { state: stopped("failed", "failed"), workflow: null, hasRunDir: true };
    expect(summarizeRun(runRecord(), files, false, {}).steps).toEqual({
      done: 3,
      total: null,
      stoppedAt: null,
    });
  });
});

describe("summarizeRun on a running run", () => {
  test("SC102: qa-loop running with fix done and qa running reads current step qa-loop.qa and 1 step finished", () => {
    const state = stateOf({
      nodeRuns: {
        "ticket-fetcher": nodeRun("completed"),
        "qa-loop": nodeRun("running", {
          nodes: { fix: nodeRun("completed"), qa: nodeRun("running") },
        }),
      },
    });
    const summary = summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {});
    expect(summary).toMatchObject({ current: "qa-loop.qa", steps: { done: 1 } });
  });
});

describe("summarizeRun on a stopped run", () => {
  test.each([
    {
      given: "a failed run whose review-loop failed at code-review",
      status: "failed",
      nodeRuns: {
        "ticket-fetcher": nodeRun("completed"),
        "review-loop": nodeRun("failed", {
          nodes: { fix: nodeRun("completed"), "code-review": nodeRun("failed") },
        }),
      },
      current: "review-loop.code-review",
    },
    {
      given: "a cancelled run with design interrupted",
      status: "cancelled",
      nodeRuns: { design: nodeRun("interrupted") },
      current: "design",
    },
    {
      given: "a cancelled run stopped inside review-loop, which stays running",
      status: "cancelled",
      nodeRuns: {
        "review-loop": nodeRun("running", {
          nodes: { fix: nodeRun("completed"), "code-review": nodeRun("interrupted") },
        }),
      },
      current: "review-loop.code-review",
    },
    {
      given: "a failed run where learn failed early and implement failed later",
      status: "failed",
      nodeRuns: { learn: nodeRun("failed"), implement: nodeRun("failed") },
      current: "implement",
    },
    {
      given: "a completed run where learn failed",
      status: "completed",
      nodeRuns: { learn: nodeRun("failed"), implement: nodeRun("completed") },
      current: null,
    },
    {
      given: "a running run where learn failed and nothing runs",
      status: "running",
      nodeRuns: { learn: nodeRun("failed") },
      current: null,
    },
  ] as const)("SC3: $given reads current step $current", ({ status, nodeRuns, current }) => {
    const state = stateOf({ status, nodeRuns });
    const summary = summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {});
    expect(summary.current).toBe(current);
  });

  test("SC3: a failed run whose implement failed and whose trailing allowFailure retro failed after it reads current step implement", () => {
    const workflow = WorkflowSchema.parse({
      name: "task",
      nodes: [
        { id: "implement", type: "exec", input: {}, runtime: "sh", script: "true" },
        {
          id: "retro",
          type: "exec",
          input: {},
          runtime: "sh",
          script: "true",
          always: true,
          allowFailure: true,
        },
      ],
    });
    const state = stateOf({
      status: "failed",
      nodeRuns: { implement: nodeRun("failed"), retro: nodeRun("failed") },
    });
    const summary = summarizeRun(runRecord(), { state, workflow, hasRunDir: true }, true, {});
    expect(summary.current).toBe("implement");
  });
});

const repoWithPr = (url: string): State["workspace"] => ({
  type: "mono",
  path: "/x/acme",
  repositories: {
    acme: {
      path: "/x/acme",
      git: { branch: "feat", baseBranch: "main", startSha: "abc", pr: { id: "5", url } },
    },
  },
});

const pullRequest = (url: string, name = "acme") => ({ type: "pull-request", name, url });

const triageOutput = (url: string) => ({ task: "fix it", pr: { repo: "o/r", number: 6, url } });

describe("readAnswering", () => {
  const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
  const readEndedPid = async (): Promise<number> => {
    const ended = Bun.spawn(["true"]);
    await ended.exited;
    return ended.pid;
  };
  const question = (
    details: Omit<Extract<Blocker, { reason: "question" }>["details"], "questions">,
  ): Blocker => ({
    reason: "question",
    since: ago(60_000),
    details: { questions: [{ question: "Ship it?", options: ["Yes"] }], ...details },
  });
  const submitted = { answers: [{ question: "Ship it?", answer: "Yes" }], at: ago(60_000) };
  const delivered = { at: ago(59_000) };

  test("SC6: a question takes an answer while its hook lives, and an answer is sent once delivered or while the hook lives, and lost when the hook died with it", async () => {
    const alive = { pid: process.pid, since: ago(90_000) };
    const dead = { pid: await readEndedPid(), since: ago(90_000) };
    const stuck: Blocker = { reason: "stuck", since: ago(0), details: { message: null } };

    expect({
      "no hook ever waited": readAnswering(question({ toolUseId: "tu1" })),
      "hook alive": readAnswering(question({ waiting: alive })),
      "hook dead": readAnswering(question({ waiting: dead })),
      "submitted, hook alive": readAnswering(question({ waiting: alive, submitted })),
      "submitted and delivered, hook dead": readAnswering(
        question({ waiting: dead, submitted, delivered }),
      ),
      "submitted a moment ago, hook dead": readAnswering(
        question({ waiting: dead, submitted: { ...submitted, at: ago(0) } }),
      ),
      "a stuck blocker": readAnswering(stuck),
      "no blocker": readAnswering(null),
    }).toEqual({
      "no hook ever waited": null,
      "hook alive": "open",
      "hook dead": null,
      "submitted, hook alive": "sent",
      "submitted and delivered, hook dead": "sent",
      "submitted a moment ago, hook dead": "lost",
      "a stuck blocker": null,
      "no blocker": null,
    });
  });

  test("SC6: a blocked run's summary says that its question takes an answer", () => {
    const blocker = question({ waiting: { pid: process.pid, since: ago(1000) } });
    const state = stateOf({ status: "blocked", blockers: [blocker] });
    const files = { state, workflow: null, hasRunDir: true };
    expect(summarizeRun(runRecord(), files, true, {}).answering).toBe("open");
    expect(summarizeRun(runRecord(), files, false, {}).answering).toBeNull();
  });

  const waitingUpTo = (questionTimeout: number): SavedPolicies => ({
    values: { interaction: true, learning: true, questionTimeout },
    sources: {},
  });
  const since = "2026-10-02T23:50:00.000Z";
  const alive = { waiting: { pid: process.pid, since: ago(1000) } };
  test.each([
    ["a hook waits, 30 minutes after 23:50", 30, alive, "2026-10-03T00:20:00.000Z"],
    ["the timeout is 0", 0, alive, null],
    ["no hook waits, so nobody would reply", 30, {}, null],
    ["an answer was sent", 30, { ...alive, submitted }, null],
  ])("the summary says when yok will reply: %s", (_label, minutes, details, autoReplyAt) => {
    const blockers = [{ ...question(details), since }];
    const state = stateOf({ status: "blocked", blockers, policies: waitingUpTo(minutes) });
    const files = { state, workflow: null, hasRunDir: true };
    expect(summarizeRun(runRecord(), files, true, {}).autoReplyAt).toBe(autoReplyAt);
  });
});

describe("summarizeRun PR link", () => {
  test.each([
    {
      given: "a pr node lists a pull-request artifact for pull/3",
      state: stateOf({
        nodeRuns: {
          pr: nodeRun("completed", { artifacts: [pullRequest("https://github.com/o/r/pull/3")] }),
        },
      }),
      pr: "https://github.com/o/r/pull/3",
    },
    {
      given: "a loop's child lists a Bitbucket pull-requests/1 artifact",
      state: stateOf({
        nodeRuns: {
          loop: nodeRun("running", {
            nodes: {
              triage: nodeRun("completed", {
                artifacts: [pullRequest("https://bitbucket.org/ws/r/pull-requests/1")],
              }),
            },
          }),
        },
      }),
      pr: "https://bitbucket.org/ws/r/pull-requests/1",
    },
    {
      given: "pr-triage lists pull/2 and a later pr node lists pull/3",
      state: stateOf({
        nodeRuns: {
          triage: nodeRun("completed", {
            completedAt: "2026-01-01T00:02:00.000Z",
            artifacts: [pullRequest("https://github.com/o/r/pull/2")],
          }),
          pr: nodeRun("completed", {
            completedAt: "2026-01-01T00:09:00.000Z",
            artifacts: [pullRequest("https://github.com/o/r/pull/3")],
          }),
        },
      }),
      pr: "https://github.com/o/r/pull/3",
    },
    {
      given: "a pr node's output names pull/3 but it lists no pull-request artifact",
      state: stateOf({
        nodeRuns: { pr: nodeRun("completed", { output: "PR_URL: https://github.com/o/r/pull/3" }) },
      }),
      pr: null,
    },
    {
      given: "a repository's git.pr is pull/5 and no node lists a pull-request artifact",
      state: stateOf({ workspace: repoWithPr("https://github.com/o/r/pull/5") }),
      pr: null,
    },
    {
      given: "the only pull-request artifact is an http link",
      state: stateOf({
        nodeRuns: {
          pr: nodeRun("completed", { artifacts: [pullRequest("http://github.com/o/r/pull/3")] }),
        },
      }),
      pr: null,
    },
    {
      given: "one pr node lists an http link, then https pull/4 and pull/5",
      state: stateOf({
        nodeRuns: {
          pr: nodeRun("completed", {
            artifacts: [
              pullRequest("http://x/pull/1"),
              pullRequest("https://github.com/o/r/pull/4", "web"),
              pullRequest("https://github.com/o/r/pull/5", "api"),
            ],
          }),
        },
      }),
      pr: "https://github.com/o/r/pull/4",
    },
    {
      given: "a pr-fix run from before pr-triage listed a pull-request artifact",
      state: stateOf({
        nodeRuns: {
          "pr-triage": nodeRun("completed", {
            output: triageOutput("https://github.com/o/r/pull/6"),
          }),
        },
      }),
      pr: "https://github.com/o/r/pull/6",
    },
    {
      given: "an old pr-triage output with an http link",
      state: stateOf({
        nodeRuns: {
          "pr-triage": nodeRun("completed", {
            output: triageOutput("http://github.com/o/r/pull/6"),
          }),
        },
      }),
      pr: null,
    },
    {
      given: "pr-triage's output names pull/6 and a pr node lists pull/3",
      state: stateOf({
        nodeRuns: {
          "pr-triage": nodeRun("completed", {
            output: triageOutput("https://github.com/o/r/pull/6"),
          }),
          pr: nodeRun("completed", { artifacts: [pullRequest("https://github.com/o/r/pull/3")] }),
        },
      }),
      pr: "https://github.com/o/r/pull/3",
    },
    { given: "no PR anywhere", state: stateOf(), pr: null },
  ])("SC103: $given → pr is $pr", ({ state, pr }) => {
    expect(summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {}).pr).toBe(
      pr,
    );
  });
});

describe("summarizeRun pull requests", () => {
  const listing = (completedAt: string, ...urls: readonly string[]) =>
    nodeRun("completed", { completedAt, artifacts: urls.map((url) => pullRequest(url)) });
  const API = "https://github.com/acme/api/pull";
  const WEB = "https://bitbucket.org/acme/web/pull-requests";

  test.each([
    {
      given: "one node lists two repos",
      nodeRuns: { pr: listing("2026-01-01T00:02:00.000Z", `${API}/3`, `${WEB}/7`) },
      expected: [
        { repo: "acme/api", number: 3, url: `${API}/3` },
        { repo: "acme/web", number: 7, url: `${WEB}/7` },
      ],
    },
    {
      given: "a later node lists api again with a new pull request",
      nodeRuns: {
        pr: listing("2026-01-01T00:02:00.000Z", `${API}/3`, `${WEB}/7`),
        again: listing("2026-01-01T00:09:00.000Z", `${API}/4`),
      },
      expected: [
        { repo: "acme/api", number: 4, url: `${API}/4` },
        { repo: "acme/web", number: 7, url: `${WEB}/7` },
      ],
    },
    {
      given: "an old pr-fix run whose triage output alone names one",
      nodeRuns: { "pr-triage": nodeRun("completed", { output: triageOutput(`${API}/6`) }) },
      expected: [{ repo: "acme/api", number: 6, url: `${API}/6` }],
    },
    { given: "no node lists one", nodeRuns: { pr: nodeRun("completed") }, expected: [] },
  ])("SC4: $given, and the summary holds one link per repo, the newest", (row) => {
    const state = stateOf({ nodeRuns: row.nodeRuns });
    const summary = summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {});
    expect(summary.pullRequests).toEqual(row.expected);
  });

  test("a finished run's result is the last sentence one of its steps gave, inside a loop too, and a running run has none", () => {
    const at = (minute: number, summary: string) =>
      nodeRun("completed", { completedAt: `2026-01-01T00:0${minute}:00.000Z`, summary });
    const nodeRuns = {
      loop: nodeRun("completed", { nodeType: "loop", nodes: { send: at(5, "Posted to Slack.") } }),
      collect: at(2, "Collected 12 changes."),
    };
    const resultOf = (status: State["status"]) =>
      summarizeRun(
        runRecord(),
        { state: stateOf({ status, nodeRuns }), workflow: null, hasRunDir: true },
        true,
        {},
      ).result;

    expect(resultOf("completed")).toBe("Posted to Slack.");
    expect(resultOf("running")).toBeNull();
  });

  test("a run names its workspace's repositories, and none before it has one", () => {
    const git = { branch: "b", baseBranch: "main", startSha: "abc" };
    const repositories = { api: { path: "/x/api", git }, web: { path: "/x/web", git } };
    const state = stateOf({ workspace: { type: "multi", path: "/x", repositories } });
    const namesOf = (given: State | null, name: string | null) =>
      summarizeRun(runRecord({ name }), { state: given, workflow: null, hasRunDir: true }, true, {})
        .repositories;

    expect(namesOf(state, "feat-x")).toEqual(["api", "web"]);
    expect(namesOf(null, null)).toEqual([]);
  });

  test("a run asked to work on a pull request names it before any step does, and a step's own link replaces it", () => {
    const url = "https://github.com/acme/shop/pull/204";
    const asked = runRecord({ inputs: { prompt: `/yok fix it\n\nPull request: ${url}` } });
    const linksOf = (run: WorkflowRun, state: State | null) =>
      summarizeRun(run, { state, workflow: null, hasRunDir: true }, true, {}).pullRequests;

    expect(linksOf({ ...asked, name: null }, null)).toMatchObject([{ number: 204, url }]);
    expect(linksOf(asked, stateOf())).toEqual(linksOf({ ...asked, name: null }, null));
    expect(linksOf(runRecord({ inputs: { pr: url } }), stateOf())).toMatchObject([{ url }]);
    const other = "https://github.com/acme/shop/pull/205";
    const artifacts = [{ type: "pull-request", name: "shop", url: other }];
    const opened = stateOf({ nodeRuns: { pr: nodeRun("completed", { artifacts }) } });
    expect(linksOf(asked, opened).map((link) => link.number)).toEqual([205]);
    for (const state of [stateOf(), null]) {
      const files = { state, workflow: null, hasRunDir: true };
      expect(summarizeRun(asked, files, true, {}).pr).toBe(url);
    }
  });

  test("a prompt with two pull request lines is about the last one, and one whose last line is no https link names none", () => {
    const numbersOf = (last: string) => {
      const prompt = `/yok fix it\n\nPull request: https://github.com/acme/shop/pull/3\n\nPull request: ${last}`;
      const files = { state: null, workflow: null, hasRunDir: false };
      return summarizeRun(runRecord({ inputs: { prompt } }), files, null, {}).pullRequests.map(
        (link) => link.number,
      );
    };

    expect(numbersOf("https://github.com/acme/shop/pull/204")).toEqual([204]);
    expect(numbersOf("http://github.com/acme/shop/pull/204")).toEqual([]);
  });

  test("SC4: a web run's source is web, and an API run and one saved before sources have none", () => {
    const sources = ([{ source: "web" }, { source: "api" }, {}] as const).map(
      (started) =>
        summarizeRun(
          runRecord(started),
          { state: null, workflow: null, hasRunDir: false },
          null,
          {},
        ).source,
    );
    expect(sources).toEqual(["web", null, null]);
  });
});

describe("summarizeRun round", () => {
  const inLoop = (status: NodeRun["status"]) => ({
    "review-loop": nodeRun(status === "running" ? "running" : "failed", {
      nodeType: "loop",
      iteration: 2,
      nodes: {
        retries: nodeRun(status, {
          nodeType: "loop",
          iteration: 5,
          nodes: { fix: nodeRun(status) },
        }),
      },
    }),
  });

  test.each([
    {
      given: "running inside two loops",
      state: stateOf({ nodeRuns: inLoop("running") }),
      loop: "review-loop",
      round: 2,
    },
    {
      given: "failed inside two loops",
      state: stateOf({ status: "failed", nodeRuns: inLoop("failed") }),
      loop: "review-loop",
      round: 2,
    },
    {
      given: "running inside a loop that is in a group",
      state: stateOf({
        nodeRuns: {
          publish: nodeRun("running", { nodeType: "group", nodes: inLoop("running") }),
        },
      }),
      loop: "publish.review-loop",
      round: 2,
    },
    {
      given: "running outside a loop",
      state: stateOf({ nodeRuns: { design: nodeRun("running") } }),
      loop: null,
      round: null,
    },
  ])("a run $given reads loop $loop and round $round", ({ state, loop, round }) => {
    const summary = summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {});
    expect(summary).toMatchObject({ loop, round });
  });
});

describe("summarizeRun worktrees", () => {
  const checkout = (path: string, branch = "cards", baseBranch = "main") => ({
    path,
    git: { branch, baseBranch, startSha: "abc" },
  });
  const worktreesOf = (repositories: State["workspace"]["repositories"]) => {
    const state = stateOf({ workspace: { type: "multi", path: "/x/acme", repositories } });
    const files = { state, workflow: null, hasRunDir: true };
    return summarizeRun(runRecord(), files, true, {}).worktrees;
  };

  test("each repository's worktree comes with its branch, the branch it left and its path, with ~ for the home folder alone", () => {
    const inHome = join(homedir(), "shop", ".worktrees", "cards", "api");
    const besideHome = `${homedir()}-old/web`;
    expect(
      worktreesOf({ api: checkout(inHome), web: checkout(besideHome, "cards", "develop") }),
    ).toEqual([
      {
        repo: "api",
        branch: "cards",
        base: "main",
        path: inHome,
        shownPath: "~/shop/.worktrees/cards/api",
      },
      { repo: "web", branch: "cards", base: "develop", path: besideHome, shownPath: besideHome },
    ]);
  });

  test("a run that works in the project's own folder, as every run does before it has a workspace, has none", () => {
    expect(worktreesOf({ acme: checkout("/x/acme", "main") })).toEqual([]);
    const none = { state: null, workflow: null, hasRunDir: false };
    expect(summarizeRun(runRecord({ name: null }), none, null, {}).worktrees).toEqual([]);
  });
});

describe("summarizeRun before or without a state", () => {
  test("SC104: an unnamed run is starting and a named run with no readable files is missing, both with no step total and the registry's start", () => {
    const none = { state: null, workflow: null, hasRunDir: false };
    const starting = summarizeRun(runRecord({ name: null }), none, null, {});
    const missing = summarizeRun(runRecord(), none, null, {});
    expect([starting, missing]).toMatchObject([
      { status: "starting", steps: { total: null }, startedAt: "2026-01-01T00:00:00.000Z" },
      { status: "missing", steps: { total: null }, startedAt: "2026-01-01T00:00:00.000Z" },
    ]);
  });

  test("EC2: a named run with a folder but no stored state reads unreadable, and a run with no folder reads missing", async () => {
    const storage = memoryStorage();
    const stateless = runRecord({ cwd: mkdtempSync(join(tmpdir(), "yok-overview-")) });
    mkdirSync(runDirOf(stateless.cwd, "feat-x"), { recursive: true });
    const absent = runRecord({ cwd: mkdtempSync(join(tmpdir(), "yok-overview-")) });
    const statuses = await Promise.all(
      [stateless, absent].map(
        async (run) => summarizeRun(run, await readRunFiles(storage, run), null, {}).status,
      ),
    );
    expect(statuses).toEqual(["unreadable", "missing"]);
  });
});

const question: Blocker = {
  reason: "question",
  node: "planning",
  since: "2026-01-01T00:05:00.000Z",
  details: { questions: [{ question: "Which store?", options: ["a", "b"] }] },
};

const planningRunning = {
  planning: nodeRun("running", {
    agentState: {
      agent: "claude",
      tier: "high",
      model: "claude-opus-5-6",
      sessionId: null,
      tokens: null,
    },
  }),
};

describe("summarizeRun on a blocked run", () => {
  const onPlanning = { agent: "claude", tier: "high", model: "claude-opus-5-6" };
  test("SC111: a blocked state with a question on planning reads blocked with that blocker and planning's agent, tier and model, and the same state running reads running with no blocker", () => {
    const blocked = stateOf({ status: "blocked", blockers: [question], nodeRuns: planningRunning });
    const running = stateOf({ nodeRuns: planningRunning });
    const summaries = [blocked, running].map((state) =>
      summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {}),
    );
    expect(summaries).toMatchObject([
      { status: "blocked", blocker: question, current: "planning", ...onPlanning },
      { status: "running", blocker: null, current: "planning", ...onPlanning },
    ]);
  });

  test("SC315: a state blocked on an approval and then a question reads with the newest, the question, as its blocker; with the approval alone, the approval", () => {
    const approval: Blocker = {
      reason: "approval",
      node: "planning",
      since: "2026-01-01T00:04:00.000Z",
      details: { nodeRunId: "nr-planning", file: "artifacts/design.md" },
    };
    const summaries = [[approval, question], [approval]].map((blockers) =>
      summarizeRun(
        runRecord(),
        {
          state: stateOf({ status: "blocked", blockers, nodeRuns: planningRunning }),
          workflow: null,
          hasRunDir: true,
        },
        true,
        {},
      ),
    );
    expect(summaries.map((summary) => summary.blocker)).toEqual([question, approval]);
  });
});

describe("summarizeRun with a dead terminal", () => {
  test.each([
    {
      given: "running",
      terminal: "dead",
      alive: false,
      state: stateOf({ nodeRuns: planningRunning }),
      status: "gone",
    },
    {
      given: "blocked",
      terminal: "dead",
      alive: false,
      state: stateOf({ status: "blocked", blockers: [question], nodeRuns: planningRunning }),
      status: "gone",
    },
    {
      given: "completed",
      terminal: "dead",
      alive: false,
      state: stateOf({ status: "completed" }),
      status: "completed",
    },
    {
      given: "running",
      terminal: "not asked about",
      alive: null,
      state: stateOf({ nodeRuns: planningRunning }),
      status: "running",
    },
  ])(
    "SC112: a $given state whose terminal is $terminal reads $status with no blocker",
    ({ state, alive, status }) => {
      expect(
        summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, alive, {}),
      ).toMatchObject({
        status,
        blocker: null,
      });
    },
  );

  test("SC9006: a run waiting on its pull request with no session reads blocked, labelled Waiting for merge, not gone", () => {
    const state = stateOf({ status: "blocked", blockers: [MERGE_WAIT] });
    const files = { state, workflow: null, hasRunDir: true };
    const summary = summarizeRun(runRecord(), files, false, {});
    expect(summary).toMatchObject({ status: "blocked", blocker: MERGE_WAIT });
    expect(describeStatus(summary)).toBe("Waiting for merge");
  });
});

test("a run that is still starting knows its steps from the workflow it starts on, and none when that cannot be read", async () => {
  const workflows = join(import.meta.dir, "..", "..", "..", "workflows");
  const stepsOf = async (workflowPath: string) => {
    const run = runRecord({ name: null, workflowPath });
    const summary = summarizeRun(run, await readRunFiles(memoryStorage(), run), null, {});
    return [describeSteps(summary), stepCells(summary).length];
  };

  expect(await stepsOf(join(workflows, "pr-fix.yaml"))).toEqual(["12 steps", 12]);
  expect(await stepsOf(join(workflows, "gone.yaml"))).toEqual(["", 0]);
});

describe("summarizeRun policies", () => {
  const unattended: SavedPolicies = {
    values: { interaction: false, learning: true, questionTimeout: 0 },
    sources: { interaction: "cli" },
  };

  test.each([
    {
      given: "a state with interaction false from cli",
      state: stateOf({ policies: unattended }),
      policies: unattended,
    },
    {
      given: "a state and a registry entry with no policies",
      state: stateOf(),
      policies: {
        values: { interaction: true, learning: true, questionTimeout: 0 },
        sources: { interaction: "default", learning: "default", questionTimeout: "default" },
      },
    },
  ])("SC529: $given gives those policies with their sources", ({ state, policies }) => {
    const summary = summarizeRun(runRecord(), { state, workflow: null, hasRunDir: true }, true, {});
    expect(summary.policies).toEqual(policies);
  });
});

const exec = (id: string) => ({
  id,
  type: "exec",
  input: {},
  runtime: "sh",
  script: "true",
});

const workflowWith = (nodes: readonly unknown[]): Workflow =>
  WorkflowSchema.parse({ name: "task", nodes });

describe("listSteps", () => {
  test("SC119: review, build, plan with only build completed come out in written order, with review and plan pending and empty", () => {
    const workflow = workflowWith([exec("review"), exec("build"), exec("plan")]);
    const runs = {
      build: nodeRun("completed", {
        startedAt: "2026-01-01T00:01:00.000Z",
        completedAt: "2026-01-01T00:02:00.000Z",
      }),
    };

    const steps = listSteps(workflow.nodes, runs);

    expect(steps.map((step) => step.id)).toEqual(["review", "build", "plan"]);
    expect(steps[1]).toMatchObject({ status: "completed", startedAt: "2026-01-01T00:01:00.000Z" });
    const empty = {
      status: "pending",
      startedAt: null,
      completedAt: null,
      reason: null,
    };
    expect([steps[0], steps[2]]).toMatchObject([empty, empty]);
  });

  const grouped = workflowWith([
    exec("start"),
    {
      id: "prep",
      type: "parallel",
      nodes: [
        exec("baseline"),
        { id: "plan", type: "group", nodes: [exec("design"), exec("plan")] },
      ],
    },
    {
      id: "loop",
      type: "loop",
      until: "{{ true }}",
      maxIterations: 4,
      nodes: [{ id: "fix-round", type: "group", nodes: [exec("compact"), exec("fix")] }],
    },
    exec("retro"),
  ]);

  test("SC9: a group's steps stand in its place, in written order, under their whole path, and a loop's do inside it", () => {
    const steps = listSteps(grouped.nodes, {
      start: nodeRun("completed"),
      prep: nodeRun("completed", {
        nodeType: "parallel",
        nodes: { baseline: nodeRun("completed") },
      }),
    });

    const paths = ["start", "prep.baseline", "prep.plan.design", "prep.plan.plan", "loop", "retro"];
    expect(steps.map(({ path }) => path)).toEqual(paths);
    expect(steps.find(({ id }) => id === "loop")?.children.map(({ path }) => path)).toEqual([
      "loop.fix-round.compact",
      "loop.fix-round.fix",
    ]);
  });

  test("a skipped group's steps read skipped with its reason, and a group that failed by itself tells why on the last step that ran", () => {
    const skip = { reason: "when-false", proof: { expression: "x", value: false } };
    const plan = nodeRun("skipped", { nodeType: "group", output: skip });
    const skipped = listSteps(grouped.nodes, {
      prep: nodeRun("completed", {
        nodeType: "parallel",
        nodes: { baseline: nodeRun("completed"), plan },
      }),
    });
    const passed = { status: "skipped", reason: "condition was false: x" };
    expect(skipped.filter(({ path }) => path.startsWith("prep.plan."))).toMatchObject([
      passed,
      passed,
    ]);

    const failed = listSteps(grouped.nodes, {
      prep: nodeRun("failed", {
        nodeType: "parallel",
        nodes: { baseline: nodeRun("completed") },
        output: { kind: "limit", message: "took too long" },
      }),
    });
    expect(failed.filter(({ reason }) => reason !== null)).toMatchObject([
      { path: "prep.baseline", reason: "took too long" },
    ]);
  });

  test("a run's steps are counted without its groups: 3 of 6 behind it, and a failure in the loop is step 5", () => {
    const prep = nodeRun("running", {
      nodeType: "parallel",
      nodes: {
        baseline: nodeRun("completed"),
        plan: nodeRun("running", {
          nodeType: "group",
          nodes: { design: nodeRun("completed"), plan: nodeRun("running") },
        }),
      },
    });
    const stepsAt = (status: State["status"], nodeRuns: State["nodeRuns"]) => {
      const files = { state: stateOf({ status, nodeRuns }), workflow: grouped, hasRunDir: true };
      return summarizeRun(runRecord(), files, true, {}).steps;
    };

    const start = nodeRun("completed");
    expect(stepsAt("running", { start, prep })).toEqual({ done: 3, total: 6, stoppedAt: null });
    const fix = nodeRun("failed");
    const round = nodeRun("failed", { nodeType: "group", nodes: { fix } });
    const loop = nodeRun("failed", { nodeType: "loop", nodes: { "fix-round": round } });
    const done = { ...prep, status: "completed" as const };
    expect(stepsAt("failed", { start, prep: done, loop })).toMatchObject({ stoppedAt: 5 });
  });
});

describe("listSteps containers", () => {
  test("SC120: a loop on pass 2, the switch case that ran, an unrun switch, a switch that took its default and an include's runs come out as children", () => {
    const workflow = workflowWith([
      {
        id: "qa-loop",
        type: "loop",
        input: {},
        until: "{{ true }}",
        maxIterations: 3,
        nodes: [exec("fix"), exec("qa")],
      },
      {
        id: "route",
        type: "switch",
        input: {},
        expression: "{{ 'big' }}",
        cases: [
          { id: "big", value: "big", nodes: [exec("split")] },
          { id: "small", value: "small", nodes: [exec("tiny")] },
        ],
      },
      {
        id: "other",
        type: "switch",
        input: {},
        expression: "{{ 'x' }}",
        cases: [{ id: "x", value: "x", nodes: [exec("never")] }],
      },
      {
        id: "fallback",
        type: "switch",
        input: {},
        expression: "{{ 'z' }}",
        cases: [{ id: "x", value: "x", nodes: [exec("never")] }],
        default: [exec("guess"), exec("check")],
      },
      { id: "sub", type: "include", input: {}, workflow: "sub.yaml" },
    ]);
    const runs = {
      "qa-loop": nodeRun("running", {
        nodeType: "loop",
        iteration: 2,
        nodes: { fix: nodeRun("completed") },
      }),
      route: nodeRun("running", {
        nodeType: "switch",
        branch: "big",
        nodes: { split: nodeRun("running") },
      }),
      fallback: nodeRun("running", {
        nodeType: "switch",
        branch: "default",
        nodes: { guess: nodeRun("completed") },
      }),
      sub: nodeRun("running", {
        nodeType: "include",
        nodes: { a: nodeRun("completed"), b: nodeRun("running") },
      }),
    };

    const [loop, route, other, fallback, sub] = listSteps(workflow.nodes, runs);

    expect(loop).toMatchObject({
      iteration: 2,
      children: [
        { id: "fix", path: "qa-loop.fix", status: "completed" },
        { id: "qa", path: "qa-loop.qa", status: "pending" },
      ],
    });
    expect(route?.children.map((step) => step.path)).toEqual(["route.split"]);
    expect(other?.children).toEqual([]);
    expect(fallback?.children).toMatchObject([
      { path: "fallback.guess", status: "completed" },
      { path: "fallback.check", status: "pending" },
    ]);
    expect(sub?.children).toMatchObject([
      { id: "a", path: "sub.a", status: "completed" },
      { id: "b", path: "sub.b", status: "running" },
    ]);
  });
});

describe("listSteps details", () => {
  test.each([
    {
      given: "failed with exit 1",
      run: nodeRun("failed", { output: { kind: "exec", message: "exit 1" } }),
      expected: { reason: "exit 1" },
    },
    {
      given: "skipped on a false condition",
      run: nodeRun("skipped", {
        output: { reason: "when-false", proof: { expression: "x", value: false } },
      }),
      expected: { reason: "condition was false: x" },
    },
    {
      given: "skipped after a and b were skipped",
      run: nodeRun("skipped", {
        output: { reason: "dependency-skipped", proof: { dependencies: ["a", "b"] } },
      }),
      expected: { reason: "skipped because a, b were skipped" },
    },
  ])("SC121: a step $given carries why it did not complete", ({ run, expected }) => {
    const [step] = listSteps(workflowWith([exec("x")]).nodes, { x: run });
    expect(step).toMatchObject(expected);
  });

  test("SC18: a step the person skipped reads 'skipped by you', and an old run's dependency-skipped step keeps its reason", () => {
    const steps = listSteps(workflowWith([exec("a"), exec("b")]).nodes, {
      a: nodeRun("skipped", {
        output: { reason: "dependency-skipped", proof: { dependencies: ["a"] } },
      }),
      b: nodeRun("skipped", { output: { reason: "user-skipped", proof: { path: "b" } } }),
    });
    expect(steps.map((step) => step.reason)).toEqual([
      "skipped because a were skipped",
      "skipped by you",
    ]);
  });
});

describe("loop rounds", () => {
  const loopOf = (id: string, nodes: readonly unknown[]) => ({
    id,
    type: "loop",
    input: {},
    until: "{{ true }}",
    maxIterations: 3,
    nodes,
  });
  type Placed = Readonly<{ nodeType?: NodeRun["nodeType"]; parents?: readonly string[] }>;
  type Happened = readonly [outcome: string, nodeId: string, payload: JsonValue];
  const placed = ({ nodeType = "exec", parents }: Placed): Readonly<Record<string, JsonValue>> =>
    parents === undefined ? { nodeType } : { nodeType, parents: [...parents] };
  const started = (id: string, at: Placed): Happened => ["started", id, placed(at)];
  const completed = (id: string, at: Placed, summary: string): Happened => [
    "completed",
    id,
    { ...placed(at), attempts: 1, summary },
  ];
  const iterated = (id: string, iteration: number, parents?: readonly string[]): Happened => [
    "iterated",
    id,
    { ...placed({ nodeType: "loop", ...(parents ? { parents } : {}) }), iteration, output: {} },
  ];
  const eventsOf = (happened: readonly Happened[]): readonly Event[] =>
    happened.map(([outcome, nodeId, payload], index) => ({
      schemaVersion: 1,
      seq: index + 1,
      id: `evt-${index + 1}`,
      ts: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      type: `workflow.node.${outcome}`,
      source: "test",
      runId: "r-1",
      nodeId,
      nodeRunId: `nr-${nodeId}`,
      payload,
    }));
  const show = (workflow: Workflow, happened: readonly Happened[]) => {
    const events = eventsOf(happened);
    const state = events.reduce(
      (current, event) => builtInHandlers[event.type]?.(current, event) ?? current,
      stateOf(),
    );
    return listSteps(workflow.nodes, state.nodeRuns, [], foldRounds(events, state));
  };
  // one pass of a loop's fix and review steps
  const pass = (parents: readonly string[], round: string): readonly Happened[] => [
    started("fix", { parents }),
    completed("fix", { parents }, `fixed ${round}`),
    started("review", { parents }),
    completed("review", { parents }, `reviewed ${round}`),
  ];
  const body = [exec("fix"), exec("review")];

  test("SC11: a loop in round 3 holds rounds 1 and 2 with their own steps, times and summaries, and round 3 as its children", () => {
    const parents = ["review-loop"];
    const [loop] = show(workflowWith([loopOf("review-loop", body)]), [
      started("review-loop", { nodeType: "loop" }),
      ...pass(parents, "one"),
      iterated("review-loop", 2),
      ...pass(parents, "two"),
      iterated("review-loop", 3),
      started("fix", { parents }),
    ]);

    const step = (id: string, start: string, end: string, summary: string) => ({
      id,
      summary,
      path: `review-loop.${id}`,
      status: "completed",
      startedAt: `2026-01-01T00:${start}:00.000Z`,
      completedAt: `2026-01-01T00:${end}:00.000Z`,
    });
    expect(loop?.rounds).toMatchObject([
      {
        number: 1,
        steps: [step("fix", "01", "02", "fixed one"), step("review", "03", "04", "reviewed one")],
      },
      {
        number: 2,
        steps: [step("fix", "06", "07", "fixed two"), step("review", "08", "09", "reviewed two")],
      },
    ]);
    expect(loop).toMatchObject({
      iteration: 3,
      maxRounds: 3,
      children: [
        { id: "fix", status: "running" },
        { id: "review", status: "pending" },
      ],
    });
  });

  test("SC11: a finished round lists only the steps it ran", () => {
    const parents = ["review-loop"];
    const [loop] = show(workflowWith([loopOf("review-loop", body)]), [
      started("review-loop", { nodeType: "loop" }),
      started("review", { parents }),
      completed("review", { parents }, "changes requested"),
      iterated("review-loop", 2),
      started("fix", { parents }),
    ]);

    expect(loop?.rounds.map((round) => round.steps.map((step) => step.id))).toEqual([["review"]]);
    expect(loop?.children.map((step) => step.id)).toEqual(["fix", "review"]);
  });

  test("SC11: an outer loop's finished round keeps its inner loop's rounds, and its new round starts with none", () => {
    const inner = ["outer", "inner"];
    const [outer] = show(workflowWith([loopOf("outer", [loopOf("inner", body)])]), [
      started("outer", { nodeType: "loop" }),
      started("inner", { nodeType: "loop", parents: ["outer"] }),
      ...pass(inner, "one"),
      iterated("inner", 2, ["outer"]),
      ...pass(inner, "two"),
      completed("inner", { nodeType: "loop", parents: ["outer"] }, "inner done"),
      iterated("outer", 2),
      started("inner", { nodeType: "loop", parents: ["outer"] }),
      started("fix", { parents: inner }),
    ]);

    expect(outer?.rounds).toMatchObject([
      {
        number: 1,
        steps: [
          {
            path: "outer.inner",
            summary: "inner done",
            rounds: [{ number: 1 }],
            children: [
              { id: "fix", status: "completed" },
              { id: "review", status: "completed" },
            ],
          },
        ],
      },
    ]);
    expect(outer?.children).toMatchObject([{ path: "outer.inner", iteration: 1, rounds: [] }]);
  });

  test("SC11: a loop started again by a retry forgets the rounds it ran before", () => {
    const parents = ["review-loop"];
    const [loop] = show(workflowWith([loopOf("review-loop", body)]), [
      started("review-loop", { nodeType: "loop" }),
      ...pass(parents, "one"),
      iterated("review-loop", 2),
      started("review-loop", { nodeType: "loop" }),
      started("fix", { parents }),
    ]);

    expect(loop).toMatchObject({ iteration: 1, rounds: [] });
  });

  test("SC11: a loop in round 1 has no earlier rounds, and a step that is no loop has none either", () => {
    const parents = ["review-loop"];
    const [loop, after] = show(workflowWith([loopOf("review-loop", body), exec("after")]), [
      started("review-loop", { nodeType: "loop" }),
      ...pass(parents, "one"),
    ]);

    expect(loop).toMatchObject({ iteration: 1, rounds: [] });
    expect(after).toMatchObject({ maxRounds: null, rounds: [] });
  });
});
