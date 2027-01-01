# The deep-dive

After the deep-dive a reader can **review each chapter line by line** and **know what is still open**. Everything below is what has worked for that; the layout is yours.

There is no word target: a chapter takes what its code needs. Keep every note to one or two sentences.

## One writer per chapter

Each chapter's deep-dive is one file, `explanation/chapters/N.html`: a fragment of HTML with no `html`, `head` or `body`, which `publish` puts inside the chapter. Make the working copy first, since a chapter's check reads it. Then start one subagent per chapter the run covers, all at once, and give each this brief:

- **What it is given**: the chapter's entry from `chapters.json`; the snapshot's repo, base and head; the run's name or the `--name` in use; the sources that touch its files (review findings, QA results, discussion threads), pasted in or by path; this guide and `page-kit`.
- **What it writes**: `chapters/N.html` and nothing else. It never edits the working copy, another chapter's file, or the repo.
- **How it is done**: `check deep-dive --block N` passes.
- **What it replies**: each open item it re-checked and how it sorted it; each sentence of the skim or tour it found wrong, with the `path:line` that shows it; what it left out because no source supported it.

An agent that cannot start subagents writes the chapter files itself, one after another, to the same brief.

## What a chapter's block holds

- **Check lines.** Each names a place (`agent.ts:144`) and what to look for there: "The contract: `sent` is the socket, `typed` is the keyboard, and `not-ready` means nothing happened." Three to six per chapter, the riskiest first. A check line is what a reviewer would write in the margin before reading.
- **The hunk under each check line**, from the `hunk` command, with notes pinned to the lines they are about. A note says what to ask of that line, or what it guarantees: "No input box on the screen: nothing is typed. This guard keeps Enter out of a menu." Two to four notes per hunk. Cut the hunk to the lines the check needs, with a little context; a whole file is not a hunk.
- **Code open or closed.** Put each hunk in a fold. In a chapter tagged `read with care` the folds start `open`; in the others they start closed, one click away.
- **The tests that cover the chapter**: each test file, what it proves, and what it leaves unproven. "Drives the real `checkMenu` over a fake terminal; no test runs against a real Claude."
- **Every file of the chapter**, in a `files` list, each with a few words on what changed in it. `check` names a file the block never mentions.

## Open items, re-checked

The main agent does this once the chapter files are in, in a section of the whole change marked `data-level="deep-dive"`. Take every open item the tour reported and check it against the code at the snapshot's head. Sort each into one of three:

- **Still holds**: the code at the head still does it. Cite the line.
- **No longer applies**: a later commit fixed or removed it. Cite the line that shows so.
- **Not re-checked**: it needs a running system, a real service or a person. Say what checking it would take.

Then update the skim's status chips: drop `reported` and "as reported" from each one the deep-dive has now checked, and leave it on the rest.

## Corrections

When the code proves a sentence of the skim or tour wrong, fix the sentence in the working copy and add a `correction` line beside it that says what the page said before and what the code shows: "An earlier version of this page said the comment is retried every 2 seconds; on the socket it is delivered at once (`delivery.ts:88`)." `publish` carries the fix down to the skim's and tour's own files.

## Check yourself

Close the page with three questions, in a section marked `data-level="deep-dive"`. Each is answerable only by understanding the change, never by finding a word on the page: give a concrete situation and ask what happens. Each wrong choice is a belief a careful reader could really hold, and says why it is wrong. Every answer links to the chapter that explains it.

## Some chapters only

When the run names chapters, start a subagent for those chapters alone, and leave the open items and the questions as they are: add them only in a run that covers every chapter. `check deep-dive --chapters 2` then asks for chapter 2's file alone.

## The working copy

Copy the highest published level's file to `deep-dive.wip.html` before any chapter file is written. The sections of the whole change go into it; the chapter blocks stay in their own files. `check deep-dive` reads both together.

Open the `example-deep-dive` reference (`references/examples/deep-dive-chapter.html`) when this description is not enough: it is one chapter's block from a real change, cut short.
