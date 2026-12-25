# Add learnings

A learning is a short rule, saved in your repository, that stops the agent repeating a mistake. You correct it once. Later runs read the rule before they plan, write and review code.

## Let yok offer it

In the `task` workflow, yok looks at what you corrected right after you approve the plan. If something is worth keeping, it asks how the rule should read. Pick an option, write your own, or reject it.

It can offer again when you correct the agent after the pull request is open and it pushes the fix.

Most runs produce no learning. That is normal.

## Add one yourself

Inside a run's session (`yok attach RUN_NAME`, or `yok resume RUN_NAME` once it has finished), type:

```
/yok:learn use pnpm here, never npm
```

In Codex it is `$learn`. With no rule after it, yok looks through what you said since the last time and proposes rules from that. It works only inside a yok run.

## Write one by hand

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

## Is a learning the right tool?

| You want to… | Use |
|---|---|
| stop a mistake a linter could catch | a lint rule |
| correct one habit of the agent | a learning |
| say how the whole project is written | `AGENTS.md` |
| change how one yok step works | [an extension](./extend.md) |

## Remove one

Delete the file and its line in the index.
