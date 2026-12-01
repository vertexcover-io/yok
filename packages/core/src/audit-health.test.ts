import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HealthPr, HealthRepo } from "@yok/sdk";
import { withStorage } from "@yok/sdk/internal";
import { checkHealth } from "./audit-health.ts";
import type { GhRun } from "./ci/index.ts";
import { prState, savedRun, seedRuns, tempDir, tempRepo } from "./test-orchestrate.ts";

const PERIOD = { periodStart: "2026-11-24T02:00:00.000Z", periodEnd: "2026-12-01T02:00:00.000Z" };
const KEY = "refunds.test.ts | refunds > rounds a 2% fee down";

type FakeRun = Readonly<{
  id: number;
  branch: string;
  sha: string;
  attempt: number;
  conclusion: string | null;
  status?: string;
  createdAt?: string;
}>;

const PRS = [
  { number: 106, branch: "fix-a", sha: "a1b2c3" },
  { number: 108, branch: "learn-policy", sha: "8db3d32" },
  { number: 109, branch: "other", sha: "999999" },
  { number: 110, branch: "fix-c", sha: "77aa01" },
];

const WORKED_RUNS: readonly FakeRun[] = [
  { id: 1, branch: "fix-a", sha: "a1b2c3", attempt: 1, conclusion: "failure" },
  { id: 2, branch: "learn-policy", sha: "8db3d32", attempt: 1, conclusion: "success" },
  { id: 3, branch: "learn-policy", sha: "39cbd7a", attempt: 2, conclusion: "success" },
  { id: 4, branch: "fix-c", sha: "77aa01", attempt: 1, conclusion: "success" },
];

const FAILING_LOG = [
  "2026-11-26T10:00:00.0000000Z ##[group]Run bun test",
  "2026-11-26T10:00:01.0000000Z refunds.test.ts:",
  "2026-11-26T10:00:02.0000000Z (fail) refunds > rounds a 2% fee down [0.20ms]",
  "2026-11-26T10:00:03.0000000Z ##[group]Run bun run lint",
].join("\n");

type World = Readonly<{
  runs?: readonly FakeRun[];
  steps?: readonly Readonly<{ name: string; conclusion: string }>[];
  log?: string;
  // the failing job's name
  job?: string;
  fails?: "auth" | "runs" | "jobs" | "log" | "log-expired";
}>;

// A fake gh that answers like GitHub for PRS and the world's runs, and records what was asked.
const fakeGh = (world: World, calls: string[]): GhRun => {
  const {
    runs = WORKED_RUNS,
    steps = [{ name: "Test", conclusion: "failure" }],
    log = FAILING_LOG,
  } = world;
  return (args) => {
    const text = args.join(" ");
    calls.push(text);
    if (text === "auth status") {
      return world.fails === "auth" ? { ok: false, error: "no token" } : { ok: true, value: "ok" };
    }
    if (text.startsWith("pr list")) {
      return {
        ok: true,
        value: JSON.stringify(
          PRS.map((pr) => ({
            number: pr.number,
            url: `https://github.com/acme/web/pull/${pr.number}`,
            title: `PR ${pr.number}`,
            createdAt: "2026-11-25T09:00:00Z",
            mergedAt: "2026-11-27T09:00:00Z",
            headRefName: pr.branch,
            headRefOid: pr.sha,
          })),
        ),
      };
    }
    if (text.includes("actions/runs?")) {
      if (world.fails === "runs") return { ok: false, error: "HTTP 502" };
      return {
        ok: true,
        value: JSON.stringify({
          total_count: runs.length,
          workflow_runs: runs.map((run) => ({
            id: run.id,
            path: ".github/workflows/test.yml",
            head_branch: run.branch,
            head_sha: run.sha,
            run_attempt: run.attempt,
            status: run.status ?? "completed",
            conclusion: run.conclusion,
            created_at: run.createdAt ?? "2026-11-26T10:00:00Z",
            html_url: `https://github.com/acme/web/actions/runs/${run.id}`,
          })),
        }),
      };
    }
    const jobsOf = /actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(text);
    if (jobsOf !== null) {
      if (world.fails === "jobs") return { ok: false, error: "HTTP 502" };
      return {
        ok: true,
        value: JSON.stringify({
          jobs: [
            { id: Number(jobsOf[1]) * 10, name: world.job ?? "test", conclusion: "failure", steps },
          ],
        }),
      };
    }
    if (/actions\/jobs\/\d+\/logs/.test(text)) {
      if (world.fails === "log") return { ok: false, error: "HTTP 502" };
      if (world.fails === "log-expired") return { ok: false, error: "Gone (HTTP 410)" };
      return { ok: true, value: log };
    }
    return { ok: false, error: `unexpected gh ${text}` };
  };
};

