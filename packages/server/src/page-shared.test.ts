import { describe, expect, test } from "bun:test";
import type { Blocker, PRCheck, PRStatus } from "@yok/sdk";
import { resolvePolicies } from "@yok/sdk/internal";
import type { RunStatus, RunSummary, StartedBy, Step } from "./overview.ts";
import {
  buildFileTree,
  classifyRun,
  countDone,
  describeActivity,
  describeBlocker,
  describeChecks,
  describeCron,
  describeHeadline,
  describeProject,
  describePullRequest,
  describeRefusal,
  describeRound,
  describeShown,
  describeSource,
  describeStatus,
  describeStepNote,
  describeSteps,
  describeStopReason,
  type FileTree,
  filterRuns,
  firstName,
  formatAgo,
  formatClock,
  formatDay,
  formatElapsed,
  formatFullMoment,
  formatMoment,
  formatStart,
  formatZoned,
  humanizeStep,
  isLinkFor,
  isMine,
  labelRun,
  listPeople,
  listStepEnds,
  listTreeFiles,
  nameStep,
  orderWaiting,
  orderWorkflows,
  orderWorking,
  type RunFilter,
  type RunState,
  readBlockerError,
  relaunchCommand,
  stepCells,
  sumCosts,
} from "./page-shared.ts";

test("changed files stand in one tree, each folder in its parent, the most changed lines first and by path on a tie", () => {
  const file = (path: string, additions: number, deletions = 0) => ({ path, additions, deletions });
  const files = [
    file("README.md", 1),
    file("docs/api.md", 12),
    file("src/orders/total.ts", 31, 18),
    file("src/orders/types.ts", 6, 12),
    file("src/cards/b.ts", 40),
    file("src/cards/a.ts", 40),
    file("packages/server/src/app.ts", 2),
    file("packages/server/src/run.ts", 1),
  ];
  const draw = ({ name, folders, files: held }: FileTree<{ path: string }>): readonly unknown[] => [
    name,
    ...folders.map(draw),
    ...held.map(({ path }) => path.split("/").at(-1)),
  ];

  const tree = buildFileTree(files);

  expect(draw(tree)).toEqual([
    "",
    ["src/", ["cards/", "a.ts", "b.ts"], ["orders/", "total.ts", "types.ts"]],
    ["docs/", "api.md"],
    ["packages/server/src/", "app.ts", "run.ts"],
    "README.md",
  ]);
  expect(tree.folders.map(({ path }) => path)).toEqual(["src/", "docs/", "packages/server/src/"]);
  expect(listTreeFiles(tree).map(({ path }) => path)).toEqual([
    "src/cards/a.ts",
    "src/cards/b.ts",
    "src/orders/total.ts",
    "src/orders/types.ts",
    "docs/api.md",
    "packages/server/src/app.ts",
    "packages/server/src/run.ts",
    "README.md",
  ]);
});

const since = "2026-12-14T10:00:00.000Z";
// 14:30 on the clock of whoever runs the tests
const resumeAt = new Date(2026, 11, 14, 14, 30).toISOString();

const BLOCKERS: Readonly<Record<Blocker["reason"], Blocker>> = {
  approval: { reason: "approval", since, details: { nodeRunId: "n", file: "artifacts/plan.md" } },
  question: {
    reason: "question",
    since,
    details: { questions: [{ question: "Keep the filters?", options: [] }] },
  },
  stuck: { reason: "stuck", since, details: { message: null } },
  "agent-error": { reason: "agent-error", since, details: { error: "crash", message: "exit 1" } },
  "usage-limit": { reason: "usage-limit", since, details: { resumeAt } },
  "api-error": { reason: "api-error", since, details: { error: "529", resumeAt } },
};

const RUN: RunSummary = {
  id: "r-0",
  name: null,
  workflow: "task",
  project: "shop",
  folder: "checkout",
  cwd: "/code/checkout",
  prompt: null,
  status: "running",
  steps: { done: 0, total: null, stoppedAt: null },
  repositories: [],
  result: null,
  current: null,
  agent: null,
  tier: null,
  model: null,
  blocker: null,
  startedAt: since,
  completedAt: null,
  pr: null,
  pullRequests: [],
  source: "cli",
  round: null,
  policies: resolvePolicies({}),
  startedBy: null,
};

