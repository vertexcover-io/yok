# Run your first task

You need [yok installed](./install.md) and [a project set up](./set-up-a-project.md).

## 1. Start small

From the root of your repository:

```sh
yok run quick --prompt "Rename the Save button on the settings page to Save changes"
```

Use a real, small change from your own project. `quick` is the short workflow, so it is a good first run.

yok prints the run's id, a command to attach to it, and the address of its page. It opens the page in your browser and puts your terminal inside the agent's session.

## 2. Watch it, or walk away

| To… | Do this |
|---|---|
| leave the terminal, with the run still going | press `Ctrl-b`, then `d` |
| come back to it | `yok attach RUN_NAME` |
| open the run's page | `yok view RUN_NAME` |
| see every run | `yok ls` |

## 3. Review the pull request

**It worked when** a pull request is open. Review it as you would a colleague's. To change something, see [Fix or change a task](./fix-a-task.md).

## Now the full pipeline

```sh
yok run task --prompt "Limit the public API to 100 requests a minute per key"
```

`task` takes longer, and needs you near the start:

1. **Design.** The agent asks about the choices that shape the build, then shows a one-page design for you to [approve](./review-a-run.md).
2. **Plan.** The same, for the step-by-step plan.

Then it builds, reviews, tests the running app and opens the pull request on its own.

## Pick a workflow

| Workflow | Use it when | Asks you things? |
|---|---|---|
| `quick` | you could describe the change in two sentences | rarely |
| `task` | the change needs decisions, touches several parts, or must be proven in the running app | design and plan |
| `pr-fix` | an open pull request needs changes | design and plan |
| `regression` | the code works and you want tests that keep it so | which cases to cover |
| `skill` | you want to write or edit an agent skill | the plan |
| `setup` | your project's commands changed | yes |

`yok orchestrate workflows` lists these and your own.

## Write a good prompt

Say what should change, where, and how you will know it is right.

> **Weak:** Fix the login
>
> **Good:** Login fails when the email has a capital letter. Compare emails without case in the sign-in API. Signing in as Ana@x.com must reach the account ana@x.com.

With Linear or Asana set up, give the ticket and yok reads it:

```sh
yok run task --prompt "https://linear.app/acme/issue/ENG-123"
```

## Useful options

| Option | What it does |
|---|---|
| `--name login-fix` | names the run yourself |
| `--no-attach` | starts it without taking over your terminal |
| `--interaction false` | nobody will be there to answer, so the agent decides for itself. Designs and plans are approved automatically. |

You can also start a run from inside a Claude Code session: type `/yok:run` and say what you want.

## What you get

- a branch with tidy commits, in its own folder under `.worktrees/`
- a pull request that explains the change
- `.yok/RUN_NAME/artifacts/`, with every document the run wrote. `task` adds a proof report with videos.
