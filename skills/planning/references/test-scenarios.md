# Test Scenarios — every outcome the feature needs, in the fewest tests

The plan lists every outcome that must hold for the feature to ship, gives each one home, and
packs the outcomes that need a test into as few rows as it can. Work in this order, once the
phases' steps are written: list the outcomes, compare with a second list, give each outcome a
home, pack the rows, write the rows, build the matrix, check the set.

## 1. List the outcomes

An outcome is one fact an actor can observe that must hold for the feature to ship. Write each
as one line, numbered `On`, with the id of every source that states it. Where a source carries
no id, number it in plan.md's `## Requirements`.

**From what the feature must do** — each stated requirement, acceptance criterion and named
scenario, each `Done when` check of the design, and each constraint and assumption in plan.md
that changes what an actor observes. Write one outcome for every answer the source has:

- **who may** — the result each permitted actor gets
- **who may not** — the refusal each other actor gets, at the boundary that can refuse it
- **which inputs** — each value that changes the result, and each edge value the input can take
  in use: empty, absent, duplicate, malformed, boundary
- **which variants** — each named variant the feature treats differently, as itself
- **what is saved** — it reads back in its original shape, on the normal read path

**From what the steps change** — each diff, read as written. Write one outcome for every answer
the change has:

- **what crosses** — where the change adds or alters what one piece sends another, the receiver
  acts on it
- **what fails** — what the actor meets when a reply is lost, late or refused
- **who collides** — the result when two actors act at once
- **what came before** — data saved before this change, and a caller built before it
- **what should have ended** — access after it is revoked
- **what stays** — an existing behavior an actor outside this feature observes, in code the
  change modifies; label it `(regression)`
- **what deploy needs** — a release order, a migration or a state of production data the
  feature depends on

**Each `Done when` check also gives one journey outcome:** the path an actor takes carrying the
feature from their first action to the result the check names, in one line. Label it `(journey)`.
No other outcome is a journey: what a tap, a sheet or a card does on the way is an outcome of its own.

**Each `design/spec.md` rule only eyes can judge** gives one outcome labelled `(design)`. How a
screen looks against its frame is no outcome: its `## Design Frames` row carries that check.

**Write an outcome one home can prove whole.** Split an outcome whose parts need different
levels into one outcome per part.

## 2. Compare with a second list

Dispatch one sub-agent with the design, plan.md, the phases' steps and step 1 of this reference,
never your own list. Two outcomes are the same when one bug would break both. Add every outcome
it lists that yours lacks, and keep every outcome yours has that it lacks.

## 3. Give each outcome one home

| Home | Holds an outcome that |
|---|---|
| a coded test at `unit` | one function or component, constructed alone, makes true or false |
| a coded test at `integration` | needs several real pieces of one process together: a screen's state with its store, a component with its children |
| a coded test at `e2e` | is labelled `(journey)`: a whole user flow through the running app |
| a QA walk, `qa-agent` | is labelled `(design)`, or shows only in surroundings the tests stand in for: the real server, a real payment, data saved by the shipped build; the QA agent (the `qa` stage) checks it after all phases land |
| `existing: TEST` | a test the repo has, and the plan keeps, already proves by reaching the code the outcome is about |
| `deploy: CHECK` | is a release order, a migration run or a state of production data; write the check in plan.md's `## Acceptance` |
| `ask: QUESTION` | needs a product or design decision, or names something no step builds |

- **All logic is proven at `unit` or `integration`.** What a tap selects, fills, clears, enables or
  sends is logic, however visible it is: "picking a product fills the slot, a second tap keeps it,
  another tab clears it" is one component test on the state behind the screen. These tests are plain
  asserts in code. They start no simulator, emulator, browser window or server, so they run in seconds.
- **`e2e` proves that whole flows work, not what each step decides.** List the user flows the feature
  adds or changes, from the front door to the result, every way through and every way back. Then
  chain them into the fewest rows that cover them all: one launch goes on from one flow to the next
  where a user could, picking an image, generating, editing the result, saving it, opening it again.
  A row that stops halfway, or repeats another row's steps to go a little further, is merged into it.
- **A failure a user can meet is a step of a flow** where the flow can go on after it, such as a retry.
- **`qa-agent` is never the home of what a coded test can prove.** qa runs the `e2e` flows itself, on every
  device, so a tap, a sheet, a toast, a double tap or a kept screen gets a `unit` or `integration` row, or is a
  step of a flow. For each `qa-agent` row, name the surroundings only qa has. Where there are none, move it.
  A project with no e2e framework keeps its journeys at `qa-agent`.
- **A look is never a coded test.** A size, colour, font or position is compared with
  `design/spec.yaml` in review, and seen by qa. The one exception is a value the code computes, such as
  a font scaled to the screen: one `unit` row with a case per device, the expected numbers taken from
  `spec expected`.
