# The deep-dive

After the deep-dive a reader can **review each chapter line by line** and **know what is still open**. Everything below is what has worked for that; the layout is yours.

There is no word target: a chapter takes what its code needs. Keep every note to one or two sentences.

## The working copy

Copy the highest published level's file to `deep-dive.wip.html` before any chapter file is written, since a chapter's check reads it. The parts of the whole change go into the working copy; each chapter's block is its own file, `explanation/chapters/N.html`: a fragment of HTML with no `html`, `head` or `body`, which `publish` puts at the end of the chapter. `check deep-dive` and `cites deep-dive` read both together.

## One writer per chapter

Start one subagent per chapter the run covers, all at once, and give each this brief. An agent that cannot start subagents writes the chapter files itself, one after another, to the same brief.

- **What it is given**: the chapter's entry from `chapters.json`; the snapshot's repo, base and head; the run's name or the `--name` in use; the sources that touch its files (review findings, QA results, discussion threads), pasted in or by path; this guide, `page-kit` and `page-kit-deeper`.
- **What it writes**: `chapters/N.html` and nothing else. It leaves the working copy, the other chapters' files and the repo as they are.
- **How it is done**: `check deep-dive --block N` passes, and every pair that `cites deep-dive --block N` prints has been read: each citation and each note says what its line of code shows.
- **What it replies**: each open item it re-checked and how it sorted it; each sentence of the skim or tour it found wrong, with the `path:line` that shows it; what it left out because no source supported it.

## What a chapter's block holds

- **Check lines.** Each names a place (`agent.ts:144`) and what to look for there: "The contract: `sent` is the socket, `typed` is the keyboard, and `not-ready` means nothing happened." Three to six per chapter, the riskiest first. A check line is what a reviewer would write in the margin before reading.
- **The hunk under each check line**, from the `hunk` command, with notes pinned to the lines they are about. A note says what to ask of that line, or what it guarantees: "No input box on the screen: nothing is typed. This guard keeps Enter out of a menu." Two to four notes per hunk. Cut the hunk to the lines the check needs, with a little context; a whole file is not a hunk.
- **The tests that cover the chapter**: each test file, what it proves, and what it leaves unproven. "Drives the real `checkMenu` over a fake terminal; no test runs against a real Claude."
- **More on a file goes under the check line that shows it.** The chapter's row already lists every file, so the block holds no list of them.

**What is folded.** The block holds two `details`, the check lines and the tests, each with a summary that says what is inside and how much ("4 check lines", "2 test files"), and each hunk sits in a `details` of its own under its check line. In a chapter marked `read with care` the check lines and their hunks start `open`; everything else starts closed. The page script shows one chapter at a time, the one the reader chose.

## Open items, re-checked

The main agent does this once the chapter files are in, inside "Is it ready?". Take every open item the page reports, the low ones in the skim's fold and the ones nobody rated included, and check it against the code at the snapshot's head. Write the result on the item's own line or finding, inside a `span` or `div` marked `data-level="deep-dive"`, so each item still appears once. Sort each into one of three:

- **Still holds**: the code at the head still does it. Cite the line.
- **No longer applies**: a later commit fixed or removed it. Cite the line that shows so.
- **Not re-checked**: it needs a running system, a real service or a person. Say what checking it would take.

Check "Before merging" and "Breaking changes and upgrade notes" against the code the same way, where the page has them. Then bring the `ready` table in line: drop `reported` and "as reported" from each state the deep-dive has now checked, and leave it on the rest.

## Corrections

When the code proves a sentence of the skim or tour wrong, fix the sentence in the working copy and add a `correction` line beside it that says what the page said before and what the code shows: "An earlier version of this page said the comment is retried every 2 seconds; on the socket it is delivered at once (`delivery.ts:88`)." `publish` carries the fix down to the skim's and tour's own files.

## Check yourself

Close the page with three questions, in the section "Check yourself". Each is answerable only by understanding the change, never by finding a word on the page: give a concrete situation and ask what happens. Each wrong choice is a belief a careful reader could really hold, and says why it is wrong. Every answer links to the chapter that explains it.

## Some chapters only

When the run names chapters, start a subagent for those chapters alone, and leave the open items and the questions as they are: add them only in a run that covers every chapter. `check deep-dive --chapters 2` then asks for chapter 2's file alone.

## On a restart

1. **Start a subagent for each stale chapter**, with the same brief and the new head. A chapter under `shiftedOnly` keeps its check lines and notes: its writer cuts each hunk again and reads every citation against its new line.
2. **Re-check every open item again** against the new head, as "Open items, re-checked" says, the ones sorted before included: a new commit can settle an item or bring one back.
3. **Read the corrections and the questions against the new head.** Take out a correction whose sentence the new commits rewrote, and rewrite a question whose right answer changed.

Open the `example-deep-dive` reference (`references/examples/deep-dive-chapter.html`) when this description is not enough: it is one chapter's block from a real change, cut short.
