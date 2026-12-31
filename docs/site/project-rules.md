# Project rules and learnings

Two ways to tell the agent how things are done in your project.

| | `AGENTS.md` | A learning |
|---|---|---|
| **For** | how the whole project works | one mistake, corrected once |
| **Read** | in every session | only when it fits the work at hand |
| **Written by** | you, or `yok init` | yok suggests it, and you approve it |

If a linter could catch it, add a lint rule instead. It never forgets.

## AGENTS.md

A file at the root of your repository that every coding agent reads, with or without yok. `yok init` writes a first version from your code.

```markdown
# Conventions

- API handlers go in `src/api`, one file per route.
- Dates are stored in UTC and shown in the user's time zone.
- Never edit files under `generated/`; run `npm run codegen`.

More on testing: docs/testing.md
```

Keep it short. The agent reads all of it every time, so put long explanations in `docs/` and link to them.

Claude Code reads `CLAUDE.md`, so `yok init` makes that a link to `AGENTS.md`. You keep one file.

To write it again when the project has changed, type `/yok:agents-md` in Claude Code.

## Learnings

A learning is a short rule in `docs/learnings/`. You correct the agent once, and later runs read the rule before they plan, write and review code.

### Let yok offer it

In the `task` workflow, yok looks at what you corrected right after you approve the plan. If something is worth keeping, it asks how the rule should read. Pick an option, write your own, or reject it.

It can offer again when you correct the agent after the pull request is open and it pushes the fix.

Most runs produce no learning. That is normal.

To stop yok suggesting them, add `--learning false` to a run, or `policies: { learning: false }` to the config. Runs still read the learnings you have.

### Add one yourself

Inside a run's session (`yok attach RUN_NAME`, or `yok resume RUN_NAME` once it has finished), type:

```
/yok:learn use pnpm here, never npm
```

In Codex it is `$learn`. With no rule after it, yok looks through what you said since the last time and proposes rules from that. Outside a yok run, it looks through the current session.

### Write one by hand

Two files, no run needed.

**1. The rule**, in `docs/learnings/use-pnpm.md`:

```markdown
---
signal: Use when installing a package or running a script
paths: ["package.json", "**/package.json"]
tags: [tooling]
strength: hard-rule
---
# Use pnpm, never npm

Install with `pnpm add` and run scripts with `pnpm run`. npm writes a second lockfile, and CI fails on it.

**Occurrences:**
- 2026-12-20 · agent ran `npm install` and committed package-lock.json

**Stale when:** `pnpm-lock.yaml` is removed from the repo
```

**2. One line in the index**, `docs/learnings/index.md`. If the file is missing, create it with the heading `# Learnings`.

```markdown
- [Use pnpm, never npm](use-pnpm.md) — Use when installing a package or running a script
```

Do not skip the index. The agent reads it to decide which learnings to open.

| Field | What to write |
|---|---|
| `signal` | the moment it applies, starting with "Use when" |
| `paths` | which files it is about, as narrow as you can |
| `strength` | `hard-rule` (breaking it is a bug), `default` (the usual choice) or `gotcha` (a trap) |
| `Stale when` | something a person can check that would make the rule wrong |

Commit both files, and your team gets the rule with the next `git pull`.

### Remove one

Delete the file and its line in the index.
