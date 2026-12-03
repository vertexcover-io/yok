---
status: active
date: 2026-12-03
source: docs/prd-figma-export-plugin.md
tags: [figma-plugin]
---

# The design zip's `spec.yaml` writes each screen as Figma's own layer tree, not as platform views

## Context and Problem Statement

The hand-made reference export described screens as UIKit views (button, label, stack, leading and trailing constraints), which a person mapped from Figma by judgment. The plugin must write layout that holds only what the Figma file says.

## Considered Options

- Each layer under Figma's own node type and property names (FRAME, TEXT, INSTANCE; auto-layout, fills, strokes, effects, constraints)
- Layers mapped to UIKit-style views and constraint keys, as the reference export did

## Decision Outcome

Chosen: Figma's own layer tree, because a mapping has to guess which layer is a button or a stack, which breaks the rule that nothing in the zip is guessed, and because Figma's names fit iOS, Android and web builds alike.

## Consequences

The agent that builds the screens maps Figma layers to its platform's views itself; a plugin change that renames or maps node properties is a `spec.yaml` format version bump (ADR 0051).
