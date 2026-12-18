---
status: active
date: 2026-12-18
source: PR 136 review (vertexcover-io/yok), .yok/audits-slice-1-fixes/artifacts/design.md
tags: [harness-server, workflow-engine]
---

# A project's code metric runs through an agent-written wrapper in `.yok/wrappers/`, keyed by a hash of the metric's file

## Context and Problem Statement

A project's own code metric must return yok's metric rows, and its author should not have to learn yok's `measure(input)` signature or row schema to write one.

## Considered Options

- An agent node, added by the audit builder only when `.yok/wrappers/METRIC-HASH.ts` is missing, writes a wrapper that calls the author's code and returns `metric.output.v1`; HASH comes from the author's file
- Requiring every metric module to export `measure(input)` returning yok's rows, as yok's own metrics do

## Decision Outcome

The agent-written wrapper, because the author writes the metric in whatever shape suits it, while the agent runs only once per version of the author's file, so later audits run no agent; the output schema on every metric node still rejects a wrapper that returns the wrong rows. The wrapper stays in `.yok/`, outside git, and the audit run that wrote it lists a copy as an artifact. yok's own metrics keep calling `measure` directly.

## Consequences

Editing a metric's file makes the next audit run an agent node to write a new wrapper. A wrapper is per machine, since `.yok/` is not committed.
