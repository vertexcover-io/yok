---
status: active
date: 2026-12-30
source: run page-change-requests (docs/design-wait-for-merge.md, not in git)
tags: [harness-server, harness-server-to-session, triggers, viewer]
---

# A headless call tells a waiting run's change requests from its questions, and the server wakes the run once a person starts them

## Context and Problem Statement

A run that waits on its pull request (ADR 0063) has no open session, so what a person writes on its page has no agent to be typed into. Some of it asks a question and some asks for a change, and only a change is worth waking the run for.

## Considered Options

- The headless call of ADR 0021 reads each comment and marks a change `requested`; the server wakes the run for it
- The person says which it is, with a second button or box
- Every page comment wakes the run, whose own agent sorts them
- A `requested` change wakes the run at once, or waits until a person presses Start on the whole list
- The person picks one of two named agents, one that acts at once and one that saves changes

## Decision Outcome

Chosen: the headless call sorts, because the page keeps one box, a question costs one short call and leaves the run waiting, and the call that already answers an ended run's questions does this for every agent type. A second button would leave the choice to the person, who does not always know whether they ask or request. Waking for every comment would reopen a days-old session just to answer a question such as "why a loop?". The call still changes nothing and has no command that wakes a run: it only gives the comment its status. The change is then saved until a person presses Start, since a person who reviews asks for several, and a round for each means a draft, a push and a CI run for each. Start stores `artifact.comment.started` with the ids of the requests the page listed, and the server's trigger loop acts on those alone. While the run's own session is open, every message goes to it and nothing is saved: a second list for a later round, or two agents to pick from, asks the person to know too much. The page says over its box what happens to a message now. The loop sends the request in the same `workflow.trigger.fired` event as the pull request's failed checks and comments, as an item of type `request`, so the run drafts the change, gets it approved, makes it and is never sent it twice, as for a person's comment on the pull request. When the call cannot tell, it answers and asks whether the person wants the change made. After a run has ended, the call never gives `requested`.

## Consequences

An unsent request is a `requested` comment whose item no `workflow.trigger.fired` event holds, and it may wake the run only when an `artifact.comment.started` event holds it too; any other way to wake a run, such as webhooks, reads it from those three and stores nothing else.
A follow-up on a started change is a new request, so it has to be started again.
`yok orchestrate emit` refuses `artifact.comment.started`: the server writes it for a press of Start. That keeps an agent from starting a change by mistake; an agent with a shell on a server without sign-in could still send the page's own request.
Resolving a thread takes its change off the list and its Start back.
When the run's own agent only answers a question on a saved change, `yok orchestrate comments reply` keeps the comment `requested`, so the change stays on the list; the agent has no status of its own for that. A person who takes a change back while the agent works presses Remove.
The server writes the words a saved change is answered with; the call gives only its status and the answer to a question beside it.
The run answers a request on the page's thread, never on GitHub, and a request the run never got to is declined there with the reason.
On a shared server, any signed-in teammate can start the changes, and the run then acts with its owner's GitHub login, unlike `yok resume` and `yok retry`, which only the owner may ask for. A signed-in teammate can already type to a running agent, so the page adds no new trust; a server lets in only people it trusts.
