---
signal: Use when a test needs custom environment values
paths: ["**/*.test.ts"]
tags: [testing, env, yok-home]
strength: default
---
# A mocked env spreads the real one

A test that needs its own environment values spies on `processEnv` and returns the real environment with its values laid over it: `spyOn(sdk, "processEnv").mockReturnValue({ ...process.env, YOK_RUN_ID: "x" })`, restored with `mockRestore()` after each test. Never return a bare object such as `{}` or `{ YOK_RUN_ID: "x" }`: it drops the `YOK_HOME` the test preload set, and the code falls back to the person's real `~/.yok-dev` or `~/.yok`.

**Occurrences:**
- 2026-12-18 · run workflow-order-and-skip: `openGitHost(dir, { exec, env: {} })` in pull-request-routes.test.ts reached `yokHome({})`, opened `~/.yok-dev/yok.db` and migrated it, and every hook of the yok driving the run failed

**Stale when:** `processEnv` in `packages/sdk/src/process.ts` is gone, or the test preload no longer sets `YOK_HOME`.
