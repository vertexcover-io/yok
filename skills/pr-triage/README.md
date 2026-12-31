# pr-triage

Reads an open pull request and turns the run's prompt into the work list the rest of the run builds from.

## When it runs

First stage of the `pr-fix` workflow.

## Inputs and outputs

- Reads: `pr` (a number in the project's repo, or a URL) and `prompt` (schema `pr-triage.input.v1`).
- Produces: a `pr-triage.output.v1` object with `task`, `pr` (repo, number, URL, branch, base, head), `hasConflicts`, `items` (each with the id of the comment or review that asks, when someone wrote it) and `leftOut`, also saved as the `pr-triage` artifact, and a `pull-request` link artifact named after the repository, which the runs list shows.

## Files

- `SKILL.md`: the stage contract and its five steps.
- `scripts/pr.ts`: reads the pull request on the project's git host and prints its facts; holds the stage's schemas.
- `evals/evals.json`: an eval suite.
