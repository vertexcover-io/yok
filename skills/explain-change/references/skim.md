# The skim

After the skim a reader can say **what changed**, **whether it is safe to merge**, and **which chapters need care**. Everything below is what has worked for that; the layout is yours.

Aim for one screen and about 150 words of prose. Labels inside figures, chips and chapter rows are not counted. The aim is a target: a change that needs 200 words gets them.

## What has worked

- **A title that says what a user of the product gets**, in their words: "A page comment reaches the agent at once, even behind a menu", never "Refactor comment delivery". Beside it the state, as chips: open, merged or closed, and what is still open.
- **Why, in one sentence**: what was wrong or missing before. Take it from the pull request's body or the design, checked against the code.
- **Before and after as the same drawing twice**, side by side. Same boxes, same positions; in the after drawing the changed boxes are lit (`lit`), and a box that did not exist before is drawn dashed (`new`) in the before drawing. A reader compares the two without reading a word.
- **What changes for people**, as gains, losses and changed decisions. Name a loss as plainly as a gain: "when yok has to type, it erases the draft in the input box". A changed decision names the ADR or rule it changes.
- **Status**: checks, QA and open findings, one chip each, linked to where the page says more. Mark each `reported` and say "as reported" until the deep-dive re-checks it: the skim repeats what a source said and has verified none of it.
- **Where the code is**: product, tests, and docs and generated, each with its count, as a bar or three numbers. Add one line naming the code to read with care and how many lines it is.
- **The chapters**, in order, each with its number, title, one line on what it does, counts and effort. This is the chapter list every level keeps; page-kit shows the markup.

## What a skim never holds

Code, line numbers, and how anything works. Those are the tour's and the deep-dive's.

## When little is known

A branch with no pull request and no review has no status to report. Say so in the status block ("No review of this branch was found") and give no verdict. The drawing, the changes for people and the chapters still come from the diff.

## On a restart

When `snapshot` printed `since`, add one `notice` line at the top of the skim: "Changed since you last looked:" and the chapters that changed, each a link, with what changed in a few words. Rewrite the rows of the stale chapters, and every count `check` names.

## The working copy

The first skim starts from page-kit's skeleton in `skim.wip.html`. Run `check chapters` for the totals, fill in the counts, then `check skim` until it passes.

Open the `example-skim` reference (`references/examples/skim.html`) when this description is not enough: it is the skim of one real change, cut short.
