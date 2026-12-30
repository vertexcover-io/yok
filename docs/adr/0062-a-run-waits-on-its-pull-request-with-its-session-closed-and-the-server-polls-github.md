---
status: active
date: 2026-12-27
source: run wait-for-merge (docs/design-wait-for-merge.md, not in git)
tags: [workflow-engine, harness-server, harness-server-to-session, triggers, git-host]
---

# A run waits on its pull request with its session closed, and the yok server polls GitHub to wake it

## Context and Problem Statement

A run must stay on the pull request it opened until that is merged, which can take days, and act on failed CI, conflicts and comments meanwhile. Something has to watch the pull request, and the wait has to outlive the agent session and a server restart.

## Considered Options

- The server's trigger loop polls the pull request, ends the `wait` step and reopens the session
- The agent session stays open and polls the pull request itself
- GitHub webhooks wake the run

## Decision Outcome

Chosen: the server's trigger loop polls, because it needs no open session, no public address and no new process, and it finds every waiting run again after a restart from the state already in `yok.db`. A `wait` step with `trigger: pull-request` blocks the run with the reason `trigger` and closes its session; the loop ends the step with one `workflow.trigger.fired` event, whose payload is the step's output, and only then reopens the session through the code behind `yok resume`. A pull request closed unmerged cancels the run and reopens nothing. Unlike the triggers of ADR 0008, this one wakes a run and starts none. An open session would hold a terminal and its context for days and die with the machine. Webhooks need a server GitHub can reach, which a yok server on a laptop is not, while polling works for every install; they may later fire the same trigger sooner, with polling as the backup.

## Consequences

`pull-request` is the one trigger kind the engine names: `next` and `done` still know only a wait with a trigger, and what a pull request is stays in `trigger-wait.ts` and the server's `pr-watch.ts`.
A run wakes minutes, not seconds, after a change; one whose session cannot reopen is not retried and waits for `yok resume`.
