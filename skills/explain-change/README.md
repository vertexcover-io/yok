# explain-change

Writes one HTML page that explains a pull request, a branch or a diff to a reviewer at three levels of detail, split into ordered chapters, and keeps the page true to the code it describes.

## When it runs

In no workflow yet. Start it by asking an agent to explain a change ("explain PR 207", "go deeper on chapter 2"), or add it to a workflow as a stage named `explain-change`.

## The three levels

| Level | After it the reader can |
|---|---|
| skim | Say what problem the change solves, what was done about it, whether it is ready to merge, and where to look first |
| tour | Explain how the change works and why it was built this way |
| deep-dive | Review each chapter line by line, and know what is still open |

Each level holds the ones before it. The reader switches level on the page. Every level keeps the same seven sections in the same order (the problem, the change, how it works, is it ready, where to look, chapters, check yourself), and a deeper level makes them longer. Sections such as "Before merging", "Breaking changes and upgrade notes" and "Risk" appear only when the change has something to put in them.

The page reports what the checks, the review and QA recorded, and answers "Is it ready?" from those facts alone. It does not review the change, and says so when nothing was recorded.

## Inputs and outputs

- Reads: `target` (a pull request, a branch, or a base and a head; empty is the change the page already explains, or with no page the current branch), `levels` (default all three) and `chapters` (limits the tour and deep-dive), schema `explain-change.input.v1`. Uses the `design`, `plan`, `review`, `proof-report` and `fix-result` artifacts when a run has them.
- Produces: the `explanation` artifact, `.yok/NAME/artifacts/explanation.html`, and an `explain-change.output.v1` object with the page's path, the levels written, the snapshot (base, head, number of files), the chapters still stale and what was left out.
- Keeps under `.yok/NAME/artifacts/explanation/`: `snapshot.json` (the pinned change and what is written), `chapters.json`, one file per published level, one file per chapter's deep-dive, and the screenshots the page shows. `picture` shrinks a screenshot with `ffmpeg` where it is installed, and without it takes one that is already small enough.

## What is fixed and what is not

There is no page template: the agent writes each level's HTML, and the guides say what a reader must be able to do after a level and what has worked. Five things are fixed:

- **The stylesheet and the page script**, which `publish` puts into the page: yok's colours, the level switch, section numbers that count only the sections the level shown holds, the contents list, sections that fold, the chapters as a strip of tiles over the one chapter chosen, in reading order or with the most risk first, beside a map of the pieces when the page draws one, links to any id, and the step-through, which shows one step at a time beside what the screen or the message holds at that step.
- **The `picture` command**, which stores a screenshot from the run's proof report, shrunk, for the page to show in place of a drawn screen; `publish` puts it into the page.
- **The `hunk` command**, the only way code reaches the page, with the real line numbers and, with `--note=LINE=TEXT`, the notes pinned to them.
- **The four checks**, which are also the stage's verifiers and judge no prose:

| Check | Fails when |
|---|---|
| `files-accounted` | A changed file is in no chapter or in two, a count or a file's added and removed lines on the page differ from the diff's, the size bar's parts do not add up to the lines the change adds, a chapter's row never names one of its files, or a chapter is marked with another effort than `chapters.json` gives it |
| `cited-lines` | A hunk differs from the diff or sits in the skim, a note is pinned to a line its hunk does not show, or a `path:line` names a line the file does not have |
| `levels-complete` | A section of the whole change is none of the seven, is out of their order or has a heading numbered by hand, a level asked for lacks its sections or a chapter, a chapter asked for is stale, or a working copy is left |
| `links` | A link inside the page points at an id the page does not hold, a lower level's own file would keep a link to something only a deeper level holds, a step of the step-through names a view or a box its stepper lacks, a piece of the chapters' map stands for no chapter, a picture is not in the pictures folder or the page's pictures pass 2000 KB, or the page holds markup that can run code, load a file or send a request |

  What no check can judge gets a command or a warning. `cites` prints every `path:line` a level shows with its sentence, and every note, beside the line of code it points at, for the writer to read before publishing. `moved` counts the added lines the change removed elsewhere, for the size bar. `check` and `publish` print a warning, and fail nothing, when the pull request or branch has moved past the snapshot's head, and `check` prints one when a `pre` holds lines of a changed product file, which may be code typed into the page.

- **The snapshot**: a page is written against two pinned commits. Running the skill again on a newer head rewrites the chapters that own a changed file, and the sections of the whole change where the new commits made them wrong. `snapshot` names the stale chapters whose own diff is as it was, which keep their words and get new line numbers. A level such a chapter is stale at, and that the run did not ask for, keeps its hunks, citations and file list unchecked until a run rewrites it.

## Files

- `SKILL.md`: the stage contract, the input, the six steps, three rules and the reply.
- `scripts/explain.ts`: the commands `snapshot`, `moved`, `picture`, `hunk`, `check`, `cites` and `publish`, the stage's schemas and its four verifiers. It gives every file a kind from its name (product, test, docs, generated), which `chapters.json` can correct per file. `scripts/explain.test.ts` tests it.
- `references/reading-the-change.md`, `chapters.md`, `page-kit.md`: how to read the change, split it into chapters, and mark up what every level holds.
- `references/skim.md`, `tour.md`, `deep-dive.md`: one guide per level, loaded only when that level is written.
- `references/page-kit-deeper.md`: the markup only the tour and the deep-dive use, loaded when the first of them is written.
- `references/page-kit.css`, `page-kit.js`: the stylesheet and page script. The stylesheet opens with a copy of `packages/core/src/tokens.css`, which a test keeps the same. `scripts/page-kit.e2e.test.ts` opens a published page in a browser and tests the script.
- `references/examples/`: three short excerpts of a real page, one per level.
- `evals/evals.json`: thirteen evals.

## Known limit

The step-through keeps every step in one box as tall as the longest step, so a story whose steps differ much in length shows empty space under the short ones. Sizing the box to each step would move the drawing under it at every click, so the guide asks for steps of near one length instead.
