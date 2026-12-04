# spec.yaml

The file the skill writes. Its sections appear in this order, each under a banner comment line
of `#` and `=`. Every fact appears **once**: a value lives in `properties`, a repeated piece in
`components`, a frame in one `frames` list, a note's words in one place. Names you give are
snake_case for properties and icons, UpperCamel for components and screens, lowerCamel for
children and states, all made of letters, digits and underscores.

## Header

Comment lines at the top: what the spec covers and for which platform; the Figma file and its
pages, each page's areas as the canvas labels them; the export it was written from and when;
and that every `frames:` path is relative to this file.

## meta

| Field | Value |
|---|---|
| `figma_file` | the Figma file's name |
| `base_frame` | `{ width, height }` of the frame size most screens share |
| `theme` | the theme or themes the screens show |
| `data_source` | each data source a note or frame relies on that the export does not hold, with where it lives |
| `export` | `{ screens, icons, images }`: the folders this file's paths point into |
| `left_out` | `{ node, name, because }` for every screen the index lists that no `frames` list uses |

## conventions

One line each, true to what this file does: `units`; `property_keys` (the platform's property
vocabulary); `references` (`$GROUP.NAME` → `properties.GROUP.NAME`, `$icons.NAME` →
`assets.icons.NAME`, `use: COMPONENT`); `overrides` (`use` with `overrides` and `state`); `colors`;
`layout`; `approx`; `frames`; `dev_note`; `assets` (the icon flags).

## properties

Groups of named values: `colors`, `gradients`, `typography`, `radius`, `shadows`, `blur`,
`spacing`, and any further group the design needs. Every value is the exact Figma value.

- **Colour:** `"#RRGGBB"` when opaque, `{ hex, alpha }` when translucent.
- **Gradient:** `{ type, colors, locations }`, with `startPoint` and `endPoint` when linear.
- **Type style:** `{ fontFamily, fontWeight, fontSize, lineHeight }`, plus `letterSpacing` and
  `textCase` when set. `fontWeight` is the number Figma gives, 100 to 900.
- **Shadow:** `{ color, opacity, offset: { width, height }, radius }`.
- **Variable with modes:** `{ modes: { MODE: value } }`.

Anything else points to a property with `$GROUP.NAME`.

## assets

`icons` and `images`, each entry named for what it shows:

- **Icon:** `{ file, size }`, with `background: true` when the SVG already draws the control's
  shape around the glyph; `{ shape: { … } }` for plain geometry; `{ missing: REASON, see: FRAME }`
  for an icon the design shows with no vector in the export.
- **Image:** `{ file, size }`.

## components

One entry per UI piece used on more than one screen:

| Field | Value |
|---|---|
| `type` | the view kind in the platform's vocabulary |
| `figma` | `{ name, node }` of the Figma component or layer it comes from |
| `props` | its own properties |
| `children` | named child elements |
| `states` | `{ STATE: { CHILD.PROP: value } }`, each state as its changes from the default |
| `frames` | the frames that show it, only when no screen's frames do |
| `dev_note` | the note that describes it |

An **element** (a child at any depth) has `type` or `use`, then `props`, `layout`, `children`,
`dev_note`, and `optional: true` when it appears only sometimes. `use: COMPONENT` takes the
component as it is; `overrides: { CHILD.PROP: value }` changes it and `state: STATE` picks a state.
**Layout** uses constraint keys (`top`, `leading`, `trailing`, `bottom`, `centerX`, `centerY`,
`width`, `height`), each an offset from the parent's matching edge or a sibling's edge.
**Stacks** are elements of type stack with `axis`, `spacing`, `alignment`, `distribution`.

## screens

One entry per screen of the product:

| Field | Value |
|---|---|
| `figma` | `{ name, node }` of the screen's main frame |
| `frames` | `{ file, node, size, shows }` for each frame that shows its default state, in flow order; `shows` says in a few words what the frame depicts |
| `presentation` | how it appears: pushed, presented, or as an overlay on another screen |
| `props`, `children` | as for a component |
| `states` | `{ STATE: { frames, dev_note, CHILD.PROP: value } }`, each state with its own frames and its changes from the default |
| `actions` | `{ ELEMENT.EVENT: RESULT }`, the result naming the screen, sheet or state it leads to |
| `dev_note` | the note that describes the screen as a whole |

## integrations

Changes the design makes to screens of an existing app that it shows only for context: for each,
`figma: { name, nodes }`, a `changes` list of `{ id, what, dev_note }`, and any new UI with its
`actions`, written as elements.

## flows

Named flows, each an ordered list of steps `SCREEN (STATE) → ACTION → SCREEN`, covering how the
user reaches each screen, each branch, and each way back.

## api

What the notes say about services: call names, the order of calls, request and response fields,
prompts, error codes and their handling, timings and limits, each under a key named for what it
holds. Prompts, messages and field names are copied exactly as the notes write them.

## dev_note

A **dev_note** is a note's words, copied exactly, without the note label the index names at its start, on the
most specific part it describes: an element, an action, a state, a screen or a component. A note
that applies to several screens sits on the component they share, or on the screen where the flow
starts. Each note's words appear in one place only: when `api` holds a note's content, the part it
describes gets a `dev_note` naming that `api` key, and the words stay in `api`.
