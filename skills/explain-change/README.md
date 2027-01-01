# explain-change

Writes one HTML page that explains a pull request, a branch or a diff to a reviewer at three levels of detail, split into ordered chapters, and keeps the page true to the code it describes.

## When it runs

In no workflow yet. Start it by asking an agent to explain a change ("explain PR 207", "go deeper on chapter 2"), or add it to a workflow as a stage named `explain-change`.

## The three levels

| Level | After it the reader can |
|---|---|
| skim | Say what changed, whether it is safe to merge, and which chapters need care |
| tour | Explain how it works and why it was built this way |
| deep-dive | Review each chapter line by line, and knows what is still open |

Each level holds the ones before it. The reader switches level on the page.

## Inputs and outputs

- Reads: `target` (a pull request, a branch, or a base and a head; empty is the change the page already explains, or with no page the current branch), `levels` (default all three) and `chapters` (limits the tour and deep-dive), schema `explain-change.input.v1`. Uses the `design`, `plan`, `review`, `proof-report` and `fix-result` artifacts when a run has them.
- Produces: the `explanation` artifact, `.yok/NAME/artifacts/explanation.html`, and an `explain-change.output.v1` object with the page's path, the levels written, the snapshot (base, head, number of files), the chapters still stale and what was left out.
- Keeps under `.yok/NAME/artifacts/explanation/`: `snapshot.json` (the pinned change and what is written), `chapters.json`, one file per published level, and one file per chapter's deep-dive.

## What is fixed and what is not

There is no page template: the agent writes each level's HTML, and the guides say what a reader must be able to do after a level and what has worked. Four things are fixed:

- **The stylesheet and the page script**, which `publish` puts into the page: yok's colours, the level switch, folds, links to any id, and the step-through.
- **The `hunk` command**, the only way code reaches the page, with the real line numbers.
- **The four checks**, which are also the stage's verifiers and judge no prose:

| Check | Fails when |
|---|---|
| `files-accounted` | A changed file is in no chapter or in two, or a count on the page differs from the diff's |
| `cited-lines` | A hunk differs from the diff, a note is pinned to a line its hunk does not show, or a `path:line` names a line the file does not have |
| `levels-complete` | A level asked for lacks its sections or a chapter, a chapter asked for is stale, or a working copy is left |
| `links` | A link inside the page points at an id the page does not hold |

- **The snapshot**: a page is written against two pinned commits. Running the skill again on a newer head rewrites only the chapters that own a changed file.

## Files

- `SKILL.md`: the stage contract, the input, the six steps, three rules and the reply.
- `scripts/explain.ts`: the commands `snapshot`, `hunk`, `check` and `publish`, the stage's schemas and its four verifiers. `scripts/explain.test.ts` tests it.
- `references/reading-the-change.md`, `chapters.md`, `page-kit.md`: how to read the change, split it into chapters, and mark up the page.
- `references/skim.md`, `tour.md`, `deep-dive.md`: one guide per level, loaded only when that level is written.
- `references/page-kit.css`, `page-kit.js`: the stylesheet and page script. The stylesheet opens with a copy of `packages/core/src/tokens.css`, which a test keeps the same.
- `references/examples/`: three short excerpts of a real page, one per level.
- `evals/evals.json`: five evals.
