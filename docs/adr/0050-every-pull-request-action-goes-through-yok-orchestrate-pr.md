---
status: active
date: 2026-12-02
source: docs/prd-bitbucket-support.md, .yok/bitbucket-support/artifacts/design.md
tags: [git-host, orchestrate-script, sdk, orchestrate-config, shipped-workflows]
---

# Every pull request action goes through `yok orchestrate pr`, which picks GitHub or Bitbucket from the config's `gitHost`

## Context and Problem Statement

Skills and scripts called GitHub's `gh` directly for every pull request action, so a project on Bitbucket Cloud could run yok only up to its pull request. yok must open, read, comment on and check out pull requests on either host without each step knowing which one it is on.

## Considered Options

- One orchestrate command, `yok orchestrate pr`, over a pull-requests module in `@yok/sdk` with a GitHub and a Bitbucket implementation
- Each skill and script branches on the host itself
- Skills call a separate Bitbucket CLI (Atlassian's `twg`) beside `gh`

## Decision Outcome

Chosen: one orchestrate command over a pull-requests module, because it keeps every skill host-unaware, following 0002's rule that a skill's actions are orchestrate commands, and Bitbucket needs no new install (the binary's own `fetch`, per 0010). Per-skill branching puts both hosts' logic in seven call sites and in skill prose; `twg` needs its own login and Rovo credits. The config's `gitHost: github | bitbucket`, default `github`, picks the implementation.

## Consequences

A new pull request action, or a new host such as GitLab, goes into `packages/sdk/src/pull-requests.ts` and `yok orchestrate pr`, never as a `gh` call in a skill. Every pull-request skill reads the module's `PullRequest` and `PRDiscussion` JSON as a contract.

Pull requests from forks are refused on both hosts, by `find`, `edit`, `diff`, `conflicts` and `checkout`, and a pull request outside origin's repo fails with both names. This drops the fork flow resolve-merge-conflict once had on GitHub (`gh pr checkout` plus an upstream remote); that was decided on purpose, not lost. On Bitbucket, a comment author counts as trusted when they are a member of the repo's workspace, whatever their access to this repo, matching GitHub's looseness; tightening it needs admin-scope tokens.
