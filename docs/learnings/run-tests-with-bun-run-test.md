---
signal: Use when running the project's whole test suite, or one test file
paths: ["packages/**", "skills/**"]
tags: [testing, bun]
strength: default
---
# Run the suite with `bun run test` and watch that it does not hang

Use the `bun run test` script, which adds `--parallel --timeout 20000 --timings=scripts/test-timings.json`, and never bare `bun test`: without those flags a stuck test can hang the run, and the slowest files no longer start first. Track the run while it goes (a background task with a deadline, not one blocking call): the suite takes about 75 seconds on a 14-core Mac, so a run several times past that is stuck, and you stop it and find the hung test.

Run even a single test file from the repo root: `bunfig.toml` and its preload, which gives tests a `YOK_HOME` of their own and so protects the person's real yok home, load only there.

**Occurrences:**
- 2026-10-27 · a bare `bun test` over all packages ran for over 10 minutes; the user said the suite should not take over 3-4 minutes
- 2026-12-26 · after the test audit split the slowest e2e files and added the timings file, the suite went from about 3 minutes to about 75 seconds
- 2026-12-31 · PR #193: test files run from `packages/server/src` skipped the preload; 16 browser tests failed that pass from the root

**Stale when:** the `test` script in package.json no longer carries `--parallel` or `--timings`, or the suite's normal run time moves far from 75 seconds.