describe("classifyRun", () => {
  test.each([
    ["approval", "needs"],
    ["question", "needs"],
    ["stuck", "needs"],
    ["agent-error", "needs"],
    ["usage-limit", "paused"],
    ["api-error", "paused"],
  ] as const)("SC5: a run blocked by %s is %s", (reason, state) => {
    expect(classifyRun({ status: "blocked", blocker: BLOCKERS[reason] })).toBe(state);
  });

  test("SC5: a run that is not blocked never needs a person, and one whose agent or folder is gone reads failed", () => {
    const states: Readonly<Record<Exclude<RunStatus, "blocked">, RunState>> = {
      starting: "starting",
      running: "running",
      completed: "done",
      failed: "failed",
      cancelled: "cancelled",
      gone: "failed",
      missing: "failed",
      unreadable: "failed",
    };
    for (const [status, state] of Object.entries(states)) {
      expect([status, classifyRun({ status: status as RunStatus, blocker: null })]).toEqual([
        status,
        state,
      ]);
    }
  });
});

describe("isMine", () => {
  test("SC5: signed in as u_1 only u_1's run is mine, and with no sign-in every run is", () => {
    const startedBy = (user: string): StartedBy => ({
      user,
      name: user,
      login: null,
      githubId: null,
      email: null,
    });
    const runs = [
      { startedBy: startedBy("u_1") },
      { startedBy: startedBy("u_2") },
      { startedBy: null },
    ];

    expect(runs.map((run) => isMine(run, "u_1"))).toEqual([true, false, false]);
    expect(runs.map((run) => isMine(run, null))).toEqual([true, true, true]);
  });
});

describe("filterRuns", () => {
  const asha: StartedBy = {
    user: "u_asha",
    name: "Asha Rao",
    login: "asha-gh",
    githubId: 42,
    email: "asha@example.com",
  };
  const maya: StartedBy = { ...asha, user: "u_maya", name: "Maya", login: "mk", email: null };
  const blocked = (reason: Blocker["reason"]) =>
    ({ status: "blocked", blocker: BLOCKERS[reason] }) as const;
  const runs: readonly RunSummary[] = [
    { ...RUN, id: "starting", status: "starting", startedBy: asha },
    { ...RUN, id: "running", source: "trigger", project: "web" },
    { ...RUN, id: "asks", ...blocked("question"), startedBy: maya },
    { ...RUN, id: "paused", ...blocked("usage-limit"), startedBy: asha },
    { ...RUN, id: "done", status: "completed", startedBy: maya, project: "web" },
    { ...RUN, id: "failed", status: "failed", startedBy: asha, prompt: "Export orders as CSV" },
    { ...RUN, id: "gone", status: "gone", startedBy: maya },
    { ...RUN, id: "missing", status: "missing", source: "trigger" },
    { ...RUN, id: "cancelled", status: "cancelled", startedBy: asha, project: "web" },
  ];
  const everything: RunFilter = { tab: "all", query: "", person: "", project: "" };

  test.each([
    ["the All tab", {}, runs.map(({ id }) => id)],
    ["the Active tab", { tab: "active" }, ["starting", "running", "paused"]],
    ["the Needs you tab", { tab: "needs" }, ["asks"]],
    [
      "the Failed tab, with the runs whose agent or folder is gone",
      { tab: "failed" },
      ["failed", "gone", "missing"],
    ],
    ["the Done tab", { tab: "done" }, ["done"]],
    ["the Cancelled tab", { tab: "cancelled" }, ["cancelled"]],
    ["a word from a prompt, in any case", { query: " csv " }, ["failed"]],
    ["a person's login", { query: "asha-gh" }, ["starting", "paused", "failed", "cancelled"]],
    ["the word schedule", { query: "schedule" }, ["running", "missing"]],
    ["one person", { person: "u_maya" }, ["asks", "done", "gone"]],
    ["the schedule as the person", { person: "schedule" }, ["running", "missing"]],
    ["one project", { project: "web" }, ["running", "done", "cancelled"]],
    ["a tab with a word that matches nothing", { tab: "failed", query: "invoice" }, []],
  ] as const)("SC7: %s keeps exactly its runs, in the order given", (_label, filter, kept) => {
    expect(filterRuns(runs, { ...everything, ...filter }).map(({ id }) => id)).toEqual([...kept]);
  });
});

