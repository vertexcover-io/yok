---
name: figma-design-context
description: >
  Turn a Figma export into the design context a coding agent builds from: one spec.yaml that
  names every screen, state, component, property, asset, flow and service call, with each
  designer note on the part it describes, and the screen images and assets beside it, zipped.
  Use it whenever a Figma export zip from the "Export designs for yok" plugin arrives, when a
  ticket or prompt brings a Figma design to build, or when someone asks for a design spec, UI
  spec or design handoff.
---

# Figma design context

Write the **design context** for one Figma file: a folder an agent reads to build the UI
faithfully, and a zip of it. Every value in it is **exact**, read from the export; every name,
grouping and placement is your **judgement** from the export; and every fact appears **once**.

## Input

- **EXPORT:** the Figma export the user gives: a zip, or the folder it unpacks to. The "Export
  designs for yok" plugin saves one; any export that holds the screens' images and layer data
  will do. When the user offers only a Figma link or a `.fig` file, ask them for an export.
- **OUT:** the folder to write. Default: a folder named after the Figma file, beside EXPORT.
- **PLATFORM:** the platform the UI is built for, from the request or the target repository.
  When neither names one, use Figma's own property names.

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

Read [references/spec-format.md](references/spec-format.md). Then, screen by screen in flow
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

## 6. Check and zip

Confirm that every screen in the export sits in one `frames` list or in `meta.left_out`, and
that every line of every designer note appears word for word in exactly one `dev_note` or `api`
entry. Then run:

```
python3 scripts/check_spec.py OUT
```

It needs PyYAML; install it with `python3 -m pip install pyyaml` when the import fails. Fix every
problem it prints and run it again until it prints `ok`. Then zip OUT into `OUT.zip` with the
folder at the zip's root, and reply with both paths and the counts of screens, states,
components, properties and dev_notes.
