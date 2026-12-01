import {
  type CiFlaky,
  type HealthOutput,
  type HealthPr,
  type HealthRepo,
  type IStorage,
  type JsonValue,
  NonEmptyStringSchema,
  type Result,
} from "@yok/sdk";
import * as z from "zod";
import { expandCommand } from "./audit-tests.ts";
import {
  CI_PROVIDERS,
  type CiChange,
  type CiJob,
  type CiProvider,
  type CiRun,
  type CiStep,
  type GhRun,
  runGh,
} from "./ci/index.ts";
import { formatKey, pickRunner, type Runner, type TestKey, uniqueKeys } from "./runners/index.ts";
import { findNewestArtifacts } from "./workflow/done.ts";

// yok's PRs come from its runs of the last 3 weeks: a PR merged this week was opened by then.
const LOOKBACK_MS = 21 * 24 * 60 * 60 * 1000;

export const HealthInputSchema = z.object({
  workspace: z.object({
    repos: z
      .array(z.object({ name: NonEmptyStringSchema, worktreeDir: NonEmptyStringSchema }))
      .min(1),
  }),
  audit: z.object({
    project: NonEmptyStringSchema,
    periodStart: z.iso.datetime(),
    periodEnd: z.iso.datetime(),
  }),
  provider: NonEmptyStringSchema.default("github"),
});
type HealthInput = z.infer<typeof HealthInputSchema>;

const normalizeUrl = (url: string): string => url.toLowerCase().replace(/\/+$/, "");