describe("what a run in the list is doing", () => {
  const now = Date.parse(since) + 12 * 60_000;

  test.each([
    ["starting", { status: "starting" }, "Setting up the session"],
    ["running a step", { current: "implement" }, "Implement"],
    ["running in a loop", { current: "review-loop.fix", round: 2 }, "Review loop · round 2"],
    ["running, between steps", {}, "Between steps"],
    [
      "waiting for an approval",
      { status: "blocked", blocker: BLOCKERS.approval, current: "planning" },
      "Planning · 12 min",
    ],
    [
      "waiting in a step its blocker names",
      { status: "blocked", blocker: { ...BLOCKERS.approval, node: "design" }, current: "planning" },
      "Design · 12 min",
    ],
    ["waiting in no known step", { status: "blocked", blocker: BLOCKERS.approval }, "12 min"],
    [
      "waiting on a limit",
      { status: "blocked", blocker: BLOCKERS["usage-limit"], current: "qa-loop.qa", round: 1 },
      `QA loop · resumes ${formatClock(new Date(resumeAt))}`,
    ],
    ["failed", { status: "failed", current: "baseline" }, "Baseline"],
    [
      "failed for a short reason",
      { status: "failed", current: "baseline", result: "3 tests already fail" },
      "Baseline · 3 tests already fail",
    ],
    [
      "failed for a long reason",
      { status: "failed", current: "baseline", result: "a reason too long for a list ".repeat(3) },
      "Baseline",
    ],
    [
      "failed in a loop",
      { status: "failed", current: "qa-loop.qa", round: 4 },
      "QA loop · round 4",
    ],
    ["cancelled", { status: "cancelled", current: "design" }, "Design"],
    ["with no run folder", { status: "missing" }, ""],
    ["done, whose result has a column of its own", { status: "completed", result: "Posted." }, ""],
  ] as const)("a run %s", (_label, run, words) => {
    expect(describeActivity({ ...RUN, ...run }, now)).toBe(words);
  });
});

test("a run in the list is told by its state, with the reason it stands still", () => {
  const words = (Object.keys(BLOCKERS) as (keyof typeof BLOCKERS)[]).map((reason) => [
    reason,
    labelRun({ status: "blocked", blocker: BLOCKERS[reason] }),
  ]);
  expect(Object.fromEntries(words)).toEqual({
    approval: "Blocked: Approval",
    question: "Blocked: Question",
    stuck: "Blocked: Stuck",
    "agent-error": "Blocked: Error",
    "usage-limit": "Paused: Usage limit",
    "api-error": "Paused: API error",
  });
  expect(labelRun({ status: "blocked", blocker: null })).toBe("Blocked");
  expect(labelRun({ status: "missing", blocker: null })).toBe(
    describeStatus({ status: "missing", blocker: null }),
  );
});

test("a start reads as how long ago it was, in whole minutes, hours, days, months or years", () => {
  const minute = 60_000;
  const day = 24 * 60 * minute;
  const ago = [
    20_000,
    minute,
    28 * minute,
    60 * minute,
    5 * 60 * minute,
    day,
    6 * day,
    70 * day,
    800 * day,
  ];
  expect(ago.map(formatAgo)).toEqual([
    "just now",
    "1 minute ago",
    "28 minutes ago",
    "1 hour ago",
    "5 hours ago",
    "1 day ago",
    "6 days ago",
    "2 months ago",
    "2 years ago",
  ]);
});

test("SC7: a run whose agent or folder is gone says so in its own words, and a paused one when it goes on", () => {
  const paused = { status: "blocked", blocker: BLOCKERS["usage-limit"] } as const;
  const plain = (["gone", "missing", "blocked", "completed"] as const).map((status) => ({
    status,
    blocker: null,
  }));
  expect([...plain, paused].map(describeStatus)).toEqual([
    "Agent gone",
    "No run folder",
    "Needs you",
    "Done",
    "Paused, resumes 14:30",
  ]);
});

test("a start reads as the time today, with the weekday this week, and as the date before that", () => {
  const now = new Date(2026, 11, 14, 10, 6);
  const starts = [
    new Date(2026, 11, 14, 9, 5),
    new Date(2026, 11, 13, 23, 50),
    new Date(2026, 11, 8, 16, 5),
    new Date(2026, 11, 7, 16, 5),
    new Date(2025, 11, 14, 9, 5),
  ];
  expect(starts.map((at) => formatStart(at, now))).toEqual([
    "09:05",
    "Sun 23:50",
    "Tue 16:05",
    "7 Dec",
    "14 Dec 2025",
  ]);
  expect(starts.slice(0, 2).map((at) => formatDay(at, now))).toEqual(["today 09:05", "Sun 23:50"]);
});

