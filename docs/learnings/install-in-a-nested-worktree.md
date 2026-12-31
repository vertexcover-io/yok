---
signal: Use when running tests in a checkout under `.worktrees`
paths: ["packages/**", "skills/**"]
tags: [testing, bun, worktree]
strength: gotcha
---
# In a nested `.worktrees` checkout, run `bun install --frozen-lockfile` before testing

Without its own install, Bun may resolve the workspace packages from the parent checkout, and the tests then run stale code.

**Occurrences:**
- 2026-09-29 · recorded in `AGENTS.md` with `81928b84` as a gotcha that had caused pipeline failures

**Stale when:** worktrees are no longer made inside the repo's own folder (`workspace.path` in `orchestrate.config.yaml`).
