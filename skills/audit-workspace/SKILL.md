---
name: audit-workspace
description: >
  Check out the branch of the run an audit measures, read only, in a folder inside the audit
  run, and find the commit it left origin's default branch at, so a metric can measure the lines
  the run changed. Runs as a needed stage in an audit run, before the metrics that need it.
summary: Say which repos were checked out and at which base and head commits.
mode: inline
allowed-tools: [Bash]
tier: fast
inputs:
  description: The measured run's branch and repos, from its create-workspace output.
  schema: audit-workspace.input.v1
outputs:
  description: Each repo's checkout path, base commit and head commit.
  schema: audit-workspace.output.v1
  module: scripts/checkout.ts
protocols: []
scopes: []
references:
  checkout:
    path: scripts/checkout.ts
    description: The script that checks out each repo detached and finds its base.
---

# Audit Workspace

Give the metrics of an audit run a copy of the measured run's final code. The input is an
`audit-workspace.input.v1` object: `branch`, and `repos`, each with `name` and `worktreeDir`.
RUN below is this audit run's name. This stage only reads: it never pushes, commits or changes
the measured run's branch.

Each checkout is a detached git worktree with the project's workspace setup (such as a full
`bun install`) run in it, and nothing removes it when the audit ends: it stays under
`.yok/RUN/checkout`, with an entry in the measured repo's `.git/worktrees`. To reclaim the space,
run `git worktree remove --force PATH` for each checkout once the audit run has finished.

## Steps

1. **Check out the repos.** Run
   `yok orchestrate skill run audit-workspace.checkout --dir .yok/RUN/checkout --branch BRANCH`
   with one `--repo NAME=WORKTREE_DIR` for each repo in the input, through the Bash tool with a
   10-minute timeout, since it runs the project's workspace setup.
   Run it from the project's checkout: when a repo's worktree folder was removed, the script
   checks the branch out from the repo there, or `origin/BRANCH` once the local branch is gone.
2. **Stop on a failure.** If the script exits non-zero, finish the stage with `--error -` and
   its error output.
3. **Reply with its JSON.** The script prints the `audit-workspace.output.v1` object; it is the
   stage's output.
