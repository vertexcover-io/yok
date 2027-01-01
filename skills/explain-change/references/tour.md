# The tour

After the tour a reader can **explain how the change works** and **why it was built this way**. Everything below is what has worked for that; the layout is yours.

Aim for a ten-minute read: about 400 words for the sections of the whole change and 100 to 150 for each chapter. These are targets, never caps.

## Sections of the whole change

- **Background**: only what this change rests on, three concepts at most, each a short panel with one made-up sample of the thing (a screen, a message, a row). Anything deeper goes in a fold, closed. A reader who knows the codebase skips the section, so nothing later depends on having read it.
- **A step-through of one concrete example.** Pick one thing a person does and follow it through the changed code, step by step, with realistic made-up data: a real-looking comment text, a real-looking path, a real-looking answer. Each step lights the boxes it passes through, and each box links to the chapter that implements it. When the flow forks (a menu is open or it is not; the agent has a socket or it does not), let the reader pick the branch, and give each branch its own steps. Mark the step-through `data-example`, since its data is made up.
- **Decisions**, as a table: what was chosen, why, and what was rejected. Take each from an ADR, the design, the plan or the pull request's discussion, checked against the code. Leave "rejected" empty when no record gives one; an invented alternative misleads more than a gap.
- **Open items, as reported**: each open finding from the review, QA or the discussion, as a `finding` with where it is (`path:line`), what goes wrong and for whom, the smallest fix, and who confirmed it and how ("the reviewer ran it against a stand-in socket"; "read from the code, not run"). Say "as reported": the tour repeats them, and the deep-dive re-checks them. Order by what a merge would risk.

## Each chapter's tour

Inside each chapter, one block marked `data-level="tour"`:

- **What changed**: the functions, types and files by name, and what each now does, in two or three sentences.
- **Why**: the reason this chapter exists, in one.
- Where the chapter changes a contract other code calls, say who calls it.

No code and no hunks: a name and a `path:line` are enough at this level.

## Open and folded

Open by default: the step-through, the decisions, each chapter's tour block, and findings rated high. Folded: deeper background, findings rated low, follow-ups, and anything a reader needs only once. A fold's summary says what is inside and how much ("7 low findings").

## Some chapters only

When the run names chapters, write the tour block of those chapters and leave the sections of the whole change as they are: add them only in a run that covers every chapter. `check tour --chapters 2` then asks for chapter 2's block alone, and the page says of the others that they are not written at this level.

## The working copy

Copy the highest published level's file to `tour.wip.html` and add to it. Fix a skim sentence the tour proves wrong in place; `publish` carries the fix to the skim's own file.

Open the `example-tour` reference (`references/examples/tour-section.html`) when this description is not enough: it is the step-through and one decision of a real change, cut short.
