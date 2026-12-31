# Learnings

- [Name by what it does, not `xOf`](naming.md) — Use when naming a function, a method, a type or a field
- [Don't nest ternaries](nested-ternaries.md) — Use when writing a conditional expression with more than two outcomes
- [Don't test log lines](no-log-assertions.md) — Use when writing a test assertion
- [Inline single-use helpers, unless they hold complex logic](single-use-helpers.md) — Use when extracting a function that has one caller
- [Don't pass a Result up unchanged; unwrap it and catch once where the error is handled](unwrap-forwarded-results.md) — Use when a function calls several Result-returning functions and only passes their errors up
- [Build a new feature for every agent yok runs, not just Claude](build-for-all-agents.md) — Use when building a new feature that works with the agent, such as Claude Code or Codex
- [Rename a function, file or command in the same change that widens what it does](rename-when-widened.md) — Use when a change makes an existing function, file or command do more than its name says
- [Run the suite with `bun run test` and watch that it does not hang](run-tests-with-bun-run-test.md) — Use when running the project's whole test suite, or one test file
- [Rewrite the section a skill edit touches, in plain steps ordered by execution](skill-edit-rules.md) — Use when editing a skill's SKILL.md or its references
- [After pushing to a branch with an open PR, run the pr skill to update the PR description](update-pr-description-on-push.md) — Use when pushing a new commit, or force-pushing, to a branch that has an open PR
- [Don't add guards for cases only a manual or made-up action can cause](no-guards-for-rare-cases.md) — Use when adding a check or branch for a case yok's own flow never produces
- [Drive the browser in tests with Playwright, not agent-browser](browser-tests-use-playwright.md) — Use when writing or changing a test that drives a real browser
- [Open every phase file with a short bullet list of its steps](phase-files-open-with-steps-list.md) — Use when writing a phase-N.md file for a plan
- [After writing or shortening a design doc, check it against every goal and decision](design-doc-check-goals-and-decisions.md) — Use when writing or shortening a design doc
- [A mocked env spreads the real one](mock-env-spreads-process-env.md) — Use when a test needs custom environment values
- [Ask before keeping an old way working beside the new one](ask-before-a-backward-compatible-fallback.md) — Use when a change replaces an old way of doing something and you consider keeping the old way working beside it
