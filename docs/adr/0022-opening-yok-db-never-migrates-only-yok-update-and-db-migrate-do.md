---
status: active
date: 2026-12-18
source: .yok/safe-db-migrations/artifacts/design.md
tags: [sdk, harness-cli, harness-server, release-pipeline]
---

# Opening yok.db or sessions.db never migrates; only `yok update` and `bun run db:migrate` change a schema

## Context and Problem Statement

`openDatabase` migrated every file it opened, so any yok process at a newer schema, a branch's tests included, moved `yok.db` past the older yok driving live runs; that yok then refused the db and every hook of its run failed.

## Considered Options

- Explicit migration: opening refuses any file not at exactly this yok's schema; a migration runs only on purpose, with the server stopped and a backup taken
- Migrate on open, refusing only a newer schema

## Decision Outcome

Chosen: explicit migration, because it is the only option where no process can change a schema under a yok still running on the old one. `openDatabase` opens `yok.db` and `sessions.db` only when `PRAGMA user_version` equals this yok's migration count, and refuses a missing, empty, older or newer file with the fix, leaving it unchanged. `migrateDatabase` runs only from `yok update` (through the new binary's hidden `update --migrate-only`), from `bun run db:migrate` in dev, and from test setup. This amends 0017: `openSessionStore` no longer creates or migrates `sessions.db`; the server still is its only writer, and `openSessionStoreReadOnly` still never changes it. It replaces the guide's "No migrations" principle (`docs/guide/03-core-principles.md` §11).

## Consequences

A fresh install, by `install.sh` (0003), Homebrew or npm, runs `yok update` once before first use to create `yok.db`; `install.sh` itself never migrates.
Every new migration ships through `yok update` and `bun run db:migrate` only; no path a run, hook or server start reaches calls `migrateDatabase`.
