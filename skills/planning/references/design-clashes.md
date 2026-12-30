# Design clashes — finding and showing them

A design clash is a place where a frame draws something that an existing shared component or style
in the app draws differently: a button style, a navigation bar, a colour or font token. Planning
lists each one in plan.md's `## Design Clashes` section, beside the existing component, and decides
it for the app: a task reuses the app as it is and follows the frame only for what it builds or
changes. The reviewer sees both on the plan page and flips the ones the frame should win, before
any code follows the wrong one.

## Which elements

Start from step 1's sweep, which names the existing component that draws each element of a frame.
An element is a clash when that component is shared (used by more than one existing screen, or
defined as a style or token) and the frame draws it differently in a way a person sees: another
colour, shape, size, font, icon or position of its parts.

Not a clash:

- a difference local to one new screen, with no shared component behind it: that is just the build;
- an element no existing component draws: the step builds it new;
- a difference only the frame's width explains, such as a wider button on a wider frame.

One entry per shared component or style, not per frame: list every frame it appears in on one
entry. A task whose frames clash with nothing has no section.

## Decide

Every entry defaults to **existing**, tagged *(agent)*: the new screens use the component as the app
has it and differ from the frame there, and no later stage treats that difference as a fault.

The call is **figma**, still tagged *(agent)*, only where the task or `design.md` asks for the new
look by name, "a gradient primary button on the offer screen": the new screens draw it as the
frame does, with a variant or a local override, and the shared component and its other users stay
as they are. Cite the words that ask for it in the entry.

The other calls are the reviewer's: **figma** where the task did not ask for it; **shared**, the
shared component changes to match the frame, everywhere it is used.

Never ask about a clash in a question round: the entry on the plan page is where the reviewer decides it. The reviewer flips one with
a comment on the plan page. A comment that changes a call changes its whole entry: the call, its tag to *(user)*, the
reason, and every step built on it.

## Picture

Show the existing component as the app draws it. Use a screenshot already taken for
`## Screen Reuse` when one shows it; otherwise open an existing screen that uses it, the way the
project's planning extension says, and save `.yok/RUN/artifacts/design/clashes/NAME.png`, where
NAME is the component's name in kebab case. When the screen cannot be opened, take no screenshot,
cite the component's `file:line` and say why in the entry.

## The section

`## Design Clashes` in plan.md, right after `## Screen Reuse` and before `## Phase Breakdown`.
One `###` entry per clash, in the order its first frame appears in `design/INDEX.md`. Open the
section with one line counting the calls: `N clashes: N figma · N existing · N shared.`

````markdown
## Design Clashes

2 clashes: 0 figma · 2 existing · 0 shared.

### Primary button `PrimaryButton`: existing *(agent)*

Offer, yearly plan; Offer, purchase sheet. The frame draws a pill with a gradient fill; the app's
`PrimaryButton` (`Views/PrimaryButton.swift:14`) is a 12 pt-radius rectangle in `brandBlue`.

| Design | Existing |
|---|---|
| ![design](design/screens/012.png) | ![existing](design/clashes/primary-button.png) |
````

### Entry rules

| Part | Rule |
|---|---|
| heading | the element, the component or style in code, and the call (figma, existing or shared), tagged *(agent)* or *(user)* |
| body | one line naming the frames it appears in by their `design/INDEX.md` screen names, then what the frame draws, what the component draws, and its `file:line` |
| image row | a two-column table: a frame that shows the element on the left, the screenshot on the right, paths relative to plan.md |
| no screenshot | show the frame alone and add the line `No screenshot: REASON` |

These entries are not `## Decisions` lines and do not count toward any cap there. qa reads an
entry whose call is existing, under either tag, as an approved difference from the frame, so it
files no bug for it; figma and shared entries build the frame, so qa checks them as usual.

## The steps follow it

The step that builds a screen with a clash names the entry on its UI mapping and builds its call:
for existing, the component unchanged; for figma, the variant or override; for shared, the change to
the shared component, with the other screens that use it named in the step's summary.
