---
status: active
date: 2026-12-05
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [harness-server, viewer, github-connector, identity, event-store]
---

# A PR-tab post goes out under the signed-in person's own GitHub token, or not at all

## Context and Problem Statement

The PR tab lets a person start, reply to and resolve GitHub threads. The server can run `gh` as itself, as the caller, or refuse. It also has to decide whether the words carry yok's `[yok]: ` marker and where yok keeps a record of the post.

## Considered Options

- On a gated server, run `gh` only with the caller's own token (`personEnv`), and refuse with 403 "connect your GitHub account to post" when there is none. An ungated server, which belongs to one person, uses its own `gh` login. Words go out as typed, and each post is logged as an `artifact.comment.*` event holding GitHub's id.
- Fall back to the server's own `gh` login when the caller has no token.
- Post every comment under the server's login with the `[yok]: ` marker, as agent comments are posted, and store a copy in the `comments` table.

## Decision Outcome

Chosen: the caller's own token or nothing, because a fallback or a shared login would put one person's words under another person's name on GitHub, and the source design forbids that (ADR 0041 gives every signed-in person a `repo` token for exactly this). A person's words carry no `[yok]: ` marker, because triage uses that marker to skip yok's own replies, and a person's comment must still be triaged. GitHub stays the only copy of the words. The event (id `github-ID`) holds the id, link, author, poster's `userId` and code anchor, so the next read of the threads does not log the comment a second time.

## Consequences

A person on a gated server who has not connected GitHub can read the PR tab but cannot post from it. Every later GitHub write from the page must open its host through `gitHost(cwd, personEnv({}, token))` and log after GitHub answers, never before.
