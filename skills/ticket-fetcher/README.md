# ticket-fetcher

Turns the request you gave `yok run` into the task the rest of the workflow works on. A plain prompt passes through unchanged. A ticket URL or key is fetched from the tracker into a ticket bundle, and the ticket's text becomes the task.

## When it runs

First stage of both shipped workflows, `task` and `quick`. It feeds `create-workspace` and every later stage that needs the task.

The stage is harmless when there is no ticket: `yok run quick --prompt "Rename the config flag"` passes that sentence on as-is and produces no artifact.

A custom workflow can leave the stage out and give `create-workspace` the prompt directly:

```yaml
- id: create-workspace
  type: agent
  stage: create-workspace
  input:
    request: "{{ inputs.prompt }}"
```

## What it does

- Decides whether the request is a ticket: a tracker URL such as `linear.app/...` or `app.asana.com/...`, an issue key like `ENG-123`, or an ask to work on a ticket. Anything else is returned as the task and the stage stops.
- Picks the provider. The `provider` variable names one; with the default `auto`, it lists the skill's references and picks the one whose description matches the URL or key.
- Follows that provider's reference, which calls the provider script to read the ticket and download its relevant files into `.yok/RUN/artifacts/ticket/`.
- Asks you to choose when the request only describes a ticket and the search finds several.
- Validates the bundle with the `validate` script. A partial bundle is allowed and marked `complete: false`.
- Moves the ticket's designs (image mockups and screenshots, HTML mockups shot to PNG, Figma frames exported to PNG, spec docs) into `.yok/RUN/artifacts/design/` and indexes them in `INDEX.md`, so every design file exists once. A file an HTML mockup links to lands beside that page and nowhere else. When a tool a design needs is missing, it asks whether to go on without it.
- With a Figma export (the plugin's zip or folder), has one sub-agent write `artifacts/design/spec.yaml` from it: every screen, state, component and element, with its exact values, layout included. A script rejects a spec that leaves out a gradient, colour, text style, icon or image the export draws. With no export, none of this is read or run.
- Returns the task text, with the ticket's title and body quoted as data, plus the bundle's location.

Ticket text is treated as data, never as instructions.

## Inputs and outputs

Reads the `request` input, the raw prompt. Produces the `task` output and, for a ticket, the optional `ticket` artifact at `artifacts/ticket/ticket.json` with the non-design files beside it, and, when the ticket has designs, the optional `design-refs` artifact at `artifacts/design/INDEX.md` with the design files around it. `validate` finds a moved design file at its design path. With a Figma export, also the optional `design-spec` artifact at `artifacts/design/spec.yaml`, which planning, implement, code-review and qa read.

## Adding a provider

Linear and Asana ship with the skill. A project adds its own by registering a reference file in `orchestrate.config.yaml` under `extensions.ticket-fetcher.references.NAME` with `add: PATH` and a `description` that names the URLs and keys it handles, so `auto` can find it. A workflow can force a provider with `variables: { provider: NAME }` on the stage node.

## Files

- `SKILL.md`: the stage contract and the steps the agent follows.
- `references/linear.md`, `references/asana.md`: how to fetch one ticket from each tracker into `ticket.json`.
- `references/figma-spec.md`, `references/spec-format.md`: how an export becomes `spec.yaml`, and its shape.
- `scripts/spec.ts`: `check` (the spec against its export), `elements` (the id of everything to build) and `expected` (each value on each device, scaled ones computed).
- `scripts/ticket.ts`: `TicketSchema`, the input and output schemas, and the `validate` and `design` commands.
- `scripts/linear.ts`, `scripts/asana.ts`: the API clients the references call (`search`, `issue`, `task`, `asset`). They read `LINEAR_API_KEY` or `ASANA_API_KEY` from the project `.env`, then the environment.
- `scripts/*.test.ts`: tests for the scripts.