test.each([
  ["approval", "plan.md is ready for you to approve"],
  ["question", "Keep the filters?"],
  ["stuck", "The agent stopped making progress"],
  ["agent-error", "The agent hit an error and stopped"],
  ["usage-limit", "Paused, resumes 14:30"],
  ["api-error", "Paused, resumes 14:30"],
] as const)("a run waiting on %s says %p", (reason, words) => {
  expect(describeBlocker(BLOCKERS[reason])).toBe(words);
});

test("a run's own error is the message its agent left, else the error's name, and a run that waits on a person or a limit has none", () => {
  const nameless: Blocker = {
    reason: "agent-error",
    since,
    details: { error: "crash", message: null },
  };
  const stuck: Blocker = { reason: "stuck", since, details: { message: "No reply in 30 min" } };
  expect(
    [BLOCKERS["agent-error"], nameless, stuck, BLOCKERS["api-error"]].map(readBlockerError),
  ).toEqual(["exit 1", "crash", "No reply in 30 min", "529"]);
  expect(
    [BLOCKERS.stuck, BLOCKERS.approval, BLOCKERS.question, BLOCKERS["usage-limit"], null].map(
      readBlockerError,
    ),
  ).toEqual([null, null, null, null, null]);
});

test("a pull request's link is its repository's by the name on the git host, and by the last part of that name for a run that did not store it", () => {
  const link = { repo: "Acme/gift_cards", number: 7, url: "https://bitbucket.org/x" };
  const stored = { repo: "gift-cards", remote: "acme/gift_cards" };
  expect(isLinkFor(link, stored)).toBe(true);
  expect(isLinkFor(link, { repo: "gift_cards", remote: "other/gift_cards" })).toBe(false);
  expect(isLinkFor(link, { repo: "gift_cards", remote: null })).toBe(true);
  expect(isLinkFor(link, { repo: "gift-cards", remote: null })).toBe(false);
});

test("an elapsed time reads in minutes, then hours, then days", () => {
  const minute = 60_000;
  const elapsed = [40_000, 12 * minute, 60 * minute, 61 * minute, 50 * 60 * minute];
  expect(elapsed.map(formatElapsed)).toEqual([
    "under 1 min",
    "12 min",
    "1 h",
    "1 h 1 min",
    "2 d 2 h",
  ]);
});

test("a source reads as what started the run, and an API run has none", () => {
  expect((["cli", "web", "slack", "trigger", null] as const).map(describeSource)).toEqual([
    "yok command",
    "the web",
    "Slack",
    "a schedule",
    null,
  ]);
});

test("a step's path reads as its last step's name, and a step inside a loop is named by the loop", () => {
  expect(["planning", "qa-loop", "review-loop.code-review"].map(humanizeStep)).toEqual([
    "Planning",
    "QA loop",
    "Code review",
  ]);
  expect(nameStep("prep.plan.design", null)).toBe("Design");
  expect(nameStep("review-loop.fix-round.fix", 2)).toBe("Review loop");
});

describe("a run's step cells and count", () => {
  const at = (status: RunStatus, done: number, total: number | null, current: string | null) => ({
    status,
    steps: { done, total, stoppedAt: null },
    current,
    blocker: null,
  });

  test.each([
    ["running at step 3", at("running", 2, 4, "implement"), "done done now todo", "Step 3 of 4"],
    [
      "failed, its failed step counted as finished",
      at("failed", 3, 4, "qa-loop.qa"),
      "done done now todo",
      "Step 3 of 4",
    ],
    [
      "cancelled at a step of its own",
      at("cancelled", 2, 4, "design"),
      "done todo todo todo",
      "Step 2 of 4",
    ],
    [
      "cancelled inside a loop, which stays running",
      at("cancelled", 2, 4, "review-loop.fix"),
      "done done todo todo",
      "Step 3 of 4",
    ],
    ["done", at("completed", 3, 3, null), "done done done", "3 steps"],
    ["done, its workflow unreadable", at("completed", 2, null, null), "done done", "2 steps"],
    ["done in its only step", at("completed", 1, null, null), "done", "1 step"],
    ["not at a step yet", at("running", 0, 3, null), "now todo todo", "3 steps"],
    ["starting, its workflow not read", at("starting", 0, null, null), "", ""],
    ["running, its workflow unreadable", at("running", 1, null, "qa"), "done now", "Step 2"],
  ] as const)("a run %s", (_label, run, cells, count) => {
    expect([stepCells(run).join(" "), describeSteps(run)]).toEqual([cells, count]);
  });
});

