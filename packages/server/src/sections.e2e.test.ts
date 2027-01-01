import { afterAll, beforeAll, beforeEach, describe, setSystemTime, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unwrap } from "@yok/core";
import type {
  ArtifactRef,
  Blocker,
  IPullRequests,
  JsonValue,
  NodeRun,
  PRCheck,
  State,
  WorkflowRun,
} from "@yok/sdk";
import { NodeTypeSchema, parseYaml, runDirOf } from "@yok/sdk";
import { Cron } from "croner";
import * as z from "zod";
import { stopDeliveries } from "./delivery.ts";
import { commitAll, fakePullRequests, git, gitOrigin, seedUser, writeTree } from "./fake-host.ts";
import {
  addTestProject,
  addTestRun,
  addTestSession,
  answerQuestion,
  askQuestion,
  emitOn,
  startTestApp,
  type TestApp,
} from "./test-app.ts";
import { capture, isFrameWanted, openBrowser, page } from "./test-browser.ts";
import {
  agentPanel,
  automationsPage,
  codeTab,
  filePage,
  homePage,
  questionForm,
  runPage,
  runsPage,
} from "./test-pages.ts";

// Saves every page as its design frame draws it, at the frames' two widths. Each test opens one
// page on seeded runs and skips itself unless YOK_SHOTS_FRAMES names its frame.
// Four of the 1440 pictures are also the docs', in docs/site/public/screenshots: home is
// dashboard.png, run-live is run-workflow.png, run-plan-approval is run-artifacts.png and run-failed
// is run-cost.png.

openBrowser();

const MINUTE = 60_000;
const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * MINUTE).toISOString();
const DAY = 24 * 60;

// ---- steps, from yok's own workflow files

type Flow = Readonly<{
  id: string;
  type: NodeRun["nodeType"];
  stage?: string | undefined;
  nodes?: readonly Flow[] | undefined;
}>;
const FlowSchema: z.ZodType<Flow> = z.object({
  id: z.string(),
  type: NodeTypeSchema,
  stage: z.string().optional(),
  nodes: z.lazy(() => z.array(FlowSchema)).optional(),
});

const workflowFile = (name: string): string =>
  join(import.meta.dir, "../../../workflows", `${name}.yaml`);
const readWorkflow = (name: string): string => readFileSync(workflowFile(name), "utf8");
const readFlow = (name: string): readonly Flow[] => {
  const parsed = unwrap(parseYaml(readWorkflow(name), name));
  return z.object({ nodes: z.array(FlowSchema) }).parse(parsed).nodes;
};
const FLOWS: Readonly<Record<string, readonly Flow[]>> = {
  task: readFlow("task"),
  quick: readFlow("quick"),
  regression: readFlow("regression"),
};

const FILES: Readonly<Record<string, string>> = {
  "ticket-fetcher": "task.md",
  baseline: "baseline.json",
  design: "design.md",
  planning: "plan.md",
  implement: "implementation.md",
  "code-review": "review.md",
  retro: "retro.md",
};
const FAST = new Set(["ticket-fetcher", "create-workspace", "baseline", "learn"]);
const STEP_MINUTES = 4;

// How a run's last step stands; the ones before it are done and the ones after have not started.
type Stop = Readonly<{
  path: readonly string[];
  status: NodeRun["status"];
  round?: number;
  output?: NodeRun["output"];
  wrote?: readonly string[];
}>;

const agentFields = (stage: string) => ({
  stage,
  agentState: {
    agent: "claude",
    tier: FAST.has(stage) ? "fast" : "deep",
    model: FAST.has(stage) ? "claude-sonnet-5-5" : "claude-opus-5-5",
    sessionId: null,
    tokens: null,
  },
});

const isStopped = (status: NodeRun["status"]): boolean => status !== "running";

const runSteps = (
  nodes: readonly Flow[],
  stop: Stop | null,
  startMinutesAgo: number,
): Record<string, NodeRun> => {
  const at = stop === null ? -1 : nodes.findIndex((node) => node.id === stop.path[0]);
  const reached = at === -1 ? nodes : nodes.slice(0, at + 1);
  return Object.fromEntries(
    reached.map((node, index) => {
      const begun = Math.max(startMinutesAgo - index * STEP_MINUTES, 1);
      const isLast = stop !== null && index === at;
      const status = isLast ? stop.status : "completed";
      const inner = isLast && stop.path.length > 1 ? { ...stop, path: stop.path.slice(1) } : null;
      const file = node.stage === undefined ? undefined : FILES[node.stage];
      const made = file === undefined || isLast ? [] : [file];
      const artifacts = [...made, ...(inner === null && isLast ? (stop.wrote ?? []) : [])].map(
        (path): ArtifactRef => ({ type: node.id, name: path, path: `artifacts/${path}` }),
      );
      const run: NodeRun = {
        nodeRunId: `n-${node.id}`,
        nodeType: node.type,
        status,
        startedAt: ago(begun),
        completedAt: isStopped(status) ? ago(Math.max(begun - STEP_MINUTES + 1, 0)) : null,
        artifacts,
        ...(node.stage === undefined ? {} : agentFields(node.stage)),
        ...(isLast && stop.output !== undefined ? { output: stop.output } : {}),
        ...(node.type === "loop" ? { iteration: isLast ? (stop.round ?? 1) : 1 } : {}),
        ...(node.nodes === undefined ? {} : { nodes: runSteps(node.nodes, inner, begun) }),
      };
      return [node.id, run];
    }),
  );
};

// ---- the seeded runs, with the design's made-up names

type People = Readonly<{ asha: string; maya: string; dev: string }>;
type Sample = Readonly<{
  name: string;
  project: "checkout" | "web" | "api";
  workflow?: "task" | "quick" | "regression";
  who?: keyof People;
  source?: NonNullable<WorkflowRun["source"]>;
  prompt: string;
  // minutes since it started, and how long it took when it has ended
  started: number;
  took?: number;
  stop?: Stop;
  blocker?: Blocker;
  status?: State["status"];
  pulls?: readonly (readonly [string, number])[];
}>;

const blockedSince = (minutes: number, node: string) => ({ node, since: ago(minutes) });
const atPlanning: Stop = { path: ["prep", "plan", "planning"], status: "running" };
const resumesAt = (hour: number, minute: number): string => {
  const at = new Date(NOW);
  at.setHours(hour, minute, 0, 0);
  return at.toISOString();
};
const QA_FAILURE = {
  kind: "limit",
  message:
    "QA failed 4 rounds in a row, which is the loop's limit. One bug is still open: the refund email shows the full order amount for a partial refund. QA expected $12.50 and the email says $40.00.",
};

