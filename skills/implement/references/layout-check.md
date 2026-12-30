# Layout check

**Read this when:** a phase or a fix built or changed how a screen is laid out, before its commit. It is how the
implement and fix stages check a layout from its code, and what code-review holds the layout code to.

## Which check

**Where the project's `AGENTS.md` names a layout guide, the guide is the check.** Read the guide and run its final
check for every screen the change built or changed. The guide is the project's one source for how its screens are
laid out; where it and this file disagree, the guide holds.

**Where it names none, run the check below.** A project without a guide is not missing anything: never write
one, never ask for one, and say in the stage's record which of the two checks ran, in one line.

## The check

For each screen the change built or changed, read its layout code and go through each case:

| Case | What to imagine |
|---|---|
| the smallest device the environment lists | less width and less height than the frame |
| the largest device it lists | more of both; on a tablet, far more width |
| the longest text | every label, title and value at the longest it can get, in the longest language the app ships |
| every state | each state the screen has: empty, loading, error, selected, expanded, keyboard up, sheet open |

In each case, for every part of the screen the change built or changed, answer from the code:

1. **Nothing overlaps or covers another part**, and nothing is cut off, clipped or pushed off the screen.
2. **Text has somewhere to go**: it wraps, shrinks or scrolls as the plan's row says, and is never cut where the
   whole string is what the user needs.
3. **Each part is still placed against the same thing**: centred between the same two parts, lined up with the same
   edge, pinned to the same side. A part placed by a number taken from the frame leaves its place at every other
   size.
4. **A background, bar or sheet still reaches the edges it reaches in the frame**, and a container still takes its
   size from its content.
5. **One part gives way, and it is the one the plan names**: the region of the screen's `absorbs height` row grows
   and shrinks, and no other part is squeezed until it is unusable.
6. **Nothing a user taps becomes too small to tap or sits against the screen's edge.**
7. **What matches in the frame still matches**: two texts of one size, a row as tall as its card, a sheet as wide
   as the screen under it. When the change altered one of a pair, the other got the same change.

A case that fails is corrected before the commit, in the layout's relations and never with a number or a branch for
the one device that showed it.

## What stays as it is

**A part the plan reuses is not checked against the frame and is not changed**: a region on the screen's `Reused:`
line in plan.md's `## Screen Decisions`, a component a step's UI mapping marks reused, and a shared component whose
`## Design Clashes` entry calls `existing`. It is still checked for cases 1 and 2 where the change put new content
in it or moved something against it.
