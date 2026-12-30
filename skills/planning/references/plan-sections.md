# plan.md and phases/phase-N.md — the contract

Paths: `.yok/RUN/artifacts/plan.md` · `.yok/RUN/artifacts/phases/phase-N.md`.

The planner writes both directly. The user approves them and a coder builds from them, so they
are the whole record of the plan.

## Who reads them

| Consumer | Reads | Uses it for |
|---|---|---|
| `implement` | `plan.md`, the `## Phase Breakdown` section | reads the digraph, builds the phases in order |
| a coder | one `phases/phase-N.md`, plus `plan.md` | what it builds, and the scenarios that prove it |
| `code-review`, spec persona | `design.md` and `plan.md` | the intent to review the diff against |
| `qa` | `plan.md`, the `## Design Frames` section | every built frame to capture, its width and the route to the state it draws |
| `code-review` | `plan.md`, the `## Screen Reuse` section | which screens the change had to reuse or extend |
| `implement`, `fix`, `qa` | `plan.md`, the `## Screen Decisions` section | the name of each region of a screen, and how the screen behaves where a frame cannot say |
| `qa` | `plan.md`, the `## QA Access` section | each account, key and device the scenarios need, and whether it worked when planning tried it |

## Contents

- [Who reads them](#who-reads-them)
- [Fixed format — do not vary](#fixed-format--do-not-vary)
- [Writing for a coder](#writing-for-a-coder)
- [File references](#file-references)
- [Sections are available, not required](#sections-are-available-not-required)
- [phase-N.md](#phase-nmd)
- [Implementation steps](#implementation-steps)

## Fixed format — do not vary

These are matched by name or by shape. Rename or reshape one, and a downstream skill or the
stage's `done` fails.

| Item | Read by | Rule |
|---|---|---|
| the `## Phase Breakdown` heading | implement | exact text |
| the digraph inside it | implement | `digraph phases { … }`, one node per phase id, `pN -> pM` edges |
| the `## Acceptance` heading | the coder | exact text |
| `# Phase N: TITLE` and `Depends on:` | the coder | the first two lines of every phase file |
| scenario ids | tdd | the format in `test-scenarios.md`, unique across the whole plan |
| the `## Design Frames` heading | implement, qa | exact text |
| the `## Design Frames` table's `Screen`, `File`, `Width` and `Route` columns | qa, `done` | exact text |
| the `## Design Frames` table's `Layout` column | implement, code-review | exact text |
| the `## Screen Reuse` heading | code-review | exact text |
| the `## Design Clashes` heading and each entry's call | implement, fix, qa | exact text |
| the `## Screen Decisions` heading, each entry's `Regions:` and `Reused:` lines, and its table's `ID`, `Question`, `Answer` and `Source` columns | implement, fix, qa, `done` | exact text, with the ids and the forms of `Question` and `Source` that `decisions-and-access.md` gives |
| the `## QA Access` heading, its table's `Name`, `Kind`, `Tried` and `Result` columns, and its `None needed:` line | qa, `done` | exact text; `Kind` is `account`, `key` or `device`, and `Result` is `works` or `fails: ERROR` |
| the `## Icon Reuse` heading, and its table's `Icon`, `Call`, `Image set` and `How` columns | `done` | exact text; the first word of `Icon` is the icon's file name, of `Call` one of `reuse`, `reuse-with-change` or `new`, and of `Image set` the picked image set's name |
| the ids of `design/spec.yaml` in the UI mappings' `Element` cells | `done`, implement, code-review | written as `spec elements` prints them, such as `Choose.header.title` |
| the `## Test Matrix` heading and its `Outcome`, `Type` and `Home` columns | `done` | exact text |
| the `ID` and `Expected` columns of a `## Test Scenarios` table | `done` | exact text |

Everything else is prose. The rules below govern it.

## Writing for a coder

**The coder sees one phase file and `plan.md`. Nothing else.** It cannot open a sibling phase
file. Never write "as in phase 2" or "the helper phase 1 builds" — name the thing, and put its
signature in the index.

**Write one reading.** A person asks when a sentence is ambiguous. A coder picks a reading and
builds it. A sentence carrying two meanings is a defect, not a style preference. Choose the
meaning and write that one.

**Every line competes with code.** The phase file loads into the coder's context beside the
files it must read. A line that does not change what the coder builds takes attention it needs
elsewhere.

The `writing-style` skill governs both files.

## File references

One rule everywhere in the plan: `step-card.md` — *Addresses*.

## Sections are available, not required

Include a section when it has content that meets its trigger. Omit it otherwise. An absent
section costs nothing. A thin one costs context, and it states "considered, nothing found" —
a claim you did not mean to make.

The floor is real: a small change can be its overview, approach, phases, their scenarios, the
test matrix and one line of QA access, and nothing else. That is a complete plan.

**Write plan.md in the table's order.** A reviewer reads it top to bottom: what the plan builds
and how, the phases, what proves them, what was decided, and last the reference material a coder
looks up.

| plan.md section | Include when |
|---|---|
| `## Overview` | always — what the plan builds and for whom, the inputs it builds from (`design.md` and the ticket), and what it adds to them |
| `## Approach` | always — what gets built, where it sits in the code, and which existing code it reuses, in a few sentences |
| `## Diagrams and data changes` | the work has a flow, a structure or a state change worth drawing, or it changes stored data — mermaid diagrams, then each table, column, index and migration it adds or changes |
| `## Screen Reuse` | the task builds or changes a screen — one entry per screen: reuse, extend or new, the frame beside a screenshot of the existing screen, and the adjustments, in the shape `screen-reuse.md` gives |
| `## Design Clashes` | a frame draws something an existing shared component or style draws differently — one entry per clash, the frame beside the existing component, defaulting to the app's component as it is, in the shape `design-clashes.md` gives |
| `## Screen Decisions` | a frame draws a screen the task builds or changes — one entry per screen: its regions named once, the regions the task reuses, then what absorbs height, what the keyboard does, how each picture of unknown shape is fitted and which side wins where frames differ, each with its source, in the shape `decisions-and-access.md` gives |
| `## Icon Reuse` | the design export has an icons folder — the icon agent's `icon-reuse.md`, copied whole: one row per icon: the call (reuse, reuse-with-change or new) the background icon agent made from the icon's contact sheet, the picked image set's preview, the How line for a change, and the other candidates' previews, in the shape `icon-reuse.md` gives |
| `## Phase Breakdown` | always — one entry per phase, linked to its file, then the digraph |
| `## Signature index` | a name is defined in one phase and used in another |
| `## Global constraints` | something binds every phase and is invisible to one built in isolation — fixed values, verbatim copy, platform limits. A value used in one phase belongs in that step. |
| `## Blockers in existing code` | existing code must be repaired or worked around to build **or test** this |
| `## Test Matrix` | always — one row per outcome, in the format `test-scenarios.md` gives |
| `## Acceptance` | an outcome's home is `deploy:` — one check a person can run per outcome |
| `## QA Access` | always — one row per account, key and device the scenarios need, with how planning tried it and how that ended, or `None needed: REASON`, in the shape `decisions-and-access.md` gives |
| `## Assumptions` | the plan took a decision without asking anyone |
| `## Decisions` | the user answered a question during planning, or the code contradicted `design.md` and the user's answer changed it |
| `## ADRs` | the docs scout returned ADRs that bind this work, or this stage wrote a new ADR |
| `## Project Docs` | the docs scout returned docs under `docs/`, outside `docs/adr/`, that bind this work |
| `## Requirements` | a source of outcomes carries no id, so planning numbered it |
| `## Deferred` | work was deliberately excluded, or the design deferred it |
| `## Design System` | a project extension produced a component inventory — that extension owns the section's shape |
| `## Design Frames` | a design exists — always the last section |

No status fields — progress derives from git and the digraph. No file inventory, no patterns
table: those belong in the steps they govern. Which existing component draws each element of a
frame is the UI mapping of the step that builds it, per `step-card.md`.

### Phase Breakdown

**One entry per phase, opened by a link to its file.** The link's text is `Phase N: CAPABILITY`
and its target `phases/phase-N.md`; the plan page opens that phase when the reviewer clicks it.
Under the link: the repos it touches, what it builds and needs, and why the cut sits there.

**The digraph closes the section.** One node per phase id. An edge means "must land first".
`implement` reads it to order the phases.

    digraph phases {
      p1 [label="1: CAPABILITY"]
      p2 [label="2: CAPABILITY"]
      p1 -> p2
    }

### The signature index

**Flat, one line per new or changed signature, grouped by phase.** It exists because the coder
cannot open the phase file that defines the name, so duplication is the point of an index.

**It is the contract between phases.** Each entry is built by a step's diff in the phase it is
listed under, and every later phase calls it exactly as written. A name here that no step builds
is a finding.

### Blockers

Only what must be repaired or worked around to build this — problems that block the work, or
make the new code hard to write, test, or understand. Each one gets a phase.

**A unit no test can construct is a blocker, even when the feature builds fine around it.** The
symptom shows up in the Test Matrix, not in the steps: an outcome a plain function could decide
has its home above `unit`. Name the shape that forces the climb, quote it, and give a phase the
step that opens it up.

Pre-existing problems in a file you happen to be touching are out of scope. A long list dilutes the entries that actually block. If a row's
resolution would be "leave the code as is", it is not a blocker — delete the row.

Quote the code. The coder matches the quoted text to find the place; four lines locate it, and
a paragraph describing it does not.

### Decisions

**One entry per answer that shaped the plan.** For a question the user answered: what was asked,
the answer, and the steps it changed. For a contradiction between the code and `design.md`: what
the design assumed, what the code shows, and what the design says now.

### ADRs

One row per ADR the coder must follow. The coder never sees the docs scout's results or
`docs/adr/`, and could undo a decision it was never told about.

    | ADR | Status | What it requires of this work |
    |---|---|---|
    | docs/adr/0003-postgres-only-datastore.md | existing | embeddings stay in Postgres |
    | docs/adr/0008-semantic-search-adds-vector-arm.md | new | keep the tsquery arm; add the vector arm beside it |

- **existing** — every ADR the docs scout returned.
- **new** — every ADR the `adr` skill wrote in this stage. A `covered by` result
  lists that existing ADR; a `dropped` result adds nothing.

### Project Docs

One line per doc under `docs/`, outside `docs/adr/`, that the docs scout returned — the path only.

    - docs/architecture/search.md
    - docs/runbooks/reindex.md

### Design Frames

**Open it with the `Fidelity:` line of design.md's `Screens` block**, copied as written:
`Fidelity: exact`, `approximate` or `sketch`, and its reason. qa grades every built screen by it,
and reads a section with no such line as `exact`. Where the project's `AGENTS.md` or `CLAUDE.md`
names a design fidelity, that value wins over design.md's: copy the project's value and cite it.

**Then one row per frame of the design export**, each once, in a table with the columns `Screen`,
`File`, `Width`, `Layout` and `Route`. The frames come from `design/INDEX.md`, or from the export's
own frame list (`spec.yaml`, `manifest.json`) when there is no index; a frame of a state or a sheet is a row
like any other. This table is the one frame list: qa and its checker capture every built row and nothing
else, so a frame with no row is one nobody checks. The plan page shows every frame as a card under
this section.

| Screen | File | Width | Layout | Route |
|---|---|---|---|---|
| Offer, yearly plan | design/screens/012.png | 375 | Close pinned to the top-left safe area; the title and the plan list stacked under it, centred; the plan list takes the spare height; Continue pinned to the bottom safe area, full width less the margins. | Launch with the offer screen opened directly, by the launch option AGENTS.md documents, as a free user; tap the Yearly plan. |
| Offer, purchase sheet | design/screens/013.png | 375 | Guess: sheet pinned to the bottom edge, its height from its content; price and terms stacked; Buy pinned to the sheet's bottom. | The row above, then tap Continue: the sheet opens over the offer. |
| Offer, permission prompt | design/screens/014.png — not built: the device draws it | 375 | | The row above, then tap Enable. |

**A built row fills every cell.** `done` rejects one with no `Screen`, `Width` or `Route`; a row marked
not built needs only its `File` and `Route`. When the export gives no width, read it from the picture.

**`Layout` says how the screen holds at every size, as relations.** What is pinned and to what,
what is centred, what stacks under what, and which one region takes the spare height on a taller
screen. Where the design has a `spec.yaml`, sum up its `layout` values: they are the contract, and this cell is for
the reader. Otherwise read it from the export's `constraints`, `layoutMode` and `layoutSizing*` where they are set;
where they are not, read it off the picture and open the cell with `Guess:`. Never a coordinate or a
frame offset: the frame is one example of the layout at one width, and the step builds the
relations. `done` does not check this cell; a row not built leaves it empty.

**For each region the task builds or changes, the cell answers five things**, so the coder has a
relation for every size and not one picture's numbers:

1. **what it is placed against**: the part, edge or safe area it is pinned to, centred between or
   stacked under;
2. **which edges it reaches**: a background, bar or sheet that runs to the screen's edges says so,
   and a part held inside margins says which;
3. **its limit on a wide screen**: how wide it may grow on a tablet or a desktop window, and where
   it sits once it stops;
4. **what gives way**: which region grows on a taller screen and shrinks on a shorter one, and
   what a long text does: wrap, shrink or scroll;
5. **whether a number is a rule or the frame's sample**: a value the build keeps at every size
   (a 44 pt control, a 16 pt margin) is written as a rule, and a value that is only what this frame
   happens to measure is left out, with the relation that produces it written instead.

A region the task reuses is written as `as the app has it`. Where the project's `AGENTS.md` names
a layout guide, take these answers from it first; with no guide, from the frames and the app's
existing screens.

**`Route` says how to reach the state the frame draws, in words.** It gives the launch options the
project documents for opening a screen or state directly, read from the project's `AGENTS.md` and
`.yok/extensions` and never invented; the state the frame draws, which option is selected, what is
typed, which kind of user; and the few user steps after launch. It is prose for a person or agent
to follow, not a script: the screens do not exist yet, and qa records the script the first time it
drives the route. A frame that cannot be reached says why in this cell.

**How a screen looks is its row's outcome.** The row, its frame and the `Fidelity:` line are the
whole design check for that screen. Test scenarios cover behaviour and user journeys; a scenario
whose only expected outcome is that a screen matches a frame adds nothing, so leave it out.

**Reach a slow result in seconds.** Where the task adds a feature whose results come from a slow
or paid backend call, and the project documents a test mode that fakes such calls from stored
responses, a step adds stored responses for the new feature and the route names that mode.
Otherwise qa waits on the real call for every take, or never reaches the frame.

**The step carries the frame; this section carries the paths.** The step that builds the screen
holds its Design line and UI mapping. A screen no step builds is a finding; where that is
deliberate, its `File` cell reads `design/FILE — not built: REASON`, and the row keeps its route.

Omit the section when no design exists, and say so in the step instead, per `step-card.md`.

## phase-N.md

Header: `# Phase N: THE CAPABILITY TITLE`, then a `Depends on:` line.

| Section | Answers only | Must not contain |
|---|---|---|
| `## Goal` | why this phase exists, what it unlocks, and the `Done when` check it makes pass or the part of one it proves | file lists, steps |
| `## Implementation` | how, as ordered steps, each written to `step-card.md` | scenario prose, done-criteria |
| `## Test Scenarios` | the behavior that proves it, as one table with a row per scenario and its level, in the format `test-scenarios.md` gives | implementation detail |
| `## Commit` | the message | — |

**What crosses phases lives in plan.md.** The names one phase hands another are listed once, in
the signature index; the steps build and call them in their diffs. The scenarios are the
definition of done. Cut content that restates another section.

## Implementation steps

A step is a **card**: a fixed set of parts. `step-card.md` carries the parts, their triggers,
and the register — read it before writing the `## Implementation` section, and write to it.

The card governs where things go and what they are called. It never governs how much a step says,
or which part carries the weight.

A step's change is a ```` ```diff ```` block — removed lines `-`, added lines `+`, a hunk header
`@@ -from,count +to,count @@` — under a line naming the file and range. The coder applies it; a
before-and-after pair makes them reconstruct it.

### Test-file steps

Not a step. The scenarios define what the tests assert. Where the *strategy* is a real
decision — what is faked, what is driven by data — it belongs in the row's `Given`.
