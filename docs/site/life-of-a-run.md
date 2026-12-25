# Life of a run

## Statuses

| Status | What it means | What you do |
|---|---|---|
| `running` | the agent is working, or it waits for you to approve a design or plan | nothing, unless its page shows an **Approve** button |
| `blocked` | it is waiting: for your answer, for a usage limit to end, or because the agent got stuck | open its page to see which |
| `completed` | the workflow finished | review the pull request |
| `failed` | a step failed | fix the cause, then `yok retry RUN_NAME` |
| `gone` | the agent's terminal closed, after a reboot or a crash | `yok resume RUN_NAME` |
| `cancelled` | you stopped it | `yok resume RUN_NAME`, if you change your mind |

`yok ls` shows them. `yok ls --status blocked` shows only the runs that are waiting.

## Resume, retry, stop or delete?

| Command | Use it when | What it does |
|---|---|---|
| `yok resume` | the agent's session is gone: a reboot, a crash, or the run finished | reopens the same conversation and carries on |
| `yok retry` | a step **failed** | reopens the same conversation, runs the failed step again, and keeps the finished ones |
| `yok stop` | you want it to end now | closes the session and marks the run cancelled |
| `yok rm` | you are done with it | deletes its record and its `.yok` folder |

## The terminal stays alive

Each agent runs inside [tmux](https://github.com/tmux/tmux/wiki), a tool that keeps a terminal going after you close the window. So you can close your laptop's terminal app, and the run carries on.

- `yok attach RUN_NAME` puts you inside that terminal.
- ``Ctrl-\`` takes you out without stopping it.

A reboot does end it. `yok resume` brings it back. When a run finishes, yok closes its terminal for you.

## Each run has its own copy of the code

A run works in a git worktree: a second checkout of your repository, on its own branch, in `.worktrees/`. You can keep coding while it runs, and several runs can work side by side.

## When Claude hits a limit or an error

yok handles the common interruptions on Claude, so a long run can finish overnight:

| What happened | What yok does |
|---|---|
| Claude's usage limit | waits until the limit resets, then restarts the same conversation. If Claude gives no reset time, it tries every 15 minutes, up to 20 times. |
| a passing error from Claude's servers | tries again after 30 seconds, then 1, 2 and 4 minutes |

If that does not work, the run is `blocked`, and Slack tells you when it is on.

> [!NOTE]
> yok does this for Claude only. With [Codex or Pi](./coding-agents.md), wait until the agent works again, then use `yok attach` or `yok resume`.
