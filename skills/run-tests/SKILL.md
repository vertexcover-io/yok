---
name: run-tests
description: >
  Run every test command the audit's test plan lists, three times and once with coverage, and
  report the coverage of the whole suite and of the lines changed in the audit's period. Runs as
  the test-audit workflow's run-tests stage.
summary: Say per repo how many test commands ran and the coverage.
mode: inline
allowed-tools: [Bash, Read, Grep, Glob]
tier: fast
outputs:
  description: Per repo, the coverage, the commands that could not run, and the reason for each value not measured.
  schema: run-tests.output.v1
  module: scripts/coverage.ts
protocols: []
scopes: []
references:
  coverage:
    path: scripts/coverage.ts
    description: Reads lcov reports and prints the coverage of the whole suite and of the lines changed since a time.
  unittest-junit:
    path: scripts/unittest_junit.py
    description: yok's unittest runner that writes a JUnit report; the test plan's lines call it, so do not run it yourself.
  node-junit:
    path: scripts/node_junit.mjs
    description: yok's node --test reporter that writes JUnit with file names; the test plan's lines pass it to node.
---

# Run tests

The input holds `plan`, the test plan: for each repo its `worktreeDir` and its `commands`, each
with a `name`, the `lines` that run it and the `lcov` file its coverage run writes; and `audit`,
audit-start's output, whose `periodStart` begins the audit's period.

This stage runs unattended. Ask nobody anything. A measurement you cannot make is never a reason
to finish with `--error`: give it a null value, its reason under `notMeasured`, and, when a step
broke, a line in `errors`.

## Steps

1. **Run each command's lines in order.** For each repo, run every line of each command one
   after the other, exactly as written, through the Bash tool in the background with a
   30-minute timeout. A line saves its own output, exit code and time; a failing test is no
   reason to stop. Run commands one at a time, so their timings stay fair.
2. **Start what a command needs.** When a command's first run fails because a service, a
   database or a tool is missing, read that run's `output.log` in the folder its line names.
   Start the service with the project's own scripts, then run the command's lines again. When
   that would reset, migrate or seed data the audit did not create, or the tool cannot be
   installed without a person, add the command to `skipped` with the reason.
3. **Measure coverage.** Run
   `yok orchestrate skill run run-tests.coverage LCOV... --repo WORKTREE --since PERIOD_START`
   with every command's `lcov` file that exists. It prints `coverage` and `coverageChanged`,
   the coverage of the lines changed in the period, or null when no changed line is measured.
   When no command wrote an lcov file, both are null with the reason that no command has
   coverage.
4. **Reply** with the `run-tests.output.v1` JSON: `{ repos: [...] }`, one entry per repo with
   `repo`, `coverage`, `coverageChanged`, `skipped`, `notMeasured` and `errors`.
