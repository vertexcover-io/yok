import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflowFile, type Workflow, WorkflowSchema } from "@yok/core";
import type { Blocker, NodeRun, SavedPolicies, State, WorkflowRun } from "@yok/sdk";
import { runDirOf } from "@yok/sdk";
import { memoryStorage } from "@yok/sdk/internal";
import { MERGE_WAIT } from "./fake-host.ts";
import { listSteps, ownerMatches, readRunFiles, summarizeRun } from "./overview.ts";
import { describeRunStatus } from "./page-shared.ts";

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
    expect(describeRunStatus(summary)).toBe("Waiting for merge");
  });
});

describe("summarizeRun policies", () => {
  const unattended: SavedPolicies = {
    values: { interaction: false, learning: true },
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
        values: { interaction: true, learning: true },
        sources: { interaction: "default", learning: "default" },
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
      model: null,
      reason: null,
      output: null,
    };
    expect([steps[0], steps[2]]).toMatchObject([empty, empty]);
  });

  test("SC9: task.yaml's prep step holds baseline then the plan group, which holds design, planning, learn and compact-after-planning in order", async () => {
    const task = await readWorkflowFile(
      join(import.meta.dir, "..", "..", "..", "workflows", "task.yaml"),
    );
    const runs = {
      prep: nodeRun("running", {
        nodeType: "parallel",
        nodes: {
          baseline: nodeRun("completed"),
          plan: nodeRun("running", { nodeType: "group", nodes: { design: nodeRun("running") } }),
        },
      }),
    };

    const prep = listSteps(task.nodes, runs).find((step) => step.id === "prep");

    expect(prep?.children.map((step) => [step.path, step.status])).toEqual([
      ["prep.baseline", "completed"],
      ["prep.plan", "running"],
    ]);
    expect(prep?.children[1]?.children.map((step) => [step.id, step.status])).toEqual([
      ["design", "running"],
      ["planning", "pending"],
      ["learn", "pending"],
      ["compact-after-planning", "pending"],
    ]);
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
  const long = "x".repeat(5000);
  test.each([
    {
      given: "failed with exit 1",
      run: nodeRun("failed", { output: { kind: "exec", message: "exit 1" } }),
      expected: { reason: "exit 1", output: null },
    },
    {
      given: "skipped on a false condition",
      run: nodeRun("skipped", {
        output: { reason: "when-false", proof: { expression: "x", value: false } },
      }),
      expected: { reason: "condition was false: x", output: null },
    },
    {
      given: "skipped after a and b were skipped",
      run: nodeRun("skipped", {
        output: { reason: "dependency-skipped", proof: { dependencies: ["a", "b"] } },
      }),
      expected: { reason: "skipped because a, b were skipped", output: null },
    },
    {
      given: "completed with a 5000-character output and a design file",
      run: nodeRun("completed", {
        output: long,
        artifacts: [{ type: "design", name: "design", path: "artifacts/design.md" }],
      }),
      expected: {
        reason: null,
        output: `${long.slice(0, 4000)}…`,
        artifacts: ["artifacts/design.md"],
      },
    },
    {
      given: "completed with an object output",
      run: nodeRun("completed", { output: { ok: true } }),
      expected: { reason: null, output: '{\n  "ok": true\n}' },
    },
  ])(
    "SC121: a step $given carries why it did not complete, or its output and files",
    ({ run, expected }) => {
      const [step] = listSteps(workflowWith([exec("x")]).nodes, { x: run });
      expect(step).toMatchObject(expected);
    },
  );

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

describe("listSteps agents", () => {
  test("SC122: design and qa-loop.qa carry the agent, tier and model they started on, and exec step baseline carries none", () => {
    const agentNode = (id: string) => ({ id, type: "agent", input: {}, stage: id });
    const workflow = workflowWith([
      agentNode("design"),
      {
        id: "qa-loop",
        type: "loop",
        input: {},
        until: "{{ true }}",
        maxIterations: 3,
        nodes: [agentNode("qa")],
      },
      exec("baseline"),
    ]);
    const agentState = (tier: string, model: string | null) => ({
      agent: "claude",
      tier,
      model,
      sessionId: null,
      tokens: null,
    });
    const runs = {
      design: nodeRun("completed", {
        nodeType: "agent",
        agentState: agentState("deep", "claude-opus-5-6"),
      }),
      "qa-loop": nodeRun("running", {
        nodeType: "loop",
        iteration: 1,
        nodes: {
          qa: nodeRun("running", { nodeType: "agent", agentState: agentState("fast", null) }),
        },
      }),
      baseline: nodeRun("completed"),
    };

    const [design, loop, baseline] = listSteps(workflow.nodes, runs);

    expect(design).toMatchObject({ agent: "claude", tier: "deep", model: "claude-opus-5-6" });
    expect(loop?.children[0]).toMatchObject({ agent: "claude", tier: "fast", model: null });
    expect(baseline).toMatchObject({ agent: null, tier: null, model: null });
  });
});