const SAMPLES: readonly Sample[] = [
  {
    name: "onboarding-copy",
    project: "web",
    workflow: "quick",
    who: "maya",
    prompt: "Shorten the three onboarding screens to one sentence each",
    started: 18,
    stop: { path: ["review-loop", "code-review"], status: "running" },
  },
  {
    name: "fix-flaky-auth-test",
    project: "api",
    workflow: "quick",
    prompt: "The token refresh test fails about one run in five. Find out why and fix it",
    started: 27,
    stop: { path: ["review-loop", "code-review"], status: "running" },
    blocker: { ...blockedSince(8, "review-loop"), reason: "stuck", details: { message: null } },
  },
  {
    name: "checkout-retry-bug",
    project: "checkout",
    prompt: "Retry a declined card once before showing the error (CHK-231)",
    started: 28,
    stop: atPlanning,
    blocker: {
      ...blockedSince(12, "planning"),
      reason: "approval",
      details: { nodeRunId: "n-planning", file: "artifacts/plan.md" },
    },
  },
  {
    name: "search-filters",
    project: "web",
    prompt: "Add brand and price filters to the search results page",
    started: 31,
    stop: { path: ["prep", "plan", "design"], status: "running" },
    blocker: {
      ...blockedSince(25, "design"),
      reason: "question",
      details: {
        questions: [
          { question: "Should filters stay on after the page reloads?", options: ["Yes", "No"] },
        ],
      },
    },
  },
  {
    name: "address-autocomplete",
    project: "web",
    prompt: "Suggest addresses as the customer types in the delivery form",
    started: 38,
    stop: { path: ["implement"], status: "running" },
    blocker: {
      ...blockedSince(3, "implement"),
      reason: "agent-error",
      details: { error: "crashed", message: null },
    },
  },
  {
    name: "price-rounding",
    project: "checkout",
    who: "maya",
    prompt: "Round line totals the same way in the cart and on the receipt",
    started: 55,
    stop: atPlanning,
    blocker: {
      ...blockedSince(40, "planning"),
      reason: "approval",
      details: { nodeRunId: "n-planning", file: "artifacts/plan.md" },
    },
  },
  {
    name: "add-saved-cards",
    project: "checkout",
    source: "slack",
    prompt: "Let customers save a card at checkout and pay with it next time (CHK-240)",
    started: 61,
    stop: {
      path: ["review-loop", "fix-round", "fix"],
      status: "running",
      round: 2,
      wrote: ["fixes/review-2.json"],
    },
  },
  {
    name: "login-email-case",
    project: "api",
    prompt: "Sign in should ignore capital letters in the email address",
    started: 130,
    stop: { path: ["qa-loop", "qa"], status: "running" },
    blocker: {
      ...blockedSince(20, "qa-loop"),
      reason: "usage-limit",
      details: { resumeAt: resumesAt(14, 30) },
    },
  },
  {
    name: "gift-card-balance",
    project: "checkout",
    prompt: "Show the gift card balance at checkout and let it pay part of an order",
    started: 160,
    took: 98,
    status: "completed",
    pulls: [
      ["checkout-api", 418],
      ["checkout-web", 207],
    ],
  },
  {
    name: "refund-emails",
    project: "api",
    prompt: "Email the customer when a refund is issued, with the amount and the card",
    started: 3 * DAY,
    took: 107,
    status: "failed",
    stop: {
      path: ["qa-loop", "qa"],
      status: "failed",
      round: 4,
      output: QA_FAILURE,
      wrote: ["verification/proof-report.html", "fixes/qa-4.json"],
    },
  },
  {
    name: "invoice-export",
    project: "api",
    source: "slack",
    prompt: "Let finance export a month of invoices as CSV (API-212)",
    started: 3 * DAY + 60,
    took: 74,
    status: "completed",
    pulls: [["api", 231]],
  },
  {
    name: "export-orders-csv",
    project: "api",
    workflow: "regression",
    who: "dev",
    prompt: "Protect the orders CSV export with regression tests",
    started: 3 * DAY + 105,
    took: 9,
    status: "failed",
    stop: {
      path: ["baseline"],
      status: "failed",
      output: { kind: "exit", message: "3 tests already fail" },
    },
  },
  {
    name: "coupon-stacking",
    project: "checkout",
    who: "maya",
    prompt: "Allow one store coupon and one shipping coupon on the same order",
    started: 3 * DAY + 303,
    took: 140,
    status: "completed",
    pulls: [
      ["checkout-api", 415],
      ["checkout-web", 204],
    ],
  },
  {
    name: "rate-limit-headers",
    project: "api",
    who: "dev",
    prompt: "Send the remaining request count in the rate limit headers",
    started: 4 * DAY,
    took: 82,
    status: "completed",
    pulls: [["api", 229]],
  },
  {
    name: "dark-mode-toggle",
    project: "web",
    who: "maya",
    prompt: "Add a dark mode switch to the account menu",
    started: 4 * DAY + 120,
    took: 12,
    status: "cancelled",
    stop: { path: ["prep", "plan", "design"], status: "cancelled" },
  },
];

const PLAN = `# Plan: retry a declined card once

From ticket **CHK-231** and the approved \`design.md\`. Two phases, one per repo, and a test phase.

## Overview

When the payment gateway declines a card, checkout shows an error at once. Many declines pass on a second try a moment later. This plan makes \`checkout-api\` retry the charge once, after a fixed wait of 2 seconds, before it reports the decline, and makes \`checkout-web\` show that it is trying again.

## Phase 1: retry in checkout-api

- Add \`retryDecline()\` to \`src/payments/charge.ts\`. It retries once and keeps the same idempotency key, so the customer is never charged twice.
- Retry on every decline code the gateway returns.
- Record both attempts on the payment, so support can see that a retry happened.

## Phase 2: “Trying again” in checkout-web

- Keep the Pay button disabled and show “Trying your card again” while the retry runs.
- Show the decline message only after the second attempt fails.

## Phase 3: tests

- Unit tests for one retry, no third attempt, and the shared idempotency key.
- One end-to-end test with the gateway's test card that declines once, then passes.

## What this plan leaves out

Retries for bank transfers and wallets. They decline for other reasons and need their own ticket.
`;

// What an agent draws on a terminal COLUMNS wide, greying what a tool answered: a line too long goes
// on at the left edge, after a space or a hyphen.
const drawScreen = (columns: number): string => {
  const wrap = (line: string): readonly string[] => {
    if (line.length <= columns) return [line];
    const cut = Math.max(line.lastIndexOf(" ", columns), line.lastIndexOf("-", columns - 1) + 1);
    const at = cut > 2 ? cut : columns;
    return [line.slice(0, at).trimEnd(), ...wrap(line.slice(at).trimStart())];
  };
  const lines = [
    "● Read(checkout-web/src/cards/SavedCardList.tsx)",
    "  └ Read 142 lines",
    "● Update(checkout-web/src/cards/useSavedCards.ts)",
    "  └ Updated with 14 additions and 6 removals",
    "● Bash(bun test src/cards)",
    "  └ 23 pass, 0 fail (1.84s)",
    "",
    "● The list now reads from the cache and fetches again only",
    "  when the customer changes. Three findings are fixed.",
    "  Last one: there is no test for an expired card.",
    "",
    "● Read(checkout-web/src/cards/expiry.ts)",
    "  └ Reading…",
    "",
  ];
  return lines
    .flatMap((line) =>
      line.startsWith("  └") ? wrap(line).map((part) => `\u001b[90m${part}\u001b[0m`) : wrap(line),
    )
    .join("\r\n");
};

