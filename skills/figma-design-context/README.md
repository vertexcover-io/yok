# figma-design-context

Turns the zip the "Export designs for yok" Figma plugin saves into the design context a coding
agent builds from: one `spec.yaml` naming every screen, state, component, property, asset, flow
and service call, with each designer note on the part it describes, and the screen images and
assets beside it, zipped.

## When it runs

Whenever a Figma export arrives with a build request, or someone asks for a design spec or
handoff from Figma. You can also invoke it yourself:

- Claude Code: `/yok:figma-design-context`
- Codex: `$figma-design-context`

Give it the export zip, and say the platform the UI is built for if the repository does not.

## What it does

1. Reads the export through `scripts/reader.py`: an overview of pages, screens, notes, links and
   components, and the file's styles, variables and repeated values.
2. Looks at every screen image, gives each frame a role (screen, state, context or left out) and
   groups each product screen with its states.
3. Places each note on the part it describes and orders the screens into flows.
4. Writes the shared properties and components once.
5. Writes each group's screens from its layer outline and state diffs, in parallel when it can
   hand groups to subagents.
6. Assembles `spec.yaml`, copies the images and assets, checks it with `scripts/check_spec.py`
   and zips it.

The spec's format is in `references/spec-format.md`. The scripts read the export as
`references/figma-export.md` describes.
