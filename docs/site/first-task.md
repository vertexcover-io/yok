# Run your first task

> [!NOTE]
> The agent runs on your machine, as you. It works in its own copy of your code, but it can run commands. See [what each agent is allowed to do](./coding-agents.md).

You need [yok installed](./install.md) and [a project set up](./set-up-a-project.md).

## 1. Start small

From the root of your repository:

```sh
yok run quick --prompt "Rename the Save button on the settings page to Save changes"
```

Use a real, small change from your own project. `quick` is the short workflow, so it is a good first run.

`quick` needs `ffmpeg` and `agent-browser`, because it can also test the running app. yok stops before the run starts when one is missing: [install them](./verification.md#set-it-up).

yok prints the run's id, a command to attach to it, and the address of its page. It opens the page in your browser and puts your terminal inside the agent's session.

## 2. Watch it, or walk away

| To… | Do this |
|---|---|
| leave the terminal, with the run still going | press ``Ctrl-\`` |
| come back to it | `yok attach RUN_NAME` |
| open the run's page | `yok view RUN_NAME` |
| see every run | `yok ls` |

## 3. Review the pull request

**It worked when** a pull request is open. Review it as you would a colleague's. To change something, comment on it: see [Ask for changes](./ask-for-changes.md).

The agent's terminal closes now, and the run says `Waiting for merge`. If a check fails, the branch conflicts or someone comments, the agent [comes back and works on it](./life-of-a-run.md#while-it-waits-for-the-merge). On Bitbucket, the run ends here.

Merging is up to you: no workflow yok ships does it. Merge on GitHub or Bitbucket, or from the **Code** tab of the run's page (GitHub only). The merge ends the run.

## Now the full pipeline

```sh
yok run task --prompt "Limit the public API to 100 requests a minute per key"
```

`task` takes longer, and needs you near the start:

1. **Mockup.** Only when the change adds or alters a screen and the task brings no design: the agent shows a working page of it for you to [approve](./comment-and-approve.md).
2. **Design.** The agent asks about the choices that shape the build, then shows a one-page design for you to approve.
3. **Plan.** The same, for the step-by-step plan.

Then it builds, reviews, tests the running app and opens the pull request on its own, and stays on it until you merge.

## What you get

- a branch with tidy commits, in its own folder under `.worktrees/`
- a pull request that explains the change
- `.yok/RUN_NAME/artifacts/`, with every document the run wrote. `task` adds a proof report with videos.

## Next

- [Start a run](./start-a-run.md): pick a workflow and write a good prompt
- [Comment and approve](./comment-and-approve.md): comment, approve, ask questions
- [Run any repeatable work](./any-repeatable-work.md): build a workflow that has nothing to do with code
