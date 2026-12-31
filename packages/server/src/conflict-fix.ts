import type { RunSummary } from "./overview.ts";
import type { StartRunBody } from "./protocol.ts";

// The run that resolves a pull request's conflicts, for the page that starts it and the server that
// keeps it to one at a time. Types only from the other files: the page cannot load their modules.

export const CONFLICT_WORKFLOW = "pr-fix";

// Its resolve-conflicts step merges, runs the checks and pushes, so nothing after it has work left
// but the reply.
const NOT_NEEDED = [
  "design",
  "planning",
  "compact-after-planning",
  "implement",
  "compact-after-implement",
  "review-loop",
  "compact-after-review",
  "qa-loop",
];

// pr is the pull request's address. The prompt names no branch: anyone can name one, and the run does
// what its prompt says.
export const conflictFix = ({
  project,
  pr,
}: Readonly<{ project: string; pr: string }>): StartRunBody => ({
  project,
  workflow: CONFLICT_WORKFLOW,
  inputs: {
    pr,
    prompt:
      "Merge the base branch into this pull request's branch, resolve the conflicts, run the checks and push. Change nothing else.",
  },
  skip: NOT_NEEDED,
});

type PullRequestRun = Pick<RunSummary, "id" | "name" | "workflow" | "status" | "pullRequests">;

export const GOING_STATUSES = ["starting", "running", "blocked"] as const;

// A person may paste any address of a pull request: one of its pages, or with other capitals.
export const pullRequestKey = (address: string): string => {
  const [, repo, number] = /^(https:\/\/[^/]+\/[^/]+\/[^/]+)\/pull\/(\d+)/i.exec(address) ?? [];
  return repo === undefined ? address : `${repo.toLowerCase()}/pull/${number}`;
};

// The run that already works on the pull request at PR. One started with the bare number is found
// only once its first step has stored the address.
export const findGoingFix = <T extends PullRequestRun>(
  runs: readonly T[],
  pr: string,
): T | undefined =>
  runs.find(
    ({ workflow, status, pullRequests }) =>
      workflow === CONFLICT_WORKFLOW &&
      GOING_STATUSES.some((going) => going === status) &&
      pullRequests.some(({ url }) => pullRequestKey(url) === pullRequestKey(pr)),
  );