describe("why a run stopped", () => {
  const step = (path: string, over: Partial<Step>): Step => ({
    id: path.split(".").at(-1) ?? path,
    path,
    type: "agent",
    stage: null,
    status: "completed",
    startedAt: null,
    completedAt: null,
    iteration: null,
    maxRounds: null,
    agent: null,
    tier: null,
    model: null,
    artifacts: [],
    reason: null,
    summary: null,
    output: null,
    rounds: [],
    children: [],
    ...over,
  });
  const loop = (children: readonly Step[]) =>
    step("qa-loop", {
      type: "loop",
      status: "failed",
      reason: "qa-loop ran 4 times and until never held",
      children,
    });

  test("a loop out of rounds says so in plain words, with what its last step found", () => {
    const qa = step("qa-loop.qa", { summary: "Bug 24 is still open." });
    expect(describeStopReason([loop([step("qa-loop.fix", {}), qa])], "qa-loop.qa")).toBe(
      "QA loop reached its limit of 4 rounds. Bug 24 is still open.",
    );
    expect(describeStopReason([loop([])], "qa-loop")).toBe(
      "QA loop reached its limit of 4 rounds.",
    );
  });

  test("a failed step's own words come before its loop's, and a step with none says nothing", () => {
    const qa = step("qa-loop.qa", { status: "failed", reason: "exit 1" });
    expect(describeStopReason([loop([qa])], "qa-loop.qa")).toBe("exit 1");
    expect(describeStopReason([step("build", {})], "build")).toBeNull();
  });
});

test("a refused start names each failed check with its fix, and leaves out the ones that passed", () => {
  const row = { optional: false, detail: "not set", fix: ["add it to .env"] };
  expect(
    describeRefusal({
      message: "BLOCKED GH_TOKEN",
      details: {
        results: [
          { ...row, name: "GH_TOKEN", status: "fail" },
          { ...row, name: "git", status: "ok" },
        ],
      },
    }),
  ).toBe("BLOCKED GH_TOKEN\nGH_TOKEN: not set\n  fix: add it to .env");
  expect(describeRefusal({ message: "unknown project" })).toBe("unknown project");
});

test.each([
  ["0 10 * * 1", "Mondays, 10:00"],
  ["0 9 * * 1-5", "Weekdays, 09:00"],
  ["30 1 * * 1-5", "Weeknights, 01:30"],
  ["0 22 * * 1-5", "Weeknights, 22:00"],
  ["30 1 * * *", "Every day, 01:30"],
  ["0 8 * * 7", "Sundays, 08:00"],
  ["*/15 * * * *", null],
  ["0 9 1 * *", null],
])("SC8: the cron %s reads %p", (cron, words) => {
  expect(describeCron(cron)).toBe(words);
});

test("yok tells a run by its steps as they ended and what came of them, rounds included, and a failed run by where it stopped, with nothing that ran after", () => {
  const at = (minute: number) => `2026-12-14T10:0${minute}:00.000Z`;
  const step = (path: string, given: Partial<Step> = {}): Step => ({
    id: path.split(".").at(-1) ?? path,
    path,
    type: "agent",
    stage: null,
    status: "completed",
    startedAt: null,
    completedAt: null,
    iteration: null,
    maxRounds: null,
    agent: null,
    tier: null,
    model: null,
    artifacts: [],
    reason: null,
    summary: null,
    output: null,
    rounds: [],
    children: [],
    ...given,
  });
  const steps = [
    step("plan", { completedAt: at(1) }),
    step("compact-after-planning", { type: "context", completedAt: at(2) }),
    step("qa-loop", {
      status: "failed",
      completedAt: at(6),
      maxRounds: 2,
      rounds: [
        {
          number: 1,
          result: null,
          steps: [step("qa-loop.fix", { completedAt: at(4), summary: "Its check passed." })],
        },
      ],
      children: [
        step("qa-loop.qa", { status: "failed", completedAt: at(6), reason: "One bug is open." }),
      ],
    }),
    step("retro", { completedAt: at(7) }),
  ];
  const run = { status: "failed", current: "qa-loop.qa", round: 2, completedAt: at(8) } as const;

  expect(listStepEnds(steps, run)).toEqual([
    { at: at(1), text: "Plan step done.", failed: false },
    { at: at(4), text: "Fix step done. Its check passed.", failed: false },
    {
      at: at(8),
      text: "QA loop ended with status FAIL after 2 of 2 rounds. The run failed.",
      failed: true,
    },
  ]);
  const cancelled = { ...run, status: "cancelled", current: "plan", round: null } as const;
  expect(listStepEnds(steps, cancelled).at(-1)?.text).toBe("The run was cancelled at Plan.");
  const early = { ...run, current: "plan", round: null };
  expect(listStepEnds(steps, early).at(-1)?.text).toBe(
    "Plan ended with status FAIL. The run failed.",
  );
  expect(listStepEnds([], null)).toEqual([]);
});

