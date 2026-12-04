# figma-design-context

Turns the zip the "Export designs for yok" Figma plugin saves into the design context a coding
agent builds from: one `spec.yaml`, in the same shape as a hand-written UI spec, naming every
screen, state, component, property, asset, flow and service call, with each designer note on the
part it describes, and the screen images and assets beside it, zipped.

## When it runs

Whenever a Figma export arrives with a build request, or someone asks for a design spec or
handoff from Figma. You can also invoke it yourself:

- Claude Code: `/yok:figma-design-context`
- Codex: `$figma-design-context`

Give it the export zip, and say the platform the UI is built for if the repository does not.

## What it does

1. Unpacks the export and prints an index of its pages, screens, notes, links and components.
2. Looks at every screen image and gives each frame a role: screen, state, context, or left out.
3. Places each note on the screen or component it describes, with the evidence, and orders the
   screens into flows.
4. Reads each screen's layers and writes `spec.yaml`: properties, assets, components, screens,
   integrations, flows and api, with each note's words in one place.
5. Checks the folder against the export with `scripts/check_spec.py` and zips it.

The export's format is in `references/figma-export.md`; the spec's format is in
`references/spec-format.md`.
