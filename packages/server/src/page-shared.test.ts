import { afterEach, describe, expect, test } from "bun:test";
import { parsePatchFiles } from "@pierre/diffs";
import type { Blocker, PRCheck, PRStatus } from "@yok/sdk";
import { resolvePolicies } from "@yok/sdk/internal";
import type { RunStatus, RunSummary, StartedBy, Step } from "./overview.ts";
import {
  answerMerge,
  buildFileTree,
  type CodeQuery,
  classifyRun,
  countDone,
  cutPage,
  describeActivity,
  describeChecks,
  describeCron,
  describeHeadline,
  describeMessageUse,
  describePullRequest,
  describeQuiet,
  describeRefusal,
  describeStatus,
  describeStop,
  type FileTree,
  filterRuns,
  findLastFinished,
  findPaths,
  findRunningSteps,
  formatAge,
  formatAgo,
  formatElapsed,
  formatFullMoment,
  formatMessageTime,
  formatMoment,
  formatRunAddress,
  formatStart,
  formatZoned,
  humanizeStep,
  isLinkFor,
  isMine,
  isOnGitHub,
  isUndecided,
  labelRun,
  listNextSteps,
  listPeople,
  listPushed,
  listStepEnds,
  listTreeFiles,
  markWords,
  nameInRound,
  nameStarter,
  nameStep,
  nextPullRead,
  orderWaiting,
  orderWorkflows,
  orderWorking,
  parseRunAddress,
  parseStart,
  type RunFilter,
  type RunPlace,
  type RunSort,
  type RunState,
  readBlockerError,
  readPicked,
  readSaved,
  relaunchCommand,
  resolveFileLink,
  SAVED,
  save,
  sortRuns,
  splitFound,
  stepCells,
  sumCosts,
} from "./page-shared.ts";

const step = (path: string, given: Partial<Step> = {}): Step => ({
  id: path.split(".").at(-1) ?? path,
  path,
  type: "agent",
  status: "completed",
  startedAt: null,
  completedAt: null,
  iteration: null,
  maxRounds: null,
  reason: null,
  summary: null,
  rounds: [],
  children: [],
  ...given,
});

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
  trigger: { reason: "trigger", since, details: { trigger: "pull-request", nodeRunId: "n" } },
  "run-request": {
    reason: "run-request",
    since,
    details: { workflow: "task", project: "shop", prompt: "Build it" },
  },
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
  isMarkedMerged: false,
  repositories: [],
  worktrees: [],
  result: null,
  current: null,
  agent: null,
  tier: null,
  model: null,
  blocker: null,
  answering: null,
  autoReplyAt: null,
  startedAt: since,
  completedAt: null,
  pr: null,
  pullRequests: [],
  source: "cli",
  loop: null,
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

test("a blocked run in the list names the step its blocker is in, before the step the run is on", () => {
  const run: RunSummary = {
    ...RUN,
    status: "blocked",
    current: "planning",
    blocker: { ...BLOCKERS.approval, node: "design" },
  };
  const line = describeActivity(run, Date.parse(since));
  expect(line).toContain(nameStep("design", null));
  expect(line).not.toContain(nameStep("planning", null));
});

