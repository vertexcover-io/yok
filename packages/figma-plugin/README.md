# Export designs for yok

A Figma plugin that exports a Figma file, or the frames and sections selected in it, as one zip
that a yok run builds screens from. The zip holds only facts read from the file, keyed by Figma's
own ids, as JSON: a manifest of the exported screens, each screen's layer tree, the canvas, the
styles, variables and components the screens use, designer notes and prototype links, beside
each screen's 2x PNG, its icons as SVG and its image fills. The format is described in
`skills/figma-design-context/references/figma-export.md`; its schemas are in `format.ts`.

## Build

    bun install
    bun run --filter @yok/figma-plugin build

This writes `dist/code.js`, `dist/ui.html` and `dist/run-code.js`.

## Try it in Figma desktop

Plugins → Development → Import plugin from manifest, then pick `packages/figma-plugin/manifest.json`. The
web app cannot import a plugin from a manifest. Open the file, select frames or sections (or
nothing, for the whole file), run "Export designs for yok", click Export, then Save zip. It runs
in Design mode and in Dev Mode.

## Publish to the organization

In Figma desktop, from a file that belongs to the organization: Plugins → Manage plugins →
Publish, and choose the organization as the audience. Private publishing needs an Organization or
Enterprise plan. Designers then find the plugin in Figma's plugin list, in the web app too.

## Run the exporter without the window

The Figma MCP's run-code tool can run `dist/run-code.js` on any file the MCP can open. Append
`return await yokExport()` for the whole file, or `return await yokExport(["12:34"])` with the node
ids to treat as the selection; an id that names no layer, frame or section is refused, naming it.
It returns `{ manifest, files }`, where `files` lists each path the zip would hold and its size in
bytes. `yokExport(["12:34"], true)` also returns each file's contents (`base64` for PNGs and
images, `text` for JSON and SVG), for a selection small enough to fit the reply.
