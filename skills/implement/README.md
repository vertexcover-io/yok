# implement

Builds a change test-first and commits it: an approved plan, one of its phases, or a plain request. Phases are built one after another: each in its own sub-agent when the node runs with `mode: subagent`, inline otherwise.

## When it runs

Both shipped workflows run it as the `implement` stage: `task` after planning, `quick` straight after create-workspace. The loops' `fix` nodes run the `fix` skill, not this one.

Standalone, invoke it with `/yok:implement` in Claude Code or `$implement` in Codex to build any change. It then reviews its own work with `code-review` and fixes what that finds with `fix`.

## What it does

- Picks the assignment, first match wins: the run's `plan.md`, else the user's request.
- Reads the project's `orchestrate.config.yaml` or `.json` for each package's test, typecheck and lint commands, and the run's baseline to tell old failures from regressions. Loads `code-quality` and `tdd`.
- Builds the phases one at a time in the order of the plan's dependency graph. With `mode: subagent`, each phase gets its own sub-agent in the same worktree; with `mode: inline`, the stage builds them itself.
- Each phase: one test per scenario at the level the plan assigns, then the test files it added or changed, typecheck and lint, then its E2E leg with the runner's JSON saved as evidence. A phase never runs the whole suite.
- After the last phase: the full tests, typecheck and lint, once. Failures get one round of fixes, worked as a batch while rerunning only the failed tests, then one more full run. A failure after that is reported as blocked, not fixed again.
- Builds the layout to the run's `constraints.yaml` when it has one, and writes a layout test per screen that saves each element's position in every state, for the `assert` stage to compare.
- Commits each completed phase with the plan's `## Commit` message. Never pushes.
- Asks the user one question when blocked; if the answer cannot unblock it, finishes the stage with an error rather than reporting unfinished work.

## Inputs and outputs

Reads `workspace` (where to work) and optional `phases` (which to build). Consumes the `plan` artifact when there is one: `.yok/RUN_NAME/artifacts/plan.md` and `phases/phase-N.md`.

Produces the `implementation` artifact, `.yok/RUN_NAME/artifacts/implementation.md`: per phase COMPLETED or BLOCKED with its commit, each scenario and the test that proves it, every check run, and the E2E report or skip note. Also writes `phase-N-e2e.json` or `phase-N-e2e-skipped.md` per phase. The stage output is one line: phases built and the last commit.

## Files

- `SKILL.md`: the stage contract and the full workflow.
- `evals/evals.json`: an eval suite.