test("a failed run in the list gives a short reason, and leaves a long one to its page", () => {
  const failed = (result: string) =>
    describeActivity({ ...RUN, status: "failed", current: "baseline", result }, Date.parse(since));
  const long = "a reason too long for a list ".repeat(3);
  expect(failed("3 tests fail")).toContain("3 tests fail");
  expect(failed(long)).not.toContain(long);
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

test("an age that goes on reads in seconds, then whole minutes, then hours and minutes", () => {
  const ages = [-5, 25_000, 59_999, 60_000, 12 * 60_000 + 40_000, 107 * 60_000];
  expect(ages.map(formatAge)).toEqual(["0s", "25s", "59s", "1m", "12m", "1h 47m"]);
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
  // a comment's has its day and its clock time
  expect(starts.map((at) => formatMessageTime(at, now))).toEqual([
    "Today, 09:05",
    "Yesterday, 23:50",
    "8 Dec, 16:05",
    "7 Dec, 16:05",
    "14 Dec 2025, 09:05",
  ]);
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

test("a step's path reads as its last step's name, and a step inside a loop is named by the loop, whatever group the loop is in", () => {
  expect(["planning", "qa-loop", "review-loop.code-review"].map(humanizeStep)).toEqual([
    "Planning",
    "QA loop",
    "Code review",
  ]);
  expect(nameStep("prep.plan.design", null)).toBe("Design");
  expect(nameStep("review-loop.fix-round.fix", "review-loop")).toBe("Review loop");
  expect(nameStep("publish.merge-loop.round.triage", "publish.merge-loop")).toBe("Merge loop");
  expect(nameStep("prep.plan.design", "publish.merge-loop")).toBe("Design");
});

describe("a run's step cells", () => {
  const at = (status: RunStatus, done: number, total: number | null, current: string | null) => ({
    status,
    steps: { done, total, stoppedAt: null },
    current,
    blocker: null,
  });

  test.each([
    ["running at step 3", at("running", 2, 4, "implement"), "done done now todo"],
    [
      "failed, its failed step counted as finished",
      at("failed", 3, 4, "qa-loop.qa"),
      "done done now todo",
    ],
    ["cancelled at a step of its own", at("cancelled", 2, 4, "design"), "done todo todo todo"],
    [
      "cancelled inside a loop, which stays running",
      at("cancelled", 2, 4, "review-loop.fix"),
      "done done todo todo",
    ],
    ["done", at("completed", 3, 3, null), "done done done"],
    ["done, its workflow unreadable", at("completed", 2, null, null), "done done"],
    ["done in its only step", at("completed", 1, null, null), "done"],
    ["not at a step yet", at("running", 0, 3, null), "now todo todo"],
    ["starting, its workflow not read", at("starting", 0, null, null), ""],
    ["running, its workflow unreadable", at("running", 1, null, "qa"), "done now"],
  ] as const)("a run %s", (_label, run, cells) => {
    expect(stepCells(run).join(" ")).toBe(cells);
  });
});

test("a refused start names each failed check with its fix, and leaves out the ones that passed", () => {
  const row = { optional: false, detail: "not set", fix: ["add it to .env"] };
  const words = describeRefusal({
    message: "BLOCKED GH_TOKEN",
    details: {
      results: [
        { ...row, name: "GH_TOKEN", status: "fail" },
        { ...row, name: "git", detail: "2.51", status: "ok" },
      ],
    },
  });
  for (const part of ["GH_TOKEN", "not set", "add it to .env"]) expect(words).toContain(part);
  expect(words).not.toContain("2.51");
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
          steps: [step("qa-loop.fix", { completedAt: at(4), summary: "Its check passed." })],
        },
      ],
      children: [
        step("qa-loop.qa", { status: "failed", completedAt: at(6), reason: "One bug is open." }),
      ],
    }),
    step("retro", { completedAt: at(7) }),
  ];
  const run = {
    status: "failed",
    current: "qa-loop.qa",
    loop: "qa-loop",
    round: 2,
    completedAt: at(8),
  } as const;

  const ends = listStepEnds(steps, run);
  expect(ends.map(({ at, failed }) => ({ at, failed }))).toEqual([
    { at: at(1), failed: false },
    { at: at(4), failed: false },
    { at: at(8), failed: true },
  ]);
  expect(ends[1]?.text).toContain("Its check passed.");
  const cancelled = {
    ...run,
    status: "cancelled",
    current: "plan",
    loop: null,
    round: null,
  } as const;
  expect(listStepEnds(steps, cancelled).map(({ failed }) => failed)).toEqual([false, false]);
  expect(listStepEnds([], null)).toEqual([]);
});

test("the steps still to come leave out what ended and what makes room, and give a loop under way the rest of its round", () => {
  const todo = (path: string, given: Partial<Step> = {}): Step =>
    step(path, { status: "pending", ...given });
  const steps = [
    todo("implement", { status: "completed" }),
    todo("review-loop", {
      type: "loop",
      status: "running",
      children: [todo("review-loop.fix", { status: "running" }), todo("review-loop.code-review")],
    }),
    todo("compact-after-review", { type: "context" }),
    todo("qa-loop", { type: "loop", maxRounds: 4, children: [todo("qa-loop.qa")] }),
    todo("pr"),
  ];
  expect(listNextSteps(steps).map(({ path }) => path)).toEqual([
    "review-loop.code-review",
    "qa-loop",
    "pr",
  ]);
});