const pullUrl = (repo: string, number: number): string =>
  `https://github.com/shop/${repo}/pull/${number}`;

// An event with the run's state, which is what records its pull requests for the Code tab.
const recordPulls = async (app: TestApp, run: WorkflowRun): Promise<void> => {
  const state = await app.storage.runs.readState(run.id);
  if (state === null) throw new Error(`run ${run.id} has no state`);
  const seq = state.lastEventSeq + 1;
  await app.storage.runs.appendEvent(run.id, {
    event: {
      schemaVersion: 1,
      seq,
      id: `e${seq}`,
      ts: ago(66),
      type: "custom.test.pr",
      source: "test",
      runId: run.id,
      payload: null,
    },
    state: { ...state, lastEventSeq: seq },
    expectedSeq: seq - 1,
  });
};

const pullRequestNode = (pulls: NonNullable<Sample["pulls"]>): NodeRun => ({
  nodeRunId: "n-pr",
  nodeType: "agent",
  status: "completed",
  startedAt: ago(70),
  completedAt: ago(66),
  artifacts: pulls.map(([repo, number]) => ({
    type: "pull-request",
    name: repo,
    url: pullUrl(repo, number),
  })),
  ...agentFields("visual-pr"),
});

// The last round of a run that failed in its QA loop, ENDED minutes ago, and the retro, which the task
// workflow writes whatever happened before it.
const withFailedRound = (
  nodeRuns: Record<string, NodeRun>,
  ended: number,
): Record<string, NodeRun> => {
  const { "qa-loop": loop, ...before } = nodeRuns;
  const { fix, qa } = loop?.nodes ?? {};
  if (loop === undefined || fix === undefined || qa === undefined) return nodeRuns;
  const nodes = {
    fix: {
      ...fix,
      startedAt: ago(ended + 12),
      completedAt: ago(ended + 5.6),
      summary: "Its check passed: typecheck, lint and tests.",
    },
    qa: { ...qa, startedAt: ago(ended + 5.5), completedAt: ago(ended + 0.6) },
  };
  const retro: NodeRun = {
    nodeRunId: "n-retro",
    nodeType: "agent",
    status: "completed",
    startedAt: ago(ended + 0.5),
    completedAt: ago(ended + 0.1),
    artifacts: [{ type: "retro", name: "retro", path: "artifacts/retro.md" }],
    ...agentFields("retro"),
  };
  return { ...before, "qa-loop": { ...loop, completedAt: ago(ended + 0.6), nodes }, retro };
};

// The task workflow's last group with the pull requests its pr step opened.
const withPulls = (
  nodeRuns: Record<string, NodeRun>,
  pulls: Sample["pulls"],
): Record<string, NodeRun> => {
  const { publish } = nodeRuns;
  if (pulls === undefined || publish === undefined) return nodeRuns;
  const nodes = { ...publish.nodes, pr: pullRequestNode(pulls) };
  return { ...nodeRuns, publish: { ...publish, nodes } };
};

// checkout holds two repositories.
const checkoutWorkspace = (path: string): State["workspace"] => {
  const at = { branch: "yok/work", baseBranch: "main", startSha: "main" };
  const repositories = Object.fromEntries(
    ["checkout-api", "checkout-web"].map((repo) => [repo, { path: join(path, repo), git: at }]),
  );
  return { type: "multi", path, repositories };
};

// A run whose agent has not named it yet, so it shows by its id.
const seedStarting = async (app: TestApp, user: string, cwd: string): Promise<void> => {
  const run = {
    id: "fix-pr-204",
    name: null,
    user,
    source: "pr-comment" as const,
    workflow: "pr-fix",
    workflowPath: workflowFile("pr-fix"),
    inputs: {
      prompt: `/yok fix the two review comments about empty coupon lists\n\nPull request: ${pullUrl("checkout-web", 204)}`,
    },
    createdAt: ago(1),
  };
  await addTestRun(app, { name: "fix-pr-204", project: "checkout", cwd, live: true, run });
};

const seedSample = async (
  app: TestApp,
  people: People,
  cwd: string,
  sample: Sample,
  extra: Partial<State> = {},
): Promise<WorkflowRun> => {
  const { name, project, workflow = "task", who = "asha", source = "cli", prompt } = sample;
  const { started, took, stop = null, blocker, status = "running" } = sample;
  const steps = withPulls(runSteps(FLOWS[workflow] ?? [], stop, started), sample.pulls);
  const nodeRuns = status === "failed" ? withFailedRound(steps, started - (took ?? 0)) : steps;
  // the files its steps have written, and the plan that waits
  const files = [...JSON.stringify(nodeRuns).matchAll(/"path":"(artifacts\/[^"]+)"/g)].map(
    ([, path = ""]) => [path, `# ${name}\n`] as const,
  );
  return addTestRun(app, {
    name,
    project,
    cwd,
    live: status === "running",
    run: {
      workflow,
      source,
      user: people[who],
      inputs: { prompt },
      createdAt: ago(started),
    },
    state: {
      nodeRuns,
      ...(project === "checkout" ? { workspace: checkoutWorkspace(runDirOf(cwd, name)) } : {}),
      status: blocker === undefined ? status : "blocked",
      blockers: blocker === undefined ? [] : [blocker],
      completedAt: took === undefined ? null : ago(started - took),
      ...extra,
    },
    files: {
      "workflow.yaml": readWorkflow(workflow),
      ...Object.fromEntries(files),
      "artifacts/plan.md": PLAN,
    },
  });
};

type DoneStep = Readonly<{ parents: string[]; nodeId: string; run: NodeRun }>;
const listDone = (nodes: State["nodeRuns"], parents: string[] = []): readonly DoneStep[] =>
  Object.entries(nodes)
    .filter(([nodeId]) => nodeId !== "review-loop")
    .flatMap(([nodeId, run]) => [
      ...(run.stage === undefined ? [] : [{ parents, nodeId, run }]),
      ...listDone(run.nodes ?? {}, [...parents, nodeId]),
    ]);

const SUMMARIES: Readonly<Record<string, string>> = {
  "ticket-fetcher": "CHK-240: save a card at checkout and pay with it next time",
  "create-workspace":
    "Two repositories, checkout-api and checkout-web, on the branch add-saved-cards",
  baseline: "All 412 tests pass before the change",
  design: "Keep the gateway's token for each card, never its number",
  planning: "Three phases: the API, the checkout page, then the tests",
  learn: "One new rule: card data never reaches the logs",
  implement: "All three phases are in, with 24 new tests",
};

