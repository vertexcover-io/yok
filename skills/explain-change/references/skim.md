# The skim

After the skim a reader can say **what problem this solves**, **what was done about it**, **whether it is ready to merge**, and **where to look first**. It is the level most people stop at, so it must stand on its own. Everything below is what has worked for that; the layout is yours.

Aim for a three-minute read: about 350 words of prose. Labels inside figures, tables and chapter rows are not counted, and neither are the parts that appear only when they apply. The aim is a target: a change that needs 500 words gets them.

## Contents

- [What has worked, section by section](#what-has-worked-section-by-section)
- [Is it ready?](#is-it-ready)
- [Picking what is interesting](#picking-what-is-interesting)
- [Parts that appear only when they apply](#parts-that-appear-only-when-they-apply)
- [What the skim leaves to the deeper levels](#what-the-skim-leaves-to-the-deeper-levels)
- [On a restart](#on-a-restart)
- [The working copy](#the-working-copy)

## What has worked, section by section

The skim fills five of the page's seven sections, in the page's order. `page-kit` has the markup for each.

**Above the sections**

- **A title that says what a user of the product gets**, in their words: "A page comment reaches the agent at once, even behind a menu", never "Refactor comment delivery". Beside it the state, as chips: open, merged or closed.

**The problem**

- **One short paragraph**: what was wrong or missing, who met it, and how it showed, with one concrete case ("a reviewer saw `setup.png` listed with nothing under it"). Say enough that a reader who has never seen this part of the product understands why anyone cared. Take it from the pull request's body or the design, checked against the code.

**The change**

1. **What was done**, as a short paragraph in plain words, and the one to three ideas it rests on, one line each.
2. **Before and after, shown the way a person meets the change**, side by side. Keep a label to a few words: a reader compares the two without reading a sentence.
   - **A screen the run has a picture of is shown as that picture.** Look for it in the proof report and the verification folder, as `reading-the-change` says under "Pictures and videos", and show it with `explain picture`. A screen that is new has an after and no before.
   - **A screen with no picture is drawn as a `mock`**, and so is the before when only the after was captured: the same layout and made-up content as the other side, so the difference is what the eye lands on. Its label says it is drawn.
   - **In a drawn pair** the changed element is lit (`lit`) in the after, and an element that did not exist before is dashed (`new`) in the before.
   - **When nothing on screen changes**, draw the same small picture of the system twice, or give the number that moved.
3. **What changes for people**, as gains, losses and changed decisions. Name a loss as plainly as a gain: "when yok has to type, it erases the draft in the input box". A changed decision names the ADR or rule it changes.

**Is it ready?**

- The answer, the table and the open items. "Is it ready?" below gives its parts in order.

**Where to look**

1. **How big it really is.** One sentence on the true size, then a `bar labelled` split by what a reviewer does with the lines: read (product code that changes behaviour), moved (lines that only changed place), tests, and docs and generated. Count added lines in every part, so the parts add up to the change's total, and fold a part too small to draw into its neighbour ("tests and docs"). Say it in the reader's terms: "122 lines change what the product does; 4,500 are one test file cut into five". The counts by kind that `check chapters` prints come from file names, corrected by the `kinds` in `chapters.json`. The "moved" part is what `explain moved` counts, as `reading-the-change` says under "Moved code".
2. **Look here first**: the three to five changes most worth a reviewer's eye, across the whole change, in a `look` list. See "Picking what is interesting" below.

**Chapters**

- **One row per chapter, in reading order**: its number, title, effort, counts and one line on what it does. Then what a reviewer needs before opening it:
  - **Review**: one or two lines that say what a careful reader should make sure of.
  - **Connects to**: one line on what the chapter receives from or hands to its neighbours, naming them by number.
  - **Tests**: one line on what covers the chapter and what does not.
  - **Its files**, every one of them, each with its added and removed lines and a few words on what changed in it: the three or four that matter open, the rest in a fold that says how many.
- **A map of the pieces**, when the change has pieces to draw: each piece marked with the chapter that changes it, as `page-kit` shows. A refactor or a test-only change has none.
- **Link every "look here first" item and every open item to its chapter.** The page script shows each under its chapter and orders the chapters by them when the reader asks for the most risk first, so the row itself repeats neither.

This is the chapter list every level keeps and the one place a chapter's files are listed. The script shows it as a strip of tiles over the one chapter the reader chose.

## Is it ready?

The section answers from what was recorded: the checks, the review, QA and the open findings. Write its parts in this order, and leave out a part with nothing to say.

1. **The answer**, in one sentence with its reason: "Not yet: the last commit has had no review". It follows from the rows below it and adds nothing they do not show. With no review and no QA result on record, the sentence says that nothing is recorded ("No review of this branch was found") and gives no answer; the rest of the skim still comes from the diff.
2. **Before merging**, when it applies, since it changes what the answer means.
3. **The table**: one row per thing a merge depends on, such as checks, review, QA and open findings. Each row has its state as a chip, one line saying what that means here, and a link to where the page says more. Mark a state `reported` and say "as reported" until the deep-dive re-checks it.
4. **The open items** themselves, under the table, so a reader who stops here knows what is still wrong and not only that something is:
   - Each item rated medium or above gets one plain line saying what a person would notice, its severity as a chip and the chapter it sits in, worst first.
   - An item nobody rated, such as a flaw the author names in the pull request, gets the same line with the chip `not rated`, after the rated ones, and says who reported it.
   - The items rated low are a count on a fold that holds one line each. That fold is their one home on the page.
   - Counts add up in sight: "15 low: 9 still hold, 3 no longer apply, 3 not re-checked".
5. **How it was checked**, **Risk**, **Not done**, **Follow-ups** and **After merging**, in that order, each when it applies.

Link only to something the skim itself holds, such as a chapter.

## Picking what is interesting

Most of a change is routine. A reviewer wants to be pointed at the part that is not. A change is interesting when it is one of these, and each item on the page carries the matching tag:

| Tag | It is interesting because |
|---|---|
| `new behaviour` | the product now does something it did not, or stops doing something |
| `contract` | it changes a shape other code or other people rely on: a schema, an event, a route, a command, a stored file |
| `risk` | a mistake here costs the most: what may be read or run, money, deletion, concurrency, time limits |
| `removed guard` | a check, a retry, a limit or an escape was taken out or loosened |
| `untested` | it changes behaviour and no test in the change proves it: none covers it, or the one that does is too small to show it works |
| `unreviewed` | it arrived after the last review, so nobody but its author has read it |
| `open finding` | a reviewer or QA found a problem here that is still open |
| `weaker test` | a test was removed, loosened or made to skip |
| `surprising` | it is not what the title would lead a reader to expect: an unrelated fix, a default that changed |

For each item write one line saying what changed and why it deserves a look, and give its place as `path:line`; this is the only place the skim cites a line. An item that fits two tags carries both. Rank by what a merge would risk, and stop at five: a list of everything points at nothing. A chapter with an item in the list says so in its row. When nothing in a change qualifies, say "Nothing here stands out" and give no list.

## Parts that appear only when they apply

Add each of these when a source gives the change something to put in it, and leave it out otherwise. Each sits in the section named, under its own `h3`, so the order of the page stays the same.

| Part | Goes in | Holds | Add it when |
|---|---|---|---|
| **Breaking changes and upgrade notes** | The change, last | What stops working or works differently for someone who already uses the product, and what they do about it, one line each | An existing user, script, stored file or caller has to change something |
| **Before merging** | Is it ready?, under the answer | Steps a person must take first, one item each: the step in plain words, who can do it, where, and how to tell it is done | A setting, secret, migration, approval, dependency, other pull request or a review still owed has to be in place first |
| **How it was checked** | Is it ready?, after the open items | What was run or tried, as a table of scenario, result and evidence, and who did it. Commands and long output go in a fold | Any check beyond "CI passed" was recorded |
| **Risk** | Is it ready? | Only the dimensions you judge above low, one line each with the reason: how much breaks if it is wrong, whether behaviour changes for current users, how hard it is to undo, how strong the evidence is, whether it touches secrets or personal data, how new the approach is, what it newly depends on | At least one of those is above low |
| **Not done** | Is it ready? | What the change set out to do and did not, and what was put off on purpose, one line each with why | The task, plan or pull request names work this change leaves out |
| **Follow-ups** | Is it ready? | Work for later that this change created or uncovered, one line each, with the issue or pull request when one exists | A source names it |
| **After merging** | Is it ready?, last | The same shape as "Before merging", for steps that follow the merge: a deploy, a data backfill, telling users, removing a flag | Something stays undone if nobody acts after the merge |

- **Take each entry from a source and say which.** "Risk" alone is your own judgment, drawn from the findings and the evidence on the page, and each line states the reason that led to it.
- **"Before merging" holds steps, and the open items hold findings.** A problem a reviewer or QA found stays in the open items, however much it blocks; a step is something a person does other than change the code.
- **Say a loss once.** When "Breaking changes and upgrade notes" exists it holds the loss, and "What changes for people" keeps the gains and the changed decisions.
- **A command goes in a `pre`** when a source gives it.
- **When the skim runs long, fold the parts a reader needs once**: "How it was checked", "Not done", "Follow-ups" and "After merging", each with a summary that says what is inside and how much. "Before merging", "Breaking changes and upgrade notes" and "Risk" stay open.

## What the skim leaves to the deeper levels

Code, and how anything works step by step: `check` names a hunk the skim shows.

## On a restart

When `snapshot` printed `since`, the page was written for an older head:

1. **Add one `notice` line at the top of the skim**: "Changed since you last looked:" and the chapters that changed, each a link, with what changed in a few words.
2. **Rewrite the rows of the stale chapters**, with their file lists and deltas, and every count `check` names. A chapter under `shiftedOnly` keeps its words: bring its numbers and cited lines up to date.
3. **Read the sections of the whole change against the new head**: the problem, the change, "Is it ready?" and "Where to look". New commits can change the design, settle a finding or add a review, and no check notices a sentence that went out of date. Rewrite each one the new head makes wrong, and say in the notice line what moved.

## The working copy

The first skim starts from `page-kit`'s skeleton in `skim.wip.html`. Run `check chapters` for the totals and fill in the counts.

Open the `example-skim` reference (`references/examples/skim.html`) when this description is not enough: it is the skim of one real change, cut short.