test("a step says how many repositories it works on, and whether its file was approved, when there is more than one or any", () => {
  const two = ["checkout-api", "checkout-web"];
  const step = (stage: string, artifacts: readonly string[] = []) => ({ stage, artifacts });
  const approved = new Map([["artifacts/plan.md", "approved"]]);
  const note = (at: ReturnType<typeof step>, repositories: readonly string[]) =>
    describeStepNote(at, repositories, approved);

  expect(note(step("create-workspace"), two)).toBe("2 repos");
  expect(note(step("visual-pr"), two)).toBe("one per repo");
  expect(note(step("create-workspace"), ["shop"])).toBe("");
  expect(note(step("planning", ["artifacts/plan.md"]), two)).toBe("approved");
  expect(note(step("design", ["artifacts/design.md"]), two)).toBe("");
});

test.each([
  [{ all: 64, listed: 64, shown: 9 }, false, "Showing the last 9 of 64 messages"],
  [{ all: 4, listed: 4, shown: 4 }, false, "4 messages"],
  [{ all: 1, listed: 1, shown: 1 }, false, "1 message"],
  [{ all: 64, listed: 40, shown: 40 }, false, "40 of 64 messages"],
  [{ all: 400, listed: 11, shown: 11 }, true, "11 of 400 messages match"],
])("a session of %o, searched %p, says %s", (rows, isSearch, words) => {
  expect(describeShown({ ...rows, isSearch })).toBe(words);
});

test("a failed run counts the steps before the one it stopped at, and any other run every step that ended", () => {
  const steps = (["completed", "skipped", "failed", "pending", "completed"] as const).map(
    (status) => ({ status }),
  );
  expect(countDone(steps, 3)).toBe(2);
  expect(countDone(steps, null)).toBe(3);
});

test("a loop's current round is told by what its steps do, without the context and skipped ones, and a step of another kind by its name", () => {
  const step = (id: string, stage: string | null, given: Partial<Step> = {}) => ({
    id,
    stage,
    type: "agent",
    status: "pending" as const,
    ...given,
  });
  const [compact, fix] = [
    step("compact-before-fix", null, { type: "context" }),
    step("fix", "fix", { status: "running" }),
  ];
  const review = step("code-review", "code-review");
  expect(describeRound([compact, fix, review])).toBe("fixing, then reviewing the fix");
  expect(describeRound([{ ...fix, status: "skipped" }, review])).toBe("reviewing");
  expect(describeRound([fix, step("check", null)])).toBe("fixing, then Check");
});

test("a run on several repositories names them after its project, and one on a single repository the project alone", () => {
  const repositories = ["checkout-api", "checkout-web"];
  expect(describeProject({ ...RUN, repositories })).toBe("shop (checkout-api, checkout-web)");
  expect(describeProject({ ...RUN, repositories: ["shop"] })).toBe("shop");
});

test("the Person menu names people by their first name, by their login too where two share one, and the schedule last", () => {
  const by = (user: string, name: string): RunSummary => ({
    ...RUN,
    startedBy: { user, name, login: `${user}-gh`, githubId: null, email: null },
  });
  const runs = [
    { ...RUN, source: "trigger" as const },
    by("asha", "Asha Rao"),
    by("asha", "Asha Rao"),
    by("maya", "Maya"),
    by("asha2", "Asha Sen"),
    RUN,
  ];

  expect(listPeople(runs)).toEqual([
    { key: "asha", label: "Asha Rao (asha-gh)" },
    { key: "asha2", label: "Asha Sen (asha2-gh)" },
    { key: "maya", label: "Maya" },
    { key: "schedule", label: "Schedule" },
  ]);
});

