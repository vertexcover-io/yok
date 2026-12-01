import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "@yok/sdk";
import { parse } from "yaml";
import * as z from "zod";
import { cleanLog } from "../runners/index.ts";
import type { CiChange, CiJob, CiProvider, CiRun, CiStep, GhRun } from "./index.ts";

const WORKFLOWS = ".github/workflows";

const WorkflowSchema = z.looseObject({
  on: z.unknown(),
  jobs: z
    .record(
      z.string(),
      z.looseObject({
        name: z.string().optional(),
        steps: z
          .array(
            z.looseObject({
              name: z.string().optional(),
              run: z.string().optional(),
              "working-directory": z.string().optional(),
            }),
          )
          .default([]),
      }),
    )
    .default({}),
});

// on: pull_request, on: [push, pull_request], or on: { pull_request: ... }.
const runsOnPullRequests = (on: unknown): boolean => {
  if (on === "pull_request") return true;
  if (Array.isArray(on)) return on.includes("pull_request");
  return typeof on === "object" && on !== null && "pull_request" in on;
};

const stepsOf = (workflow: string, text: string): readonly CiStep[] => {
  const parsed = WorkflowSchema.safeParse(parse(text));
  if (!parsed.success || !runsOnPullRequests(parsed.data.on)) return [];
  // GitHub shows a job by its name, else by its key
  return Object.entries(parsed.data.jobs).flatMap(([key, { name: job = key, steps }]) =>
    steps.flatMap(({ name, run, "working-directory": cwd }) =>
      run === undefined
        ? []
        : [
            {
              workflow,
              job,
              step: name ?? `Run ${run.trim().split("\n")[0]}`,
              run: run.trim(),
              cwd: cwd ?? ".",
            },
          ],
    ),
  );
};

const testSteps = async (repoDir: string): Promise<readonly CiStep[]> => {
  const files = await readdir(join(repoDir, WORKFLOWS)).catch(() => []);
  const workflows = files.filter((file) => /\.ya?ml$/.test(file)).sort();
  const read = await Promise.all(
    workflows.map(async (file) => {
      const path = `${WORKFLOWS}/${file}`;
      return stepsOf(path, await readFile(join(repoDir, path), "utf8"));
    }),
  );
  return read.flat();
};

// GitHub's search and run filters take whole seconds.
const toSearchTime = (iso: string): string => iso.replace(/\.\d+Z$/, "Z");

const readJson = <T>(schema: z.ZodType<T>, answered: Result<string>, what: string): Result<T> => {
  if (!answered.ok) return answered;
  try {
    const parsed = schema.safeParse(JSON.parse(answered.value));
    if (parsed.success) return { ok: true, value: parsed.data };
    return { ok: false, error: `GitHub's ${what} reply: ${z.prettifyError(parsed.error)}` };
  } catch {
    return { ok: false, error: `GitHub's ${what} reply is not JSON` };
  }
};

const ORIGIN = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;

const ready = (gh: GhRun, repoDir: string): Result<string> => {
  const origin = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  const repo = ORIGIN.exec(origin.stdout?.trim() ?? "")?.[1];
  if (repo === undefined) return { ok: false, error: "the repo's origin is not on GitHub" };
  const auth = gh(["auth", "status"]);
  if (!auth.ok) return { ok: false, error: `gh is not signed in: ${auth.error}` };
  return { ok: true, value: repo };
};

const ChangesSchema = z.array(
  z.looseObject({
    number: z.int(),
    url: z.string(),
    title: z.string(),
    createdAt: z.string(),
    mergedAt: z.string(),
    headRefName: z.string(),
    headRefOid: z.string(),
  }),
);

// gh pr list answers at most this many; reaching it means some were left out.
const PR_LIMIT = 1000;

const mergedChanges = (
  gh: GhRun,
  repo: string,
  from: string,
  to: string,
): Result<readonly CiChange[]> => {
  const fields = "number,url,title,createdAt,mergedAt,headRefName,headRefOid";
  const search = `merged:${toSearchTime(from)}..${toSearchTime(to)}`;
  const listed = readJson(
    ChangesSchema,
    gh([
      "pr",
      "list",
      "-R",
      repo,
      "--state",
      "merged",
      "--search",
      search,
      "--limit",
      String(PR_LIMIT),
      "--json",
      fields,
    ]),
    "pull requests",
  );
  if (!listed.ok) return listed;
  if (listed.value.length >= PR_LIMIT) {
    return {
      ok: false,
      error: `GitHub listed more merged pull requests than it returns (${PR_LIMIT})`,
    };
  }
  return {
    ok: true,
    value: listed.value.map((change) => ({
      number: change.number,
      url: change.url,
      title: change.title,
      createdAt: change.createdAt,
      mergedAt: change.mergedAt,
      branch: change.headRefName,
      sha: change.headRefOid,
    })),
  };
};

