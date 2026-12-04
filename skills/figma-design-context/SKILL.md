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

- **EXPORT:** the Figma export the "Export designs for yok" plugin saves: its zip, or the
  folder it unpacks to. When the user offers a Figma link or a `.fig` file instead, ask them to
  open the file in Figma, run the plugin with nothing selected, and send you the zip it saves.
- **OUT:** the folder to write. Default: a folder named after the Figma file, beside EXPORT.
- **PLATFORM:** the platform the UI is built for, from the request or the target repository.
  When neither names one, use Figma's own property names.

The **reader** is `scripts/reader.py`, run as `python3 scripts/reader.py COMMAND EXPORT_DIR …`:
`overview`, `tokens`, `outline ID` (one screen's or component's layers, with measured alignment
facts) and `diff A B` (what differs between two screens). The output format is
[references/spec-format.md](references/spec-format.md); read it before step 4.

## 1. Read the overview

Unpack EXPORT into an empty working folder unless it is already a folder. Run `overview` and
`tokens` and read both in full. When the reader says the folder is not an export it reads, ask
the user for the plugin's export. Done when you have read both outputs.

## 2. Survey and group

Open each screen's image, at the path the overview gives, beside its overview entry. Give each
screen one **role**: **screen**, a distinct place in the product; **state**, the same place as
another screen with different content, selection, input or feedback; **context**, existing or
system UI shown for orientation; or **left out**, a label, a board that repeats other screens,
or anything that is not UI, recorded in `meta.left_out` with the reason. Run `diff` on two
screens whenever their images leave it open whether one is a state of the other.

Then form the **groups**: one per product screen, holding that screen, its states and any
context screen that sits with it. Done when every screen the overview lists has a role and sits
in one group or in `meta.left_out`.

## 3. Place notes and order flows

Decide where each note the overview lists belongs: the most specific screen, state, element,
action or component it describes. Weigh the evidence in this order: the note sits inside a
screen; it is an annotation on a layer; what its text names matches what a screen shows; it sits
nearest a screen on the same page, as the overview measures. A note that applies to several
screens belongs to the component they share, or to the screen where that flow starts. A note
about service calls, prompts, fields, errors or timings belongs in `api`, with its place
pointing there.

Then order the groups into **flows**: prototype reactions first, then the canvas connectors,
then what notes say leads where, then the canvas order of the screens. Done when every note has
its one place and every group has its place in a flow.

## 4. Write the shared parts

Write `OUT/spec.yaml`'s **properties** and **components** sections before any screen:

1. **properties:** every style and variable `tokens` lists, named by its role, then each raw
   value it lists that screens rely on.
2. **components:** every Figma component used on more than one screen, and every UI piece you
   saw repeat across groups. Read each with `outline` and write its entry with its states.

Done when every repeated piece has a component entry, so no screen writes it out again.

## 5. Write the screens, one group at a time

Give each group to a **subagent** when you can, all groups in parallel; otherwise work through
the groups yourself, one at a time. Each group's writer gets: the group's screens with their
roles and image paths, the notes placed on them, the flows they take part in, spec-format, and
the properties and components already written. It:

1. Opens each of the group's images.
2. Runs `outline` on the group's screen and `diff` from that screen to each state, and reads
   them beside the images.
3. Writes the group's `screens` entries in spec-format's shape: each layer's view type and
   name, `use:` for every component, `$GROUP.NAME` for every property, layout from the outline's
   values and alignment facts, the states as their changes, the actions, and each placed note as
   a `dev_note`. A value read from an image rather than the outline gets `approx: true`.
4. Lists the icons and images its entries use, each with the path the outline gives, and any
   raw value it used that properties lacks.
5. Saves the result as `OUT/drafts/GROUP.yaml`.

Done when every group has its draft.

## 6. Assemble

Build `OUT/spec.yaml` from the shared parts and the drafts, in spec-format's section order:

1. **properties:** add each raw value two or more drafts used, named by its role, and point
   those drafts to it.
2. **assets:** one entry per file the drafts list, named by what it shows; copy each into
   `OUT/assets/icons/` or `OUT/assets/images/` under that name.
3. **screens:** every group's entries; copy each `frames` image into `OUT/screens/`.
4. **integrations**, **flows** and **api** from steps 2 and 3, each note's words in the one
   place step 3 gave it.
5. **header**, **meta** and **conventions**, last, so they describe the file as written.

Delete `OUT/drafts/`. Done when every draft's content is in `spec.yaml` once.

## 7. Check and zip

```
python3 scripts/check_spec.py OUT EXPORT_DIR
```

It needs PyYAML; install it with `python3 -m pip install pyyaml` when the import fails. Fix every
problem it prints and run it again until it prints `ok`. Then zip OUT into `OUT.zip` with the
folder at the zip's root, and reply with both paths and the counts of screens, states,
components, properties and dev_notes.