// The run's log, which Activity is drawn from: the steps its state holds as done, then the review
// loop's first pass, which the state no longer holds, and the fix at hand.
const seedLog = async (app: TestApp, id: string): Promise<void> => {
  const state = await app.storage.runs.readState(id);
  if (state === null) throw new Error(`run ${id} has no state`);
  const inLoop = { nodeId: "code-review", nodeRunId: "n-review-1" };
  const parents = ["review-loop"];
  const loop = { nodeId: "review-loop", nodeRunId: "n-review-loop" };
  const done = listDone(state.nodeRuns).flatMap(({ parents, nodeId, run }, index) => {
    const step = { nodeId, nodeRunId: run.nodeRunId };
    const stage = run.stage ?? nodeId;
    const payload = { nodeType: "agent", ...(parents.length === 0 ? {} : { parents }) };
    return [
      {
        ...step,
        at: ago(61 - index * 5),
        type: "workflow.node.started",
        payload: { ...payload, ...agentFields(stage) },
      },
      {
        ...step,
        at: ago(57 - index * 5),
        type: "workflow.node.completed",
        payload: {
          ...payload,
          attempts: 1,
          summary: SUMMARIES[stage] ?? "",
          artifacts: run.artifacts,
        },
      },
    ];
  });
  const fix = { nodeId: "fix", nodeRunId: "n-fix" };
  const inRound = { nodeType: "agent", parents: ["review-loop", "fix-round"] };
  const rounds = [
    { ...loop, type: "workflow.node.started", payload: { nodeType: "loop" } },
    {
      ...inLoop,
      type: "workflow.node.started",
      payload: { nodeType: "agent", parents, ...agentFields("code-review") },
    },
    {
      ...inLoop,
      type: "workflow.node.completed",
      payload: {
        nodeType: "agent",
        parents,
        attempts: 1,
        summary: "changes requested, 4 findings",
        artifacts: [{ type: "review", name: "review", path: "artifacts/review.md" }],
      },
    },
    {
      ...loop,
      type: "workflow.node.iterated",
      payload: { nodeType: "loop", iteration: 2, output: {} },
    },
    { ...fix, type: "workflow.node.started", payload: { ...inRound, ...agentFields("fix") } },
    {
      ...fix,
      type: "workflow.node.progressed",
      payload: { text: "3 of 4 findings fixed, running the tests" },
    },
  ].map((event, index) => ({ ...event, at: ago(26 - index * 4) }));
  for (const [index, { at, ...event }] of [...done, ...rounds].entries()) {
    const seq = index + 1;
    const stored = await app.storage.runs.appendEvent(id, {
      event: {
        schemaVersion: 1,
        seq,
        id: `e${seq}`,
        ts: at,
        source: "workflow",
        runId: id,
        ...event,
      },
      state: { ...state, lastEventSeq: seq },
      expectedSeq: index,
    });
    if (stored.kind !== "stored") throw new Error(`${event.type} was not stored`);
  }
};

const seedApproval = async (app: TestApp, runId: string, userId: string): Promise<void> => {
  const { id: artifactId } = await app.storage.artifacts.ensureForPath(runId, "artifacts/plan.md");
  const approval = { artifactId, audience: "agent", kind: "approve", text: "Approved" } as const;
  await app.storage.comments.add(runId, [approval], { userId, runState: "running" });
};

type Talk = Readonly<{
  run: string;
  question: string;
  answer: string;
  // minutes ago; the answer came a minute later
  asked: number;
  place?: Pick<
    Parameters<TestApp["storage"]["comments"]["add"]>[1][number],
    "artifactId" | "anchor"
  >;
}>;

const seedAnswer = async (
  app: TestApp,
  userId: string,
  { run, question, answer, asked, place = { artifactId: null } }: Talk,
): Promise<void> => {
  const kind = place.artifactId === null ? "global" : "comment";
  const draft = { ...place, audience: "agent", kind, text: question } as const;
  // storage stamps what it stores with the clock
  setSystemTime(new Date(ago(asked)));
  const [stored] = await app.storage.comments.add(`r-${run}`, [draft], {
    userId,
    runState: "running",
  });
  if (stored === undefined) throw new Error(`the question on ${run} was not stored`);
  setSystemTime(new Date(ago(asked - 1)));
  await app.storage.comments.reply(`r-${run}`, stored.id, { status: "answered", text: answer });
  setSystemTime();
};

// ---- the two repositories behind gift-card-balance's pull requests

const TOTAL_TOP = Array.from({ length: 38 }, (_, i) => `// totals, line ${i + 1}`);
const SHIPPING = Array.from({ length: 12 }, (_, i) => `// shipping, line ${i + 1}`);
const TOTAL_BEFORE = [
  ...TOTAL_TOP,
  "export function orderTotal(order: Order): Totals {",
  "  const subtotal = sumLines(order.lines);",
  "  const shipping = shippingFor(order);",
  "  return { due: subtotal + shipping - order.discount };",
  "}",
  ...SHIPPING,
  "",
].join("\n");
const TOTAL_AFTER = [
  ...TOTAL_TOP,
  "export function orderTotal(order: Order): Totals {",
  "  const subtotal = sumLines(order.lines);",
  "  const shipping = shippingFor(order);",
  "  const due = subtotal + shipping - order.discount;",
  "  const balance = order.giftCard?.balance ?? 0;",
  "  const giftCard = Math.min(balance, due);",
  "  return { due, giftCard, toPay: due - giftCard };",
  "}",
  ...SHIPPING,
  "export function applyGiftCard(order: Order, code: string) {",
  "  const card = findGiftCard(code);",
  "  if (!card?.balance) throw new GiftCardError(code);",
  "  return { ...order, giftCard: card };",
  "}",
  "",
].join("\n");
const repeated = (count: number, words: string): string =>
  Array.from({ length: count }, (_, i) => `export const ${words}${i + 1} = ${i + 1};\n`).join("");

const addRepository = (
  name: string,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
) => {
  const { clone } = gitOrigin(name, before, { "unrelated.md": "on another branch\n" });
  const path = join(clone, ".worktrees", "gift-card-balance");
  git(clone, "worktree", "add", "-q", "-b", "yok/gift-card-balance", path, "origin/main");
  writeTree(path, after);
  git(path, "add", "-A");
  git(path, "commit", "-qm", "Gift card balance");
  git(path, "push", "-q", "origin", "yok/gift-card-balance");
  return {
    path,
    head: git(path, "rev-parse", "HEAD"),
    git: { branch: "yok/gift-card-balance", baseBranch: "main", startSha: "main" },
  };
};

const giftCardRepositories = () => ({
  "checkout-api": addRepository(
    "checkout-api",
    {
      "src/orders/total.ts": TOTAL_BEFORE,
      "src/orders/types.ts": repeated(12, "type"),
      "src/routes/checkout.ts": repeated(6, "route"),
    },
    {
      "src/giftcards/balance.ts": repeated(40, "balance"),
      "src/giftcards/balance.test.ts": repeated(30, "balanceTest"),
      "src/giftcards/redeem.ts": repeated(20, "redeem"),
      "src/orders/total.ts": TOTAL_AFTER,
      "src/orders/types.ts": repeated(4, "type"),
      "src/routes/checkout.ts": repeated(22, "route"),
      "docs/checkout-api.md": "# Checkout API\n\nGift cards pay part of an order.\n",
    },
  ),
  "checkout-web": addRepository(
    "checkout-web",
    { "src/checkout/Total.tsx": repeated(20, "total") },
    { "src/checkout/Total.tsx": repeated(34, "total") },
  ),
});

