# agents-md

Gives a project one set of agent instructions that matches its code. It reads the instructions the project already has (`AGENTS.md`, `CLAUDE.md`, contributing and style guides, rule folders), finds in the code the rules it follows and the way it does recurring tasks, counts each rule over every file it applies to, and puts every conflict, stale rule, split pattern, missing rule and rule a tool already enforces to the user with that evidence. It edits files the project already has in place: what no answer changes stays word for word, and every line that would be removed is listed for approval. Once the user approves the drafts, it writes a short `AGENTS.md` that points to the detail under `docs/`, and makes `CLAUDE.md` a symbolic link to it, so Claude and Codex read the same file.

## When it runs

It is the second stage of the `setup` workflow (and `setup-codex`), after the config is committed, and it commits what it writes in its own commit. Use it on its own with `/yok:agents-md` to refresh a project's instructions; it then leaves the files for you to commit, and starts from the newest proposal an unattended run left. In setup you can skip it, or keep instructions that are already in place.

## What it changes

- `AGENTS.md` at the root, at most 100 lines: what the project is, its commands, the rules every task needs, and one pointer line per file under `docs/`. A package gets its own only where it has rules of its own.
- `docs/conventions.md` and `docs/common-tasks.md`: the rest of the rules by area, and the steps of the project's recurring tasks. A project that already keeps such files has them edited instead.
- `CLAUDE.md` beside each `AGENTS.md`: a symbolic link to it. Lines only Claude uses, and `@` imports, move to `.claude/rules/claude.md`.
- With nobody to answer, nothing: it writes its drafts and questions to `.yok/RUN/agents-md-proposal.md` instead.

It never reads a file outside the checkout, or a `.env`, key or credential file, even when an instruction file imports one.

## Files

- `SKILL.md`: the steps.
- `evals/evals.json`: the cases it is checked against.
