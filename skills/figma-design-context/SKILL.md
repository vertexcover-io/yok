---
name: figma-design-context
description: >
  Turn a Figma export into the design context a coding agent builds from: one spec.yaml that
  names every screen, state, component, property, asset, flow and service call, with each
  designer note on the part it describes, and the screen images and assets beside it. Use it
  whenever a Figma export zip from the "Export designs for yok" plugin arrives, when a ticket or
  prompt brings a Figma design to build, or when someone asks for a design spec, UI spec or
  design handoff. Runs as the design-context stage of the task workflow when ticket-fetcher
  reports a Figma export.
summary: Say how many screens, states, components and dev_notes the spec holds, and which screens the task needs.
mode: inline
allowed-tools: [Bash, Read, Write, AskUserQuestion]
tier: deep
inputs:
  description: The Figma export's folder, relative to .yok/RUN/, and the task text.
  schema: figma-design-context.input.v1
consumes:
  - artifact: design-refs
    optional: true
produces:
  - artifact: design-context
  - artifact: design-refs
    optional: true
protocols: []
scopes: []
references:
  spec-format:
    path: references/spec-format.md
    description: Each section and field of the spec.yaml the stage writes.
  check-spec:
    path: scripts/check_spec.py
    description: The script that checks the written folder against the format. A script.
verifiers:
  - id: spec-checks
    module: scripts/verify.ts
    functionName: checkSpec
---

# Figma design context

Write the **design context** for one Figma file: a folder an agent reads to build the UI
faithfully, and a zip of it. Every value in it is **exact**, read from the export; every name,
grouping and placement is your **judgement** from the export; and every fact appears **once**.

## Input

In a run, RUN below is the run's name, and the node input gives:

| Field | Meaning |
|---|---|
| `export` | the Figma export's folder, relative to `.yok/RUN/` |
| `task` | the task text, which names the screens to build and the platform |

Outside a run, the user gives the export.

- **EXPORT:** the Figma export: a zip, or the folder it unpacks to. The "Export designs for
  yok" plugin saves one; any export that holds the screens' images and layer data will do. When
  the user offers only a Figma link or a `.fig` file, ask them for an export.
- **OUT:** in a run, `.yok/RUN/artifacts/design/FOLDER`, FOLDER named after the Figma file.
  Outside a run, a folder named after the Figma file, beside EXPORT.
- **PLATFORM:** the platform the UI is built for, from the task or the target repository. When
  neither names one, use Figma's own property names.

## 1. Unpack and explore

Unpack EXPORT into an empty working folder unless it is already a folder. List its files, read
any file that describes the export itself, and **map** where it keeps each thing the spec needs:
an image of each screen, each screen's layers with their exact values, styles and variables,
components, designer notes with their place on the canvas, prototype links, icons and images.
Read large data files a piece at a time, with short scripts of your own when that is quicker.

When the export lacks something the spec needs, tell the user what is missing and what the spec
loses without it, and ask whether to go on. Done when every item above is either mapped or
answered for by the user.

## 2. Survey every screen

Open each screen's image and look at it beside its layers. Give each screen one **role**:

- **screen:** a distinct place in the product.
- **state:** the same place as another screen with different content, selection, input or
  feedback. Attach it to that screen.
- **context:** existing or system UI shown for orientation. Keep it as a screen marked as
  context in its `shows`.
- **left out:** a label, a board that repeats other screens, or anything that is not UI. Record
  it in `meta.left_out` with the reason.

Done when every screen in the export has a role and every state names its screen.

## 3. Place notes and order flows

Decide where each designer note in the export belongs: the most specific screen, state, element,
action or component it describes. Weigh the evidence in this order: the note sits inside a
screen; it is an annotation on a layer; what its text names matches what a screen shows; it sits
nearest a screen on the same page. A note that applies to several screens
belongs to the component they share, or to the screen where that flow starts. A note about
service calls, prompts, fields, errors or timings belongs in `api`, with its place pointing there.

Then order the screens into **flows**: prototype reactions first, then what notes say leads
where, then the canvas order of the screens and states. Done when every note has its one place
and every screen has its place in a flow.

## 4. Read the layers and draft

Read the format with `yok orchestrate skill ref figma-design-context.spec-format`. Then, screen by screen in flow
order, read the layers of the screen and of each of its states beside its image, and the layers
of each component an instance uses, once. Right after reading a screen, **draft** its entry in
spec-format's shape and gather the properties, assets and repeated pieces it uses, so each
screen is read once. A value you take from an image rather than the layer data gets
`approx: true`. Done when every screen and state has a draft.

## 5. Write spec.yaml

Assemble `OUT/spec.yaml` from the drafts in spec-format's section order, with property keys in
PLATFORM's vocabulary, gathering each section from every draft before moving to the next:

1. **properties:** every Figma style and variable the screens use, named by its role, then every
   repeated raw value a component or screen relies on.
2. **assets:** every icon and image the screens show, named by what it shows.
3. **components:** every UI piece found on more than one screen, with its states.
4. **screens:** every screen from step 2, with its frames, children, states and actions.
5. **integrations:** the changes the design makes to existing app screens shown for context.
6. **flows:** the flows from step 3.
7. **api:** the service calls, prompts, fields, errors and timings the notes describe.
8. **header, meta and conventions:** last, so they describe the file as written.

Each note's words go in the one place step 3 gave it: a `dev_note` field on that part, or its
`api` key.

Copy each screen image a `frames` entry uses into `OUT/screens/`, and each icon and image an
entry names into `OUT/assets/icons/` or `OUT/assets/images/`, under the file names the spec
gives them.

## 6. Check and finish

Confirm that every screen in the export sits in one `frames` list or in `meta.left_out`, and
that every line of every designer note appears word for word in exactly one `dev_note` or `api`
entry. Then run the checker, its path from `yok orchestrate skill ref --path
figma-design-context.check-spec`:

```
python3 CHECK_SPEC OUT
```

It needs PyYAML; install it with `python3 -m pip install pyyaml` when the import fails. Fix every
problem it prints and run it again until it prints `ok`.

**In a run:** add to the table in `.yok/RUN/artifacts/design/INDEX.md` one row for each screen
the task needs, and no others, as ``|  | `design/FOLDER/FILE` | WIDTH | Figma export `FOLDER` |  |``,
where FILE is the screen's first `frames` file and WIDTH its frame width. When `INDEX.md` does
not exist, start it with `# Design index`, a blank line, and the table header
`| Screen | Local file | Width | Source | Source of truth for |` over `|---|---|---|---|---|`.
Finish the stage with
`--artifact '{"type":"design-context","name":"spec","path":"artifacts/design/FOLDER/spec.yaml"}'`
and `--artifact '{"type":"design-refs","name":"design-refs","path":"artifacts/design/INDEX.md"}'`,
and reply in one line with the counts of screens, states, components and dev_notes and the
screens the task needs.

**Outside a run:** zip OUT into `OUT.zip` with the folder at the zip's root, and reply with both
paths and the counts of screens, states, components, properties and dev_notes.