const showGitHub = (repositories: ReturnType<typeof giftCardRepositories>): IPullRequests => {
  const { "checkout-api": api, "checkout-web": web } = repositories;
  const pull = (repo: string, number: number, title: string, head: string) => ({
    repo: `shop/${repo}`,
    number,
    url: pullUrl(repo, number),
    state: "open" as const,
    title,
    body: "",
    branch: "yok/gift-card-balance",
    base: "main",
    head,
    draft: false,
    fromFork: false,
    author: "asha-rao",
  });
  // seconds a check took, or null while it runs
  const checks = (took: Readonly<Record<string, number | null>>): readonly PRCheck[] =>
    Object.entries(took).map(([name, seconds]) => ({
      name,
      state: seconds === null ? "pending" : "passed",
      url: null,
      tookMs: seconds === null ? null : seconds * 1000,
    }));
  const apiUrl = pullUrl("checkout-api", 418);
  const checksOf = (url: string): readonly PRCheck[] =>
    url === apiUrl
      ? checks({
          typecheck: 48,
          lint: 22,
          "unit tests": 130,
          "integration tests": 271,
          build: 65,
          coverage: 35,
        })
      : checks({ typecheck: 48, lint: 22, "unit tests": 95, build: null, e2e: null });
  return {
    ...fakePullRequests([
      pull("checkout-api", 418, "Add gift card balance to order totals", api.head),
      pull("checkout-web", 207, "Show and apply gift card balance at checkout", web.head),
    ]),
    checks: async (url) => ({ ok: true, value: checksOf(url) }),
    status: async (url) => ({
      ok: true,
      value: { state: "open", draft: false, merge: "ready", checks: checksOf(url) },
    }),
    discussion: async (url) => ({
      ok: true,
      value: {
        comments: [],
        reviews: [],
        threads:
          url === apiUrl
            ? [
                {
                  id: "PRRT_1",
                  path: "src/orders/total.ts",
                  line: 44,
                  startLine: null,
                  originalLine: 44,
                  side: "new",
                  onFile: false,
                  originalCommit: api.head,
                  diffHunk: "",
                  outdated: false,
                  resolved: false,
                  comments: [
                    {
                      id: "11",
                      author: "dev",
                      trusted: true,
                      byYok: false,
                      body: "Can `due` go below zero when the discount is larger than the subtotal? Then `Math.min` hands back a negative gift card amount.",
                      url: `${apiUrl}#discussion_r11`,
                      createdAt: ago(26),
                    },
                  ],
                },
              ]
            : [],
      },
    }),
  };
};

// ---- the server every page but the empty Home opens on

const SMALL = "claude-sonnet-5-5";
const BIG = "claude-opus-5-5";

const withLastWords = (
  nodeRuns: Record<string, NodeRun>,
  summary: string,
): Record<string, NodeRun> => {
  const last = Object.entries(nodeRuns).at(-1);
  if (last === undefined) return nodeRuns;
  const [id, run] = last;
  return { ...nodeRuns, [id]: { ...run, summary } };
};

const seedSchedules = async (
  app: TestApp,
  folders: Readonly<Record<Sample["project"], string>>,
): Promise<void> => {
  const schedules = [
    {
      name: "dependency-updates",
      project: "web",
      cron: "0 10 * * 1",
      last: "running",
      prompt: "Update our dependencies to their newest minor and patch versions",
    },
    { name: "dependency-updates", project: "api", cron: "30 10 * * 1", last: null, prompt: "" },
    {
      name: "morning-digest",
      project: "api",
      cron: "0 9 * * 1-5",
      last: "completed",
      ran: { started: 66, took: 3 },
      cameTo: "Posted to Slack",
      prompt: "Sum up yesterday's merged changes for the team",
    },
    {
      name: "nightly-e2e",
      project: "checkout",
      cron: "30 1 * * 1-5",
      last: "completed",
      ran: { started: 516, took: 26 },
      cameTo: "All tests passed",
      prompt: "Run the slow end-to-end tests and explain any failure",
    },
  ] as const;
  const timezone = "Asia/Kolkata";
  for (const schedule of schedules) {
    const { name, project, cron, last, prompt } = schedule;
    const next = new Cron(cron, { timezone, paused: true }).nextRun(new Date(NOW));
    if (next === null) throw new Error(`${cron} never fires`);
    const cwd = folders[project];
    const saved = await app.storage.triggers.save({
      name,
      project,
      workflow: join(cwd, `${name}.yaml`),
      config: null,
      cron,
      timezone,
      nextFireAt: next.toISOString(),
    });
    if (!saved.ok) throw new Error(`${name} was not saved`);
    if (last === null) continue;
    const isLive = last === "running";
    const { started, took } = "ran" in schedule ? schedule.ran : { started: 6, took: 0 };
    const run = await addTestRun(app, {
      name: `${name}-dec-14`,
      project,
      cwd,
      live: isLive,
      run: {
        workflow: name,
        source: "trigger",
        inputs: { prompt },
        createdAt: ago(started),
      },
      state: {
        status: last,
        completedAt: isLive ? null : ago(started - took),
        nodeRuns: isLive
          ? runSteps(FLOWS.quick ?? [], { path: ["implement"], status: "running" }, started)
          : withLastWords(
              runSteps(FLOWS.quick ?? [], null, started),
              "cameTo" in schedule ? schedule.cameTo : "",
            ),
      },
      files: { "workflow.yaml": readWorkflow("quick") },
    });
    await app.storage.triggers.appendFire({
      triggerId: saved.value.id,
      slot: run.createdAt,
      status: "started",
      runId: run.id,
      runName: `${name}-dec-14`,
      at: run.createdAt,
    });
  }
};

const seedPeople = async (app: TestApp): Promise<People> => {
  const token = "gho_sample";
  const asha = await seedUser(app.storage, {
    name: "Asha Rao",
    github: { id: 1, login: "asha-rao", token },
    slack: "U0ASHA",
  });
  await app.storage.users.createToken(asha, "CLI on asha-mbp", "hash-1");
  await app.storage.users.createToken(asha, "github actions", "hash-2");
  return {
    asha,
    maya: await seedUser(app.storage, { name: "Maya", github: { id: 2, login: "maya" } }),
    dev: await seedUser(app.storage, { name: "Dev", github: { id: 3, login: "dev" } }),
  };
};