type Seeded = Readonly<{ id: string; project: string; createdAt: string; prs: readonly number[] }>;

const WORKED_SEED: readonly Seeded[] = [
  { id: "r-1", project: "web", createdAt: "2026-11-25T09:00:00.000Z", prs: [106, 108] },
  { id: "r-2", project: "web", createdAt: "2026-11-26T09:00:00.000Z", prs: [110] },
  { id: "r-old", project: "web", createdAt: "2026-10-27T09:00:00.000Z", prs: [90] },
  { id: "r-api", project: "api", createdAt: "2026-11-26T09:00:00.000Z", prs: [109] },
];

// A temp yok home with the seeded runs, and a temp git repo of acme/web with yok's test.yml.
const TEST_YML =
  "on: pull_request\njobs:\n  test:\n    steps:\n      - name: Test\n        run: bun test\n      - name: Lint\n        run: bun run lint\n";

const fixture = async (seed: readonly Seeded[], workflow = TEST_YML) => {
  const home = tempDir();
  const repo = tempRepo();
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/web.git"], {
    cwd: repo,
  });
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".github", "workflows", "test.yml"), workflow);
  // a project is one folder, so another project's runs live in a folder of their own
  const folders = new Map([["web", repo]]);
  await seedRuns(
    home,
    seed.map(({ id, project, createdAt }) => {
      const folder = folders.get(project) ?? tempRepo();
      folders.set(project, folder);
      return savedRun(folder, { id, project, createdAt });
    }),
  );
  await withStorage(home, async (storage) => {
    for (const { id, prs } of seed)
      await storage.runs.initRun(id, `run-${id}`, prState(id, "web", prs));
  });
  return { home, repo };
};

const input = (repo: string, provider = "github") => ({
  workspace: { repos: [{ name: "web", worktreeDir: repo }] },
  audit: { project: "web", ...PERIOD },
  provider,
});

type Measured = Readonly<{ repo: HealthRepo; calls: readonly string[] }>;

const measure = async (
  world: World,
  options: Readonly<{ seed?: readonly Seeded[]; provider?: string; workflow?: string }> = {},
): Promise<Measured> => {
  const { home, repo } = await fixture(options.seed ?? WORKED_SEED, options.workflow);
  const calls: string[] = [];
  const checked = await withStorage(home, (storage) =>
    checkHealth(storage, input(repo, options.provider), fakeGh(world, calls)),
  );
  if (!checked.ok) throw new Error(checked.error);
  const [first] = checked.value.repos;
  if (first === undefined) throw new Error("no repo answered");
  return { repo: first, calls };
};

const rowOf = (measured: Measured, pr: number) => measured.repo.prs.find((row) => row.pr === pr);

