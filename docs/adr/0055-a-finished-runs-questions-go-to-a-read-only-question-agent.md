---
status: active
date: 2026-12-07
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [harness-server, harness-server-to-session, orchestrate-script, event-store, viewer]
---

# After a run ends, a read-only Claude question agent in its own tmux session answers its questions

## Context and Problem Statement

A person asks about a run's code and artifacts after it ends, but a finished run's own agent is never typed into (0053), its session may be killed (0031), and it can change code. Someone must answer, and must not be able to change anything.

## Considered Options

- One question agent per finished Claude run: `claude` in a tmux session `ask-RUN_ID` of its own, recorded in run state by `question-agent.started` and `question-agent.session-added`, closed when idle or stuck, resumed on the next question
- Resume the run's own agent to answer
- A headless `claude -p` per question

## Decision Outcome

Chosen: the question agent, because it is the only option whose limits do not rest on the agent's goodwill. It starts with `--tools Read,Grep,Glob,Bash`, `--permission-mode dontAsk`, Bash allowed only for `yok orchestrate history` and `yok orchestrate comments reply --run-id RUN`, deny rules on the yok home, every `.env` and a second run flag, no MCP server and no setting source, and blank `YOK_RUN_ID`, GitHub and Slack tokens. Claude still lets its own read-only shell commands (`cat`, `git grep`) run unasked, which can read past the deny rules, so a yok PreToolUse hook (`question-agent-guard`) refuses every Bash command but those two, written as one simple command with the answer in a quoted heredoc. A new session gets its questions as its first message, since a fresh Claude's empty box shows a hint that reads as typed text. Resuming the run's own agent would hand questions to an agent that can edit and push; a `claude -p` per question loses the conversation between questions. Codex runs refuse asking after the run (no equivalent controls were proven), and so do runs whose folder is gone.

## Consequences

`question-agent.*` events are written only by the server, so a run's agent cannot name the terminal questions are typed into. A change to the question agent's tools, rules or hook needs the live probe again: no coded test runs Claude's permission check.
