---
status: active
date: 2026-12-18
source: .yok/safe-db-migrations/artifacts/design.md
tags: [sdk, harness-cli, harness-server, orchestrate-script, agent-sessions]
---

# One function, `processEnv()`, reads the environment; functions never take an `env` to read from

## Context and Problem Statement

Functions took an `env` object to read `YOK_HOME` and `YOK_RUN_ID`, so a test passing `{}` to `openGitHost` dropped the temp `YOK_HOME` the preload set and reached the person's real `~/.yok-dev/yok.db`.

## Considered Options

- One reader: `processEnv()` in `packages/sdk/src/process.ts` returns `process.env`, and a test swaps it with `spyOn`, spreading the real environment
- Pass `env` into every function that reads one, as before

## Decision Outcome

Chosen: one reader, because a test can then only lay values over the real environment, never replace it, so `YOK_HOME` cannot be dropped by accident. Code that builds an environment for a process yok starts (`sessionEnv`, `buildEnv`, spawn options, the server's `gitHost(cwd, env)` exec env) still takes one; `openGitHost`'s own `env` option is gone. `packages/agent-sessions`, which imports nothing of yok's (0018), keeps its own `CODEX_HOME` read.

## Consequences

A boundary test fails when a source file other than `process.ts` reads `process.env`; it skips tests, `fixtures/` programs and `packages/agent-sessions`.
A new reader calls `processEnv()` by name at each use and never caches it, so a test's spy reaches it.
