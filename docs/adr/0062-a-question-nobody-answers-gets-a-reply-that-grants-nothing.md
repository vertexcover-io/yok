---
status: active
date: 2026-12-30
source: yok run question-timeout (task, and its approved design of 2026-12-30)
tags: [harness-server-to-session, event-store, orchestrate-script]
---

# A question nobody answers in time gets a reply from the waiting hook that grants nothing

## Context and Problem Statement

A question stops a run until somebody answers it, and unattended runs have waited for hours, one for two days. With a time limit set, something must answer in the person's place without deciding for them.

## Considered Options

- The hook that waits beside Claude's menu (ADR 0061) replies that nobody answered, and the agent decides within limits
- The same hook picks the option the agent recommended
- A timer in the yok server that sends the reply

## Decision Outcome

The hook replies that nobody answered, because recommended options have included "Force push, safe" and "Yes, I'll sign in", and a timer must not give a permission only a person can. The agent may take its recommended option only when that is safe and can be undone, and it records an assumption, never the person's decision. The hook checks the clock in the loop it already runs, so a server that is down or restarted changes nothing. The reply goes through the same conditional append as an answer from the page, so a person who was first stands, and `autoAfterMinutes` marks it on `agent.question.submitted` and `agent.question.answered`.

## Consequences

Whatever reads answers must check `autoAfterMinutes` before it says a person answered. An agent with no such hook (Codex, pi) has no time limit. An approval requested with `await-approval` never times out, but one a skill asks for with the question tool does, so that skill must treat the reply as no approval.
