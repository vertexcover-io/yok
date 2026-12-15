# The Figma export

The zip the "Export designs for yok" Figma plugin writes. It holds only what the Figma file
records, keyed by Figma's own ids: no names it made up, no grouping it chose. Every JSON file is
UTF-8. Every id is a Figma node, style, variable or component id, written as Figma gives it.
A file name made from an id replaces each `:` and `;` with `-`.

## Layout

| Path | Holds |
|---|---|
| `manifest.json` | what was exported, and the list of screens |
| `canvas.json` | every top-level item on each exported page, with its place on the canvas |
| `nodes/ID.json` | one screen's layer tree |
| `styles.json` | the paint, text, effect and grid styles the screens use |
| `variables.json` | the variables the screens use, with their collections and modes |
| `components.json` | the components the screens' instances use |
| `notes.json` | Dev Mode annotations and labelled note text |
| `links.json` | prototype reactions and flow starting points |
| `screens/ID.png` | each screen drawn by Figma at 2x |
| `icons/ID.svg` | each distinct icon drawing, named after the first layer that drew it |
| `images/HASH.EXT` | each image fill, as uploaded to Figma |

## manifest.json

| Field | Value |
|---|---|
| `format` | `yok-figma-export` |
| `version` | the format version; a change to any field here is a new version |
| `file` | the Figma file's name |
| `exported_at` | ISO 8601 time |
| `scope` | `file` when nothing was selected, else `selection` |
| `annotations` | `read`, or `refused` when Figma did not let the exporting account view Dev Mode annotations |
| `note_label` | the text a designer starts a note on the canvas with |
| `pages` | `{ id, name }` for each exported page, in file order |
| `sections` | `{ id, name, page, parent }` for each section holding an exported screen; `parent` is the enclosing section's id or null |
| `screens` | one entry per exported screen, in page order and then layer order: `{ id, name, page, section, width, height, png, nodes }`, where `section` is the nearest enclosing section's id or null, `png` is its `screens/` path and `nodes` its `nodes/` path |

A **screen** is a visible frame placed directly on a page or in a section. Hidden frames, frames
in hidden sections, and frames the designer left out of the export are absent.

## canvas.json

`{ pages: [{ id, name, items }] }`. `items` lists every visible top-level item of the page and of
its sections, in layer order: `{ id, name, type, x, y, width, height, section, screen }`. `x` and
`y` are absolute canvas positions. `screen` is true for an item the manifest lists as a screen.

## nodes/ID.json

The screen's frame as a **node**, its children nested in `children` in layer order. Hidden
layers are absent. A field Figma leaves at its default is absent.

| Field | Value |
|---|---|
| `id`, `name`, `type` | as Figma gives them |
| `x`, `y`, `width`, `height` | `x` and `y` relative to the parent the way Figma gives them |
| `opacity`, `rotation`, `blendMode` | when not the default |
| `fills`, `strokes` | paint lists; a solid paint's colour is `#RRGGBB` with `opacity` beside it when below 1; an image paint carries `imageHash` and `scaleMode`; a gradient carries its stops and transform; a paint or stop bound to a variable carries its own `boundVariables` |
| `strokeWeight`, `strokeTopWeight`, `strokeRightWeight`, `strokeBottomWeight`, `strokeLeftWeight`, `strokeAlign`, `dashPattern`, `cornerRadius`, `rectangleCornerRadii` | as Figma gives them; the per-side weights when the sides differ |
| `effects` | shadow and blur effects, each with its own `boundVariables` when bound |
| `fillStyleId`, `strokeStyleId`, `effectStyleId`, `textStyleId`, `gridStyleId` | the style a property uses, an id in `styles.json` |
| `boundVariables` | `{ FIELD: variable id }` for each single-value property bound to a variable in `variables.json`; paints, effects and text segments carry their own |
| `layoutMode`, `itemSpacing`, `counterAxisSpacing`, `padding*`, `primaryAxisAlignItems`, `counterAxisAlignItems`, `layoutWrap` | auto layout, when the frame has it |
| `layoutSizingHorizontal`, `layoutSizingVertical`, `layoutPositioning`, `constraints` | how the layer sizes and sits in its parent |
| `clipsContent` | for a frame that clips |
| `characters`, `segments`, `textAlignHorizontal`, `textAlignVertical`, `textAutoResize` | for text; each segment covers a character range with its font, size, weight, line height, letter spacing, case, decoration, fills, style ids and `boundVariables` |
| `svg` | for an **icon**, a layer made only of vector shapes: its `icons/` path; its children are absent. An instance or a component can be an icon too, and keeps its instance or component fields |
| `componentId`, `componentProperties`, `overrides` | for an **instance**: the component in `components.json`, its property values, and each overridden layer as `{ id, fields }` with every overridden field's value read from that layer, in the node field shapes above (font settings under `segments`); a nested instance swapped for another component has `fields.componentId`; an overridden layer that is hidden is `{ visible: false }`. Its children are absent |
| `reactions` | the layer's prototype reactions, also listed in `links.json` |

## styles.json

`{ ID: { name, type, description, value } }`. `value` is the style's paints, text settings,
effects or grids in the same shapes a node uses.

## variables.json

`{ collections: { ID: { name, modes: [{ id, name }], defaultMode } }, variables: { ID: { name,
collection, type, valuesByMode: { MODE ID: value } } } }`. A colour value is `{ color, opacity }`
shaped as a paint's; a value that points to another variable is `{ alias: ID }`.

## components.json

`{ ID: { name, key, remote, description, set, properties, node } }` for each component an
instance uses. `set` is the component set's `{ id, name, properties }` when the component is a
variant and null otherwise, where `properties` are Figma's property definitions. `node` is the component's own
layer tree, written the same way as a screen's.

## notes.json

`{ notes: [{ id, kind, layer, text, page, screen, x, y, width, height }] }`, word for word.
`kind` is `annotation`, `note_layer` or `note_group`. A **labelled note** is a text layer whose
name or text starts with `manifest.note_label`: when a group or frame other than a screen holds it,
the note is every visible text layer in that group or frame, in layer order, and `id` is that
group's; otherwise the note is the text layer itself. `screen` is the id of the screen the note
sits inside, or null. `x`, `y`, `width`, `height` are the note's absolute canvas box.

## links.json

`{ starts: [{ name, node }], reactions: [{ screen, node, trigger, actions }] }`. `starts` are the
pages' flow starting points; `reactions` are every prototype reaction on a layer inside an
exported screen, with `trigger` and `actions` as Figma gives them.
