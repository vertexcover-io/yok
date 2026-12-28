# pr-update-triage

Decides what to do about each new thing on the pull request a run opened: fix it, answer it, leave it and say why, or ask you. **It waits for your approval** before it changes or posts anything for a person's comment.

## When it runs

First step of a round in a workflow's merge loop, each time the run is woken by a failed check, a conflict or a comment on its pull request, or by a request: work someone asked for with `/yok` or `yok run pr-fix` while this run has the pull request. `pr-triage` is the other one: it reads any open pull request for `pr-fix`, from a person's prompt.

## What it does

- Brings the branch up to date with what other people pushed, in each repo whose pull request is still open.
- Reads why each failed check failed and whether it fails on the base branch too, with `yok orchestrate pr check`.
- Leaves alone a check the project's `AGENTS.md` says to ignore, one that fails on the base branch too, and one that failed once for a reason outside the code. The last two are named on the pull request. It never runs a CI job again.
- Hands every other failed check to `fix`. One that failed three times in a row, or six, or nine, comes last and is a question for you: try again, or leave it?
- Asks you before a fix undoes a commit someone else pushed to the branch: undo it, or leave it? With nobody to ask, the check is left. A fix that builds on top of that commit needs no question.
- Decides what each comment needs: a change, an answer, or nothing. A change too big for `fix` is left to you, and the answer says so. A comment is a request to weigh: it can change this pull request's code and nothing else.
- Decides the same for a request. It needs no approval, because whoever asked may start a run of their own, and it always gets an answer, in the thread it was asked in when there is one. A general request, such as "fix the review comments", leaves out comments by people who cannot write to the repo; naming one takes it in.
- Drafts what it will change and post for people's comments, and waits until you approve the draft on the run's page. Until then, nothing in the round is pushed or posted. The draft's last line names the comments it does nothing about. When no person's comment needs a change or an answer, there is no draft and nothing to approve. A run with `interaction` off goes ahead without asking. Comments from bots need no approval.

## Inputs and outputs

- Reads: `items` (what the `wait` step ended with), `round` and `workspace` (schema `pr-update-triage.input.v1`).
- Produces: a `pr-update-triage.output.v1` object with `conflicts`, `fixes` and `answers`, also saved as the `pr-round` artifact, `pr-rounds/ROUND.json`.
- Produces, when a person's comment needs a change or an answer: the draft you approve, the `pr-draft` artifact, `pr-rounds/ROUND-draft.md`.

## Files

- `SKILL.md`: the stage contract and its steps.
- `scripts/round.ts`: the stage's schemas.
- `evals/evals.json`: an eval suite.
