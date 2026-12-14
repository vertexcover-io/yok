---
status: active
date: 2026-11-30
source: docs/prd-agent-session-sync.md
tags: [sdk, harness-server]
---

# Agent session logs live in their own SQLite file, sessions.db, written only by the yok server

## Context and Problem Statement

yok copies every agent session of a run into yok every few seconds, a heavy and steady write load. SQLite allows one writer per file, and hooks and orchestrate commands open `yok.db` on every call, so session writes sharing that file would make them wait.

## Considered Options

- A separate `sessions.db` in the yok home, opened only by the server with its own migration list
- Session tables inside `yok.db`, beside runs and events

## Decision Outcome

Chosen: a separate `sessions.db`, because it is the only option where a sync write never holds the lock a hook or orchestrate command needs, where processes that never read sessions never open them, and where a damaged or oversized session store can be deleted without touching a single run record. It deliberately departs from keeping every yok record in `yok.db`: run records stay there, session logs do not.

## Consequences

`sessions.run_id` has no foreign key to `runs`, so `deleteRun` removes a run's sessions itself; recordGuard protects `sessions.db` and its `-wal` and `-shm` like `yok.db`.
Any reader other than the server, such as `yok orchestrate history`, opens the file with `openSessionStoreReadOnly`, which never creates, migrates or changes it; never with `openSessionStore`.