test("a failed run counts the steps before the one it stopped at, and any other run every step that ended", () => {
  const steps = (["completed", "skipped", "failed", "pending", "completed"] as const).map(
    (status) => ({ status }),
  );
  expect(countDone(steps, 3)).toBe(2);
  expect(countDone(steps, null)).toBe(3);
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
  const names = [
    "flows/b.yaml",
    "pr-fix",
    "flows/a.yaml",
    "task",
    "create-skill",
    "regression",
    "quick",
  ];
  expect(orderWorkflows(names.map((workflow) => ({ workflow }))).map((w) => w.workflow)).toEqual([
    ...["task", "quick", "pr-fix", "regression"],
    ...["create-skill", "flows/a.yaml", "flows/b.yaml"],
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
    waits("merge", "trigger"),
    waits("error", "agent-error"),
    waits("stuck", "stuck"),
    waits("newer plan", "approval", "2026-12-14T10:30:00.000Z"),
    waits("question", "question"),
    waits("plan", "approval"),
  ];

  const ids = orderWaiting(runs).map(({ id }) => id);

  expect(ids).toEqual(["plan", "newer plan", "question", "stuck", "error", "merge"]);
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
    ["an approval", { status: "blocked", blocker: BLOCKERS.approval }, null, "needs"],
    ["a question", { status: "blocked", blocker: BLOCKERS.question }, null, "needs"],
    ["a stuck agent", { status: "blocked", blocker: BLOCKERS.stuck }, null, "needs"],
    ["a wait for its merge", { status: "blocked", blocker: BLOCKERS.trigger }, null, "needs"],
    ["a usage limit", { status: "blocked", blocker: BLOCKERS["usage-limit"] }, null, "paused"],
    [
      "a loop's round 2",
      { current: "review-loop.fix", loop: "review-loop", round: 2 },
      null,
      "running",
    ],
    ["the time between steps", {}, null, "running"],
    [
      "a failed loop",
      { status: "failed", current: "qa-loop.qa", loop: "qa-loop", round: 4 },
      null,
      "failed",
    ],
    ["a cancelled step", { status: "cancelled", current: "design" }, null, "cancelled"],
    ["a finished run with no pull request", done, [], "done"],
    ["pull requests not read yet", done, null, "done"],
    ["one of two merged", done, [merged, pull()], "needs"],
    ["both merged", done, [merged, merged], "done"],
    ["one merged and one closed", done, [merged, pull({ state: "closed" })], "done"],
    ["all closed", done, [pull({ state: "closed" })], "done"],
  ] as const)("%s", (_label, over, pulls, state) => {
    expect(describeHeadline({ ...RUN, ...over }, pulls).state).toBe(state);
  });

  test("a finished run a person marked as merged reads Merged while GitHub still shows its pull request open, closed or not at all", () => {
    const run = { ...RUN, ...done, isMarkedMerged: true };
    for (const pulls of [null, [pull()], [pull({ state: "closed" })]]) {
      expect(describeHeadline(run, pulls)).toEqual({ state: "done", text: "Merged" });
    }
  });

  test("a run that waits for its merge says so, in the list and on its page", () => {
    const run = { ...RUN, status: "blocked", blocker: BLOCKERS.trigger } as const;
    expect([labelRun(run), describeStatus(run), describeHeadline(run, null).text]).toEqual(
      Array(3).fill("Waiting for merge"),
    );
  });

  const WORKING = "The agent is working. It will see your message right away.";
  const FINISHED = "This run is finished. You can ask questions, but not request changes.";
  test.each([
    ["running", null, WORKING],
    [
      "blocked",
      BLOCKERS.trigger,
      "Ask a question or request a change. Changes wait until you press Start.",
    ],
    [
      "blocked",
      BLOCKERS.approval,
      "The agent needs your approval. Approve, or say what to change.",
    ],
    [
      "blocked",
      BLOCKERS.question,
      "The agent asked you a question. It sees your message after you answer.",
    ],
    ["completed", null, FINISHED],
    ["failed", null, FINISHED],
    ["cancelled", null, FINISHED],
    ["starting", null, "The agent is starting. It will see your message soon."],
    [
      "blocked",
      BLOCKERS["usage-limit"],
      "The agent is paused and goes on by itself. It sees your message then.",
    ],
    ["blocked", BLOCKERS.stuck, "The agent stopped. Your message goes to its session."],
    ["unreadable", null, ""],
    ["missing", null, ""],
    ["gone", null, "The agent isn't running. It sees your message once the run is resumed."],
  ] as const)(
    "what a message does on a run that is %s, blocked by %p",
    (status, blocker, words) => {
      expect(describeMessageUse({ status, blocker })).toBe(words);
    },
  );

  const checks = (...states: readonly PRCheck["state"][]): readonly PRCheck[] =>
    states.map((state) => ({ name: "ci", state, url: null, tookMs: null }));
  test.each([
    ["merged", { state: "merged", merge: "unknown" }, "done"],
    ["closed", { state: "closed" }, "cancelled"],
    ["a draft", { draft: true }, "none"],
    ["with every check passed", { checks: checks("passed", "skipped") }, "done"],
    ["with a failed and a running check", { checks: checks("failed", "pending") }, "failed"],
    [
      "with 2 of 3 checks running",
      { merge: "blocked", checks: checks("passed", "pending", "pending") },
      "running",
    ],
    ["in conflict while a check runs", { merge: "conflicts", checks: checks("pending") }, "failed"],
    ["waiting for a review", { merge: "review", checks: checks("passed") }, "needs"],
    ["not worked out by GitHub yet", { merge: "unknown" }, "none"],
  ] as const)("a pull request %s", (_label, over, state) => {
    expect(describePullRequest(pull(over)).state).toBe(state);
  });

  test("a pull request with conflicts and a failed check says both, and one with either says that one", () => {
    const said = (merge: PRStatus["merge"], ...states: readonly PRCheck["state"][]) =>
      describePullRequest(pull({ merge, checks: checks(...states) })).text;
    expect(said("conflicts", "failed", "pending")).toBe("Has conflicts, 1 check failed");
    expect(said("conflicts", "passed")).toBe("Has conflicts");
    expect(said("ready", "failed", "failed")).toBe("2 checks failed");
  });

  test.each([
    ["ready", false, { kind: "ready" }],
    ["ready", true, { kind: "ready" }],
    ["conflicts", false, { kind: "held", text: "Conflicts with main" }],
    ["review", false, { kind: "held", text: "Needs a review" }],
    ["changes-requested", false, { kind: "held", text: "Changes requested" }],
    ["behind", false, { kind: "held", text: "Behind its base branch" }],
    ["blocked", true, { kind: "held", text: "Can't be merged yet" }],
    ["unknown", false, { kind: "checking", text: "Checking…" }],
    ["unknown", true, { kind: "unsure", text: "Could not tell whether it can be merged" }],
  ] as const)(
    "a merge GitHub calls %s (asked for long: %p) answers %p",
    (merge, isLate, answer) => {
      expect(answerMerge(pull({ merge }), { base: "main", isLate })).toEqual(answer);
    },
  );

  test("a merge whose state could not be read is checked on, then left to the person", () => {
    expect(answerMerge(null, { base: "main", isLate: false }).kind).toBe("checking");
    expect(answerMerge(null, { base: "main", isLate: true }).kind).toBe("unsure");
  });

  test("the next read comes a minute later, or seconds later while GitHub works one out, each wait longer up to that minute", () => {
    const waits = [0, 1, 2, 3, 4, 5, 50].map(nextPullRead);
    expect(waits).toEqual([60_000, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });

  test("only an open pull request that is no draft is still being worked out", () => {
    const isWorkedOn = (over: Partial<PRStatus>) =>
      isUndecided(pull({ merge: "unknown", ...over }));
    expect(isWorkedOn({})).toBe(true);
    // GitHub calls a draft DRAFT and a merged one UNKNOWN for good
    expect(isWorkedOn({ draft: true })).toBe(false);
    expect(isWorkedOn({ state: "merged" })).toBe(false);
    expect(isWorkedOn({ merge: "ready" })).toBe(false);
  });
});

test("a run's start reads as a day and time beside its name, and whole in its details", () => {
  const at = new Date(2026, 11, 14, 23, 32);
  expect(formatMoment(at, new Date(2026, 11, 28))).toBe("14 Dec, 23:32");
  expect(formatMoment(at, new Date(2027, 0, 2))).toBe("14 Dec 2026, 23:32");
  expect(formatFullMoment(at)).toBe("Monday 14 December 2026, 23:32");
});

describe("a pull request's checks, taken together", () => {
  test.each([
    [["passed", "passed"], "done"],
    [["passed"], "done"],
    [["passed", "pending"], "running"],
    [["pending", "failed", "skipped", "passed"], "failed"],
    [["skipped", "passed"], "done"],
    [[], "none"],
  ] as const)(
    "%j: a failed check outranks a running one, which outranks the passed",
    (states, state) => {
      const checks = states.map((each) => ({ name: each, state: each, url: null, tookMs: null }));
      expect(describeChecks(checks).state).toBe(state);
    },
  );
});

test("a run with no user reads You where nobody signs in and a person started it, and has no name on a server with sign-in or when a schedule started it", () => {
  const asha: StartedBy = {
    user: "u_1",
    name: "Asha Rao",
    login: null,
    githubId: null,
    email: null,
  };
  const name = (startedBy: StartedBy | null, source: RunSummary["source"], me: string | null) =>
    nameStarter({ startedBy, source }, me);
  expect([name(null, "cli", null), name(null, "web", null)]).toEqual(["You", "You"]);
  expect([name(null, "trigger", null), name(null, null, null)]).toEqual(["", ""]);
  expect(name(null, "cli", "u_2")).toBe("");
  expect([name(asha, "cli", null), name(asha, "web", "u_2")]).toEqual(["Asha", "Asha"]);
});

test("runs sort by start or by duration either way, a going run by its time so far, one of unknown duration last and equal ones newest first", () => {
  const at = (minutes: number) => new Date(Date.UTC(2026, 11, 14, 9, minutes)).toISOString();
  const done = (id: string, start: number, end: number): RunSummary => ({
    ...RUN,
    id,
    status: "completed",
    startedAt: at(start),
    completedAt: at(end),
  });
  const runs: readonly RunSummary[] = [
    { ...RUN, id: "going", startedAt: at(50) },
    { ...RUN, id: "unknown", status: "failed", startedAt: at(40) },
    done("short", 30, 31),
    done("short-older", 20, 21),
    done("long", 0, 45),
  ];
  const ids = (by: RunSort["by"], isAscending: boolean) =>
    sortRuns(runs, { by, isAscending }, Date.parse(at(60))).map(({ id }) => id);
  const newest = ["going", "unknown", "short", "short-older", "long"];
  expect(ids("started", false)).toEqual(newest);
  expect(ids("started", true)).toEqual(newest.toReversed());
  expect(ids("duration", false)).toEqual(["long", "going", "short", "short-older", "unknown"]);
  expect(ids("duration", true)).toEqual(["short", "short-older", "going", "long", "unknown"]);
});

test.each([
  [143, 1, { page: 1, last: 8, start: 0, end: 20, words: "1 to 20 of 143" }],
  [143, 8, { page: 8, last: 8, start: 140, end: 143, words: "141 to 143 of 143" }],
  // rows went away since the page was picked
  [40, 3, { page: 2, last: 2, start: 20, end: 40, words: "21 to 40 of 40" }],
])(
  "a list of %i rows asked for page %i shows its rows, and the last page when there is no such one",
  (total, asked, shown) => {
    expect(cutPage(total, asked)).toEqual(shown);
  },
);

describe("a run page's address", () => {
  const PLACES: readonly (readonly [string, RunPlace])[] = [
    ["", { view: "overview" }],
    ["#activity", { view: "activity" }],
    ["#terminal", { view: "terminal" }],
    ["#artifacts", { view: "artifacts", file: null, section: "" }],
    ["#artifacts/plan.md", { view: "artifacts", file: "artifacts/plan.md", section: "" }],
    [
      "#artifacts/notes/100%25%20done%20%231.md#Open%20questions",
      { view: "artifacts", file: "artifacts/notes/100% done #1.md", section: "Open questions" },
    ],
    ["#sessions", { view: "sessions", log: null }],
    ["#sessions/s-1", { view: "sessions", log: "s-1" }],
    ["#sessions/s-1/agent%207", { view: "sessions", log: "s-1/agent 7" }],
    ["#code", { view: "pr", repo: null, tab: "description", path: null }],
    ["#code/checkout-api", { view: "pr", repo: "checkout-api", tab: "description", path: null }],
    ["#code/o%2Fapi/files", { view: "pr", repo: "o/api", tab: "code", path: null }],
    [
      "#code/checkout-api/files/src/a%20b.ts",
      { view: "pr", repo: "checkout-api", tab: "code", path: "src/a b.ts" },
    ],
    ["#code/o%2Fapi/commits", { view: "pr", repo: "o/api", tab: "commits", path: null }],
    ["#comments/c12", { view: "comment", id: "c12" }],
  ];

  test.each(PLACES)(
    "%p names one place, and that place is written back as the same address",
    (address, place) => {
      expect(parseRunAddress(address)).toEqual(place);
      expect(formatRunAddress(place)).toBe(address);
    },
  );

  test("an address written by hand opens what it can: a lone #, a file outside artifacts/, a % that encodes nothing, a tab with a slash after it", () => {
    expect(parseRunAddress("#")).toEqual({ view: "overview" });
    expect(parseRunAddress("#comments/")).toEqual({ view: "overview" });
    expect(parseRunAddress("#notes/x.md")).toEqual({
      view: "artifacts",
      file: "notes/x.md",
      section: "",
    });
    expect(parseRunAddress("#artifacts/100%.md")).toEqual({
      view: "artifacts",
      file: "artifacts/100%.md",
      section: "",
    });
    expect(parseRunAddress("#steps/")).toEqual({ view: "activity" });
    expect(parseRunAddress("#code/checkout-api/")).toEqual({
      view: "pr",
      repo: "checkout-api",
      tab: "description",
      path: null,
    });
  });
});

describe("where a run is and what it did last", () => {
  const at = (minute: number): string => `2026-01-01T10:0${minute}:00.000Z`;
  const running = { status: "running", startedAt: at(1) } as const;
  const names = (placed: ReturnType<typeof findRunningSteps>) => placed.map(nameInRound);
  const reviewLoop = (over: Partial<Step>) =>
    step("review-loop", { ...running, type: "loop", iteration: 2, ...over });

  test("each running step is named with its loop's round, a loop between two steps stands for itself, and between steps there is none", () => {
    const review = step("review-loop.code-review", running);
    const fixed = step("review-loop.fix", {});
    const waiting = step("commit", { status: "pending" });
    expect(
      names(findRunningSteps([step("plan", {}), reviewLoop({ children: [fixed, review] })])),
    ).toEqual(["Code review, round 2"]);
    expect(names(findRunningSteps([step("api", running), step("web", running), waiting]))).toEqual([
      "API",
      "Web",
    ]);
    expect(names(findRunningSteps([reviewLoop({ children: [fixed] })]))).toEqual([
      "Review loop, round 2",
    ]);
    expect(findRunningSteps([step("plan", {}), waiting])).toEqual([]);
  });

  test("the last finished step is the newest one with work in it, from an earlier round too, and never the loop, a context step or a skipped one", () => {
    const fix = step("review-loop.fix", { completedAt: at(5) });
    const loop = reviewLoop({
      status: "completed",
      completedAt: at(6),
      rounds: [{ number: 1, steps: [fix] }],
      children: [step("review-loop.code-review", { status: "pending" })],
    });
    const steps = [
      step("plan", { completedAt: at(2) }),
      loop,
      step("compact-after-review", { type: "context", completedAt: at(7) }),
      step("qa", { status: "skipped", completedAt: at(8) }),
    ];
    expect(findLastFinished(steps)).toEqual({ step: fix, round: 1 });
    const failed = step("lint", { status: "failed", completedAt: at(9) });
    expect(findLastFinished([...steps, failed])?.step).toBe(failed);
    expect(findLastFinished([step("plan", running)])).toBeNull();
  });

  test("an agent counts as quiet from ten minutes on, and a clock behind the server's shows no negative time", () => {
    const minute = 60_000;
    expect(
      [-5000, 24_000, minute, 10 * minute - 1, 10 * minute, 78 * minute].map(describeQuiet),
    ).toEqual([
      { text: "Active just now", isQuiet: false },
      { text: "Active 20 sec ago", isQuiet: false },
      { text: "Active 1 min ago", isQuiet: false },
      { text: "Active 9 min ago", isQuiet: false },
      { text: "Nothing for 10 min", isQuiet: true },
      { text: "Nothing for 1 h 18 min", isQuiet: true },
    ]);
  });

  test("a stopped run gives its reason, with the step only when it is inside the loop the head names, and nothing with no reason", () => {
    const qa = step("qa-loop.qa", { status: "failed", reason: "exit 1" });
    const loop = step("qa-loop", { type: "loop", status: "failed", iteration: 2, children: [qa] });
    const stopped = { loop: null, round: null, result: null };
    const inQa = { ...stopped, loop: "qa-loop" };
    expect(describeStop({ ...inQa, current: "qa-loop.qa", round: 2 }, [loop])).toEqual({
      at: "QA, round 2",
      reason: "exit 1",
    });
    const build = step("build", { status: "failed", reason: "exit 2" });
    expect(describeStop({ ...stopped, current: "build" }, [build])).toEqual({
      at: null,
      reason: "exit 2",
    });
    expect(describeStop({ ...stopped, current: "build" }, [step("build", {})])).toBeNull();
    expect(describeStop({ ...stopped, current: null }, [])).toBeNull();

    // a loop out of rounds: its limit and what its last step found, not the engine's words
    const reason = "qa-loop ran 4 times and until never held";
    const children = [step("qa-loop.qa", { summary: "Bug 24 is still open." })];
    const spent = step("qa-loop", { type: "loop", status: "failed", reason, children });
    const told = describeStop({ ...inQa, current: "qa-loop", round: 4 }, [spent]);
    expect(told?.at).toBeNull();
    expect(told?.reason).toMatch(/4 rounds.*Bug 24 is still open\./);
  });
});

describe("what a browser remembers", () => {
  const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  afterEach(() => {
    if (real === undefined) Reflect.deleteProperty(globalThis, "localStorage");
    else Object.defineProperty(globalThis, "localStorage", real);
  });
  const useStorage = (get: () => unknown): void => {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get });
  };
  const storageOf = (held: Map<string, string>) => ({
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => void held.set(key, value),
    removeItem: (key: string) => void held.delete(key),
  });

  test("a saved choice is read back, one never saved is null, and saving null removes only that key", () => {
    const held = new Map<string, string>();
    useStorage(() => storageOf(held));
    expect(readSaved(SAVED.project)).toBeNull();
    save(SAVED.project, "shop");
    save("yok-viewer:pull-request:r-1", "beta");
    expect(readSaved(SAVED.project)).toBe("shop");
    save(SAVED.project, null);
    expect(readSaved(SAVED.project)).toBeNull();
    expect([...held]).toEqual([["yok-viewer:pull-request:r-1", "beta"]]);
  });

  const refuse = (): never => {
    throw new Error("refused");
  };
  test.each([
    ["blocks storage", refuse],
    ["refuses each call", () => ({ getItem: refuse, setItem: refuse, removeItem: refuse })],
  ])("a browser that %s reads as nothing saved, and saving goes on", (_, get) => {
    useStorage(get);
    expect(readSaved(SAVED.person)).toBeNull();
    save(SAVED.person, "u-1");
    save(SAVED.person, null);
  });

  test("the run's page keeps the names its choices are already saved under", () => {
    expect(Object.values(SAVED).filter((key) => key.startsWith("yok-viewer:"))).toEqual([
      "yok-viewer:files",
      "yok-viewer:session-tools",
      "yok-viewer:panel",
      "yok-viewer:comments-width",
      "yok-viewer:diff-style",
      "yok-viewer:files-width",
      "yok-viewer:pr-tab",
      "yok-viewer:merge-method",
    ]);
  });

  test("the last start reads back whole, and text of any other shape is no start at all", () => {
    const start = { project: "yok", workflows: { yok: "quick" }, interaction: false };
    expect(parseStart(JSON.stringify(start))).toEqual(start);
    const others = [
      null,
      "",
      "{",
      "null",
      "[]",
      '"yok"',
      JSON.stringify({ project: "yok", workflows: {} }),
      JSON.stringify({ ...start, project: 7 }),
      JSON.stringify({ ...start, workflows: null }),
      JSON.stringify({ ...start, workflows: ["quick"] }),
      JSON.stringify({ ...start, workflows: { yok: 1 } }),
      JSON.stringify({ ...start, interaction: "no" }),
    ];
    expect(others.map(parseStart)).toEqual(others.map(() => null));
  });
});

