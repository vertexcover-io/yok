# implement

Builds a change test-first and commits it: an approved plan, one of its phases, or a plain request. Phases are built one after another: each in its own sub-agent when the node runs with `mode: subagent`, inline otherwise.

## When it runs

Both shipped workflows run it as the `implement` stage: `task` after planning, `quick` straight after create-workspace. The loops' `fix` nodes run the `fix` skill, not this one.

Standalone, invoke it with `/yok:implement` in Claude Code or `$yok:implement` in Codex to build any change. It then reviews its own work with `code-review` and fixes what that finds with `fix`.

## What it does

- Sets aside an unapproved plan or design left by a stage the run skipped, then picks the assignment, first match wins: the run's `plan.md`, else the input's `task`, else the user's request.
- With neither a plan nor a `design.md`, first corrects the list of design frames, so qa compares the build only with images of screens to build.
- Reads the project's `orchestrate.config.yaml` or `.json` for each package's test, typecheck and lint commands, and the run's baseline to tell old failures from regressions. Loads `code-quality` and `tdd`.
- Builds the phases one at a time in the order of the plan's dependency graph. With `mode: subagent`, each phase gets its own sub-agent in the same worktree; with `mode: inline`, the stage builds them itself.
- Each phase: one test per scenario at the level the plan assigns, then the test files it added or changed, typecheck and lint. A phase never runs the whole suite.
- After the last phase: every unit and integration test, typecheck and lint, then the e2e flows, once. Failures get one round of fixes, worked as a batch while rerunning only the failed tests, then one more full run. A failure after that is reported as blocked, not fixed again.
- Builds each screen to the values in the run's `design/spec.yaml` when it has one. With no plan, builds to every design frame the run lists.
- Follows the design only for the parts of a screen the plan builds or changes, and leaves the parts it reuses as the app has them. Before each phase is committed, checks every built or changed screen's layout from its code: with the layout guide the project's `AGENTS.md` names, or, where it names none, with the cases in `references/layout-check.md` (the smallest and largest device, the longest text, every state).
- Works with unit and integration tests, which start no simulator. The last phase writes the e2e flows from page objects, and the stage runs them once, on one device, when everything is built.
- Reports each finished phase with `yok orchestrate progress`, so a person following the run sees how far it is.
- Commits each completed phase with the plan's `## Commit` message. Never pushes.
- Asks the user one question when blocked; if the answer cannot unblock it, finishes the stage with an error rather than reporting unfinished work.

## Inputs and outputs

Reads `workspace` (where to work), `task` (what to build when there is no plan) and optional `phases` (which to build). Consumes the `plan` artifact when there is one: `.yok/RUN_NAME/artifacts/plan.md` and `phases/phase-N.md`.

Produces the `implementation` artifact, `.yok/RUN_NAME/artifacts/implementation.md`: per phase COMPLETED or BLOCKED with its commit, each scenario and the test that proves it, every check run, and the e2e report or skip note. Also writes `e2e.json` or `e2e-skipped.md`. The stage output is one line: phases built and the last commit.

## Files

- `SKILL.md`: the stage contract and the full workflow.
- `references/layout-check.md`: how a built or changed screen's layout is checked from its code, shared with the fix stage and code-review.
- `evals/evals.json`: an eval suite.
