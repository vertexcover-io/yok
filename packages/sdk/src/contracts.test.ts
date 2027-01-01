import { describe, expect, test } from "bun:test";
import {
  ArtifactRefSchema,
  EventSchema,
  FixRequestSchema,
  ResolvedTiersSchema,
  StateSchema,
  tierLaunch,
} from "./contracts.ts";
import { readPolicies } from "./policies.ts";
import { WorkflowRunSchema } from "./registry.ts";

const agentRun = {
  nodeRunId: "plan-1",
  nodeType: "agent",
  status: "running",
  startedAt: "2026-09-26T10:00:00Z",
  completedAt: null,
  artifacts: [
    { type: "plan", name: "plan", path: "artifacts/plan-1/plan.md" },
    { type: "pull-request", name: "lydia", url: "https://github.com/refrens/lydia/pull/1" },
  ],
  summary: "Wrote the plan.",
  notify: true,
  stage: "planning",
  agentState: { agent: "claude", tier: "deep", model: "opus", sessionId: null, tokens: null },
};

const validState = {
  schemaVersion: 1,
  lastEventSeq: 0,
  runId: "r-test",
  runName: "add-login",
  runDir: "/work/.yok/add-login",
  version: "2.0.0",
  workflow: { name: "feature", path: "workflow.yaml" },
  input: { prompt: "add login" },
  scope: null,
  startedAt: "2026-09-26T10:00:00Z",
  completedAt: null,
  status: "running",
  blockers: [],
  workspace: {
    type: "mono",
    path: "/work/add-login",
    repositories: {
      app: { path: "/work/add-login", git: { branch: "b", baseBranch: "main", startSha: "abc" } },
    },
  },
  nodeRuns: { plan: agentRun },
  tiers: null,
};

describe("ArtifactRefSchema", () => {
  const LINK = { type: "pull-request", name: "app", url: "https://github.com/o/app/pull/1" };

  test.each([
    ["a file", { type: "plan", path: "artifacts/plan.md", title: "Plan", internal: true }],
    ["a group of files", { type: "shots", path: "artifacts/shots/*", title: "Screenshots" }],
    ["a link", LINK],
  ])("%s reads back as it is", (_what, artifact) => {
    expect<unknown>(ArtifactRefSchema.parse(artifact)).toEqual(artifact);
  });

  test.each([
    [
      "a file's name is dropped",
      { type: "fix-result", name: "review-2", path: "artifacts/fixes/review-2.json" },
      { type: "fix-result", path: "artifacts/fixes/review-2.json" },
    ],
    [
      "a group's name becomes its title, and its files its path",
      { type: "files", name: "Phases", files: "artifacts/phases/*", internal: true },
      { type: "files", title: "Phases", path: "artifacts/phases/*", internal: true },
    ],
  ])("as an older yok stored it, %s", (_what, older, current) => {
    expect<unknown>(ArtifactRefSchema.parse(older)).toEqual(current);
  });

  test.each([
    ["a link with no name", { type: "pull-request", url: LINK.url }],
    ["a * in a folder's name", { type: "plan", path: "artifacts/*/plan.md" }],
    ["a path outside artifacts/", { type: "plan", path: "state.json" }],
  ])("%s is refused", (_what, artifact) => {
    expect(ArtifactRefSchema.safeParse(artifact).success).toBe(false);
  });
});

