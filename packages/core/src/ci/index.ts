import { github } from "./github.ts";

// One run: step of a CI job. step is the name the provider shows for it: its own name, else
// "Run " and the first line of its command, as GitHub names an unnamed step.
export type CiStep = Readonly<{ workflow: string; job: string; step: string; run: string }>;

export type CiProvider = Readonly<{
  name: string;
  // every run: step of the repo's CI that runs on pull requests
  testSteps: (repoDir: string) => Promise<readonly CiStep[]>;
}>;

export const CI_PROVIDERS: Readonly<Record<string, CiProvider>> = { github };
