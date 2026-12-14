---
status: active
date: 2026-12-07
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [harness-server, viewer, sdk, harness-server-to-session, orchestrate-script]
---

# A yok comment sits on an artifacts row, for the agent or the team, and only a going run's agent is typed into

## Context and Problem Statement

Amends 0004. Comments now go on PR code and on the whole run as well as on artifact files, and some are for teammates rather than the agent. The `comments` table named a file, so it could not hold a PR or whole-run comment. Every comment was also typed into the run's agent, even on an unattended run or one that had ended.

## Considered Options

- Re-key `comments` onto a new `artifacts.id` (`artifact_id`, null for the whole run), with `audience` (`agent` or `team`) and `user_id`. A file no step registered gets a step-less artifacts row from its first comment. Only agent comments are typed, and only while the run's state says it is going.
- Keep `file` as free text holding a path, a PR url or "" for the whole run, with no link to artifacts.
- Keep team comments in a table of their own, apart from agent comments.

## Decision Outcome

Chosen: comments on artifacts rows with an audience, because the file a comment shows under is then read from the row it points at and cannot drift from it, and a PR comment points at the run's `pull-request` row. One table serves both audiences: the page lists them side by side, and delivery and `orchestrate comments list` filter on `audience = 'agent'`. "Going" is the state test (`hasRunEnded`: not completed, failed or cancelled), not `isRunGoing`. A crashed run's comments then wait for `yok resume`, while an ended run's agent questions stay `sent` for another answerer. On a run with interaction off, the server refuses agent comments and replies while the run is going, and still takes team comments and GitHub posts.

## Consequences

A writer of comments goes through `ensureForPath` or a `pull-request` row and never stores a file name. Delivery never types a team comment, and never types into a run's own agent once its state has ended; migration 0003 carries old comments as agent comments on their file's newest row.

The commits the PR tab diffs (`{ mergeBase, head }`) live in the `metadata` column of the pull request's artifacts row (migration 0004), not in the run's state. Only an `artifact.updated` event, payload `{ artifactId, metadata }`, writes a row's metadata: the server logs one when the pull request's head moves, and the store replaces the row's metadata in the transaction that stores the event, so the two change together or not at all. A run's agent cannot emit it, and a later step event never overwrites a row. Migration 0004 adds the column with `ALTER TABLE`, by hand: the table rebuild drizzle-kit writes for a new check would drop `artifacts` inside the migration's transaction and delete every comment on a row.
