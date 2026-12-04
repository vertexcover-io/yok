---
status: active
date: 2026-12-03
source: docs/prd-figma-export-plugin.md
tags: [figma-plugin, ticket-fetcher-stage]
---

# A run gets its Figma designs from the yok Figma plugin's zip, which ticket-fetcher unpacks into `artifacts/design/`

## Context and Problem Statement

The agent cannot open the Figma links a ticket carries, so people exported screens, icons and colors by hand: slowly, differently each time, and with guessed names the agent could not tell from the designer's.

## Considered Options

- A Figma plugin exports a zip that ticket-fetcher unpacks into `artifacts/design/`
- A yok script pulls the design from Figma's REST API during the run
- Ticket-fetcher keeps exporting each Figma link through the Figma MCP during the run

## Decision Outcome

Chosen: the Figma plugin's zip, because it needs no per-person Figma API token or Figma access during the run, and a zip read only from the file comes out the same on every export.

## Consequences

`spec.yaml`'s `conventions.format_version`, `screens[].image` and `screens[].size` are a contract between `packages/figma-plugin/format.ts` and `skills/ticket-fetcher/scripts/ticket.ts`: changing them is a version bump and a ticket-fetcher change together.