const startShowcase = async (
  columns: number,
): Promise<Readonly<{ app: TestApp; asha: string }>> => {
  const repositories = giftCardRepositories();
  const app = await startTestApp({
    gated: true,
    gitHost: showGitHub(repositories),
    screen: drawScreen(columns),
  });
  const people = await seedPeople(app);
  const folders = {
    checkout: await addTestProject(app, "checkout"),
    web: await addTestProject(app, "web"),
    api: await addTestProject(app, "api"),
  };
  for (const sample of SAMPLES) {
    const cwd = folders[sample.project];
    const isGiftCard = sample.name === "gift-card-balance";
    const workspace = {
      type: "multi" as const,
      path: runDirOf(cwd, sample.name),
      repositories: {
        "checkout-api": {
          path: repositories["checkout-api"].path,
          git: repositories["checkout-api"].git,
        },
        "checkout-web": {
          path: repositories["checkout-web"].path,
          git: repositories["checkout-web"].git,
        },
      },
    };
    const run = await seedSample(app, people, cwd, sample, isGiftCard ? { workspace } : {});
    if (isGiftCard) await recordPulls(app, run);
  }
  await seedStarting(app, people.dev, folders.checkout);
  await seedLog(app, "r-add-saved-cards");
  await seedApproval(app, "r-add-saved-cards", people.asha);
  await seedSchedules(app, folders);
  await addTestSession(app, "add-saved-cards", 6.84, [["agent", "Fixing the three findings."]]);
  await addTestSession(app, "checkout-retry-bug", 1.92, [["agent", "The plan is ready."]]);
  await addTestSession(app, "gift-card-balance", 9.4, [["agent", "Both pull requests are open."]]);
  const working = Array.from(
    { length: 46 },
    (_, index) => ["agent", `Working on the refund email, note ${index + 1}.`] as const,
  );
  const refundLog = [
    ...working,
    ["agent", "Fix for round 4 is in: the refund amount now comes from refund.amount. Tests pass."],
    ["harness", "QA round 4 of 4. Verify the fixes from round 3 against the task."],
    ["agent", "Starting the stack and running the partial refund flow again."],
    [
      "agent",
      "The email template still reads order.total. Round 3 fixed the amount in the API response, not in the template. QA status is FAIL, with 1 bug open.",
    ],
  ] as const;
  await addTestSession(app, "refund-emails", 11.2, refundLog, {
    calls: [
      {
        after: working.length,
        command: "bun test src/refunds",
        output: "31 pass, 0 fail (2.02s)",
        ok: true,
      },
      {
        after: working.length + 2,
        command: "docker compose up -d",
        output: "5 services started",
        ok: true,
      },
      {
        after: working.length + 2,
        command: "bun run e2e refunds/partial.spec.ts",
        output: "1 failed: expected email amount $12.50, received $40.00",
        ok: false,
      },
    ],
    subagents: [
      { name: "Baseline", model: SMALL, seconds: 171, calls: 14, tokens: 61_000 },
      { name: "Learn", model: SMALL, seconds: 44, calls: 6, tokens: 24_000 },
      { name: "Implement", model: BIG, seconds: 1450, calls: 96, tokens: 580_000 },
      { name: "Code review, round 1", model: BIG, seconds: 460, calls: 31, tokens: 173_000 },
      { name: "Fix, QA round 2", model: BIG, seconds: 440, calls: 38, tokens: 236_000 },
      { name: "Fix, QA round 3", model: BIG, seconds: 365, calls: 29, tokens: 193_000 },
      { name: "Fix, QA round 4", model: BIG, seconds: 312, calls: 24, tokens: 166_000 },
      { name: "Retro", model: BIG, seconds: 190, calls: 17, tokens: 113_000 },
    ],
    // the run's own day: it began with the run and ended with it
    began: 3 * DAY,
    every: 106 / (refundLog.length - 1),
    now: NOW,
    lasted: 107,
  });
  for (const ended of ["s-gift-card-balance", "s-refund-emails"]) await app.sessions.end(ended);
  const pulls = await app.storage.artifacts.list("r-gift-card-balance");
  const pull = pulls.find(({ url }) => url === pullUrl("checkout-api", 418));
  if (pull === undefined) throw new Error("the gift card run has no pull request");
  const talks: readonly Talk[] = [
    {
      run: "add-saved-cards",
      question: "Why does this need a new column?",
      answer:
        "Each customer picks one default card. The gateway does not store that choice, so checkout-api keeps it.",
      asked: 14,
    },
    {
      run: "refund-emails",
      question: "Why did round 3 not fix it?",
      answer:
        "Round 3 changed the amount in the API response. The email template reads order.total, so it still shows the full amount.",
      asked: 3 * DAY - 119,
    },
    {
      run: "gift-card-balance",
      question: "Can a gift card be used twice on one order?",
      answer: "No. redeem() locks the card row first, and a second use gets GiftCardError.",
      asked: 35,
      place: {
        artifactId: pull.id,
        anchor: {
          repo: "checkout-api",
          path: "src/giftcards/redeem.ts",
          commit: repositories["checkout-api"].head,
          side: "new",
          startLine: 18,
          endLine: 18,
          snippet: "export const redeem18 = 18;",
        },
      },
    },
  ];
  for (const talk of talks) await seedAnswer(app, people.asha, talk);
  return { app, asha: people.asha };
};

const FRAMES = [
  "home",
  "home-light",
  "home-empty",
  "runs",
  "run-live",
  "run-terminal",
  "run-plan-approval",
  "run-failed",
  "run-code-and-pr",
  "automations",
  "integrations",
  "settings",
] as const;
type Frame = (typeof FRAMES)[number];

