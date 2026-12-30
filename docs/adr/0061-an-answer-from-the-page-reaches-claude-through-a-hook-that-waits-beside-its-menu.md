---
status: active
date: 2026-12-30
source: yok run answer-on-overview (task, and the design review of 2026-12-30)
tags: [harness-server-to-session, event-store, viewer, orchestrate-script]
---

# An answer from the page reaches Claude through a hook that waits beside its menu

## Context and Problem Statement

Claude asks a question in a menu in its terminal, and the run waits until somebody answers there. A person on the run's page must be able to answer that same question, while the menu keeps working and a late answer never lands on Claude's next question.

## Considered Options

- A `PermissionRequest` hook that waits, and picks the answer up from the run's events
- Typing the answer into Claude's menu through tmux
- A Claude HTTP hook that the yok server holds open until somebody answers
- A new table that holds the waiting hook's heartbeat and the answer

## Decision Outcome

The waiting `PermissionRequest` hook, because Claude takes its reply as the answer to that exact call, while keys typed through tmux go to whatever is on screen and could answer the next question or approve a command. The hook records `agent.question.waiting` with its process id, and the server records what a person sends as `agent.question.submitted`; both go on the run's question blocker. Hook and server meet only there, so a server restart loses nothing, which an open HTTP request would. The events and the state already hold the question, so a table would keep it twice. `agent.question.answered`, written only by the PostToolUse hook, stays the one record of what Claude was told.

## Consequences

One idle process waits for each open question, up to a week, and must end itself, since Claude does not stop it when the menu is answered. Any other way to answer, such as Slack, records `agent.question.submitted`; an agent with no such hook keeps its terminal alone.