const RunsPageSchema = z.looseObject({
  total_count: z.int(),
  workflow_runs: z.array(
    z.looseObject({
      id: z.int(),
      path: z.string(),
      head_branch: z.string().nullable(),
      head_sha: z.string(),
      run_attempt: z.int(),
      status: z.string(),
      conclusion: z.string().nullable(),
      created_at: z.string(),
      html_url: z.string(),
    }),
  ),
});
type RunsPage = z.infer<typeof RunsPageSchema>;

// GitHub answers at most 1000 runs for a filtered list: 10 pages of 100.
const PAGES = 10;
const PAGE_SIZE = 100;

const toRun = (run: RunsPage["workflow_runs"][number]): CiRun => ({
  id: run.id,
  // a called workflow's path carries "@ref"
  workflow: run.path.replace(/@.*$/, ""),
  branch: run.head_branch ?? "",
  sha: run.head_sha,
  attempt: run.run_attempt,
  status: run.status,
  conclusion: run.conclusion,
  createdAt: run.created_at,
  url: run.html_url,
});

const runs = (gh: GhRun, repo: string, from: string, to: string): Result<readonly CiRun[]> => {
  const read: CiRun[] = [];
  let total = 0;
  for (let page = 1; page <= PAGES; page += 1) {
    const path = `repos/${repo}/actions/runs?event=pull_request&created=${toSearchTime(from)}..${toSearchTime(to)}&per_page=${PAGE_SIZE}&page=${page}`;
    const answered = readJson(RunsPageSchema, gh(["api", path]), "CI runs");
    if (!answered.ok) return answered;
    read.push(...answered.value.workflow_runs.map(toRun));
    total = answered.value.total_count;
    if (answered.value.workflow_runs.length < PAGE_SIZE || read.length >= total) break;
  }
  // a short list would mark the older PRs not checked for the wrong reason
  if (read.length < total) {
    return { ok: false, error: `GitHub listed ${total} runs but returns at most ${read.length}` };
  }
  return { ok: true, value: read };
};

const JobsSchema = z.looseObject({
  jobs: z.array(
    z.looseObject({
      id: z.int(),
      name: z.string(),
      conclusion: z.string().nullable(),
      steps: z
        .array(z.looseObject({ name: z.string(), conclusion: z.string().nullable() }))
        .default([]),
    }),
  ),
});

const jobs = (
  gh: GhRun,
  repo: string,
  runId: number,
  attempt: number,
): Result<readonly CiJob[]> => {
  const answered = readJson(
    JobsSchema,
    gh(["api", `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`]),
    "jobs",
  );
  if (!answered.ok) return answered;
  return {
    ok: true,
    value: answered.value.jobs.map(({ id, name, conclusion, steps }) => ({
      id,
      name,
      conclusion,
      steps: steps.map(({ name, conclusion: done }) => ({ name, conclusion: done })),
    })),
  };
};

// Job logs hold ANSI colours, which newer gh refuses to print without this flag and older gh
// rejects as unknown, so it is sent only after a refusal that names it.
const ALLOW_ESCAPES = "--allow-escape-sequences";

const jobLog = (gh: GhRun, repo: string, jobId: number): Result<string> => {
  const args = ["api", `repos/${repo}/actions/jobs/${jobId}/logs`];
  const read = gh(args);
  if (read.ok || !read.error.includes(ALLOW_ESCAPES)) return read;
  return gh([...args, ALLOW_ESCAPES]);
};

// Each step's part opens with "##[group]Run COMMAND'S FIRST LINE", whatever the step's name.
const stepLog = (log: string, step: CiStep): string => {
  const lines = cleanLog(log);
  const marker = `##[group]Run ${step.run.split("\n")[0]?.trim() ?? ""}`;
  const start = lines.findIndex((line) => line.trimEnd() === marker);
  // another step's log would name its failures as this step's
  if (start === -1) return "";
  const end = lines.findIndex((line, index) => index > start && line.startsWith("##[group]Run "));
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
};

export const github: CiProvider = {
  name: "github",
  testSteps,
  ready,
  mergedChanges,
  runs,
  jobs,
  jobLog,
  stepLog,
};
