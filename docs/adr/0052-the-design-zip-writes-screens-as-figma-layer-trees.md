---
status: active
date: 2026-12-04
source: docs/prd-figma-export-plugin.md
tags: [figma-plugin, figma-design-context]
---

# The Figma plugin exports raw Figma facts by id; the figma-design-context skill writes the design spec

## Context and Problem Statement

The plugin's first format wrote one `spec.yaml` that both extracted the file and interpreted it: a `conventions` block, names it claimed for unnamed or clashing layers, `$GROUP/NAME` references, and every instance's full layer tree. On a real file of over a hundred screens it came to tens of megabytes, more than any agent can read, and its interpretation competed with the spec a person or agent writes from the design: meaningful names, states, components with overrides, placed designer notes and open questions.

## Considered Options

- The plugin exports raw facts keyed by Figma ids, as JSON split by kind and by screen; a skill reads them and writes the design spec
- The plugin keeps writing the spec, slimmed down
- The plugin maps layers to platform views itself

## Decision Outcome

Chosen: raw facts from the plugin and the spec from the `figma-design-context` skill, because naming, grouping frames into states, placing notes and choosing platform views are judgements that need the screen images and the task, while extraction must be exact and identical on every export.

## Consequences

The plugin writes only what Figma records, under Figma's own ids, types and property names; it names nothing. An instance carries its component id and its overrides, not its component's layers, and each component's layers are written once.

The skill writes `spec.yaml` in the build platform's property vocabulary, with every designer note quoted in it and placed with its evidence, and checks it against the export with `scripts/check_spec.py`.
