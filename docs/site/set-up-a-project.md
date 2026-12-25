# Set up a project

Do this once per repository. One person does it and commits the result.

## 1. Run init

```sh
cd my-project
yok init
```

This writes a starter config, adds `.yok/` and `.worktrees/` to `.gitignore`, and opens an agent that does the rest with you. The agent:

1. finds your typecheck, lint and test commands, and runs each one to prove it works;
2. asks which ticket tracker, chat and git host you use, and how your app starts;
3. offers to set up a test framework where there are no tests;
4. runs the doctor until the project is ready;
5. agrees your coding conventions with you and writes them to `AGENTS.md`;
6. commits the files on your current branch.

`yok init --agent codex` does the setup with Codex.

## 2. Add your keys

The agent tells you which keys it needs. You write them in a file named `.env` at the root of the repository. Never commit that file.

| Key | Needed when |
|---|---|
| `LINEAR_API_KEY` | your prompts name Linear tickets |
| `ASANA_API_KEY` | your prompts name Asana tickets |
| `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | you want run updates in Slack |

None of these is required. Without them, you describe the task in words.

## 3. Check it

```sh
yok doctor --workflow task
```

**It worked when** the last line says `READY`, or `DEGRADED` with warnings you understand. `BLOCKED` means a run would refuse to start.

Next: [Is yok safe?](./safety.md), then [Run your first task](./first-task.md).

## What the config looks like

```yaml
version: 2
baseline: npm run check          # one command that checks the whole repo
workspace:
  baseBranch: main               # new branches start here
  setup: npm ci                  # runs in every fresh checkout
packages:
  app:
    path: .
    commands:
      typecheck: npm run typecheck
      lint: npm run lint
      testAll: npm test
      testFile: npx vitest run {FILE}   # yok puts one test file here
```

You can write `orchestrate.config.yaml` by hand instead of running `yok init`. Then also add `.yok/`, `.worktrees/` and `.env` to `.gitignore`. Every key is in [Config file](./config-file.md).

## When the project changes

A new package, or a new test command? Edit the config, or run `yok run setup` and let the agent find what changed.
