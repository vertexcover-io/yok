# run

Starts a yok run from inside a Claude Code or Codex session, so the user never leaves the chat to type `yok run`.

## When it runs

Invoke it with `/yok:run` in Claude Code or `$yok:run` in Codex, or say "start a yok run", "run this through yok" or "yok this". It is not a pipeline stage.

## What it does

- Lists the workflows with `yok orchestrate workflows`: the ones yok ships and the project's own from the config's `workflowPath` folder, each with its description. A name the user gave picks that entry; a path picks a file in the project; no name picks by description, asking once only when two fit. A name not listed, or a file not there, stops the request.
- Reads the chosen file's `inputs:` block, so a new workflow or a new input needs no change here.
- Builds one flag per declared input: `--prompt` when the workflow declares `prompt`, `--input KEY=VALUE` for the rest the user gave a value for, plus `--interaction false`, `--question-timeout MINUTES` or `--name` when asked, and one `--skip PATH` per stage the user asked to skip, found in the workflow file by its id, its stage or the container ids down to it.
- Runs `yok run … --no-attach` from the repository root and stops on any non-zero exit, so one request starts at most one run.
- In a yok chat, runs `yok orchestrate start-run` instead, which asks yok to start the run, and ends the turn: you confirm the run in the "Start run" box on the Chats page, and yok tells the agent the result. The prompt names the chat's files by their full path.
- Otherwise reports the three lines `yok run` printed: the run id, the attach command and the run's page URL. Then stops.

## Files

- `SKILL.md`: how the workflow is found, how the inputs become flags, the launch command and the report.
- `evals/evals.json`: eleven evals, one per promise the skill makes.
