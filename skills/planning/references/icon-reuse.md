# Icon reuse — matching and showing it

A build that adds an icon the app already has leaves two near-copies under different names. Planning
scores every icon the design export carries against the app's image sets and shows each icon beside
its closest existing ones in plan.md's `## Icon Reuse` section. The reviewer decides on the plan
page; the score only ranks the candidates.

## When

The task has a design export with an icons folder, and the app keeps its pictures in asset catalogs
(`*.imageset` folders). The icons folder is `figma/icons/` in a plugin export and
`design/assets/icons/` in a `spec.yaml` export, under `.yok/RUN/artifacts/`. An icon baked into a
picture is not in that folder and gets no row.

## Run the script

```bash
yok orchestrate skill run planning.match-icons \
  --icons .yok/RUN/artifacts/ICONS --assets REPO_DIR [--assets REPO_DIR...] \
  --out .yok/RUN/artifacts/icon-reuse.json --previews .yok/RUN/artifacts/design/icon-reuse
```

REPO_DIR is each app repo's `worktreeDir`; the script finds every `*.imageset` under it. It writes
one row per icon with its top 3 candidates, and copies each candidate into the previews folder as a
file the plan page shows, under the file name in the candidate's `preview` field. PDF image sets need
macOS `sips` and are skipped with a reason elsewhere. Image sets it could not read are listed under
`skipped`.

It needs ffmpeg, and exits 2 naming it when ffmpeg is not on PATH. Then install ffmpeg and run it
again; when it cannot be installed, write every row as **new** with no candidates and add the line
`No candidates: ffmpeg is not installed.` under the table, so the reviewer knows nothing was
compared.

Each candidate has three scores in [0, 1]:

| Score | What it compares |
|---|---|
| `shape` | outline and inner edges, after removing a filled plate and cropping to what is drawn; colour does not count |
| `phash` | a perceptual hash of the picture on white |
| `score` | `0.8 × shape + 0.2 × phash`, the order the candidates are in |

The row's `call` is a hint from the top candidate's `score`: `reuse` above 0.90, `possible` from 0.70
to 0.90, `new` below. On a labelled set the right image set was in the top 3 for 17 of 22 icons and
first for 13, and thin shapes (plus, close, chevron) score high against each other. Open the top
candidates before you write an entry; never take the hint as the decision.

## Decide

Each entry takes one of three calls, tagged *(agent)*:

- **reuse NAME**: the app's image set NAME draws this icon. The step uses NAME and tints or sizes
  it where the frame needs, and adds no new image set.
- **new**: add the export's icon as a new image set.
- **possible NAME**: a near match the reviewer should judge. It is built as **new** unless the
  reviewer flips it to reuse.

Start from the hint, then correct it by eye: a `reuse` hint on a different glyph is **new**, and a
lower score on the same glyph in another colour or with a plate is **possible**. Never ask about an
icon in a question round. The reviewer flips one with a comment on the plan page; the comment changes
the call, its tag to *(user)*, and every step that adds or uses the icon.

## The section

`## Icon Reuse` in plan.md, after `## Design Clashes` (or `## Screen Reuse` when there is none) and
before `## Phase Breakdown`. Open it with one line counting the calls:
`N icons: N reuse · N possible · N new.` Then one table, in the icons folder's order:

````markdown
## Icon Reuse

3 icons: 1 reuse · 1 possible · 1 new.

| Icon | Candidates | Call |
|---|---|---|
| `camera.svg` ![](figma/icons/camera.svg) | ![](design/icon-reuse/cameraAlert.png) `cameraAlert` 0.96 · ![](design/icon-reuse/ic_camera_old.png) `ic_camera_old` 0.71 | reuse `cameraAlert` *(agent)* |
| `send.svg` ![](figma/icons/send.svg) | ![](design/icon-reuse/enter_text_chat_board.png) `enter_text_chat_board` 0.91 | possible `enter_text_chat_board` *(agent)*: same arrow, baked onto a grey plate |
| `wand.svg` ![](figma/icons/wand.svg) | ![](design/icon-reuse/search_tag_close.png) `search_tag_close` 0.32 | new *(agent)* |
````

| Part | Rule |
|---|---|
| Icon | the icon's file name first, in backticks (the `done` check reads it), then the icon itself, path relative to plan.md |
| Candidates | up to 3, best first: the preview (`design/icon-reuse/` and the candidate's `preview` file name), the image set's name and its `score` to two places |
| Call | reuse NAME, possible NAME or new, its tag, and after a colon what differs when it is not the obvious one |

List the image sets the script skipped in one line under the table when there are any:
`Skipped: N image sets (REASON).`

## The steps follow it

The step that draws an icon names its entry on the UI mapping: for reuse, the image set by name;
for new and for possible, the new image set it adds, named in the app's convention. No step adds an
image set for an icon marked reuse.
