---
status: active
date: 2026-12-18
source: .yok/workflow-order-and-skip/artifacts/design.md
tags: [workflow-engine, shipped-workflows]
---

# Workflow nodes run in written order; `parallel` and `group` are the only way to change it, and every container is closed

## Context and Problem Statement

Under ADR 0007 a node waited on its `dependsOn` or, with none, on the node above it through a hidden order edge. In task.yaml 13 of 15 `dependsOn` lines only restated written order, the one side-by-side spot was hard to see, and a skip spread along `dependsOn` but not along the order edge, so skipping one stage for one run could not be made safe.

## Considered Options

- Written order, with `parallel` (children side by side) and `group` (children in order, as one unit), closed containers, and skips that never spread
- Keep `dependsOn` beside the order edge (ADR 0007)
- Written order with see-through containers, whose children read any node above the container directly

## Decision Outcome

Chosen: written order with `parallel`, `group` and closed containers, because order is then read off the page, side-by-side work is named where it happens, and a skip touches only the skipped node, which makes a per-run skip safe. A workflow that names `dependsOn` is refused at compile. In every container a child reads only the stages above it in its own list and the container's `inputs`, and outside code walks in by id (`nodes.prep.nodes.plan.nodes.planning.output`), because a see-through container would hide what crosses into its children.

## Consequences

A chain that relied on a skip spreading becomes a `group` with the `when` on it, such as task.yaml's `fix-round` and `publish`. A run started before the upgrade keeps a copied workflow.yaml that names `dependsOn`, so its very next step (`next`, `done`, `exec`, resume, retry) fails: finish runs before upgrading yok.
