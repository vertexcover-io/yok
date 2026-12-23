# spec.yaml

The design as values a script can compare with code. Its sections come in this order. Names are snake_case
for properties and assets, UpperCamel for components and screens, lowerCamel for children and states, all
of letters, digits and underscores. Every file path is relative to the spec.

## meta

| Field | Value |
|---|---|
| `figma_file` | the Figma file's name |
| `base_frame` | `{ width, height }` of the frame size most screens share |
| `scaling` | `{ properties, max_width, source }`, or `null`. Each property named in `properties` is `value / base_frame.width * min(device width, max_width)` on a device; `source` says where the project states the rule |
| `devices` | `[{ name, width }]`, each device the build must hold on |
| `left_out` | `{ node, because }` for an exported screen, `{ layer, because }` for a layer left out wherever it is drawn |

## conventions

One line each on the units and the platform's property names this file uses.

## properties

Groups of named values: `colors`, `gradients`, `typography`, `radius`, `shadows`, `blur`, `spacing`, and any
other the design needs. The rest of the file points to one with `$GROUP.NAME`.

- **Colour:** `"#RRGGBB"`, or `{ hex, alpha }` when translucent.
- **Gradient:** `{ type, colors, locations, startPoint, endPoint }`, each colour as above.
- **Type style:** `{ fontFamily, fontWeight, fontSize, lineHeight }`, and `letterSpacing` and `textCase` when set.
  `fontFamily` is the family Figma draws and `fontWeight` a number. `lineHeight` is in points, or `auto`;
  `letterSpacing` is in points. Where Figma gives either as a percentage, write that share of the font size:
  160% of 15 is `24`. `textCase` is `upper`, `lower`, `title` or `smallcaps`. `check` compares all six with every
  text style the export draws, so two texts that differ in any one are two entries.
- **Shadow:** `{ color, opacity, offset: { width, height }, radius }`.

## assets

`icons` and `images`: `NAME: { file, size }`, named for what each shows. `file` keeps the export's own path.

## components

One entry for each piece found on more than one screen, with the fields of a screen below, except `over`.

## screens

| Field | Value |
|---|---|
| `frames` | `[{ file, node, size, shows }]`, the exported frames that show the default state. A frame is listed once in the whole file |
| `over` | the screen a sheet or dialog sits on |
| `props` | the part's own look: background colour or gradient, corner radius, border, shadow |
| `children` | its elements, by name |
| `states` | `{ STATE: { frames, CHILD.PROP: value } }`, each state as its changes from the default |
| `actions` | `{ ELEMENT.EVENT: result }` |
| `dev_note` | the designer note about it, word for word |

## Elements

An element has `type`, or `use: COMPONENT` with `overrides: { CHILD.PROP: value }` and `state`; then `props`,
`layout`, `children` and `dev_note`. Its id is its path: `Choose.header.title`. A part with `props` also has the
element `NAME.background`. The plan names every id.

Text props hold everything a reviewer compares: `font: $typography.NAME`, `textColor`, `textAlign`
(`left`, `center`, `right`), `lines`, and `text`, or `sample` where the words come at runtime.

## layout

Values only. A sentence is rejected.

| Key | Value |
|---|---|
| `top`, `bottom`, `leading`, `trailing`, `centerX`, `centerY` | a number, the points inwards from the parent's same edge, or `{ to: ELEMENT.EDGE, offset: POINTS }`, where ELEMENT is a sibling, `parent`, `safeArea` or `keyboard` |
| `width`, `height` | a number the design fixes on every device, `fill`, `hug`, or `{ ratio: NUMBER, of: ELEMENT.width }` |
| `minWidth`, `maxWidth`, `minHeight`, `maxHeight` | a number |
| `grows` | `true` on the one element that takes the height a taller screen adds |

A child of a stack needs only its size: the stack's `axis`, `spacing`, `alignment` and `padding` place it.

```yaml
Choose:
  props: { background: $gradients.screen }
  children:
    title:
      type: label
      props: { font: $typography.title, textColor: $colors.white, textAlign: center, text: Choose a Mockup }
      layout: { top: { to: safeArea.top, offset: 16 }, leading: 24, trailing: 24, height: hug }
    grid:
      type: collection
      props: { columns: 3, spacing: 12 }
      layout: { top: { to: title.bottom, offset: 20 }, leading: 16, trailing: 16, bottom: { to: next.top, offset: 12 }, grows: true }
    next:
      use: PrimaryButton
      overrides: { label.text: Next }
      layout: { leading: 24, trailing: 24, bottom: { to: safeArea.bottom, offset: 16 }, height: 54 }
```

## flows

Named flows, each a list of `SCREEN (STATE) → ACTION → SCREEN`: how a user reaches each screen, each branch,
and each way back.

## api

What the notes say about services: calls, their order, fields, prompts, errors and timings, copied exactly.
