# Troubleshooting

Start with `yok doctor`. It names most problems and how to fix them. For a run, open its page with `yok view RUN_NAME`.

## The run does not start

| You see | Do this |
|---|---|
| `yok: command not found` | Open a new terminal. If it still fails, check that npm's global folder is on your `PATH`: `npm prefix -g` prints it, and yok is in its `bin`. |
| `BLOCKED` | Fix each row marked `FAIL`. The fix is beside it. |
| `BLOCKED notifier` | Slack is on, but its keys are missing. Set `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` in `.env`, or set `notifier: { enabled: false }`. |
| `BLOCKED mcp-servers` | A variable that an MCP server needs is not set. Add it to `.env`. |
| tmux is too old | yok needs 3.3 or newer: `brew upgrade tmux`. |
| the plugin's version does not match | `yok plugin install` |
| the CLI and the server are different versions | `yok server restart` |
| the server did not start | Read `~/.yok/server.log`. |

## The run stopped moving

| What is happening | Do this |
|---|---|
| It is asking you something | `yok attach RUN_NAME`, and answer |
| It is waiting for approval | `yok view RUN_NAME`, and [approve](./comment-and-approve.md#approve) |
| Claude's usage limit | Nothing. yok carries on when the limit resets. |
| The terminal is gone | `yok resume RUN_NAME` |
| The agent looks lost | `yok attach RUN_NAME`, and tell it what to do. If that fails, `yok stop RUN_NAME` and start again. |

## The run failed

Read which step failed on the run's page. Fix the cause, then `yok retry RUN_NAME`. If it refuses because a person must answer, add `--answered` once you have dealt with it.

## No pull request

- **On GitHub:** `gh auth status` must show you signed in.
- **On Bitbucket:** check [the token](./git-providers.md#bitbucket).
- **QA ended `BLOCKED`:** yok could not test the change, so it published nothing. The proof report says why. Often the app would not start; check [`environments`](./config-file.md#environments).

## Get help

Zip the run and attach it to [an issue](https://github.com/vertexcover-io/yok/issues):

```sh
yok pack RUN_NAME
```

> [!WARNING]
> The zip holds your prompt, designs and code excerpts, and issues are public. Look through it first.
