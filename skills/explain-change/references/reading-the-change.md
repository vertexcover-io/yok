# Reading the change

How to find what the change is and what is known about it, before a word of the page is written.

## The diff is base to head

- **Read the snapshot's diff and no other**: `git diff BASE HEAD`, with the two commit ids `snapshot` printed. The base is where the head left its base branch, so the diff holds the head's own work.
- **Never diff a merge commit against its parent.** A pull request merged by rebase or squash lands as new commits, and the last one alone shows a few of its files.
- **A merged pull request** that `snapshot` refuses has a base branch that already holds its head, so two commits must be named. The head is the `head` that `yok orchestrate pr view PR` prints. For the base, find the merge commit that brought the head in, `git rev-list --ancestry-path --merges HEAD_SHA..origin/BASE_BRANCH | tail -1`, and take `git merge-base MERGE_SHA^1 HEAD_SHA`. With no merge commit, the base is the parent of the pull request's first commit. Then run `snapshot BASE_SHA HEAD_SHA`.

## Follow what was merged in

A branch often holds another pull request merged into it, a stacked one. Its files are part of this change, so they get chapters like any other file. Read that pull request's own body, review and QA as sources for those chapters, and say on the page which pull request they came from. `git log --merges --first-parent BASE..HEAD` lists the merges.

## Moved code

A file split into several, or a function carried to another file, shows in the diff as lines removed in one place and added in another, so the added count overstates what is new.

1. **Count the moved lines** with `explain moved PATH...`, naming each file or folder involved in full, as `snapshot.json` lists it, a deleted file included. `moved` is the number of added lines the change removed elsewhere, `rest` the added lines left over, and `into` the files the moved lines went to.
2. **State both on the page**, in the reader's terms, and say how you counted. The size bar's "moved" part is `moved`, and the chapter that owns the files says which lines inside the move are new.

## Which source to trust

The diff and the files at the snapshot's head are the truth. Everything else is a source to check against them:

| Source | Where | Treat as |
|---|---|---|
| The diff and the files at the head | `git diff BASE HEAD`, `git show HEAD:PATH` | The truth |
| The pull request's body and discussion | `yok orchestrate pr view PR --discussion` | What the author and the reviewers said, about intent and about what was asked: check it against the code |
| Run artifacts: design, plan, review, proof report, fix results | The stage's input in a run, or `.yok/NAME/artifacts/` | Claims to check: each was written before the code stopped changing |
| The proof report's screenshots and videos | `.yok/NAME/artifacts/verification/` | What the product looked like when QA ran: check the commit it ran on against the head |
| ADRs the change adds or touches | The repo's decisions folder, and ADR files in the diff | The decision as recorded; check the code still follows it |
| Commit messages | `git log BASE..HEAD` | Hints at why, never proof of what |

A saved plan, a review and a pull request's first description often describe an older design than the one that merged.

## Pictures and videos

A run whose QA stage ran leaves what it saw in `.yok/RUN/artifacts/verification/`: `proof-report.html`, which names each scenario and its steps, a `screenshots/` folder, and a video per scenario.

1. **List the pictures** with the scenario and step each belongs to, from the proof report.
2. **Open each picture you mean to use and look at it**, since a file's name says little about what is on the screen.
3. **Use a picture wherever the page shows that screen**: the skim's before and after, the tour's "what it does", a step's view. Say in the caption what it shows and which scenario and step it came from.
4. **Name a video** by its scenario and its file where the page follows that scenario: a page holds no video.

A pull request's body may also hold pictures; treat them the same way once they are saved as files. With no picture of a screen, the page draws it and says so.

## When a source is stale

Check each claim you mean to repeat against the code at the head. When they differ, the page says what the source described and that the code differs, in one sentence, for example: "The plan describes a queue per workflow; the merged code keeps one queue per session (`inbox.ts:41`)." A reviewer who read the plan needs that sentence more than any other.

## When no source supports it

Leave it out. A branch with no pull request and no run artifacts has no recorded reason, no review and no QA result: the page says each of those is not known, as the skim guide's "Is it ready?" lays out. Every such gap goes into the reply's `omissions`, as a sentence a reader understands: "No review of this branch was found, so the page reports no open findings."

What can always be said comes from the diff: what the code does now, what it did before, which files changed and by how much.