// Every PR link yok's runs of this project saved, by repo.
const readYokPrs = async (
  storage: IStorage,
  project: string,
  periodEnd: string,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> => {
  const since = Date.parse(periodEnd) - LOOKBACK_MS;
  const runs = (await storage.runs.listRuns()).filter(
    (run) => run.project === project && Date.parse(run.createdAt) >= since,
  );
  const states = await Promise.all(runs.map((run) => storage.runs.readState(run.id)));
  const links = states.flatMap((state) =>
    state === null
      ? []
      : findNewestArtifacts("pull-request", state.nodeRuns).flatMap((ref) =>
          "url" in ref ? [[ref.name, normalizeUrl(ref.url)] as const] : [],
        ),
  );
  return new Map(
    [...Map.groupBy(links, ([repo]) => repo).entries()].map(([repo, pairs]) => [
      repo,
      new Set(pairs.map(([, url]) => url)),
    ]),
  );
};

type TestStep = Readonly<{ step: CiStep; runners: readonly Runner[] }>;

// The CI steps that run a test command, each with the runners that read its log.
const findTestSteps = async (provider: CiProvider, repoDir: string): Promise<readonly TestStep[]> =>
  (await provider.testSteps(repoDir)).flatMap((step) => {
    const runners = expandCommand(repoDir, step.run, step.cwd).flatMap((expanded) => {
      const runner = pickRunner(expanded.run);
      return runner === undefined ? [] : [runner];
    });
    return runners.length === 0 ? [] : [{ step, runners }];
  });

type Try = Readonly<{
  // unreadable: GitHub failed to answer, so the repo cannot be measured
  result: HealthPr["result"] | "unreadable";
  reason: string | null;
  // null: red, and the log named no test
  failed: readonly TestKey[] | null;
}>;

type Context = Readonly<{
  gh: GhRun;
  provider: CiProvider;
  repo: string;
  steps: readonly TestStep[];
  // first tries already read, by run id, so a run is read once however often it is asked
  tries: Map<number, Try>;
}>;

const notChecked = (reason: string): Try => ({ result: "not_checked", reason, failed: [] });

// GitHub keeps a run's jobs and logs for a limited time; an expired one is not a failed read.
const EXPIRED = /HTTP 4(?:04|10)\b/;

const unreadable = (error: string): Try => ({
  result: "unreadable",
  reason: `GitHub could not be read: ${error}`,
  failed: [],
});

// The failing test steps' logs, read for their test names; a red with no names is still red.
const readFailures = (context: Context, run: CiRun, attempt: number): Try => {
  const jobs = context.provider.jobs(context.gh, context.repo, run.id, attempt);
  if (!jobs.ok) {
    return EXPIRED.test(jobs.error)
      ? notChecked(`GitHub could not be read: ${jobs.error}`)
      : unreadable(jobs.error);
  }
  // a matrix job shows as "NAME (VALUES)"
  const findTest = (job: CiJob, name: string) =>
    context.steps.find(
      ({ step }) =>
        step.workflow === run.workflow &&
        (job.name === step.job || job.name.startsWith(`${step.job} (`)) &&
        step.step === name,
    );
  const failedTests = jobs.value.flatMap((job) =>
    job.steps.flatMap((step) => {
      const test = step.conclusion === "failure" ? findTest(job, step.name) : undefined;
      return test === undefined ? [] : [{ job, test }];
    }),
  );
  if (failedTests.length === 0) {
    const testSteps = jobs.value.flatMap((job) =>
      job.steps.filter((step) => findTest(job, step.name) !== undefined),
    );
    const testsPassed =
      testSteps.length > 0 && testSteps.every((step) => step.conclusion === "success");
    return testsPassed
      ? { result: "green", reason: "the tests passed; a later step failed", failed: [] }
      : notChecked("the tests never ran: an earlier step failed");
  }
  const logs = failedTests.map(({ job, test }) => ({
    test,
    log: context.provider.jobLog(context.gh, context.repo, job.id),
  }));
  const unread = logs.flatMap(({ log }) => (log.ok || EXPIRED.test(log.error) ? [] : [log.error]));
  if (unread[0] !== undefined) return unreadable(unread[0]);
  const keys = logs.flatMap(({ test, log }) =>
    log.ok
      ? test.runners.flatMap((runner) =>
          runner.failuresFromLog(context.provider.stepLog(log.value, test.step)),
        )
      : [],
  );
  return { result: "red", reason: null, failed: keys.length === 0 ? null : uniqueKeys(keys) };
};

const judgeFirstTry = (context: Context, run: CiRun): Try => {
  if (run.status !== "completed") return notChecked("the CI run was still running");
  if (run.attempt > 1) return readFailures(context, run, 1);
  if (run.conclusion === "success") return { result: "green", reason: null, failed: [] };
  if (run.conclusion === "failure") return readFailures(context, run, 1);
  return notChecked(
    `the CI run ended ${run.conclusion ?? "without a result"} before the tests finished`,
  );
};

// A run's first try: the listed conclusion when it has one try, else attempt 1's jobs.
const readFirstTry = (context: Context, run: CiRun): Try => {
  const known = context.tries.get(run.id);
  if (known !== undefined) return known;
  const read = judgeFirstTry(context, run);
  context.tries.set(run.id, read);
  return read;
};

const within = (time: string, from: string, to: string): boolean =>
  Date.parse(time) >= Date.parse(from) && Date.parse(time) <= Date.parse(to);

type Checked = Readonly<{ row: HealthPr; flaky: readonly CiFlaky[] }>;

// One PR: its runs are on its branch between its open and merge times.
const checkPr = (context: Context, pr: CiChange, runs: readonly CiRun[]): Checked => {
  const own = runs.filter(
    (run) => run.branch === pr.branch && within(run.createdAt, pr.createdAt, pr.mergedAt),
  );
  // A re-run that passed after a red first try, on any commit of the PR.
  const flaky = own
    .filter((run) => run.attempt > 1 && run.conclusion === "success")
    .flatMap((run) => {
      const first = readFirstTry(context, run);
      return first.result === "red" ? (first.failed ?? []).map((key) => ({ key, run })) : [];
    });
  const tries = own
    .filter((run) => run.sha === pr.sha)
    .map((run) => ({ run, first: readFirstTry(context, run) }));
  const red = tries.find(({ first }) => first.result === "red");
  const green = tries.find(({ first }) => first.result === "green");
  const base = {
    pr: pr.number,
    url: pr.url,
    title: pr.title,
    mergedAt: pr.mergedAt,
    flaky: [...new Set(flaky.map(({ key }) => formatKey(key)))],
    flakyOn: flaky[0]?.run.sha ?? null,
  };
  const row = ((): HealthPr => {
    if (tries.length === 0) {
      return {
        ...base,
        result: "not_checked",
        reason: "no CI run on the PR's last commit",
        ci: null,
        failed: [],
      };
    }
    if (red !== undefined) {
      const failed = tries.flatMap(({ first }) =>
        first.result === "red" ? (first.failed ?? []) : [],
      );
      const ci = `${red.run.url}/attempts/1`;
      return {
        ...base,
        result: "red",
        reason: null,
        ci,
        failed: failed.length === 0 ? null : [...new Set(failed.map(formatKey))],
      };
    }
    if (green !== undefined) {
      return { ...base, result: "green", reason: green.first.reason, ci: null, failed: [] };
    }
    return {
      ...base,
      result: "not_checked",
      reason: tries[0]?.first.reason ?? null,
      ci: null,
      failed: [],
    };
  })();
  return {
    row,
    flaky: flaky.map(({ key, run }) => ({
      key: formatKey(key),
      file: key.file,
      path: key.path === null ? null : [...key.path],
      leaf: key.leaf,
      pr: pr.number,
      url: `${run.url}/attempts/1`,
      sha: run.sha,
    })),
  };
};

const notMeasured = (repo: string, provider: string, reason: string): HealthRepo => ({
  repo,
  provider,
  status: "not_measured",
  reason,
  value: null,
  green: 0,
  red: 0,
  notChecked: 0,
  prs: [],
  flaky: [],
});

const checkRepo = async (
  input: HealthInput,
  repo: HealthInput["workspace"]["repos"][number],
  yokPrs: ReadonlySet<string>,
  gh: GhRun,
): Promise<HealthRepo> => {
  const provider = CI_PROVIDERS[input.provider];
  if (provider === undefined) {
    return notMeasured(
      repo.name,
      input.provider,
      `CI provider ${input.provider} is not supported yet`,
    );
  }
  const ready = provider.ready(gh, repo.worktreeDir);
  if (!ready.ok) return notMeasured(repo.name, provider.name, ready.error);
  const steps = await findTestSteps(provider, repo.worktreeDir);
  if (steps.length === 0) {
    return notMeasured(repo.name, provider.name, "no CI test step runs on pull requests");
  }
  const changes = provider.mergedChanges(
    gh,
    ready.value,
    input.audit.periodStart,
    input.audit.periodEnd,
  );
  if (!changes.ok) {
    return notMeasured(repo.name, provider.name, `GitHub could not be read: ${changes.error}`);
  }
  const merged = changes.value.filter((change) => yokPrs.has(normalizeUrl(change.url)));
  if (merged.length === 0) {
    return {
      ...notMeasured(repo.name, provider.name, "no yok pull request was merged this week"),
      status: "no_data",
    };
  }
  const from = merged.map((change) => change.createdAt).sort()[0] ?? input.audit.periodStart;
  const runs = provider.runs(gh, ready.value, from, input.audit.periodEnd);
  if (!runs.ok) {
    return notMeasured(repo.name, provider.name, `GitHub could not be read: ${runs.error}`);
  }
  const workflows = new Set(steps.map((test) => test.step.workflow));
  const testRuns = runs.value.filter((run) => workflows.has(run.workflow));
  const context: Context = { gh, provider, repo: ready.value, steps, tries: new Map() };
  const checked = merged.map((pr) => checkPr(context, pr, testRuns));
  const failedRead = [...context.tries.values()].find((read) => read.result === "unreadable");
  if (failedRead !== undefined) {
    return notMeasured(repo.name, provider.name, failedRead.reason ?? "GitHub could not be read");
  }
  const prs = checked.map(({ row }) => row);
  const green = prs.filter((pr) => pr.result === "green").length;
  const red = prs.filter((pr) => pr.result === "red").length;
  const counts = {
    green,
    red,
    notChecked: prs.length - green - red,
    prs,
    flaky: checked.flatMap(({ flaky }) => flaky),
  };
  if (green + red === 0) {
    return {
      repo: repo.name,
      provider: provider.name,
      status: "no_data",
      reason: `none of the ${prs.length} yok merges could be checked`,
      value: null,
      ...counts,
    };
  }
  return {
    repo: repo.name,
    provider: provider.name,
    status: "measured",
    reason: null,
    value: Math.round((green / (green + red)) * 1000) / 10,
    ...counts,
  };
};

export const checkHealth = async (
  storage: IStorage,
  input: JsonValue,
  gh: GhRun = runGh,
): Promise<Result<HealthOutput>> => {
  const parsed = HealthInputSchema.safeParse(input);
  if (!parsed.success)
    return { ok: false, error: `audit health: ${z.prettifyError(parsed.error)}` };
  const yokPrs = await readYokPrs(storage, parsed.data.audit.project, parsed.data.audit.periodEnd);
  const repos = await Promise.all(
    parsed.data.workspace.repos.map((repo) =>
      checkRepo(parsed.data, repo, yokPrs.get(repo.name) ?? new Set(), gh),
    ),
  );
  return { ok: true, value: { repos } };
};
