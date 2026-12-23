---
status: active
date: 2026-12-21
source: PR 136 review (vertexcover-io/yok), agreed with Ritesh on 2026-12-21
tags: [harness-server, workflow-engine]
---

# Every metric runs as an agent step of the audit run, which runs the metric's code as it is and returns yok's rows

## Context and Problem Statement

A metric's author, yok's or a project's, must be able to write its code in any shape (a TypeScript module, a shell script, anything) without learning yok's input or row schema, and yok must still store rows it can check.

## Considered Options

- One agent node per metric in the built audit workflow: its input is the metric's name, description, limit, prefer, `implementation` path, the path of the file holding the measured run and its needed stages' outputs, and its prompt tells the agent to run the implementation as it is, read what it printed or returned, and finish with rows in `metric.output.v1`, whose shape the prompt spells out
- An agent-written wrapper per project metric, kept in `.yok/wrappers/` and keyed by a hash of the metric's file and yok's contract, which a `wrap-metrics` agent node writes and an `install-wrappers` exec node moves into place, with yok's own metrics called directly as exec nodes
- Requiring every metric module to export `measure(input)` returning yok's rows

## Decision Outcome

One node per metric, running yok's `measure-metric` stage (`skills/measure-metric/SKILL.md`, the instructions and the `metric.output.v1` output schema in one place a project can see), because yok must not write code around the author's code (agreed with Ritesh on Dec 21): an agent runs the author's code at audit time and returns yok's rows, so there is no generated file to hash, install, keep out of git, or delete when it goes wrong. yok's own three metrics (duration, qa-cycles, coverage) run the same way, as scripts that read `{ run, needs }` on stdin and print their rows; the agent runs them with `yok orchestrate script`, since they import `@yok/sdk` and an installed yok has no `node_modules` beside them. That runner calls an exported `main`, so it is only for files that export one; a project's own script, such as a TypeScript file that runs under `bun FILE`, is run the way its author runs it. The stage declares the `metric.output.v1` output schema, so a wrong shape is refused at `done` and, after three refusals, fails that metric alone; the others still run. The measured run goes to each metric node as the path of `measured-run.json` in the audit run's folder, not inline, so the agent pipes the saved run into the code instead of copying it, and a slip in a copy cannot give a wrong number.

## Consequences

Every audit run starts one measure-metric step per metric that fits the run (as subagents side by side where the session can start them), so each audit costs agent time per metric. The `kind` field (`code` / `judgement`) is gone: a metric file that still has it is refused, naming the field. `.yok/wrappers/` is no longer read or written.

## Amendment (2026-12-24): a metric may name a stage folder

A metric's `implementation` may also be a stage folder: a bare name is yok's `skills/NAME`, a path the project's own folder holding `SKILL.md`. Its node runs that stage instead of `measure-metric`, with the same input but `implementation`, a prompt the builder writes spelling out `metric.output.v1`, and the node's output schema set to `metric.output.v1`, so a wrong shape still fails that metric alone. Such a stage declares no `outputs` of its own. A metric that needs an agent's judgement, such as `review-misses`, is written this way; code metrics still run through `measure-metric` as above. A folder with no `SKILL.md` is refused at load.
