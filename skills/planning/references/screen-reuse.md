# Screen reuse — deciding and showing it

Planning decides, for every screen the task builds or changes, whether the build **reuses** an
existing screen, **extends** one, or builds a **new** one, and shows each choice beside its frame
in plan.md's `## Screen Reuse` section. The reviewer judges the choice from two pictures on the
plan page, before any step is approved: a wrong reuse call is cheapest to catch there and most
expensive to find in code review.

## Which screens

One entry per screen, not per frame: group the rows of `design/INDEX.md` by the screen they draw, so
a screen's states, sheets and sizes share one entry. With no index, group the export's own frame
list the same way; with no design, one per screen the task or `design.md` describes as new or changed. A task that changes no screen has no section.

## Search

Step 1 dispatches one read-only **screen search** agent per screen, on a fast model (`sonnet`), in
parallel with the other sweep agents. Give each the paths of the screen's frames (or its one-line
description), the repo, and the instruction to read `yok orchestrate skill ref
planning.screen-search` and follow it. Do this on every such run, whether or not the task names
an existing screen: the task's words are not how a match is found.

## Decide

Open the search's top candidates, their layout and their code, and weigh each against a new
screen.

- **reuse**: configure the screen as it is.
- **extend**: add a mode or state to it.
- **new**: build a screen; the closest candidate is still the one shown, and the entry says what
  is copied from it.

Choose reuse or extend only when it is clearly less work and less risk than a new screen. When
the costs are close, or adapting would change the screen's job or put its other users at risk,
choose new. The search is built to find a match, so a high score is not a reason to reuse.

The decision is the planner's own, tagged *(agent)*. Never ask about it in a question round: the
user judges it from the two images on the plan page and changes it with a review comment. A
comment that changes a decision changes its whole entry: the decision, its tag to *(user)*, the
reason, the screenshot when the existing screen named changes, the adjustment list, and every
step built on it.

## Picture

Read the project's instructions for this stage with `yok orchestrate skill extension planning`
(in a run, the extension path on the stage's card). When they say how to start the app and reach
a screen, open the existing screen each entry names and save a screenshot to
`.yok/RUN/artifacts/design/reuse/SCREEN.png`, where SCREEN is the screen's name in kebab case.
When they give no way, or the screen cannot be opened, take no screenshot and say why in the
entry.

## The section

`## Screen Reuse` in plan.md, after `## Approach` and its diagrams and before
`## Phase Breakdown`: it is the input the phases consume. One `###` entry per screen, in
`design/INDEX.md`'s order. Open the section with one line counting the decisions:
`N screens: N reuse · N extend · N new.`

````markdown
## Screen Reuse

3 screens: 1 reuse · 1 extend · 1 new.

### Photo picker: extend `PhotoPickerScreen` *(agent)*

Extend: the picker already does this job for two features, so a single-photo mode costs less
than a new screen with its own permission flow.

| Design | Existing |
|---|---|
| ![design](design/FILE) | ![existing](design/reuse/photo-picker.png) |

- Add: a single-photo mode that hides the grid's multi-select badges.
- Re-label: the top bar's title per mode.
- Move: the continue button into the bottom bar.
````

### Entry rules

| Part | Rule |
|---|---|
| heading | the screen, the decision (reuse, extend or new) and the existing screen it names, with its class or file in code, tagged *(agent)* or *(user)* |
| reason | one line naming the deciding cost: the work, the risk to the screen's other users, or a change to its job; cite `file:line` for what the existing screen already does |
| image row | a two-column table: the frame of the screen's main state (`design/FILE`) on the left, the screenshot (`design/reuse/SCREEN.png`) on the right, paths relative to plan.md. For a screen with no frame, the left cell holds its one-line description |
| no screenshot | show the frame alone and add the line `No screenshot: REASON` |
| adjustments | up to 5 lines, each opening with what is done to the existing screen: Add, Remove, Move or Re-label. For reuse with nothing to change, one line naming how it is configured. For new, the lines open with Copy, naming what the new screen takes from the shown one: a layout, a component, a flow |
| caveat | one line under the adjustments when the screenshot is not the state the build starts from: opened alone, a default mode, a sheet over a blank background |

These entries are not `## Decisions` lines and do not count toward any cap there.

## The steps follow it

A step that builds a screen names its entry's decision on its UI mapping: the existing screen it
reuses or extends, with the adjustments listed, or the new screen it creates. No step builds new a
screen the section reuses or extends, and no step adapts a screen the section marks new.
