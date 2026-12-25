# Fix or change a task

What to do depends on where the task is now. `yok ls` shows each run and its status.

| Where the task is | Do this |
|---|---|
| waiting for you to approve a design or plan | [comment on it](./review-a-run.md#comment-on-a-design-or-plan) |
| working, but going the wrong way | [tell the agent](#while-it-is-running) |
| finished, pull request open | [ask for fixes](#after-the-pull-request-is-open) |
| failed | [`yok retry`](#it-failed) |
| stopped by a reboot or crash | [`yok resume`](#its-session-is-gone) |
| not worth saving | [start over](#start-over) |

## While it is running

```sh
yok attach RUN_NAME
```

Type what you want changed, as in any agent session. Leave with `Ctrl-b`, then `d`.

## After the pull request is open

### A small change to yok's own pull request

yok closes the agent's session when a run finishes. Bring it back, and ask:

```sh
yok resume RUN_NAME
```

> The reviewer wants the limit in the config, not hard-coded. Change it and push.

The agent still has the conversation, so you do not explain the task again.

### Several comments, a conflict, or someone else's pull request

Start a `pr-fix` run with the pull request's number:

```sh
yok run pr-fix --input pr=42 --prompt "fix the review comments and the conflict"
```

It reads the open comments, works on the pull request's own branch, checks the result, pushes and replies. It never force-pushes, and never opens a second pull request.

To fix one thing only, name it:

```sh
yok run pr-fix --input pr=42 --prompt "only fix the comment about the missing index"
```

### From GitHub

With a shared yok server and the GitHub Action, comment on the pull request:

```
/yok fix the review comments
```

[How to set that up](https://github.com/vertexcover-io/yok/blob/main/docs/guide/07-setup-and-first-run.md#start-runs-from-pull-request-comments).

## It failed

The run's page names the step that failed and why. Fix the cause if it is yours, such as a missing key. Then:

```sh
yok retry RUN_NAME
```

Finished steps stay finished. Only the failed step runs again.

If it failed because it needed an answer from a person, deal with what it asked, then:

```sh
yok retry RUN_NAME --answered
```

## Its session is gone

```sh
yok resume RUN_NAME
```

The agent comes back in the same conversation and carries on where it stopped.

## Start over

When the idea itself was wrong, a new run with a better prompt is often quicker than correcting the old one:

```sh
yok stop RUN_NAME
yok run task --prompt "…"
```

## Stop it happening again

If the agent would make the same mistake next time, [save a learning](./add-learnings.md).
