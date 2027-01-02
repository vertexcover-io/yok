---
status: active
date: 2027-01-02
source: yok run chats-section (task)
tags: [harness-server, harness-server-to-session, event-store, viewer, orchestrate-script]
---

# A chat is a run whose one step never finishes, and its agent only asks for runs

## Context and Problem Statement

People think ideas through with an agent in a separate app, then start runs in yok by hand. The Chats page brings that conversation into yok. It needs a live terminal, files, comments, questions and resume, all of which a run has, and it must be able to start runs, which only the server may do.

## Considered Options

- A chat is a run of a shipped one-step workflow, told apart by its source
- A chat is its own record, with its own table, routes and session handling
- The chat's agent starts runs itself, with `yok run`

## Decision Outcome

A chat is a run of the `chat` workflow with `source: "chat"`. The run's folder, terminal, viewer, comments, blockers and resume serve it unchanged, for Claude, Codex and Pi. A second record would have needed a copy of each. Every list of runs leaves out that source, and the Chats page lists nothing else. `chat.ts`, which answers questions on a finished run, is unrelated: the page's code is `chats.ts`.

The chat's agent never starts a run. `yok orchestrate start-run` stores `agent.run.requested`, which blocks the chat with the reason `run-request`, and the command never calls the server (ADR 0001). The person confirms or cancels on the page. The server then starts the run through the same code as Home's start box and stores `agent.run.answered`. That answer reaches the agent the way a comment does: it is tried again until the agent takes it, which `agent.run.answer.delivered` records, and it waits while the chat is not running.

The server limits how many chats one person has running, since each holds an agent's memory. Over the soft limit it closes the idle agents used longest ago. At the hard limit it refuses. Closing an agent stores `agent.closed`, which says whether the person or yok did it, and leaves the run neither failed nor cancelled. Opening the chat again resumes the same conversation, or starts it again from the first message when its agent had not named it yet.

## Consequences

Code that lists runs has to leave chats out.
A chat's status is read from its agent's screen, so a provider must say whether its agent is working (`AgentScreen.isWorking`), and a new agent version can break that reading.
Which chats are on screen, starting or closing is kept in the server's memory: after a restart, a chat counts as off screen until its page connects again.