describe.each([
  ["desktop", { width: 1440, height: 900 }, 64],
  ["phone", { width: 390, height: 844 }, 38],
] as const)("the design frames, %s", (_label, viewport, columns) => {
  let app: TestApp;
  let asha = "";

  beforeAll(async () => {
    if (!FRAMES.some(isFrameWanted)) return;
    ({ app, asha } = await startShowcase(columns));
  }, 60_000);
  afterAll(async () => {
    stopDeliveries();
    await app?.stop();
  });
  beforeEach(async () => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: "dark" });
  });

  const section = (frame: Frame, open: () => Promise<void>, keepsWindow = false): void =>
    test.skipIf(!isFrameWanted(frame))(
      `section ${frame}`,
      async () => {
        await app.signIn(asha);
        await open();
        await capture(frame, keepsWindow);
      },
      60_000,
    );

  section("home", () => homePage.open(app.origin));

  section("home-light", async () => {
    await page.emulateMedia({ colorScheme: "light" });
    await homePage.open(app.origin);
  });

  test.skipIf(!isFrameWanted("home-empty"))(
    "section home-empty",
    async () => {
      const empty = await startTestApp({ gated: true });
      try {
        for (const project of ["checkout", "web", "api"]) await addTestProject(empty, project);
        await empty.signIn((await seedPeople(empty)).asha);
        await homePage.open(empty.origin);
        await homePage.workflowCards().first().waitFor();
        await capture("home-empty");
      } finally {
        await empty.stop();
      }
    },
    60_000,
  );

  section("runs", () => runsPage.open(app.origin));

  section("run-live", async () => {
    await runPage.open(app.origin, "r-add-saved-cards");
    await runPage.openTab("Activity");
    await agentPanel.card("Why does this need a new column?").waitFor();
  });

  section("run-terminal", async () => {
    await runPage.open(app.origin, "r-add-saved-cards");
    await runPage.openTab("Terminal");
    await runPage.terminalReads("Reading…");
    // a blinking cursor is in one picture and not in the next
    await page.evaluate("window.yokTerminal.options.cursorBlink = false");
  });

  section("run-plan-approval", async () => {
    await runPage.open(app.origin, "r-checkout-retry-bug", "#artifacts/plan.md");
    await filePage.isOpen("plan.md");
    await filePage.select("after a fixed wait of 2 seconds");
    await filePage.comment(
      "Use the gateway's Retry-After header when it sends one. Keep 2 seconds only as the fallback.",
    );
    const { comments } = app.storage;
    const sent = (await comments.list("r-checkout-retry-bug")).at(-1);
    if (sent === undefined) throw new Error("the comment was not stored");
    const text = "Agreed. I will change phase 1 to read Retry-After first and update plan.md.";
    await comments.reply("r-checkout-retry-bug", sent.id, { status: "answered", text });
    await agentPanel.card("Agreed. I will change phase 1").waitFor();
    await filePage.select("every decline code the gateway returns");
    await filePage.comment("Only soft declines. Never retry insufficient_funds or stolen_card.");
  });

  section("run-failed", async () => {
    await runPage.open(app.origin, "r-refund-emails");
    await runPage.openTab("Sessions");
    await runPage.sessionReads("QA status is FAIL");
  });

  const openTotals = async (): Promise<void> => {
    await runPage.open(app.origin, "r-gift-card-balance");
    await runPage.openTab("Code");
    await codeTab.card("checkout-web").filter({ hasText: "2 running" }).waitFor();
    await codeTab.openCode();
    // a phone has no pane that shows the picked file alone, so the others are folded
    if (viewport.width < 760) await codeTab.foldFiles();
    await codeTab.openFile("src/orders/total.ts");
    if (viewport.width > 760) {
      // the pane is the window less its margins, and ends where the picked file does
      const box = await codeTab.code("src/orders/total.ts").boundingBox();
      await page.setViewportSize({ ...viewport, height: Math.ceil(box?.height ?? 0) + 48 });
      await codeTab.openFile("src/orders/total.ts");
    }
    await codeTab.mark("").waitFor();
  };
  section("run-code-and-pr", openTotals, true);

  section("automations", () => automationsPage.open(app.origin));

  for (const name of ["integrations", "settings"] as const) {
    section(name, async () => {
      await page.goto(`${app.origin}/${name}`);
      await page.getByRole("heading", { level: 1 }).waitFor();
    });
  }
});

describe("the design frames of a question from the agent", () => {
  const RELOAD = {
    question: "What should a reload do after a comment's link has opened?",
    header: "Reload",
    options: ["Open the comment again (Recommended)", "Open the tab or file only"],
    descriptions: [
      "The address keeps naming the comment until you move to another place.",
      "The address changes to the file as soon as the comment is open.",
    ],
  };
  const KINDS = {
    question: "Which kinds of comment should have a link?",
    header: "Comments",
    options: ["Yok comments", "GitHub review threads", "Whole pull request comments"],
    descriptions: [
      "Written in the panel, for the agent or the team.",
      "On lines of a pull request.",
      "They have no line to go to.",
    ],
    multiSelect: true,
  };
  const ICON = {
    question: "Where should the link button stand?",
    header: "Icon",
    options: ["Before Open large (Recommended)", "In a menu"],
    descriptions: [
      "The arrow stays at the edge, like the bar under the list.",
      "One more press, and room for later actions.",
    ],
  };
  const DESKTOP = { width: 900, height: 760 };

  // Runs SHOOT on the page of a run whose agent asked QUESTIONS 4 minutes ago.
  const withQuestion = async (
    questions: JsonValue,
    hash: string,
    shoot: (app: TestApp, run: WorkflowRun) => Promise<void>,
  ): Promise<void> => {
    const app = await startTestApp();
    try {
      const cwd = await addTestProject(app, "yok");
      // storage stamps what it stores with the clock
      setSystemTime(new Date(Date.now() - 4 * MINUTE));
      const name = "sticky-thread-header";
      const run = await addTestRun(app, { name, project: "yok", cwd, live: true });
      await emitOn(app, run, "workflow.node.started", { nodeType: "agent" }, "implement");
      await askQuestion(app, run, { toolUseId: "t1", questions });
      setSystemTime();
      await page.setViewportSize(DESKTOP);
      await runPage.open(app.origin, run.id, hash);
      await shoot(app, run);
    } finally {
      setSystemTime();
      stopDeliveries();
      await app.stop();
    }
  };

  const pickTwo = async (): Promise<void> => {
    await questionForm.choice("Open the comment again").check();
    await questionForm.main().click();
    await questionForm.choice("Yok comments").check();
    await questionForm.choice("Something else").check();
    await questionForm.ownWords().fill("Links in Slack");
  };

  test.skipIf(!["several", "several-phone-dark"].some(isFrameWanted))(
    "section overview-question",
    () =>
      withQuestion([RELOAD, KINDS, ICON], "", async () => {
        await pickTwo();
        if (isFrameWanted("several")) await capture("several");
        if (!isFrameWanted("several-phone-dark")) return;
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({ colorScheme: "dark" });
        // a picture leaves the page's panes at the height they had in it
        await runPage.reload();
        await pickTwo();
        await questionForm.main().click();
        await questionForm.choice("Before Open large").check();
        await capture("several-phone-dark");
      }),
    60_000,
  );

  test.skipIf(!isFrameWanted("one"))(
    "section overview-one-question",
    () =>
      withQuestion([RELOAD], "", async () => {
        await questionForm.self().waitFor();
        await capture("one");
      }),
    60_000,
  );

  test.skipIf(!isFrameWanted("other-tab"))(
    "section activity-question",
    () =>
      withQuestion([RELOAD, KINDS, ICON], "#activity", async () => {
        await runPage.needs().waitFor();
        await capture("other-tab");
      }),
    60_000,
  );

  test.skipIf(!isFrameWanted("just-answered"))(
    "section overview-answered",
    () =>
      withQuestion([RELOAD], "", async (app, run) => {
        const answers = [{ question: RELOAD.question, answer: "Open the tab or file only" }];
        await questionForm.self().waitFor();
        await answerQuestion(app, run, { toolUseId: "t1", answers });
        await runPage.justAnswered().waitFor();
        await capture("just-answered");
      }),
    60_000,
  );
});