test.each([
  ["running", "attach"],
  ["blocked", "attach"],
  ["failed", "retry"],
  ["completed", "resume"],
  ["cancelled", "resume"],
] as const)("a %s run comes back in a terminal with yok %s", (status, command) => {
  expect(relaunchCommand({ id: "r-1", status })).toBe(`yok ${command} --run-id r-1`);
});

test("workflows stand in yok's own order, with a project's after them by name", () => {
  const names = ["flows/b.yaml", "pr-fix", "flows/a.yaml", "task", "skill", "regression", "quick"];
  expect(orderWorkflows(names.map((workflow) => ({ workflow }))).map((w) => w.workflow)).toEqual([
    ...["task", "quick", "pr-fix", "regression"],
    ...["flows/a.yaml", "flows/b.yaml", "skill"],
  ]);
});

test("Home puts a file to approve first, then a question, a stuck agent and an agent error, the longest wait first in each", () => {
  const waits = (id: string, reason: Blocker["reason"], at = since): RunSummary => ({
    ...RUN,
    id,
    status: "blocked",
    blocker: { ...BLOCKERS[reason], since: at },
  });
  const runs = [
    waits("error", "agent-error"),
    waits("stuck", "stuck"),
    waits("newer plan", "approval", "2026-12-14T10:30:00.000Z"),
    waits("question", "question"),
    waits("plan", "approval"),
  ];

  const ids = orderWaiting(runs).map(({ id }) => id);

  expect(ids).toEqual(["plan", "newer plan", "question", "stuck", "error"]);
});

test("Home puts running runs first, then paused, then starting ones, the oldest first in each", () => {
  const at = (id: string, startedAt: string, given: Partial<RunSummary> = {}): RunSummary => ({
    ...RUN,
    id,
    startedAt,
    ...given,
  });
  const runs = [
    at("starting", "2026-12-14T10:05:00.000Z", { status: "starting" }),
    at("new", "2026-12-14T10:00:00.000Z"),
    at("old", "2026-12-14T09:05:00.000Z"),
    at("paused", "2026-12-14T07:56:00.000Z", {
      status: "blocked",
      blocker: BLOCKERS["usage-limit"],
    }),
  ];

  expect(orderWorking(runs).map(({ id }) => id)).toEqual(["old", "new", "paused", "starting"]);
});

test("a time in a schedule's zone takes its clock and its day from that zone, and an old one names its year", () => {
  const now = new Date("2026-12-14T20:00:00Z");
  const read = (at: string, zone: string) => formatZoned(new Date(at), now, zone);

  // 01:30 on the 15th in Kolkata, where now is already the 15th
  expect(read("2026-12-14T20:00:00Z", "Asia/Kolkata")).toEqual({ day: "today", time: "01:30" });
  expect(read("2026-12-14T09:00:00Z", "Asia/Kolkata")).toEqual({
    day: "Mon 14 Dec",
    time: "14:30",
  });
  expect(read("2026-12-14T09:00:00Z", "UTC")).toEqual({ day: "today", time: "09:00" });
  expect(read("2025-09-01T00:00:00Z", "UTC")).toEqual({ day: "Mon 1 Sep 2025", time: "00:00" });
});

describe("what a run cost and what its agent is doing", () => {
  const cost = (totalUsd: number) => ({ cost: { totalUsd, byModel: {} } });

  test.each([
    ["two sessions with a cost", [cost(6.5), cost(0.25)], 6.75],
    ["one session with a cost beside a Codex session with none", [cost(1.5), { cost: null }], 1.5],
    ["a Codex session alone", [{ cost: null }], null],
    ["no session", [], null],
  ] as const)("SC12: %s cost %p, summed to %p", (_label, sessions, total) => {
    expect(sumCosts(sessions)).toBe(total);
  });
});

