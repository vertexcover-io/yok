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

## The run stopped or failed

See [Get a run going again](./get-a-run-going-again.md).

## No pull request

- **On GitHub:** `gh auth status` must show you signed in.
- **On Bitbucket:** check [the token](./git-providers.md#bitbucket).

## The pull request says QA is `BLOCKED` or `FAIL`

- **`BLOCKED`:** yok could not test the change, and the pull request says why. Often the app would not start; check [`environments`](./config-file.md#environments).
- **`FAIL`:** bugs were left after the last QA round. They are in the QA report, on the run's page under **Artifacts**.

## `.worktrees/` is getting big

Each run leaves its copy of your code there, and yok never deletes it. List them:

```sh
git worktree list
```

Once the work is merged, remove the copy and its branch:

```sh
git worktree remove .worktrees/BRANCH
git branch -d BRANCH
```

Git refuses if the copy has changes you have not committed. After a squash merge, git does not see the branch as merged; check that it is, then use `git branch -D BRANCH`.

## Get help

Save the run's documents and its event log, and attach both to [an issue](https://github.com/vertexcover-io/yok/issues):

```sh
yok pack RUN_NAME                                       # its documents
yok orchestrate events --run RUN_NAME > events.json     # what happened, step by step
```

> [!WARNING]
> Both hold your prompt, designs and code excerpts, and issues are public. Look through them first.
