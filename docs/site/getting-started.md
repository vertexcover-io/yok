# Getting started

Install yok, set up one repository, and hand it a task.

## Before you install

yok runs on macOS and Linux, arm64 and x64. You need:

- Claude Code, which the workflows below run on. A workflow can use Codex instead, with `agent: codex` in its file.
- git, and the GitHub CLI (`gh`), logged in
- tmux 3.3 or newer
- Bun, jq and curl

The `task` workflow also films proof of the feature, which needs ffmpeg and agent-browser. The setup run below installs those two for you.

## Install

```sh
npm i -g @vertexcover/yok
yok plugin install
```

`yok plugin install` adds the yok plugin to every agent it finds on your `PATH`. Then check your machine:

```sh
yok doctor
```

The doctor prints one row per check. Fix every `FAIL`. A `WARN` only costs you the stage that needs it.

## Set up a repository

Run this once in each repository:

```sh
yok init
```

It writes a starter `orchestrate.config.yaml` and starts a setup run. The agent fills in your test, lint and typecheck commands, asks which ticket tracker, chat and git host you use, and commits the config on your current branch. It then agrees your code's conventions with you, and commits them as a short `AGENTS.md` with `CLAUDE.md` linked to it.

## Run your first task

```sh
yok run task --prompt "Add rate limiting to the API"
```

yok opens an agent session in tmux and the run's page in your browser. The agent asks you about the choices that matter, then waits for you to approve the design and the plan. Press `Ctrl-b d` to leave the session running in the background.

When it finishes you have a branch with tidy commits, an open pull request with a proof report, and a `.yok/RUN_NAME/` folder with the design, the plan and the QA proof. The run's page keeps the full record.

To come back to a run later:

```sh
yok attach RUN_NAME    # the agent's terminal
yok view RUN_NAME      # the run's page in the browser
```

::: tip Small change?
`yok run quick` skips the baseline, design, planning and QA stages. Use it for a rename, a copy change or a small bug with an obvious fix.
:::