describe("resolveFileLink", () => {
  test.each([
    ["spec.md", "artifacts/notes/spec.md", ""],
    ["../options.html#the%20vault", "artifacts/options.html", "the vault"],
    ["#costs", "artifacts/notes/a b.md", "costs"],
    ["100%.md", "artifacts/notes/100%.md", ""],
    ["../../terminal", "terminal", ""],
  ])("%s goes to %s", (href, file, section) => {
    expect(resolveFileLink(href, "artifacts/notes/a b.md")).toEqual({ file, section });
  });

  test.each(["https://example.com/a.md", "mailto:ann@example.com", "/runs", "//example.com"])(
    "%s is the browser's own",
    (href) => {
      expect(resolveFileLink(href, "artifacts/a.md")).toBeUndefined();
    },
  );
});

describe("the search of a run's code", () => {
  const PATHS = ["README.md", "src/total/index.ts", "src/cart/total.ts", "test/cart/total.test.ts"];
  test.each<readonly [string, string, readonly string[]]>([
    [
      "total finds the changed file, then the one whose own name holds it, then the one whose folder does",
      "total",
      ["test/cart/total.test.ts", "src/cart/total.ts", "src/total/index.ts"],
    ],
    [
      "CART/tot finds the two under cart/, whatever the capitals",
      "CART/tot",
      ["test/cart/total.test.ts", "src/cart/total.ts"],
    ],
    ["zzz finds none", "zzz", []],
  ])("SC20: %s", (_label, text, found) => {
    expect(findPaths(PATHS, text, new Set(["test/cart/total.test.ts"]))).toEqual(found);
  });

  const bracketFound = (pieces: ReturnType<typeof markWords>): string =>
    pieces.map(({ text, isFound }) => (isFound ? `[${text}]` : text)).join("");
  const plain = (text: string): CodeQuery => ({ text, isExact: false, isRegex: false });
  test.each<readonly [string, string, CodeQuery, string]>([
    ["both matches are marked", "a total, a TOTAL", plain("total"), "a [total], a [TOTAL]"],
    [
      "a match 80 characters along shows after … and the 12 characters before it",
      `${"x".repeat(68)}const sums, total = 1;`,
      plain("total"),
      "…const sums, [total] = 1;",
    ],
    ["the indent is dropped", "\t  return total;", plain("total"), "return [total];"],
    [
      "a pattern JavaScript does not know leaves the line whole and unmarked",
      "const x = X;",
      { text: "(?i)x", isExact: false, isRegex: true },
      "const x = X;",
    ],
  ])("SC21: %s", (_label, line, query, shown) => {
    const pieces = splitFound(line, query);
    expect(bracketFound(pieces)).toBe(shown);
  });

  test.each<readonly [string, string, CodeQuery, string]>([
    [
      "a path keeps its start, and words over a folder's end are marked",
      "packages/server/src/test/cart/total.ts",
      plain("cart/tot"),
      "packages/server/src/test/[cart/tot]al.ts",
    ],
    ["a line of code keeps its indent", "    return total;", plain("total"), "    return [total];"],
  ])("SC21: whole, %s", (_label, words, query, shown) => {
    expect(bracketFound(markWords(words, query))).toBe(shown);
  });
});

