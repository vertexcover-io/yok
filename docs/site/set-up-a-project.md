# Set up a project

You do this once per repository. It takes one command and a few answers.

> [!TIP]
> [Connect GitHub or Bitbucket](./git-providers.md) first, so yok can open pull requests.

## 1. Start the setup

```sh
cd my-project
yok init
```

**Missing a tool?** yok stops, changes nothing and prints the fix. Run `yok init` again after.

## 2. Answer the agent

An agent opens in your terminal and sets the project up with you. It asks about:

| Question | You can say |
|---|---|
| Where are your tickets? | Linear, Asana or none |
| Do you want updates in Slack? | yes or no |
| Where are your pull requests? | GitHub or Bitbucket |
| How does your app run? | web, iOS, Android, or nothing to run |
| Do you want a test framework? | only asked if you have no tests |
| Which coding conventions do you follow? | it suggests some from your code |

It finds your test, lint and build commands by itself, and tries each one.

**If it asks for a key,** put the key in a file named `.env` in your project, not in the chat. Never commit that file.

## 3. Check it

```sh
yok doctor --workflow task
```

| The last line says | What it means |
|---|---|
| `READY` | you are done |
| `DEGRADED` | you can start; read the warnings |
| `BLOCKED` | fix the rows marked `FAIL`; the fix is beside each one |

## What you have now

The agent committed these on your current branch. Push them, and your team is set up too.

| File | What it is |
|---|---|
| `orchestrate.config.yaml` | how to build and test your project |
| `AGENTS.md` | your coding conventions, for any agent. `CLAUDE.md` links to it. |
| `.gitignore` | now skips yok's working folders |

**Next:** [run your first task](./first-task.md).

---

**Changed your build later?** Run `yok run setup`, or edit the [config file](./config-file.md) yourself.

**Rather write the config by hand?** Copy [this example](./config-file.md#a-small-example), and add `.yok/`, `.worktrees/` and `.env` to `.gitignore`.
