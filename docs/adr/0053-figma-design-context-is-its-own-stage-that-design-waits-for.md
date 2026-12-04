---
status: active
date: 2026-12-04
source: docs/prd-figma-export-plugin.md
tags: [figma-plugin, figma-design-context, ticket-fetcher-stage, workflow-engine]
---

# The design spec is written by its own design-context stage, which design waits for with `waitsFor`

## Context and Problem Statement

Writing the design spec from a Figma export takes many minutes of judgement on a real file. Done inside ticket-fetcher, every retry of the fetch rebuilt the spec, a spec failure read as a fetch failure, and the work ran on ticket-fetcher's fast model tier with no check of its own. Most tasks bring no export, so the step must cost nothing then.

## Considered Options

- A design-context node after ticket-fetcher, skipped by `when` when the task brings no export, with design waiting for it through a new `waitsFor`
- The same node with no `when`: it always runs and ends at once without an export
- A second task workflow that has the node
- Keep the spec inside ticket-fetcher

## Decision Outcome

Chosen: a node skipped by `when`, with `waitsFor`, because it adds no session when there is no export and keeps one task workflow. `dependsOn` could not express it: a skipped dependency skips the node, and `always` also starts a node after a failure.

## Consequences

ticket-fetcher's reply carries `figmaExport`, the unpacked export's folder, and writes no spec. The `figma-design-context` stage produces the `design-context` artifact, adds the task's screens to `design-refs`, and passes `check_spec.py` before `done` accepts it.

`waitsFor` makes a node wait for nodes to end without inheriting their skip; a failed one still stops it. A `when` that reads an absent value is false, so a node reading another node's optional output guards itself with `when`.
