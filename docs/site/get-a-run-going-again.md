# Get a run going again

A run has stopped, and you want it to carry on. Finished steps are kept, so you do not start from zero.

Run `yok ls` to see its status, then:

| `yok ls` shows | Why | Do this |
|---|---|---|
| `blocked` | it is waiting for something | [see what it needs](#it-is-blocked) |
| `Waiting for merge` | its work is done, and its pull request is open | [merge it, close it, comment on it, or ask for a change on the run's page](./life-of-a-run.md#while-it-waits-for-the-merge) |
| `failed` | a step failed | fix the cause, then [`yok retry`](#it-failed) |
| `running`, but nothing happens | the agent may be asking for permission | [read its screen](#it-says-running-but-nothing-happens) |
| `gone` | its terminal closed, after a reboot or a crash | [`yok resume`](#its-terminal-is-gone) |
| `cancelled` | someone stopped it, or closed its pull request | [`yok resume`](#its-terminal-is-gone) |

If the run is fine but you want different work, see [Ask for changes](./ask-for-changes.md).

## It is blocked

The run's page says what it waits for:

| It says | Do this |
|---|---|
| a question | answer it on the run's page, in **Overview**. If there is no form there, answer in the **Terminal** tab, or with `yok attach RUN_NAME` |
| `Waiting for merge` | nothing is wrong. [Merge the pull request](./life-of-a-run.md#while-it-waits-for-the-merge), close it, or comment on it. `yok resume` does not help: the run only starts the same wait again. |
| a document to approve | open it on the run's page, and [approve it](./comment-and-approve.md#approve) |
| a usage limit | nothing; [yok carries on](./life-of-a-run.md#when-claude-hits-a-limit-or-an-error) when it resets |
| an API error | nothing at first; yok tries again by itself |
| it stopped making progress | attach, read the screen, and tell the agent what to do |

## It failed

The run's page names the step that failed, and why. Fix the cause if it is yours, such as a missing key. Then:

```sh
yok retry RUN_NAME
```

The failed step runs again, and the run goes on from there.

If the step failed because it needed an answer from a person, settle what it asked first. Then add `--answered`:

```sh
yok retry RUN_NAME --answered
```

## It says running, but nothing happens

Run `yok attach RUN_NAME` and read the screen. Claude may be asking for [permission](./coding-agents.md#permissions).

## Its terminal is gone

```sh
yok resume RUN_NAME
```

The agent comes back in the same conversation, and carries on where it stopped.

## It still does not work

See [Troubleshooting](./troubleshooting.md).
