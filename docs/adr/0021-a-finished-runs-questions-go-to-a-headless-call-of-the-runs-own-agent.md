---
status: active
date: 2026-12-14
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [harness-server, harness-server-to-session, orchestrate-script, event-store, viewer]
---

# After a run ends, its questions go to a headless call of the run's own agent, and the server posts the answers

## Context and Problem Statement

A person asks about a run's code and artifacts after it ends, but a finished run's own agent is never typed into and the Stop hook may have closed its session. Someone must answer, for Claude and Codex runs alike.

## Considered Options

- One headless call per delivery through `IAgentProvider.run` (`claude -p`, `codex exec`), of the run's own agent type with the run's model, permission mode and env; a follow-up resumes the session; the server posts the answers
- A locked-down interactive question agent in a tmux session of its own: its own tool list, deny rules, PreToolUse guard hook and blanked env, for Claude only
- Resume the run's own agent to answer

## Decision Outcome

Chosen: the headless call, because it adds nothing of its own to the agents or the hooks: it reuses `IAgentProvider.run`, so a Codex run is answered the same way, and there is no terminal to open, read, close when idle or kill. Its cost is that "answer only, change nothing" rests on the system prompt alone: the call has the permission mode the run launched with, or `auto` for a run that stored none, since no one is there to approve a prompt (Codex: approvals and sandbox bypassed, as in a run) and the run's session env. The tmux question agent held that limit in code, but took its own launch arguments, a guard hook, screen reading and idle closing, and had no Codex form. Resuming the run's own agent would restart the workflow's session to answer a question. A headless call loads no yok hooks, so the SessionStart hook never links its session: the server links it to the run as a chat, `{ agent, sessionId, mode: "chat" }` in the run's sessions. A session with no mode is a workflow session, so rows stored before modes read unchanged. The conversation is kept by resuming the run's last linked session when it is a chat. When it is a workflow session, as after `yok resume`, or when the resume fails, a new chat starts and is linked, since each message holds its whole thread. The agent reads the run with `yok orchestrate history` and replies with one JSON object; the server posts each answer as `answered` or `declined`, and declines a question with no answer (a failed call, the 10 minute limit, an id left out) with "no answer was given". A run whose folder is gone refuses asking.

## Consequences

A run's deliveries take turns and a call lasts its whole delivery, so a `delivered` question whose run agent is gone has no one answering and is asked again, and an answer is never posted on a thread that gained a user entry during the call. Only the server links a session with `mode: "chat"`; the SessionStart hook and `orchestrate link-session` link workflow sessions, so a run's agent cannot name the session a question resumes. A chat always runs on the run's own agent type and is linked after the run's first session, so the run's first session stays the workflow's. Hooks and helpers that look a session up (`findSessionRun`, `findSessionAgent`), session sync and `yok resume` match workflow sessions only, and events and `activeSessions` keep the plain `{ agent, sessionId }` shape. No session start or end event is written for a chat: its `artifact.comment.delivered` and `artifact.comment.replied` events mark them. `yok orchestrate history show` lists a chat with its mode.
