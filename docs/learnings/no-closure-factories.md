---
signal: Use when writing a function that returns a function, or an object of functions, holding its arguments
paths: ["packages/**/*.ts", "skills/**/scripts/**/*.ts"]
tags: [functions, simplicity]
strength: default
---
# No closure factories: write one plain function that takes every argument

Don't write `makeX(a, b)` that returns `{ run(c) }` with `a` and `b` captured (partial application through a closure). Write `runX(a, b, c)`. An interface implementation (an object that fulfils an interface such as `ITerminal` or `IAgentProvider`) may capture its config; the rule is about partial-application helpers.

A helper that exists only for tests (a fake, a stand-in, or a function a test hands in through an optional dependency) may capture the arguments or state it needs, when passing them in would put a test-only value into production code. The production side then sees a plain function.

**Occurrences:**
- 2026-09-27 · core's `storeEmitter` closure factory became a plain `emitEvent(store, runId, input)` in `23798801`
- 2027-01-02 · `wakingSleeps` in `packages/server/src/fake-host.ts` gives each live loop a sleep that remembers the wakes it has answered, so the production loops call only `sleep(ms)` and carry no test-only count

**Stale when:** a lint rule or `skills/code-quality/SKILL.md` states this rule.