test.each<readonly [string, string | null, readonly string[]]>([
  ["the second newest commit, it and the older ones", "c3", ["c3", "c2", "c1"]],
  ["the newest commit, every one", "c4", ["c4", "c3", "c2", "c1"]],
  ["a commit from before the branch, none of its commits", "c0", []],
  ["nothing, none of its commits", null, []],
])("pushed up to %s get a link to GitHub", (_label, pushed, shas) => {
  const commits = ["c4", "c3", "c2", "c1"].map((sha) => ({ sha }));
  expect([...listPushed(commits, pushed)]).toEqual([...shas]);
});

describe("picked lines of code", () => {
  // two blocks: line 11 changed with a line added under it, and one removed between lines 41 and 42
  const PATCH = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -10,2 +10,3 @@
 ten
-eleven
+ELEVEN
+more
@@ -40,3 +41,2 @@
 forty
-gone\r
 last
`;
  const [diff] = parsePatchFiles(PATCH).flatMap(({ files }) => files);
  if (diff === undefined) throw new Error("the patch was not read");
  type Picked = readonly [side: "old" | "new", startLine: number | null, line: number | null];
  const placeAt = ([side, startLine, line]: Picked) => ({ path: "a.ts", side, startLine, line });

  test.each<readonly [string, Picked, readonly (string | null)[]]>([
    ["one new line", ["new", null, 11], ["ELEVEN"]],
    ["the line it replaced", ["old", null, 11], ["eleven"]],
    ["lines of the second block on the new side", ["new", 41, 42], ["forty", "last"]],
    ["the same block's lines on the old side", ["old", 40, 42], ["forty", "gone", "last"]],
    ["lines that run past the end of a block", ["new", 12, 14], ["more", null, null]],
    ["a whole file", ["new", null, null], []],
  ])("a comment on %s of a change quotes them, and none that is folded", (_label, at, lines) => {
    expect(readPicked(placeAt(at), diff)).toEqual(lines);
  });

  test("a comment on a file that shows every line quotes any of them, without its line end", () => {
    const at = placeAt(["new", 2, 3]);
    expect(readPicked(at, "one\r\ntwo\r\nthree\r\n")).toEqual(["two", "three"]);
    const additionLines = ["one\n", "two\n", "three\n"];
    expect(readPicked(at, { ...diff, isPartial: false, additionLines })).toEqual(["two", "three"]);
  });

  type Pull = Parameters<typeof isOnGitHub>[1];
  const same: Pull = { hunks: diff.hunks, moves: [["b.ts", { path: "b.ts", hunks: [] }]] };
  test.each<readonly [string, Picked, Pull, boolean]>([
    ["a changed line", ["new", null, 11], same, true],
    ["the last line of a block", ["new", null, 12], same, true],
    ["the line after a block", ["new", null, 13], same, false],
    ["a range inside a block", ["new", 10, 12], same, true],
    ["a range that runs past the end of a block", ["new", 11, 13], same, false],
    ["a range from one block into the next", ["new", 12, 41], same, false],
    ["an old line that only the old side's block holds", ["old", null, 40], same, true],
    ["that line's number on the new side", ["new", null, 40], same, false],
    ["the whole of a changed file", ["new", null, null], same, true],
    ["a file with no changes", ["new", null, null], { ...same, hunks: null }, false],
    ["code not compared with GitHub", ["new", null, 11], { ...same, moves: null }, false],
    [
      "a file edited since the push",
      ["new", null, 11],
      { ...same, moves: [["a.ts", { path: "a.ts", hunks: [] }]] },
      false,
    ],
    [
      "a file renamed since the push",
      ["new", null, 11],
      { ...same, moves: [["old.ts", { path: "a.ts", hunks: [] }]] },
      false,
    ],
  ])("whether GitHub takes a comment on %s", (_label, at, pull, isTaken) => {
    expect(isOnGitHub(placeAt(at), pull)).toBe(isTaken);
  });
});
