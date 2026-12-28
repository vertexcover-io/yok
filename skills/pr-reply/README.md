# pr-reply

Says on a pull request what a run did: an answer in the thread of each comment it worked on, and one summary of the rest.

## When it runs

- Last stage of the `pr-fix` workflow, marked `always`, so a failed run still says which step failed.
- Last step of a round in a workflow's merge loop, where it may have nothing to say and posts nothing.

## Inputs and outputs

- Reads, from `pr-fix`: `pr` and `prompt`, the `pr-triage` work list and the `design` when they exist, and the run's state.
- Reads, from a merge loop: `answers` (what to post and where), `round` and `workspace`, the round's fix result, and the draft a person approved, whose words it posts as they stand.
- Produces: free-text comments on the pull request, one per answered comment and at most one summary, the last linked as the `pr-comment` artifact. An answer to a comment outside a review thread quotes the line it answers. It skips what an interrupted attempt already posted, and never resolves a thread, approves or merges.

## Files

- `SKILL.md`: the stage contract and its steps. It posts each comment with `yok orchestrate pr comment`.
