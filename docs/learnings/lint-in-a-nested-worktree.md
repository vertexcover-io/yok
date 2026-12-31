---
signal: Use when running lint in a checkout under `.worktrees`
paths: ["**"]
tags: [lint, biome, worktree]
strength: gotcha
---
# In a nested `.worktrees` checkout, lint with a temporary Biome config

`bun run lint` processes no files there because `biome.json` excludes that path. Lint with a temporary Biome config that omits the exclusion.

**Occurrences:**
- 2026-10-01 · lint in a nested worktree checked no files; noted in `06ab9391`

**Stale when:** `biome.json` no longer lists `!!.worktrees`.
