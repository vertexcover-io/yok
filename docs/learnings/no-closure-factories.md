---
signal: Use when writing a function that returns a function, or an object of functions, holding its arguments
paths: ["packages/**/*.ts", "skills/**/scripts/**/*.ts"]
tags: [functions, simplicity]
strength: default
---
# No closure factories: write one plain function that takes every argument

Don't write `makeX(a, b)` that returns `{ run(c) }` with `a` and `b` captured (partial application through a closure). Write `runX(a, b, c)`. An interface implementation (an object that fulfils an interface such as `ITerminal` or `IAgentProvider`) may capture its config; the rule is about partial-application helpers.

**Occurrences:**
- 2026-09-27 · core's `storeEmitter` closure factory became a plain `emitEvent(store, runId, input)` in `23798801`

**Stale when:** a lint rule or `skills/code-quality/SKILL.md` states this rule.
