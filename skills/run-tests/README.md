# run-tests

Runs the test commands the weekly test audit's plan lists. For each repo it runs every command three times and once with coverage, and reports the coverage of the whole suite and of the lines changed in the audit's period. The counts, times, and flaky, failing and slow tests come from `yok orchestrate audit sort`, which reads the JUnit reports these runs leave.

## When it runs

The `test-audit` workflow runs it after `test-plan` (`yok orchestrate audit tests`) and `audit-start`, which opened the audit and fixed its period. It runs unattended and asks nobody anything.

## What it does

1. Runs each command's lines in order; every line saves its output, exit code and time.
2. Starts any service a command needs with the project's own scripts, or lists the command as skipped.
3. Measures coverage from every command's lcov file with `scripts/coverage.ts`.
4. Replies with the coverage, the skipped commands and the steps that broke. A measurement it cannot make gets a null value and its reason; a step that broke is listed in `errors`, which makes the audit partial. It never fails the run over a measurement.

## Inputs and outputs

- Reads: `plan` (test-plan's output) and `audit` (audit-start's output, for `periodStart`).
- Produces: the `run-tests.output.v1` JSON, one entry per repo.

## Files

- `SKILL.md`: the stage contract and its steps.
- `scripts/coverage.ts`: the output schema, and the script that reads lcov reports and prints `coverage` and `coverageChanged`. Run it as `yok orchestrate skill run run-tests.coverage LCOV... --repo WORKTREE --since ISO_TIME`.
- `scripts/coverage.test.ts`: its unit tests.
- `scripts/unittest_junit.py` and `scripts/node_junit.mjs`: the helpers the plan's lines call to write JUnit with each test's file for unittest and node. `scripts/helpers.test.ts` tests them.
