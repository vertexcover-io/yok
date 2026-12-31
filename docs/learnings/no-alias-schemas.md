---
signal: Use when naming a Zod schema, or needing one for a plain string, time or id
paths: ["packages/**/*.ts", "skills/**/scripts/**/*.ts"]
tags: [zod, schemas, naming]
strength: default
---
# Don't name a schema that only renames a plain Zod schema

Write the Zod call inline instead of `const TimeSchema = z.iso.datetime()` or `const IdSchema = z.string().min(1)`. A schema gets a name only when it adds a rule (a regex, a refine) or is a shared object shape. For a non-empty string, use `NonEmptyStringSchema` from `packages/sdk/src/contracts.ts`.

**Occurrences:**
- 2026-09-27 · `TextSchema`, `TimeSchema` and `JsonValueSchema` only renamed a plain Zod call; removed in `68b2e807`

**Stale when:** `NonEmptyStringSchema` is gone from `packages/sdk/src/contracts.ts`, or yok stops defining its schemas with Zod.
