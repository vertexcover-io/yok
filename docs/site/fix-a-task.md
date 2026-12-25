# Fix or change a task

What to do depends on where the task is now. `yok ls` shows each run and its status.

| Where the task is | Do this |
|---|---|
| waiting for you to approve a design or plan | [comment on it](./comment-and-approve.md#comment) |
| working, but going the wrong way | [tell the agent](#while-it-is-running) |
| finished, pull request open | [ask for fixes](#after-the-pull-request-is-open) |
| `failed` | [`yok retry`](#it-failed) |
| cut off by a reboot or crash | [`yok resume`](#a-reboot-or-crash-cut-it-off) |
| not worth saving | [start over](#start-over) |

## While it is running

```sh
yok attach RUN_NAME
```

Type what you want changed, as in any agent session. If it is going the wrong way fast, press `Esc` first to interrupt it. Leave with `Ctrl-b`, then `d`.

You can do the same from the run's page, in the **Terminal** tab.

## After the pull request is open

Which way depends on how much there is to do:

| | `yok resume` | `yok run pr-fix` |
|---|---|---|
| **Best for** | one small change | many comments, or a merge conflict |
| **Works on** | a pull request this run made | any pull request, even one a person wrote |
| **Reviews and tests the fix** | only if you ask | yes |

### One small change

yok closes the agent's session when a run finishes. Bring it back, and ask:

```sh
yok resume RUN_NAME
```

> The reviewer wants the limit in the config, not hard-coded. Change it and push.

The agent still has the conversation, so you do not explain the task again.

### Many comments, or a conflict

Start a `pr-fix` run with the pull request's number:

```sh
yok run pr-fix --input pr=42 --prompt "fix the review comments and the conflict"
```

It reads the open comments, shows you a design and a plan to [approve](./comment-and-approve.md#approve), makes the changes, tests them, pushes to the same pull request and replies there. It never force-pushes.

To skip the approvals, add `--interaction false`.

To fix one thing only, name it:

```sh
yok run pr-fix --input pr=42 --prompt "only fix the comment about the missing index"
```

### From GitHub

With a shared yok server and the GitHub Action, comment on the pull request:

```
/yok fix the review comments
```

[How to set that up](./git-providers.md#start-a-run-from-a-pull-request-comment).

## It failed

The run's page names the step that failed and why. Fix the cause if it is yours, such as a missing key. Then:

```sh
yok retry RUN_NAME
```

Finished steps stay finished. The failed step runs again, and the run goes on from there.

If it failed because it needed an answer from a person, deal with what it asked, then:

```sh
yok retry RUN_NAME --answered
```

## A reboot or crash cut it off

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

If the old run already opened a pull request, close it yourself.

## Stop it happening again

If the agent would make the same mistake next time, [save a learning](./project-rules.md#learnings).
