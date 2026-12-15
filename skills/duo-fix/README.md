# duo-fix

Applies the approved issues of a `duo-audit` to an iOS app, one category at a time, and records what happened to each.

## When it runs

It is the `duo-fix` node of the `duo-ready` and `duo-screens` workflows, skipped when you approved no issue. Standalone, invoke it with `/yok:duo-fix` in Claude Code or `$duo-fix` in Codex, with the path of a `duo-issues.json`.

## What it does

- Takes the categories in a fixed order, because an early fix, such as a shared device check, often removes a later issue.
- Reads only the fix reference of the category it is on.
- Fixes each issue as approved, with your answer where one was asked, and makes one commit per category.
- Adds a new version of a helper beside the old one when screens outside the run use it, and marks the old one `DUO-OLD`. When the last screen moves off it, deletes it.
- Records each issue as fixed with its commit, or as skipped or blocked with the reason.
- Runs the full tests, typecheck and lint at the end, then pushes, in a run only.
- Writes the list of checks `qa` drives on the Duo simulator.

## Inputs and outputs

Reads `workspace`, and the `duo-issues` artifact. Produces `duo-fixes.json` (one outcome per approved issue) and `implementation.md` (the report). The output is `{ fixed, skipped, blocked, qaTask }`.

`done` refuses the stage while an approved issue has no outcome, a fixed issue's old code is still in its file with no reason, an old helper other screens use is gone or unmarked, a recorded commit is not in the repo, or a commit adds a check for the Duo itself.

## Files

- `SKILL.md`: the stage contract and its steps.
- `references/fixes/`: one file per kind of fix.
- `references/`: the working rules, the platform facts, and how to check a screen on the simulator.
- `scripts/fix.ts`: the `next`, `record` and `report` commands, the schemas and the verifier. It reads the audit's schema from `duo-audit`.
- `evals/evals.json`: an eval suite.
