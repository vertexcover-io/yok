---
status: active
date: 2026-11-30
source: docs/prd-agent-session-sync.md
tags: [harness-server, agent-sessions]
---

# A loop in the yok server copies agent sessions through @yok/agent-sessions, a library that imports nothing of yok's

## Context and Problem Statement

yok must copy each run's agent conversation from the agent's own log files while the run goes on, without slowing the run, and Samskara reads the same logs with the same parsers.

## Considered Options

- One 3-second loop in the yok server calling `readSession(session, cursor)` from a yok-free package
- Syncing from the agent's hooks (SessionStart, Stop, PostToolUse)
- A file watcher (`fs.watch`) in the server
- Parsers inside `packages/server`

## Decision Outcome

Chosen: the server loop with a yok-free library, because it is the only option where the agent does no extra work per turn and no line written between hooks is missed, where file-system differences between macOS and Linux do not drop changes, and where Samskara can import the same parsers unchanged since the library holds no database, timers, network or yok import.

## Consequences

The library gets only Zod and node built-ins, and a boundaries test refuses any `@yok/` import in it; reading, timing and storage stay in the server's `session-sync.ts`.
