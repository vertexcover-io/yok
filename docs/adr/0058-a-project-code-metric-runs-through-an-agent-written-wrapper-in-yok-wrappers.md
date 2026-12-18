---
status: active
date: 2026-12-18
source: PR 136 review (vertexcover-io/yok), .yok/audits-slice-1-fixes/artifacts/design.md
tags: [harness-server, workflow-engine]
---

# A project's code metric runs through an agent-written wrapper in `.yok/wrappers/`, keyed by a hash of the metric's file and yok's contract

## Context and Problem Statement

A project's own code metric must return yok's metric rows, and its author should not have to learn yok's `measure(input)` signature or row schema to write one.

## Considered Options

- An agent node, added by the audit builder only when `.yok/wrappers/METRIC-HASH.ts` is missing, writes a wrapper that calls the author's code and returns `metric.output.v1`; HASH comes from the author's file and yok's side of the contract (the output schema's name and the agent's prompt)
- Requiring every metric module to export `measure(input)` returning yok's rows, as yok's own metrics do

## Decision Outcome

The agent-written wrapper, because the author writes the metric in whatever shape suits it, while the agent runs only once per version of the author's file and of yok's contract, so later audits run no agent; the output schema on every metric node still rejects a wrapper that returns the wrong rows, and a metric that fails through its wrapper has the wrapper removed so the next audit writes it again. The wrapper stays in `.yok/`, outside git, and the audit run that wrote it lists a copy as an artifact. yok's own metrics keep calling `measure` directly.

## Consequences

Editing a metric's file, a yok update that changes the contract, or a failed metric run makes the next audit run an agent node to write a new wrapper. A wrapper is per machine, since `.yok/` is not committed.
