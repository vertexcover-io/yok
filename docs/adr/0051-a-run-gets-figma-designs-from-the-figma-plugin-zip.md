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

Ticket-fetcher's `unzip` script unpacks any zip, from a ticket or named in the prompt, as it is, through `unzipTo` in `@yok/sdk`, which keeps `fflate` inside the SDK: it refuses an entry that would land outside its folder and a zip over 2 GiB unpacked, and leaves out dot files and folders and any agent instruction file (`CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `AGENT.md`, `GEMINI.md`), which an agent tool would load as instructions. It judges nothing else.

The ticket-fetcher agent decides whether an unpacked folder is a Figma export, by its `manifest.json` `format`, and writes its design context into `artifacts/design/` with the `figma-design-context` skill (ADR 0052). It adds to `INDEX.md` only the screens the task needs, since planning and qa make the plan answer for every indexed frame.

The export's layout is `skills/figma-design-context/references/figma-export.md`, implemented by `packages/figma-plugin/format.ts`: a change to a field there is a `manifest.json` `version` bump, and a change to the skill's scripts and that document together.
