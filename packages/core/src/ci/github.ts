import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import * as z from "zod";
import type { CiProvider, CiStep } from "./index.ts";

const WORKFLOWS = ".github/workflows";

const WorkflowSchema = z.looseObject({
  on: z.unknown(),
  jobs: z
    .record(
      z.string(),
      z.looseObject({
        steps: z
          .array(z.looseObject({ name: z.string().optional(), run: z.string().optional() }))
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
  return Object.entries(parsed.data.jobs).flatMap(([job, { steps }]) =>
    steps.flatMap(({ name, run }) =>
      run === undefined
        ? []
        : [{ workflow, job, step: name ?? `Run ${run.trim().split("\n")[0]}`, run: run.trim() }],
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

export const github: CiProvider = { name: "github", testSteps };
