---
status: active
date: 2026-12-07
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [sdk, orchestrate-script, harness-server]
---

# `yok orchestrate history` opens sessions.db read-only; the server stays its only writer

## Context and Problem Statement

Amends 0048. The agent that answers questions after a run needs the run's old sessions, which live in `sessions.db`. Under 0048 only the server opened that file, and orchestrate commands never go through the server.

## Considered Options

- `yok orchestrate history search|read` open `sessions.db` themselves with `openSessionStoreReadOnly`: a `readonly` bun:sqlite open that never creates, migrates or switches the file's journal mode, and answers `no sessions recorded` when the file is missing
- A server route that the history commands call
- Copy each run's messages into `yok.db` for the history commands to read

## Decision Outcome

Chosen: a read-only open by the orchestrate command, because orchestrate commands call core directly and never the server, and a read-only open keeps every point of 0048: the server is still the one writer, so no sync write waits on a reader and a reader cannot change the file. Copying messages into `yok.db` would bring back the write load 0048 moved out.

## Consequences

Any reader of `sessions.db` other than the server uses `openSessionStoreReadOnly`, never `openSessionStore`, which creates and migrates. The file may be absent, and a reader says so instead of making it.