describe("a run's one status", () => {
  const pull = (over: Partial<PRStatus> = {}): PRStatus => ({
    state: "open",
    draft: false,
    merge: "ready",
    checks: [],
    ...over,
  });
  const merged = pull({ state: "merged" });
  const done = { status: "completed" } as const;
  test.each([
    [
      "an approval",
      { status: "blocked", blocker: BLOCKERS.approval },
      null,
      "needs",
      "Blocked: approve plan.md",
    ],
    [
      "a question",
      { status: "blocked", blocker: BLOCKERS.question },
      null,
      "needs",
      "Blocked: question",
    ],
    [
      "a stuck agent",
      { status: "blocked", blocker: BLOCKERS.stuck },
      null,
      "needs",
      "Blocked: agent stuck",
    ],
    [
      "a usage limit",
      { status: "blocked", blocker: BLOCKERS["usage-limit"] },
      null,
      "paused",
      "Paused, resumes 14:30",
    ],
    [
      "a loop's round 2",
      { current: "review-loop.fix", round: 2 },
      null,
      "running",
      "Running: Review loop, round 2",
    ],
    ["the time between steps", {}, null, "running", "Running"],
    [
      "a failed loop",
      { status: "failed", current: "qa-loop.qa", round: 4 },
      null,
      "failed",
      "Failed at QA loop",
    ],
    [
      "a cancelled step",
      { status: "cancelled", current: "design" },
      null,
      "cancelled",
      "Cancelled at Design",
    ],
    ["a finished run with no pull request", done, [], "done", "Done"],
    ["pull requests not read yet", done, null, "done", "Done"],
    ["one of two merged", done, [merged, pull()], "needs", "Pending review"],
    ["both merged", done, [merged, merged], "done", "Merged"],
    ["one merged and one closed", done, [merged, pull({ state: "closed" })], "done", "Merged"],
    ["all closed", done, [pull({ state: "closed" })], "done", "Done"],
  ] as const)("%s", (_label, over, pulls, state, text) => {
    expect(describeHeadline({ ...RUN, ...over }, pulls)).toEqual({ state, text });
  });

  const checks = (...states: readonly PRCheck["state"][]): readonly PRCheck[] =>
    states.map((state) => ({ name: "ci", state, url: null, tookMs: null }));
  test.each([
    ["merged", { state: "merged", merge: "unknown" }, "done", "Merged"],
    ["closed", { state: "closed" }, "cancelled", "Closed"],
    ["a draft", { draft: true }, "none", "Draft"],
    ["with every check passed", { checks: checks("passed", "skipped") }, "done", "Ready to merge"],
    [
      "with a failed and a running check",
      { checks: checks("failed", "pending") },
      "failed",
      "1 check failed",
    ],
    [
      "with 2 of 3 checks running",
      { merge: "blocked", checks: checks("passed", "pending", "pending") },
      "running",
      "2 of 3 checks still running",
    ],
    [
      "in conflict while a check runs",
      { merge: "conflicts", checks: checks("pending") },
      "failed",
      "Has conflicts",
    ],
    [
      "waiting for a review",
      { merge: "review", checks: checks("passed") },
      "needs",
      "Needs a review",
    ],
    ["not worked out by GitHub yet", { merge: "unknown" }, "none", "Open"],
  ] as const)("a pull request %s", (_label, over, state, text) => {
    expect(describePullRequest(pull(over))).toEqual({ state, text });
  });
});

test("a run's start reads as a day and time beside its name, and whole in its details", () => {
  const at = new Date(2026, 11, 14, 23, 32);
  expect(formatMoment(at, new Date(2026, 11, 28))).toBe("14 Dec, 23:32");
  expect(formatMoment(at, new Date(2027, 0, 2))).toBe("14 Dec 2026, 23:32");
  expect(formatFullMoment(at)).toBe("Monday 14 December 2026, 23:32");
});

describe("a pull request's checks in a few words", () => {
  test.each([
    [["passed", "passed"], { state: "done", text: "2 of 2 checks passed" }],
    [["passed"], { state: "done", text: "1 of 1 check passed" }],
    [["passed", "pending"], { state: "running", text: "1 of 2 checks passed, 1 running" }],
    [
      ["pending", "failed", "skipped", "passed"],
      { state: "failed", text: "1 of 4 checks passed, 1 failed, 1 running, 1 skipped" },
    ],
    [["skipped", "passed"], { state: "done", text: "1 of 2 checks passed, 1 skipped" }],
    [[], { state: "none", text: "No CI checks" }],
  ] as const)(
    "%j: a failed check outranks a running one, which outranks the passed",
    (states, line) => {
      const checks = states.map((state) => ({ name: state, state, url: null, tookMs: null }));
      expect(describeChecks(checks)).toEqual(line);
    },
  );
});

test("a person goes by their first name in a list", () => {
  expect(["Asha Rao", "octocat"].map(firstName)).toEqual(["Asha", "octocat"]);
});
