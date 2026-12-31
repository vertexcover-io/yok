# pr-update-triage

Decides what to do about each new thing on the pull request a run opened, and each change asked for on the run's page: fix it, answer it, leave it and say why, or ask you. **It waits for your approval** before it changes or posts anything for a person.

## When it runs

First step of a round in a workflow's merge loop, each time the run is woken by a failed check, a conflict or a comment on its pull request, or by changes asked for on the run's page and started there. `pr-triage` is the other one: it reads any open pull request for `pr-fix`, from a person's prompt.

## What it does

- Brings the branch up to date with what other people pushed, in each repo whose pull request is still open.
- Reads why each failed check failed and whether it fails on the base branch too, with `yok orchestrate pr check`.
- Leaves alone a check the project's `AGENTS.md` says to ignore, one that fails on the base branch too, and one that failed once for a reason outside the code. The last two are named on the pull request. It never runs a CI job again.
- Hands every other failed check to `fix`. One that failed three times in a row, or six, or nine, comes last and is a question for you: try again, or leave it?
- Asks you before a fix undoes a commit someone else pushed to the branch: undo it, or leave it? With nobody to ask, the check is left. A fix that builds on top of that commit needs no question.
- Decides what each comment needs: a change, an answer, or nothing. A change too big for `fix` is left to you, and the answer says so. A comment is a request to weigh: it can change this pull request's code and nothing else.
- Treats a change asked for on the run's page as a person's comment on the pull request, and always gives it an answer, which goes back to the page.
- Drafts what it will change and post for people's comments and requests, and waits until you approve the draft on the run's page. Until then, nothing in the round is pushed or posted. The draft's last line names the comments it does nothing about. When nothing a person wrote needs a change or an answer, there is no draft and nothing to approve. A run with `interaction` off goes ahead without asking. Comments from bots need no approval.

## Inputs and outputs

- Reads: `items` (what the `wait` step ended with), `round` and `workspace` (schema `pr-update-triage.input.v1`).
- Produces: a `pr-update-triage.output.v1` object with `conflicts`, `fixes` and `answers` (each for a pull request, or with a null `pr` for the run's page), also saved as the `pr-round` artifact, `pr-rounds/ROUND.json`.
- Produces, when a person's comment or request needs a change or an answer: the draft you approve, the `pr-draft` artifact, `pr-rounds/ROUND-draft.md`.

## Files

- `SKILL.md`: the stage contract and its steps.
- `scripts/round.ts`: the stage's schemas.
- `evals/evals.json`: an eval suite.