- **Produce a failure where it happens.** An outcome about a lost, failed or refused reply sits
  at the level that makes the real boundary fail; where no coded test can, it goes to a QA walk.
- **An outcome a plain function could decide, held in code no test can construct alone,** is a
  `## Blockers in existing code` entry with a phase step that opens it up, and sits at `unit`.
- **A test library or helper the level needs and the repo lacks** is added by a phase step.
- **An outcome the planned steps would fail** is a defect in the steps: correct the step, and ask
  the user where the correction changes the design.

## 4. Pack the rows

A row is one starting state and one trigger, at one level. An `e2e` row is the exception: it is a flow.

- **Put every outcome observable in that scene into the row.**
- **Keep inputs as cases of one row.** A case changes one input value and nothing else.
- **Open a new row** for a different actor, starting state, trigger or level.
- **Write an `e2e` row as one long flow,** its steps numbered in `Given` and named as the page objects
  the tests are built from (`tdd`'s `page-objects` reference). Extend the existing `e2e` flow where one
  passes the same screens. A flow saves no design frame.
- **List the sections under the last phase's `e2e` rows**, where the project has an e2e framework: one line per screen,
  sheet or dialog, with the launch option or state it opens from and the frames it saves (`page-objects`,
  *Sections*). Together they save **every built row of `## Design Frames`**: a sheet over a sheet, a viewer per picture
  shape, a cleared chat and a waiting state included. A section is no scenario and gets no id. A screen with no quick way
  in gets a step that adds the launch option.
- **Put every `e2e` row in the last phase.** The flows are written and run once, when everything they
  pass through exists; each earlier phase is proven by its `unit` and `integration` rows.
- **Merge what an `e2e` or `qa-agent` row proves along its one path into one outcome,** worded
  from the actor's first action to the last result, carrying the sources of every outcome it
  merges.
- **Place a row in the phase that makes its last outcome true.**

## 5. Write the rows

Write a phase's scenarios as **one table** under its `## Test Scenarios` heading, ordered by
level with `unit` first and `qa-agent` last:

| Column | Holds |
|---|---|
| `ID` | `SCn`, unique across the whole plan; `tdd` carries it in the test title. Mark a row whose outcomes are all kept behaviors `SCn (regression)`. |
| `Scenario` | the scene's main outcome, present tense |
| `Given` | the starting state and the trigger, as one situation; a row with cases lists them |
| `Expected` | one line per outcome, opened with `•` and the outcome's id; a case line names its case |
| `Level` | `unit`, `integration`, `e2e` or `qa-agent` |
| `Traces` | the source ids of the row's outcomes |

**State behavior.** `Expected` holds only what an actor observes, asserted at the outermost
boundary the row's level reaches, and stays true through any refactor that leaves the actor's
experience unchanged. A `Given` may name a file.

**Every row reads on its own.** Write each cell in full, so a reader holding only that row can
set it up, run it and judge it.

**The `Scenario` cell is the line the user reads at the plan gate.** Write the negative half
into `Expected` where it matters, in bold.

**A `(design)` outcome's line reads `design`** after its id, then the spec part and the state of
the screen it is judged on.

**One cell, one line of markdown.** Break a cell into lines with `<br>`: each `•` outcome in
`Expected`, and each numbered setup step in `Given` when the setup is staged. Escape a `|` inside
a cell as `\|`.

## 6. Build the matrix

Write one row per outcome in plan.md's `## Test Matrix`, grouped by source:

| Column | Holds |
|---|---|
| `Outcome` | `On`, its label where it has one, then the outcome in one line |
| `Source` | the ids of the sources that state it |
| `Type` | the level its home proves it at: the scenario row's `Level`, the level of an `existing:` test, or `deploy` on a `deploy:` home |
| `Home` | exactly one of: the scenario id · `existing: TEST` · `deploy: CHECK` · `ask: QUESTION` |

**Then number the outcomes `O1`, `O2`, … down the matrix,** and rewrite each id in the phase
files' `Expected` lines and in `## Acceptance` to match.

## 7. Check the set

- **Every source has an outcome.**
- **No two `e2e` rows share a run of steps** beyond opening the app, and none checks something a `unit`
  or `integration` row could. Every flow a user can take through the feature is on one of them.
- **Every built `## Design Frames` row is on one section line.** Go down the table one row at a
  time; a project with no e2e framework skips this.
- **Every `qa-agent` row is a `(design)` outcome or names in `Given` the real surroundings it needs.**
- **Every outcome has one home and that home's type,** every `Expected` line opens with the id of
  an outcome whose home is that row, and the matrix is numbered in order. The planning stage's
  `done` checks all of these.
- **Every `deploy:` outcome has its line in `## Acceptance`.**
