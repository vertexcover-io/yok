# setup

Takes a project from a starter config to one `yok run task` starts on. It reads the repo for its packages and commands, writes the project's orchestrate config (`orchestrate.config.yaml`, `.yml` or `.json`, whichever it has), runs every command once, asks how the team works, and runs `yok doctor --workflow task` until nothing fails. Where a package has no working tests, it offers the `test-setup` skill, which sets up the test frameworks the user picks. Then it commits those frameworks' files on their own, and the config and `.gitignore` together, on the current branch; in a checkout yok cloned for a server, it opens a pull request for that commit instead, and reports a failed one without failing the run.

## When it runs

`yok init` writes the starter files and starts the `setup` workflow, whose first stage is this skill; the [agents-md](../agents-md/README.md) stage after it writes the project's `AGENTS.md`. `yok init --agent codex` starts `setup-codex`, the same stages on Codex. Run it again with `yok run setup` (or `yok run setup-codex`) when the project changes.

## What it changes

- the orchestrate config: the packages and their commands, and the blocks the user's answers call for (`notifier`, `gitHost`, `environments`).
- `.gitignore`: `.env`, when it is not ignored yet.
- the test frameworks' files and the sample tests, through the `test-setup` skill, once the user approves them.
- `.env`: the user adds the keys there; setup checks each key name is set and never reads a value. It is never committed.

## Files

- `SKILL.md`: the stage and its steps.
