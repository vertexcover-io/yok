---
status: active
date: 2026-12-30
source: run page-change-requests (docs/design-wait-for-merge.md, not in git)
tags: [harness-server, harness-server-to-session, triggers, viewer]
---

# A headless call tells a waiting run's change requests from its questions, and the server wakes the run for them

## Context and Problem Statement

A run that waits on its pull request (ADR 0062) has no open session, so what a person writes on its page has no agent to be typed into. Some of it asks a question and some asks for a change, and only a change is worth waking the run for.

## Considered Options

- The headless call of ADR 0021 reads each comment and marks a change `requested`; the server wakes the run for it
- The person says which it is, with a second button or box
- Every page comment wakes the run, whose own agent sorts them

## Decision Outcome

Chosen: the headless call sorts, because the page keeps one box, a question costs one short call and leaves the run waiting, and the call that already answers an ended run's questions does this for every agent type. A second button would leave the choice to the person, who does not always know whether they ask or request. Waking for every comment would reopen a days-old session just to answer a question such as "why a loop?". The call still changes nothing and has no command that wakes a run: it only gives the comment its status, and the server's trigger loop acts on it. The loop sends the request in the same `workflow.trigger.fired` event as the pull request's failed checks and comments, as an item of type `request`, so the run drafts the change, gets it approved, makes it and is never sent it twice, as for a person's comment on the pull request. When the call cannot tell, it answers and asks whether the person wants the change made. After a run has ended, the call never gives `requested`.

## Consequences

An unsent request is a `requested` comment whose item no `workflow.trigger.fired` event holds; any other way to wake a run, such as webhooks, reads it from those two and stores nothing else.
The run answers a request on the page's thread, never on GitHub, and a request the run never got to is declined there with the reason.
On a shared server, any signed-in teammate's request wakes the run, which then acts with its owner's GitHub login, unlike `yok resume` and `yok retry`, which only the owner may ask for. A signed-in teammate can already type to a running agent, so the page adds no new trust; a server lets in only people it trusts.
