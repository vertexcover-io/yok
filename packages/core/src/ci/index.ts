import { spawnSync } from "node:child_process";
import type { Result } from "@yok/sdk";
import { github } from "./github.ts";

// One run: step of a CI job. step is the name the provider shows for it: its own name, else
// "Run " and the first line of its command, as GitHub names an unnamed step. cwd is the step's
// working directory, repo-relative.
export type CiStep = Readonly<{
  workflow: string;
  job: string;
  step: string;
  run: string;
  cwd: string;
}>;

// One CLI call to the provider, answering its stdout. Only reads are ever sent.
export type GhRun = (args: readonly string[]) => Result<string>;

// A job log can run to tens of megabytes.
const MAX_OUTPUT = 256 * 1024 * 1024;

export const runGh: GhRun = (args) => {
  const ran = spawnSync("gh", [...args], { encoding: "utf8", maxBuffer: MAX_OUTPUT });
  if (ran.error !== undefined) return { ok: false, error: ran.error.message };
  if (ran.status !== 0) return { ok: false, error: ran.stderr.trim() || `gh exited ${ran.status}` };
  return { ok: true, value: ran.stdout };
};

export type CiChange = Readonly<{
  number: number;
  url: string;
  title: string;
  createdAt: string;
  mergedAt: string;
  branch: string;
  // the change's last commit
  sha: string;
}>;

// One CI run as listed: attempt and conclusion are its newest try's.
export type CiRun = Readonly<{
  id: number;
  workflow: string;
  branch: string;
  sha: string;
  attempt: number;
  status: string;
  conclusion: string | null;
  createdAt: string;
  url: string;
}>;

export type CiJob = Readonly<{
  id: number;
  // as the provider shows it: the job's name, with its matrix values in brackets
  name: string;
  conclusion: string | null;
  steps: readonly Readonly<{ name: string; conclusion: string | null }>[];
}>;

export type CiProvider = Readonly<{
  name: string;
  // every run: step of the repo's CI that runs on pull requests
  testSteps: (repoDir: string) => Promise<readonly CiStep[]>;
  // the repo's name on the provider, or why its CI cannot be read
  ready: (gh: GhRun, repoDir: string) => Result<string>;
  mergedChanges: (gh: GhRun, repo: string, from: string, to: string) => Result<readonly CiChange[]>;
  // every pull-request run created in the window
  runs: (gh: GhRun, repo: string, from: string, to: string) => Result<readonly CiRun[]>;
  jobs: (gh: GhRun, repo: string, runId: number, attempt: number) => Result<readonly CiJob[]>;
  jobLog: (gh: GhRun, repo: string, jobId: number) => Result<string>;
  // the lines of a job's log that one step wrote
  stepLog: (log: string, step: CiStep) => string;
}>;

export const CI_PROVIDERS: Readonly<Record<string, CiProvider>> = { github };