describe("StateSchema", () => {
  test("SC505: a state.json and a registry entry saved before policies parse, and read as interaction true", () => {
    const state = StateSchema.parse(validState);
    const run = WorkflowRunSchema.parse({
      project: "repo",
      id: "r-test",
      workflow: "feature",
      workflowPath: "/work/workflow.yaml",
      inputs: {},
      cwd: "/work",
      sessions: [],
      name: null,
      tiers: null,
      createdAt: "2026-09-26T10:00:00Z",
    });
    expect(readPolicies(state.policies)).toEqual({
      interaction: true,
      learning: true,
      questionTimeout: 0,
    });
    expect(readPolicies(run.policies)).toEqual({
      interaction: true,
      learning: true,
      questionTimeout: 0,
    });
  });

  test("EH3 — a state.json with no custom or eventHandlers parses with no custom and no handlers", () => {
    const parsed = StateSchema.parse(validState);
    expect(parsed.eventHandlers).toEqual({});
    expect(parsed).not.toHaveProperty("custom");
  });

  const skip = { reason: "when-false", proof: { expression: "inputs.quick", value: false } };

  test.each([
    ["a skipped run whose output says why", { status: "skipped", output: skip }],
    [
      "a run skipped because its dependencies were",
      {
        status: "skipped",
        output: { reason: "dependency-skipped", proof: { dependencies: ["lint"] } },
      },
    ],
    [
      "a switch skipped because no case matched its value",
      {
        status: "skipped",
        output: { reason: "no-matching-case", proof: { expression: "inputs.track", value: 3 } },
      },
    ],
    [
      "a failed run whose output is its error",
      { status: "failed", output: { kind: "exit", message: "boom" } },
    ],
    ["a cancelled run with no output", { status: "cancelled" }],
    ["a completed run with any JSON output", { status: "completed", output: [1, "two"] }],
  ])("accepts %s", (_label, run) => {
    const state = { ...validState, nodeRuns: { plan: { ...agentRun, ...run } } };
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  test.each([
    ["a workflow path inside the run folder", "stages/workflow.yaml", true],
    ["a workflow path escaping the run folder", "../workflow.yaml", false],
    ["an absolute workflow path", "/work/workflow.yaml", false],
  ])("%s parses: %p", (_label, path, parses) => {
    const state = { ...validState, workflow: { name: "feature", path } };
    expect(StateSchema.safeParse(state).success).toBe(parses);
  });

  test("EH4 — custom holds any JSON and eventHandlers keeps absolute module paths", () => {
    const eventHandlers = { "custom.review.note": [{ module: "/repo/review.ts", handler: "f" }] };
    const custom = { review: { notes: ["a", 1, null] } };
    expect(StateSchema.parse({ ...validState, custom, eventHandlers })).toMatchObject({
      custom,
      eventHandlers,
    });
  });

  const withRun = (run: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    ...validState,
    nodeRuns: { plan: { ...agentRun, ...run } },
    ...extra,
  });
  const { stage: _stage, ...runWithoutStage } = agentRun;

  test.each([
    [
      "an artifact path outside artifacts/",
      withRun({ artifacts: [{ type: "plan", name: "p", path: "plan.md" }] }),
    ],
    [
      "an artifact path escaping with ..",
      withRun({ artifacts: [{ type: "plan", name: "p", path: "artifacts/../x" }] }),
    ],
    [
      "an artifact type with an underscore",
      withRun({ artifacts: [{ type: "pull_request", name: "p", url: "https://x.dev/1" }] }),
    ],
    [
      "a link artifact that is not https",
      withRun({ artifacts: [{ type: "pull-request", name: "p", url: "http://x.dev/1" }] }),
    ],
    [
      "an artifact with both a path and a url",
      withRun({
        artifacts: [{ type: "plan", name: "p", path: "artifacts/x", url: "https://x.dev" }],
      }),
    ],
    ["a stage without agentState", withRun({ agentState: undefined })],
    ["a skipped run with no reason", withRun({ status: "skipped" })],
    [
      "a skipped run with an unknown reason",
      withRun({ status: "skipped", output: { reason: "because", proof: {} } }),
    ],
    [
      "a when-false skip whose proof has no expression",
      withRun({ status: "skipped", output: { reason: "when-false", proof: { value: false } } }),
    ],
    ["a failed run with no error output", withRun({ status: "failed" })],
    ["a node run with the removed result field", withRun({ result: null })],
    [
      "a skipped run with no reason inside a container",
      withRun({
        nodes: { lint: { ...runWithoutStage, status: "skipped", agentState: undefined } },
      }),
    ],
    ["an empty repository map", { ...validState, workspace: { path: "/w", repositories: {} } }],
    [
      "an event handler module that is not absolute",
      { ...validState, eventHandlers: { "custom.a.b": [{ module: "a.ts", handler: "f" }] } },
    ],
    ["a relative runDir", { ...validState, runDir: ".yok/add-login" }],
    ["the removed options field", { ...validState, options: {} }],
  ])("rejects %s", (_label, state) => {
    expect(StateSchema.safeParse(state).success).toBe(false);
  });

  test("an agent step with no stage may carry its agentState", () => {
    const state = { ...validState, nodeRuns: { plan: runWithoutStage } };
    expect(StateSchema.safeParse(state).success).toBe(true);
  });

  const since = "2026-09-26T10:05:00Z";
  const question = { question: "Ship the plan as is?", options: ["Approve", "Revise"] };

  const everyReason = [
    ["question", { questions: [question] }],
    ["usage-limit", { resumeAt: "2026-09-26T14:00:00Z" }],
    ["api-error", { error: "server_error", resumeAt: "2026-09-26T14:00:00Z" }],
    ["stuck", { message: null }],
    ["agent-error", { error: "rate_limit", message: "slow down" }],
    ["approval", { nodeRunId: "plan-1", file: "artifacts/plan.md" }],
  ] as const;

  test.each(everyReason)(
    "SC130: a blocked run with a %s blocker and its details parses",
    (reason, details) => {
      const blockers = [{ reason, node: "plan", since, details }];
      expect(StateSchema.safeParse({ ...validState, status: "blocked", blockers }).success).toBe(
        true,
      );
    },
  );

  test("SC309: a blocked run with one blocker of every reason parses", () => {
    const blockers = everyReason.map(([reason, details]) => ({ reason, since, details }));
    expect(StateSchema.safeParse({ ...validState, status: "blocked", blockers }).success).toBe(
      true,
    );
  });

  const issuePathsOf = (state: unknown): string[] => {
    const parsed = StateSchema.safeParse(state);
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
  };

  test.each([
    ["a blocked run with no blockers", { ...validState, status: "blocked", blockers: [] }],
    [
      "a running run with a blocker",
      { ...validState, blockers: [{ reason: "stuck", since, details: { message: null } }] },
    ],
  ])("SC309: the state schema refuses %s, naming blockers", (_label, state) => {
    expect(issuePathsOf(state)).toEqual(["blockers"]);
  });

  test.each([
    [
      "a question blocker with usage-limit details",
      {
        ...validState,
        status: "blocked",
        blockers: [{ reason: "question", since, details: { resumeAt: since } }],
      },
    ],
    [
      "an approval blocker whose details lack the step run",
      {
        ...validState,
        status: "blocked",
        blockers: [{ reason: "approval", since, details: { file: "artifacts/plan.md" } }],
      },
    ],
  ])("SC309: the state schema refuses %s", (_label, state) => {
    expect(StateSchema.safeParse(state).success).toBe(false);
  });
});

const baseEvent = {
  schemaVersion: 1,
  seq: 1,
  id: "evt-1",
  ts: "2026-09-26T10:00:00Z",
  type: "workflow.started",
  source: "runner",
  runId: "r-test",
  payload: { anything: true },
};
const nodeFields = { nodeId: "plan", nodeRunId: "plan-1" };

describe("EventSchema", () => {
  test.each([
    ["a workflow-wide event", baseEvent],
    [
      "a generic node lifecycle event",
      { ...baseEvent, type: "workflow.node.started", ...nodeFields },
    ],
    ["an artifact event", { ...baseEvent, type: "artifact.registered" }],
    ["a hooks event", { ...baseEvent, type: "hooks.pre_tool.blocked" }],
    ["WS4 — a workspace event", { ...baseEvent, type: "workspace.created" }],
    ["a workspace repository event", { ...baseEvent, type: "workspace.repository.add-failed" }],
    ["a forge event", { ...baseEvent, type: "forge.pr.opened" }],
    ["a learning event", { ...baseEvent, type: "learning.captured" }],
    ["an agent event", { ...baseEvent, type: "agent.tokens" }],
    ["an orchestrate call event", { ...baseEvent, type: "orchestrate.next" }],
    [
      "a stage event",
      { ...baseEvent, type: "stage.planning.question", stage: "planning", ...nodeFields },
    ],
    ["a custom event", { ...baseEvent, type: "custom.acme.ping", payload: "opaque" }],
  ])("accepts %s", (_label, event) => {
    expect(EventSchema.safeParse(event).success).toBe(true);
  });

  test.each([
    ["an unknown namespace", { ...baseEvent, type: "billing.charged" }],
    ["a bare namespace", { ...baseEvent, type: "workflow" }],
    ["a custom event without an event name", { ...baseEvent, type: "custom.acme" }],
    ["nodeId without nodeRunId", { ...baseEvent, nodeId: "plan" }],
    ["stage without node IDs", { ...baseEvent, stage: "planning" }],
    [
      "a stage event whose stage field differs from its type",
      { ...baseEvent, type: "stage.planning.question", stage: "review", ...nodeFields },
    ],
    ["a stage event without node IDs", { ...baseEvent, type: "stage.planning.question" }],
    ["an undefined payload", { ...baseEvent, payload: undefined }],
    ["a NaN nested in the payload", { ...baseEvent, payload: { n: Number.NaN } }],
  ])("rejects %s", (_label, event) => {
    expect(EventSchema.safeParse(event).success).toBe(false);
  });
});

describe("tierLaunch", () => {
  test("a tier model gives the model and effort a session launches with; none gives neither", () => {
    expect(tierLaunch({ model: "opus", effort: "high" })).toEqual({
      model: "opus",
      effort: "high",
    });
    expect(tierLaunch({ model: "haiku" })).toEqual({ model: "haiku" });
    expect(tierLaunch(null)).toEqual({});
  });
});

describe("ResolvedTiersSchema", () => {
  const OPUS = { model: "opus" };

  test.each([
    ["a camelCase default and tier", { default: "deepThink", models: { deepThink: OPUS } }, true],
    ["a kebab-case default", { default: "deep-think", models: { deep: OPUS } }, false],
    [
      "a kebab-case tier name",
      { default: "deep", models: { deep: OPUS, "deep-think": OPUS } },
      false,
    ],
  ])("%s parses: %p", (_label, tiers, parses) => {
    expect(ResolvedTiersSchema.safeParse(tiers).success).toBe(parses);
  });
});

describe("FixRequestSchema", () => {
  const REQUEST = { id: "03", summary: "total skips refunds", trigger: "refund", hint: "subtract" };

  test.each([
    ["only id, summary, trigger and hint", REQUEST, true],
    [
      "every optional field",
      {
        ...REQUEST,
        repo: "api",
        file: "src/cart.ts",
        line: 12,
        severity: "High",
        size: "small",
        askUser: true,
      },
      true,
    ],
    ["a camelCase repo name, as create-workspace emits it", { ...REQUEST, repo: "myApi" }, true],
    ["an absolute file", { ...REQUEST, file: "/Users/x/.zshrc" }, false],
    ["a file that climbs out with ..", { ...REQUEST, file: "../main/src/cart.ts" }, false],
  ])("SC1: a fix request with %s parses: %p", (_label, request, parses) => {
    expect(FixRequestSchema.safeParse(request).success).toBe(parses);
  });
});