describe("the design frames of the Code tab", () => {
  const REPO = join(import.meta.dir, "../../..");
  const PULL = "https://github.com/shop/yok/pull/196";
  const CARD = "packages/server/src/comment-card.ts";
  const TERMINAL = "packages/server/src/terminal.ts";
  // the lines of CARD the run added
  const ADDED = [
    "// the box is gone, its comment sent or not",
    "closed?: () => void;",
    "parts.closed?.();",
  ];

  // yok's own files, as the frames show them
  const readFolder = (folder: string): readonly (readonly [string, string])[] =>
    readdirSync(join(REPO, folder), { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(ts|md|html|css|conf)$/.test(entry.name))
      .map(({ name }) => [`${folder}/${name}`, readFileSync(join(REPO, folder, name), "utf8")]);

  const without = (text: string, first: number, count: number): string =>
    text.split("\n").toSpliced(first, count).join("\n");
  const withLines = (text: string, at: number, ...lines: readonly string[]): string =>
    text
      .split("\n")
      .toSpliced(at, 0, ...lines)
      .join("\n");

  // A run that changed five files of yok; with HAS_PULL they are its pull request, and its worktree has
  // since edited one more file, added one, removed one and put one back.
  const openCode = async (
    hasPull: boolean,
  ): Promise<Readonly<{ app: TestApp; run: WorkflowRun }>> => {
    const files = Object.fromEntries(
      ["packages/server/src", "packages/core/src/agents", "scripts", "docs/site"].flatMap(
        readFolder,
      ),
    );
    const read = (path: string): string => files[path] ?? "";
    const card = read(CARD);
    const cardLines = card.split("\n");
    const cardBefore = cardLines.filter((line) => !ADDED.includes(line.trim())).join("\n");
    const { clone } = gitOrigin(
      "yok",
      { ...files, [CARD]: cardBefore },
      { "unrelated.md": "on another branch\n" },
    );
    const path = join(clone, ".worktrees", "clear-line-mark");
    git(clone, "worktree", "add", "-q", "-b", "yok/clear-line-mark", path, "origin/main");
    const browser = "packages/server/src/test-browser.ts";
    writeTree(path, {
      [CARD]: card,
      "packages/server/src/pr-threads.ts": without(
        read("packages/server/src/pr-threads.ts"),
        10,
        16,
      ),
      [browser]: withLines(read(browser), 30, "// one", "// two"),
      "packages/server/src/pr-threads.test.ts": without(
        read("packages/server/src/pr-threads.test.ts"),
        20,
        1,
      ),
      "docs/site/comment-and-approve.md": withLines(
        read("docs/site/comment-and-approve.md"),
        12,
        "Press **+** beside a line to comment on it.",
      ),
    });
    const discussed = cardLines.findIndex((line) => line.trim() === ADDED[1]) + 1;
    const head = commitAll(path, "Clear the mark of a line once its box closes");
    git(path, "push", "-q", "origin", "yok/clear-line-mark");
    const said = (id: string, author: string, body: string, minutes: number) => ({
      id,
      author,
      trusted: true,
      byYok: false,
      body,
      url: `${PULL}#discussion_r${id}`,
      createdAt: ago(minutes),
    });
    const pull = {
      repo: "shop/yok",
      number: 196,
      url: PULL,
      state: "open" as const,
      title: "Clear the mark of a line once its box closes",
      body: "",
      branch: "yok/clear-line-mark",
      base: "main",
      head,
      draft: false,
      fromFork: false,
      author: "asha-rao",
    };
    const checks: readonly PRCheck[] = ["typecheck", "lint", "tests"].map((name) => ({
      name,
      state: "passed",
      url: null,
      tookMs: null,
    }));
    const gitHost: IPullRequests = {
      ...fakePullRequests([pull]),
      checks: async () => ({ ok: true, value: checks }),
      status: async () => ({
        ok: true,
        value: { state: "open", draft: false, merge: "ready", checks },
      }),
      discussion: async () => ({
        ok: true,
        value: {
          comments: [],
          reviews: [],
          threads: [
            {
              id: "PRRT_1",
              path: CARD,
              line: discussed,
              startLine: null,
              originalLine: discussed,
              side: "new",
              onFile: false,
              originalCommit: head,
              diffHunk: "",
              outdated: false,
              resolved: false,
              comments: [
                said("1", "Asha", "Is it called when the post fails?", 30),
                said("2", "Dev", "No, the box stays open then.", 20),
              ],
            },
          ],
        },
      }),
    };
    const app = await startTestApp({ gitHost });
    const cwd = await addTestProject(app, "yok");
    const at = { branch: "yok/clear-line-mark", baseBranch: "main", startSha: "main" };
    const run = await addTestRun(app, {
      name: "clear-line-mark",
      project: "yok",
      cwd,
      live: true,
      state: {
        workspace: {
          type: "multi",
          path: runDirOf(cwd, "clear-line-mark"),
          repositories: { yok: { path, git: at } },
        },
      },
    });
    if (!hasPull) return { app, run };
    const artifacts = [{ type: "pull-request", name: "yok", url: PULL }];
    await emitOn(app, run, "workflow.node.started", { nodeType: "exec" }, "pr");
    await emitOn(
      app,
      run,
      "workflow.node.completed",
      { nodeType: "exec", attempts: 1, artifacts },
      "pr",
    );
    writeTree(path, {
      [CARD]: card.replace("parts.closed?.();", "parts.closed?.();\n    document.body.focus();"),
      "packages/server/src/not-pushed.ts":
        "export const NOT_PUSHED = true;\nexport const HERE = 1;\n",
      "packages/server/src/highlight-worker.ts": null,
      [browser]: read(browser),
    });
    return { app, run };
  };

  // Opens HASH of that run's code and leaves the page as SHOW does. A picture keeps the window, whose
  // panes each scroll alone.
  const section = (frame: string, hash: string, show: () => Promise<void>, hasPull = false): void =>
    test.skipIf(!isFrameWanted(frame))(
      `section ${frame}`,
      async () => {
        const { app, run } = await openCode(hasPull);
        try {
          await page.setViewportSize({ width: 1440, height: 900 });
          await page.emulateMedia({ colorScheme: "dark" });
          await runPage.open(app.origin, run.id, `#code/yok/files${hash}`);
          await show();
          await codeTab.rests();
          await capture(frame, true);
        } finally {
          stopDeliveries();
          await app.stop();
        }
      },
      60_000,
    );

  // the reader scrolled to the file: pressing its name would mark it in the list
  section("mockup-changes", "", () =>
    codeTab.code(CARD).evaluate((box) => box.scrollIntoView({ block: "start" })),
  );

  section("mockup-whole", "", async () => {
    await codeTab.openFile(CARD);
    await codeTab.fileTab(CARD, "Whole file").click();
    await codeTab.row(codeTab.code(CARD), 1).waitFor();
    await codeTab.rests();
    // near the first change, whose line is drawn only then
    await codeTab.scrollTo((await codeTab.scrollTop()) + 5900);
    const change = codeTab.row(codeTab.code(CARD), 261);
    await change.evaluate((row) => row.scrollIntoView({ block: "center" }));
  });

  section("mockup-all", `/${TERMINAL}`, () => codeTab.row(codeTab.opened(), 1).waitFor());

  section("mockup-search", "", async () => {
    await codeTab.searchBox().fill("tmux");
    await codeTab.foundLine(TERMINAL).first().click();
    await codeTab.openedHeader().waitFor();
    // the press scrolled the results to that line
    await codeTab
      .foundNames()
      .first()
      .evaluate((name) => name.scrollIntoView({ block: "end" }));
  });

  section("mockup-ask", `/${TERMINAL}`, () => codeTab.pressPlus(codeTab.opened(), 12));

  section(
    "mockup-pull",
    "",
    async () => {
      await codeTab.pushLine().filter({ hasText: "4 files here are not pushed" }).waitFor();
      await codeTab.openFile(CARD);
      await codeTab.mark("Asha").waitFor();
    },
    true,
  );
});
