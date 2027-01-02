---
status: active
date: 2026-12-31
source: .yok/code-tab-explorer/artifacts/design.md
tags: [harness-server, viewer, github-connector]
---

# The Code tab shows the run's worktree, and the pull request gives only what GitHub knows

## Context and Problem Statement

Once a run had a pull request, the Code tab drew its pushed commits through a view of its own, so the agent's newest work was seen nowhere and every feature of the tab had to be built twice.

## Considered Options

- The worktree's code, with a mark on files that are not pushed
- The pull request's code once there is one
- Both, with a switch between Local and Pull request

## Decision Outcome

The worktree's code, because one version is easier to follow than two and one view is simpler to build on. GitHub gives the status, checks, description, merge button and team comments, which stand around that code. Merging still takes what is on GitHub, so the merge box says when the two differ.

## Consequences

Every read of a run's code goes through one lookup: the run's own worktree, else the pull request's last fetched commits, else nothing. Line numbers on screen are that code's, so anything going to or coming from GitHub is mapped between the two first.
