---
status: active
date: 2026-12-04
source: .yok/pr-page-and-questions/artifacts/source/design-pr-page-and-ask.md
tags: [viewer, harness-server, release-pipeline]
---

# The PR tab ships `@pierre/diffs` as one build-time bundle the binary embeds, with a trimmed shiki

## Context and Problem Statement

The run page has no bundler and loads plain ES modules, but `@pierre/diffs` cannot load without one, and its shiki dependency inlines every grammar it knows (an 11 MB module). ADR 0010 rules out fetching code at run time.

## Considered Options

- `scripts/build-pr-page.ts` bundles `pr-page.ts` and `@pierre/diffs@1.7.2` into one git-ignored file, `packages/server/src/generated/pr-page.js`, run by the root `prepare` script and both cli builds; a build plugin swaps shiki's language table for `pr-page-languages.ts` (15 grammars) and stubs the WASM engine, the Highlights backend and the theme catalogs; `viewer.ts` text-imports it and serves `/assets/pr-page.js`, which `viewer.html` loads with a dynamic `import()` the first time the PR tab opens
- Load the library from a CDN
- The same bundle, imported statically at the top of `viewer.html`
- A folder of split chunks
- The full shiki, adding grammars with the library's `registerCustomLanguage`

## Decision Outcome

Chosen: one trimmed build-time bundle loaded on first use, because it is the only option that keeps the binary self-contained (a CDN breaks ADR 0010), stays near 1.6 MB (`registerCustomLanguage` cannot stop `import("shiki/langs")` from being bundled), fits the binary's one text import per served file (split chunks would need one route per chunk), and keeps a failed or slow bundle from blocking the rest of the run page (a static import makes every view wait on it and fail whole).

## Consequences

A checkout that skips `bun install` has no bundle and `viewer.ts` fails to load, in tests too. A language outside `pr-page-languages.ts` draws as plain text until a grammar is added there.
