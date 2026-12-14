---
status: active
date: 2026-12-07
source: docs/prd-yok-init.md, PR #125
tags: [doctor, harness-server, stages, shipped-workflows]
---

# A run checks only the tools its workflow's stages require

## Context and Problem Statement

The doctor's built-in list required `agent-browser` and `ffmpeg` for every run, so every workflow was refused on a machine without them, though only the qa stage uses them. That blocked `yok init`: its setup run could not start on a fresh machine to install those tools for the user, and a team that never runs qa had to install them anyway.

## Considered Options

- A stage declares the tools it runs in its frontmatter (`requires`), and a run checks the tools of the stages its workflow holds
- Drop the check before a run and leave every check to the config's `doctor` command
- Keep one list for every run, and let `yok init` install the tools before the setup run starts

## Decision Outcome

Chosen: stages declare their tools. `requires` takes the shape a workflow's `doctor` entries already have, and compile folds each stage's entries into the plan's `doctor` list with an included workflow's, so the server's check before a run and `yok doctor --workflow` both run them with no new code path. The built-in list keeps what any run needs: git and a repository, jq, curl, SQLite, the config, `.yok/` ignored, and (from the agent's own checks) tmux and the agent. Dropping the check entirely would let a missing tool surface an hour into a run, and the config's `doctor` is empty for a new project. Installing in `yok init` would need per-system install logic with no agent to recover from a failed install.

## Consequences

The check before a run stays as strict as its workflow needs: `task`, `pr-fix` and every workflow holding qa still refuse a run without `agent-browser` and `ffmpeg`, and `setup` starts without them. Plain `yok doctor` no longer lists those two; `yok doctor --workflow NAME` does when NAME needs them. A stage that starts running a new tool adds a `requires` entry, or its workflows fail at that step instead of before the run. A stage that uses a tool only in some runs (ticket-fetcher shoots HTML mockups with `agent-browser`) declares nothing, so its workflow is not refused for a case it may never reach.