describe("checkHealth", () => {
  test("SC9302: the worked example is 2 green and 1 red, with the re-run's test flaky and other PRs left out", async () => {
    const { repo, calls } = await measure({});

    expect(repo).toMatchObject({
      status: "measured",
      value: 66.7,
      green: 2,
      red: 1,
      notChecked: 0,
    });
    expect(repo.prs.map((row) => row.pr).sort()).toEqual([106, 108, 110]);
    const red = repo.prs.find((row) => row.pr === 106);
    expect(red).toMatchObject({ result: "red", failed: [KEY] });
    expect(red?.ci).toEndWith("/attempts/1");
    expect(repo.prs.find((row) => row.pr === 108)).toMatchObject({
      result: "green",
      flaky: [KEY],
      flakyOn: "39cbd7a",
    });
    expect(repo.flaky.map((flaky) => [flaky.key, flaky.pr])).toEqual([[KEY, 108]]);
    const asked = (prefix: string) => calls.filter((call) => call.startsWith(prefix));
    expect(asked("auth status")).toHaveLength(1);
    expect(asked("pr list")).toHaveLength(1);
    expect(calls.filter((call) => call.includes("actions/runs?"))).toHaveLength(1);
    expect(calls.filter((call) => call.endsWith("/jobs?per_page=100")).sort()).toEqual([
      "api repos/acme/web/actions/runs/1/attempts/1/jobs?per_page=100",
      "api repos/acme/web/actions/runs/3/attempts/1/jobs?per_page=100",
    ]);
    expect(calls.filter((call) => call.includes("/logs")).sort()).toEqual([
      "api repos/acme/web/actions/jobs/10/logs",
      "api repos/acme/web/actions/jobs/30/logs",
    ]);
  });

  const only106 = [
    { id: "r-1", project: "web", createdAt: "2026-11-25T09:00:00.000Z", prs: [106] },
  ];

  test("SC9303 (a): a last-commit run that passed on attempt 2 over a red attempt 1 is red and its keys are flaky", async () => {
    const run = { id: 1, branch: "fix-a", sha: "a1b2c3", attempt: 2, conclusion: "success" };
    const measured = await measure({ runs: [run] }, { seed: only106 });
    expect(rowOf(measured, 106)).toMatchObject({ result: "red", flaky: [KEY] });
  });

  test("SC9303 (b): a cancelled last-commit run is not checked and is left out of the %", async () => {
    const run = { id: 1, branch: "fix-a", sha: "a1b2c3", attempt: 1, conclusion: "cancelled" };
    const measured = await measure(
      { runs: [run, ...WORKED_RUNS.slice(1)] },
      {
        seed: [
          ...only106,
          { id: "r-2", project: "web", createdAt: "2026-11-26T09:00:00.000Z", prs: [110] },
        ],
      },
    );
    expect(rowOf(measured, 106)).toMatchObject({ result: "not_checked" });
    expect(rowOf(measured, 106)?.reason).toEndWith("cancelled before the tests finished");
    expect(measured.repo).toMatchObject({ value: 100, green: 1, red: 0, notChecked: 1 });
  });

  test("SC9303 (c): a PR with no run on its last commit is not checked", async () => {
    const measured = await measure({ runs: [] }, { seed: only106 });
    expect(rowOf(measured, 106)).toMatchObject({
      result: "not_checked",
      reason: "no CI run on the PR's last commit",
    });
  });

  test("SC9303 (d): a red first try after every test step passed is green", async () => {
    const steps = [
      { name: "Test", conclusion: "success" },
      { name: "Lint", conclusion: "failure" },
    ];
    const measured = await measure({ steps }, { seed: only106 });
    expect(rowOf(measured, 106)?.result).toBe("green");
  });

  test("SC9303 (e): a failing test step whose log names no test is red with names unknown", async () => {
    const measured = await measure({ log: "Segmentation fault" }, { seed: only106 });
    expect(rowOf(measured, 106)).toMatchObject({ result: "red", failed: null });
  });

  test("a failing step is matched by its job too, when two jobs have a step of that name", async () => {
    const workflow = [
      "on: pull_request",
      "jobs:",
      "  unit:",
      "    steps:",
      "      - name: Test",
      "        run: bun test ./unit",
      "  e2e:",
      "    name: End to end",
      "    steps:",
      "      - name: Test",
      "        run: bun test ./e2e",
    ].join("\n");
    const log = FAILING_LOG.replace("Run bun test", "Run bun test ./e2e");
    const measured = await measure({ log, job: "End to end" }, { seed: only106, workflow });
    expect(rowOf(measured, 106)).toMatchObject({ result: "red", failed: [KEY] });
  });

  test("a run on the PR's branch and commit made after its merge is left out", async () => {
    const after = {
      id: 5,
      branch: "fix-a",
      sha: "a1b2c3",
      attempt: 1,
      conclusion: "failure",
      createdAt: "2026-11-28T10:00:00Z",
    };
    const green = { ...after, id: 1, conclusion: "success", createdAt: "2026-11-26T10:00:00Z" };
    const measured = await measure({ runs: [green, after] }, { seed: only106 });
    expect(rowOf(measured, 106)?.result).toBe("green");
  });

  test("a yok run older than 21 days does not make its PR yok's", async () => {
    const { repo } = await measure(
      {},
      {
        seed: [
          ...only106,
          { id: "r-old", project: "web", createdAt: "2026-11-09T09:00:00.000Z", prs: [110] },
        ],
      },
    );
    expect(repo.prs.map((row) => row.pr)).toEqual([106]);
  });

  const last = { id: 1, branch: "fix-a", sha: "a1b2c3", attempt: 1 };
  test.each<readonly [string, World, Partial<HealthPr>]>([
    [
      "an earlier commit red and the last one green is green",
      {
        runs: [
          { ...last, id: 7, sha: "0ld5ha", conclusion: "failure" },
          { ...last, conclusion: "success" },
        ],
      },
      { result: "green", failed: [], flaky: [] },
    ],
    [
      "a red and a green run on the last commit is red",
      {
        runs: [
          { ...last, conclusion: "success" },
          { ...last, id: 2, conclusion: "failure" },
        ],
      },
      { result: "red", failed: [KEY] },
    ],
    [
      "a red run whose test step was skipped after an earlier step failed is not checked",
      {
        runs: [{ ...last, conclusion: "failure" }],
        steps: [
          { name: "Install", conclusion: "failure" },
          { name: "Test", conclusion: "skipped" },
        ],
      },
      { result: "not_checked", reason: "the tests never ran: an earlier step failed" },
    ],
    [
      "a run still in progress is not checked",
      { runs: [{ ...last, conclusion: null, status: "in_progress" }] },
      { result: "not_checked", reason: "the CI run was still running" },
    ],
    [
      "a run red again after attempt 1 is red, with no flaky test",
      { runs: [{ ...last, attempt: 2, conclusion: "failure" }] },
      { result: "red", failed: [KEY], flaky: [] },
    ],
  ])("%s", async (_, world, row) => {
    const measured = await measure(world, { seed: only106 });
    expect(rowOf(measured, 106)).toMatchObject(row);
  });

  test("SC9303 (f): a provider other than github is not measured, as not supported yet", async () => {
    const { repo } = await measure({}, { provider: "gitlab" });
    expect(repo).toMatchObject({
      status: "not_measured",
      reason: "CI provider gitlab is not supported yet",
    });
  });

  test("SC9303 (g): a gh that is not signed in leaves the repo not measured, naming gh", async () => {
    const { repo } = await measure({ fails: "auth" });
    expect(repo.status).toBe("not_measured");
    expect(repo.reason).toContain("gh");
  });

  test("SC9303 (h): a failing actions/runs call leaves the repo not measured, naming GitHub", async () => {
    const { repo } = await measure({ fails: "runs" });
    expect(repo.status).toBe("not_measured");
    expect(repo.reason).toContain("GitHub");
  });

  test.each(["jobs", "log"] as const)(
    "a failing GitHub read of a red run's %s leaves the repo not measured, naming GitHub",
    async (fails) => {
      const { repo } = await measure({ fails });
      expect(repo.status).toBe("not_measured");
      expect(repo.reason).toContain("GitHub");
    },
  );

  test("an expired job log leaves the PR red with names unknown", async () => {
    const measured = await measure({ fails: "log-expired" }, { seed: only106 });
    expect(measured.repo.status).toBe("measured");
    expect(rowOf(measured, 106)).toMatchObject({ result: "red", failed: null });
  });

  test("SC9303 (i): no yok PR merged this week is no_data", async () => {
    const { repo } = await measure({}, { seed: [] });
    expect(repo).toMatchObject({
      status: "no_data",
      reason: "no yok pull request was merged this week",
    });
  });

  test("SC9303 (j): every merged yok PR not checked is no_data", async () => {
    const cancelled = WORKED_RUNS.map((run) => ({ ...run, conclusion: "cancelled" }));
    const { repo } = await measure(
      { runs: cancelled },
      {
        seed: [
          { id: "r-1", project: "web", createdAt: "2026-11-25T09:00:00.000Z", prs: [106, 110] },
        ],
      },
    );
    expect(repo).toMatchObject({
      status: "no_data",
      reason: "none of the 2 yok merges could be checked",
    });
  });
});
