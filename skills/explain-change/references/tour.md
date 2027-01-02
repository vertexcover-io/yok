# The tour

After the tour a reader can **explain how the change works** and **why it was built this way**. Everything below is what has worked for that; the layout is yours.

Aim for a ten-minute read: about 800 words for the sections of the whole change and 100 to 150 for each chapter. These are targets, never caps.

## Contents

- [How to explain](#how-to-explain)
- [What the tour adds, section by section](#what-the-tour-adds-section-by-section)
- [A change made of several mechanisms](#a-change-made-of-several-mechanisms)
- [The step-through](#the-step-through)
- [Read it cold before publishing](#read-it-cold-before-publishing)
- [Each chapter's tour](#each-chapters-tour)
- [Open and folded](#open-and-folded)
- [Some chapters only](#some-chapters-only)
- [The working copy](#the-working-copy)
- [On a restart](#on-a-restart)

## How to explain

The tour is the level that teaches, so it is written as an explanation, in sentences that follow from one another.

- **Go from outside to inside.** Say what a person sees, then what happens behind it, then where that lives in the code. Keep this order in every section and every step.
- **Say it in plain words first.** Name the thing by what it does ("the server works out what kind of file it is"), then give the code's name once, in brackets and code font. A sentence a reader cannot follow without knowing a function name belongs in the deep-dive.
- **Define a term where it first appears**, in the same sentence. Use one word for one thing all the way down the page.
- **Follow every general statement with one concrete case**, taken from the change as the rule below says.
- **Say a claim the same way everywhere.** When the title says two tests stop failing and a later section says their causes remain, say both in one place, so the reader does not meet them as a contradiction.
- **Show first, then say.** Each idea, each piece and each step leads with something to look at: a drawing for structure, a timeline for what happens when, a table for cases or for before and now, a checklist for conditions that must hold, numbered steps for a sequence. The words beside it are two or three sentences that say what to notice. A paragraph that runs past about sixty words is carrying a list, a table or a drawing: pull it out.
- **Use the change's own cases, never invented ones.** The best example is one the change already contains: a test by its real name and what it asserts, a constant by its name and value, a command, a message, the words on a real screen. Cite its place as `path:line`. Show what the code produces when it runs, such as a message or a command's output, in a `pre` as it stands, and show a literal in a changed test file, such as the test's input, with `hunk`. Build an example of your own only where the change has none, and mark it `data-example`.
- **Show code at most once per idea, as one short hunk, and only where the code itself is the point.** Everywhere else in the tour a name and a `path:line` carry it; a chapter's code is the deep-dive's.
- **Open each section with the question it answers**, and let its first sentence pick up where the section before ended.

## What the tour adds, section by section

The tour adds to the sections the skim wrote and fills "How it works", in the page's order. Each part goes inside the section named; in a section the skim wrote, inside one `div data-level="tour"`. `page-kit-deeper` has the markup.

**The problem**

- **Background**: what a reader must already know to follow the rest, and nothing more. Each concept gets a short paragraph and one sample of the thing (a screen, a message, a row), taken from the change's own cases. Say how the system handled this case before the change, since the ideas below are the answer to that. Anything deeper goes in a fold, closed.

**The change**

1. **What it does, seen from outside**, added to the skim's before and after, which stays as it is. Where it leaves the effect unclear, add what can be observed: a further picture of the screen from the run's proof report, the number that moved, the error that no longer happens, the command that now exists, with two or three sentences.
2. **The ideas**: the one to three ideas the change rests on, each in its own `idea` block with a number and a heading that states it as a sentence. Each leads with its figure, table or checklist, drawn from a real case in the change, and adds two or three sentences on what the idea is and why it solves the problem. An idea told in prose alone is not finished. Link each idea's line in the skim to its block. A reader who stops here can explain the change to someone else.

**How it works**

1. **The pieces**: one drawing of the parts that take part, old and new, with the new and changed ones lit. Label each arrow with what travels along it, using the example's data. Each piece names its chapter and links to it. This is the map the step-through moves over, so draw it once and reuse it there.
2. **One example, step by step**: the step-through. See "The step-through" below.
3. **Decisions**, as a table: what was chosen, why, and what was rejected. Take each from an ADR, the design, the plan or the pull request's discussion, checked against the code. Leave "rejected" empty when no record gives one; an invented alternative misleads more than a gap.

**Is it ready?**

- **Open items, as reported**: each open finding the skim lists in a line gets its detail here from the review, QA or the discussion, as a `finding` with where it is (`path:line`), what goes wrong and for whom, the smallest fix, and who confirmed it and how ("the reviewer ran it against a stand-in socket"; "read from the code, not run"). Say "as reported": the tour repeats them, and the deep-dive re-checks them. Order by what a merge would risk, and write each one for the same newcomer as the rest of the tour: what a person would notice, in plain words, before the path and the code's names. Give the four fields to a finding rated medium or above and to one nobody rated. A finding rated low keeps its one line in the skim's fold: add its place there, in a `span data-level="tour"`.
- **More on a part that appears only when it applies**, such as "Before merging", goes inside that part.

## A change made of several mechanisms

Some changes hold several mechanisms that do not depend on one another. The parts above then divide like this:

- **Each mechanism is an idea** with its own figure and its own real case; write as many ideas as there are mechanisms, though that passes three.
- **The pieces drawing and the step-through follow the main mechanism**: the one the title names, or the one that carries the most risk. Say in one sentence above the drawing which mechanism it shows and that the others are explained in their ideas.
- **Every other mechanism is explained in its idea and in its chapter's tour**, each of which links to the other.

## The step-through

The step-through follows one thing a person does, from the moment they do it to the moment they see the result. It is the part of the page a reader plays, so each step must be understood on its own.

In a change no user of the product meets, such as a test-only or internal one, the person is whoever meets it: the developer who runs the test or the command, or the author of the code that calls the changed function. The story starts at what they run or call and ends at what comes back to them: the test's output, the returned value, the error.

- **Tell one story, and take it from the change.** When the change has a test that walks the flow, follow that test: name it, give its place, and use its data. Otherwise pick the most common real case and follow it from start to end. Add a second story only when the change exists to handle a fork (a menu is open or it is not), and then give each its own complete steps. Two stories are usually enough; three is the most.
- **Start and end at what the person sees.** The first step is their action, the last is the result on their screen.
- **Four to seven steps, one thing happening in each.** A step says who acts, what they do and what comes of it, in one or two plain sentences. Code names follow the "plain words first" rule above.
- **Show the state at each step, beside the drawing.** Give each step a `view`: what the screen shows now, or the message that is travelling, with the example's data filled in. Where the story follows a QA scenario, a step's view is that scenario's picture of the step, printed with `explain picture --max-width 460`; a `mock` stands in for a step no picture shows. The drawing tells the reader where they are; the view tells them what is happening there.
- **Light only the pieces the step touches**, on the drawing from "The pieces".
- **Use the same case from the first step to the last**: the one file name, comment text or id the test or the real flow uses.

Mark the step-through `data-example` only when you had to make its data up. A change with no flow to follow, such as a reworded message or a changed default, has no step-through: say in one sentence where the changed line runs.

## Read it cold before publishing

`check` says nothing about whether the explanation can be followed, so test that yourself before `publish`:

1. **Give the tour to a reader who has seen nothing else.** Start a subagent with only the text of the skim and the tour sections, when your agent can start one; otherwise read it yourself top to bottom as that reader.
2. **Ask three questions**: what does this change do for a person using the product; how does it work, in three sentences; which pieces take part and what does each do.
3. **Compare the answers with the code.** Where an answer is wrong, vague, or leans on a word the page never explained, rewrite the section that caused it and ask again.

The tour is ready when all three answers are right.

## Each chapter's tour

Inside each chapter, one block marked `data-level="tour"`:

- **What changed**: the functions, types and files by name, and what each now does, in two or three sentences.
- **Why**: the reason this chapter exists, in one.
- Where the chapter changes a contract other code calls, say who calls it.

A name and a `path:line` are enough here.

## Open and folded

Open by default: the background, what it does, the ideas, the pieces, the step-through, the decisions, each chapter's tour block, and findings rated high. The page script shows the chapters one at a time, so a chapter's tour block needs no fold of its own. Folded: deeper background, the skim's fold of findings rated low, follow-ups, and anything a reader needs only once. A fold's summary says what is inside and how much ("7 low findings").

## Some chapters only

When the run names chapters, write the tour block of those chapters and leave the sections of the whole change as they are: add them only in a run that covers every chapter. `check tour --chapters 2` then asks for chapter 2's block alone, and the page says of the others that they are not written at this level.

## The working copy

Copy the highest published level's file to `tour.wip.html` and add to it. Fix a skim sentence the tour proves wrong in place; `publish` carries the fix to the skim's own file.

Open the `example-tour` reference (`references/examples/tour-section.html`) when this description is not enough: it is what the tour adds to "The change" and "How it works" of a real change: one idea, the pieces and the step-through, cut short.

## On a restart

1. **Redo the tour block of each stale chapter.** A chapter under `shiftedOnly` keeps its words: cut its hunks again and bring its cited lines up to date.
2. **Read the tour's parts of the whole change against the new head**: the background, the ideas, the pieces, the step-through, the decisions and the open items. Rewrite each one the new commits made wrong.
