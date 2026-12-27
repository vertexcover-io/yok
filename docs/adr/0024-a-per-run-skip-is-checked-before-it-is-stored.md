---
status: active
date: 2026-12-18
source: .yok/workflow-order-and-skip/artifacts/design.md
tags: [workflow-engine, orchestrate-script, harness-cli, shipped-workflows]
---

# A person skips a stage per run by its path, and yok refuses the skip before it is stored when a later stage would trip on it

## Context and Problem Statement

Building on 0022, where a skip never spreads, people want to skip one stage for one run (skip qa, skip baseline). A skipped stage has no output, so a later expression that reads it would fail the run mid-way.

## Considered Options

- A per-run skip list of node paths, checked before it is stored
- Accept any skip and let a later read fail the run when it comes
- Accept any skip and let every skipped node's output read as null

## Decision Outcome

Chosen: the checked skip list, because a refused skip costs one retry before anything runs, a skip that fails late wastes the run up to that stage, and reading every skipped output as null would hide real bugs in runs that skipped nothing. The check refuses an unknown path, a `skippable: false` stage, and a stage whose output a later expression reads without first checking `nodes.X.status` or falling back with `??`, and a stage that writes an artifact a later stage needs, even when another stage also writes it.

## Consequences

A workflow that wants a stage skippable guards each read of it, as task.yaml's `publish` does for `qa-loop`. The check is static: a read of a container whose last child was skipped gets null, not a refusal.
