# Working on yok

Rules for every agent and person who changes this repo.

## Before you start
- Before writing code or running tests or lint, read `docs/learnings/index.md` and open the learnings that apply
- Explore the codebase before implementing changes
- Plan before coding on complex tasks
- Ask clarifying questions before architectural changes

## Code
- Work test-first (TDD), and use the code-quality skill
- Keep code simple, no over-engineering; prefer small, focused functions, in a functional style
- Use early returns over nested conditionals
- Prefer editing existing files over creating new ones; keep folders flat
- Comment only what the code can't say
- Use strict TypeScript, and type hints on all Python functions
- Define schemas with Zod and infer their TypeScript types; don't write the same shape twice

## Architecture
- `yok …` (`packages/cli`) is for people and goes through the server. `yok orchestrate …` (`packages/core/src/orchestrate.ts`) is for skills: it calls core directly, never the server
- A new action a skill needs goes in the orchestrate commands, not in `yok` and not as a server route
- Where code lives: `docs/site/contribute/code-map.md`. How to make common changes: `docs/site/contribute/change-yok.md`. Decisions that bind: `docs/adr/INDEX.md`

## While you work
- Write new files with the Write and Edit tools, not a shell command, especially when a shell command that writes them is blocked
- When something goes sideways, stop and re-plan; don't keep pushing
- Explain the reasoning for non-obvious decisions
- After finishing a task, run typecheck, tests and lint before calling it done
- Capture corrections with the learn skill, in `docs/learnings/`
