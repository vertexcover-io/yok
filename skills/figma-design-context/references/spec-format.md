# spec.yaml

The file the skill writes. Sections appear in this order. Names you give (properties, icons,
components, screens, children, states) are lowerCamel or snake_case words that say what the
thing is for, unique within their section, made of letters, digits and underscores.

## meta

| Field | Value |
|---|---|
| `figma_file` | the export's `file` |
| `exported_at` | the export's `exported_at` |
| `platform` | the platform the property keys follow |
| `base_frame` | `{ width, height }` of the frame size most screens share |
| `theme` | the theme or themes the screens show |
| `left_out` | `{ node, name, because }` for every exported screen no `frames` list uses |
| `external` | `{ name, because }` for every data source, asset or screen a note or frame relies on that the export does not hold |

## conventions

A block that tells the reader how to read this file. Write one line each for: units; the
property key vocabulary; the reference syntax; `use` with `overrides` and `state`; the colour
format; the layout keys; `approx`; `frames`; `dev_note`; the asset flags. Keep it true to what
the file actually does.

## properties

Groups of named values: `colors`, `gradients`, `typography`, `radius`, `shadows`, `blur`,
`spacing`, and any further group the design needs. Every value is the exact Figma value.

- **Colour:** `"#RRGGBB"` when opaque, `{ hex, alpha }` when translucent.
- **Gradient:** `{ type, colors, locations }`, with `startPoint` and `endPoint` when linear.
- **Type style:** `{ fontFamily, fontWeight, fontSize, lineHeight }`, plus `letterSpacing` and
  `textCase` when set.
- **Shadow:** `{ color, opacity, offset: { width, height }, radius }`.
- **Variable with modes:** `{ modes: { MODE: value } }`.

Anything else in the file points to a property with **`$GROUP.NAME`**.

## assets

`icons` and `images`, each entry named for what it shows:

- **Icon:** `{ file, size }`, with `background: true` when the SVG already draws the control's
  shape around the glyph. A shape Figma draws as plain geometry is `{ shape: { … } }`. An icon
  the design shows but the export holds no vector for is `{ missing: REASON }`, with `see:` the
  frame that shows it.
- **Image:** `{ file, size }`.

Point to an asset with `$icons.NAME` or `$images.NAME`.

## components

One entry per UI piece that appears on more than one screen, or that a note names:

| Field | Value |
|---|---|
| `type` | the view kind in the platform's vocabulary |
| `figma` | `{ name, node }` of the Figma component or layer it comes from |
| `props` | its own properties |
| `layout` | where it sits in its parent |
| `children` | named child elements |
| `states` | `{ STATE: { CHILD.PROP: value } }`, each state as the changes from the default |
| `frames` | the frames that show it, when a screen's frames do not |
| `dev_note` | the text of each note placed on it, word for word |

An **element** (a child at any depth) has `type` or `use`, then `props`, `layout`, `children`,
and `optional: true` when it appears only sometimes. An element with `use: COMPONENT` takes the
component as it is; `overrides: { CHILD.PROP: value }` changes it and `state: STATE` picks a
state.

**Layout** uses constraint keys: `top`, `leading`, `trailing`, `bottom`, `centerX`, `centerY`,
`width`, `height`, each an offset from the parent's matching edge or a sibling's name.
**Stacks** are elements of type stack with `axis`, `spacing`, `alignment`, `distribution`.

## screens

One entry per screen of the product:

| Field | Value |
|---|---|
| `figma` | `{ name, node }` of the screen's main frame |
| `frames` | `{ file, node, size, shows }` for every frame that shows this screen, in flow order; `shows` says in a few words what that frame depicts |
| `presentation` | how it appears: pushed, presented, or as an overlay on another screen |
| `props`, `children` | as for a component |
| `states` | `{ STATE: { frames, CHANGES } }`, each state with its frames, shaped as the screen's `frames`, and its changes from the default |
| `actions` | `{ ELEMENT.EVENT: RESULT }`, the result naming the screen, sheet or state it leads to |
| `dev_note` | the text of each note placed on it, word for word |

## behaviour

What the notes and frames say the product does beyond its layout, grouped by topic: calls to
services and their order, request and response fields, prompts, error handling, timings,
limits, data sources. Every entry comes from a note or a frame; quote values exactly as written.

## notes

Every note in the export's `notes.json`, in its order:

`{ id, kind, layer, on, because, text }`, where `on` is the screen or component the note is
placed on (null when it fits none), `because` is the evidence for that placement, and `text` is
the note word for word.

## open_questions

One line per question a builder would need answered: a gap the design leaves, two frames or
notes that disagree, a value that looks wrong, a state that is referred to and never drawn.
