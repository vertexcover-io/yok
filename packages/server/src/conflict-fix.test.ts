import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkSkips, compilePlan } from "@yok/core";
import { conflictFix, findGoingFix } from "./conflict-fix.ts";
import type { RunPullRequest, RunStatus } from "./overview.ts";
import { StartRunBodySchema } from "./protocol.ts";

const PR = "https://github.com/o/alpha/pull/7";

test("the run that resolves a conflict is one the start route takes, and leaves pr-fix with its triage, its workspace, the merge and the reply", async () => {
  const root = join(import.meta.dir, "..", "..", "..");
  const {
    workflow,
    inputs,
    skip = [],
  } = StartRunBodySchema.parse(conflictFix({ project: "shop", pr: PR }));
  const compiled = await compilePlan(join(root, "workflows", `${workflow}.yaml`), root, null);
  if (!compiled.ok) throw new Error(compiled.error);

  expect(checkSkips(compiled.value, skip)).toBeUndefined();
  const left = compiled.value.nodes.map(({ id }) => id).filter((id) => !skip.includes(id));
  expect(left).toEqual(["pr-triage", "create-workspace", "resolve-conflicts", "pr-reply"]);
  expect(inputs.pr).toBe(PR);
});

const run = (id: string, workflow: string, status: RunStatus, url = PR) => {
  const pullRequests: readonly RunPullRequest[] = [{ repo: "o/alpha", number: 7, url }];
  return { id, name: null, workflow, status, pullRequests };
};

test.each(["starting", "running", "blocked"] as const)(
  "a %s pr-fix run on the pull request is the one that resolves it",
  (status) => {
    expect(findGoingFix([run("r-1", "pr-fix", status)], PR)?.id).toBe("r-1");
  },
);

test.each([`${PR}/files`, `${PR}/`, `${PR}#issuecomment-1`, "https://github.com/O/Alpha/pull/7"])(
  "a run started with %s is on the same pull request",
  (url) => {
    expect(findGoingFix([run("r-1", "pr-fix", "starting", url)], PR)?.id).toBe("r-1");
  },
);

test.each([
  ["has ended", run("r-1", "pr-fix", "completed")],
  ["lost its agent", run("r-1", "pr-fix", "gone")],
  ["is of another workflow", run("r-1", "quick", "running")],
  ["is on another pull request", run("r-1", "pr-fix", "running", `${PR}1`)],
  [
    "is on another repository's",
    run("r-1", "pr-fix", "running", "https://github.com/o/alpha-web/pull/7"),
  ],
])("a run that %s resolves nothing", (_label, other) => {
  expect(findGoingFix([other], PR)).toBeUndefined();
});
