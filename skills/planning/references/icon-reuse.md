# Icon reuse — shortlisting, judging and showing it

A build that adds an icon the app already has leaves two near-copies under different names. Planning
shortlists, for every icon the design export carries, the app's image sets that look most like it.
A sub-agent then looks at each icon beside its shortlist and makes one call per icon, and plan.md's
`## Icon Reuse` section shows every call with its candidates, so the person approving the plan can
overrule any of them. Nothing is final until they approve.

## Contents

- [When](#when)
- [Run the script](#run-the-script)
- [Judge](#judge)
- [The section](#the-section)
- [The steps follow it](#the-steps-follow-it)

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

REPO_DIR is each app repo's `worktreeDir`; the script finds every `*.imageset` under it. Always pass
`--previews`: the plan page shows the preview files and the judge reads the contact sheets.

The script ranks every image set against each icon twice. The `gradientsBlack` pass paints gradients
black, which finds most glyphs. The `trueColour` pass keeps the colours, which finds an all-gradient
icon such as a gold coin; painted black, the coin is a disc that matches every clip-art circle. Each
pass's top 5 are merged without duplicates, best first, and lettered A, B, and so on: about 6
candidates per icon. The script lists candidates and decides nothing.

It writes, per icon:

| Field | What it holds |
|---|---|
| `icon`, `path` | the icon's file name in the icons folder, and its absolute path |
| `sheet` | the icon's contact sheet: the icon captioned `design`, then each candidate captioned with its letter and image set name, on a grey checkerboard so white icons show |
| `candidates[].letter`, `name`, `path` | the letter on the sheet, the image set's name, and the file that stands for it |
| `candidates[].scores` | per pass, all in [0, 1]: `glyph`, how close the two glyphs' 1-pixel centrelines lie, so stroke weight and small offsets cost little; `shape`, how much the outlines and inner edges overlap; `score`, `0.5 × glyph + 0.5 × shape`, the order of the list; and `phash`, a perceptual hash of the picture, reported but not ranked. Both pictures lose a filled plate and are cropped to what they draw first. The scores only order the list |
| `candidates[].foundBy` | the passes whose top 5 it reached |
| `candidates[].file` | `type` (png, jpg, pdf or svg); `tintable`, true when the file is one colour on a transparent background, so "Render As: Template Image" and a tint recolour it; `plate`, the filled plate drawn into the file: `none`, `circle`, `rounded square` or `square` |
| `candidates[].preview` | the candidate's file name in the previews folder, for the plan page |

Image sets it could not read are listed under `skipped`. PDF image sets need macOS `sips`. The
script needs ffmpeg, and exits 2 naming it when ffmpeg is not on PATH. Then install ffmpeg and run
it again; when it cannot be installed, write every row as **new** with no candidates and add the
line `No candidates: ffmpeg is not installed.` under the table, so the reviewer knows nothing was
compared.

## Judge

Never decide from the scores. In Claude Code, start one sub-agent with model `opus` (the Agent
tool's `model` option) and give it the brief below with the JSON's path, every `sheet` path and the
export's SVG paths. Under Codex, which has no per-sub-agent model, follow the brief yourself in the
session.

The brief:

> For each icon, open its contact sheet and look at the design tile beside every candidate. Read
> every sheet, for all icons. When an icon is faint, crop and enlarge it or raise its contrast. The
> JSON gives each candidate's `file` facts; the export's SVG gives the design's colours.
>
> Give each candidate one verdict:
>
> - `same`: usable as it is: the same glyph, colour and plate. Small differences in size or margin
>   are fine.
> - `changeable`: the same glyph, and the allowed changes below make it match.
> - `not-changeable`: the same glyph, but matching it needs a change outside that list.
> - `different`: another glyph.
>
> Then make one call per icon: `reuse` with the best `same` candidate, else `reuse-with-change`
> with the best `changeable` one, else `new`, which adds the design's SVG as a new image set.
> Prefer reuse over reuse-with-change; among several candidates, take the one closest in colour and
> plate.
>
> A developer can make only these changes, without editing the image set's file:
>
> 1. Tint it as a template image. Only when `tintable` is true. The tint also colours a faint plate
>    drawn in the glyph's colour.
> 2. Draw a plate behind it in code: a circle or rounded square, in any colour, translucency or
>    gradient, with or without a border or ring. Only when `plate` is `none`, or the file's own
>    plate is faint enough for the drawn one to cover.
> 3. Flip or rotate it in code.
> 4. Change its size or padding.
>
> Anything else is `new`: removing or recolouring a plate drawn into the file, changing a stroke's
> weight or a shape, tinting a file that is not tintable, or reproducing a gradient glyph.
>
> For `reuse-with-change`, write `how`, the instruction a developer follows, for example
> `Template image, tint #AEAEAE; place on a 40 pt circle, fill #343434`. Take every colour from the
> fill and stroke values in the design's SVG, never from the picture's pixels.
>
> Return, per icon: the icon's file name, each candidate's letter, name and verdict, the call, the
> picked image set's name (none for `new`), and `how` for `reuse-with-change`.

Check the reply against the JSON: every icon is there, and every picked name is one of that icon's
candidates. Send the sub-agent back for anything missing. Never ask about an icon in a question
round.

## The section

`## Icon Reuse` in plan.md, after `## Design Clashes` (or `## Screen Reuse` when there is none) and
before `## Phase Breakdown`. Open it with one line counting the calls:
`N icons: N reuse · N reuse-with-change · N new.` Then one table, in the icons folder's order:

````markdown
## Icon Reuse

3 icons: 1 reuse · 1 reuse-with-change · 1 new.

| Icon | Call | Image set | How | Other candidates |
|---|---|---|---|---|
| `coin_star.svg` ![](figma/icons/coin_star.svg) | reuse *(agent)* | `coinPurchaseCoin` ![](design/icon-reuse/coinPurchaseCoin.png) | — | `coin_imag` ![](design/icon-reuse/coin_imag.png) · `bg_black` ![](design/icon-reuse/bg_black.png) |
| `composer_send.svg` ![](figma/icons/composer_send.svg) | reuse-with-change *(agent)* | `ic_arrow_up` ![](design/icon-reuse/ic_arrow_up.png) | Template image, tint #AEAEAE; place on a 40 pt circle, fill #343434 | `enter_text_chat_board` ![](design/icon-reuse/enter_text_chat_board.png) |
| `wand.svg` ![](figma/icons/wand.svg) | new *(agent)* | — | — | `search_tag_close` ![](design/icon-reuse/search_tag_close.png) |
````

| Column | Rule |
|---|---|
| Icon | the icon's file name first, in backticks (the `done` check reads it), then the icon itself, path relative to plan.md |
| Call | `reuse`, `reuse-with-change` or `new` first (the `done` check reads it), then its tag: *(agent)*, or *(user)* once the reviewer changed it |
| Image set | for reuse and reuse-with-change, the picked image set's name first (the `done` check reads it), then its preview (`design/icon-reuse/` and the candidate's `preview` file name); `—` for new |
| How | for reuse-with-change, the sub-agent's `how` (the `done` check rejects an empty one); `—` otherwise |
| Other candidates | every other candidate, in the script's order: its name, then its preview |

List the image sets the script skipped in one line under the table when there are any:
`Skipped: N image sets (REASON).`

The reviewer overrules a call with a comment on the plan page. The comment changes the call, its
tag to *(user)*, the Image set and How cells, and every step that adds or uses the icon.

## The steps follow it

The step that draws an icon builds its approved call, named on the UI mapping. For reuse, it uses
the image set by name. For reuse-with-change, it uses the image set and applies the How line. For
new, it adds the design's SVG as a new image set, named in the app's convention. No step adds an
image set for an icon marked reuse or reuse-with-change.
