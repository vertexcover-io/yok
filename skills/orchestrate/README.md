# orchestrate

The skill that drives a `yok run`. It sits inside the agent session, asks the workflow engine what can run now, runs those steps (in the background where it can), and reports each back, until the run finishes.

## When it runs

Nobody types it. `yok run WORKFLOW --prompt "…"` starts a Claude Code, Codex or pi session with `YOK_RUN_ID` and `YOK_HOME` set, then sends `/yok:orchestrate --workflow PATH --inputs JSON` (Codex: `$yok:orchestrate …`, pi: `/skill:orchestrate …`) as the first message. A resumed or replaced session receives `--resume RUN_NAME` instead and skips the init step.

## What it does

- Names the run (`--name`, else derived from the prompt) and runs `yok orchestrate init RUN_NAME`, which creates `.yok/RUN_NAME/`.
- Loops on `yok orchestrate next --run RUN_NAME`, which prints one JSON reply: usually a `steps` list with a card for every node that can start now. The agent never sees the whole workflow.
- Acts on each card's `kind`:
  - `exec`: runs the printed command, in the foreground with a 10-minute timeout, or as a background task when the card says so.
  - `stage`: reads the stage's SKILL.md (and the project's extension, which wins on conflict), follows it with the card's `input`, then closes the node with `yok orchestrate done NODE_RUN_ID --run RUN_NAME --output -` and a `--summary` (a headline, then up to 9 lines of labelled facts), plus one `--artifact` JSON object per file the skill wrote, such as `--artifact '{"type":"plan","path":"artifacts/plan.md"}'`. A failure goes through `--error -`.
  - `agent`: does what the card's `prompt` asks, then the same `done`.
  - `stage` or `agent` with `mode: subagent`: hands the node to a background subagent with a fixed brief, relays its questions and approval requests to the user, and closes the node with `done` from the subagent's report. The subagent runs on the reply's `tier`.
  - `context` and `model`: ends the turn so yok can compact, replace or restart the session; the session comes back with `--resume`.
  - `blocked`, `waiting`, `finished`: reports and waits or stops.
- Ends the turn when an `exec` card prints the status `waiting`, such as a run that waits for its pull request to be merged; yok closes the session and opens it again when there is work.
- Reports what a running node is doing with `yok orchestrate progress NODE_RUN_ID "TEXT"`, at the moments the `## Progress` section of its skill names and at the ones every node shares, such as a command likely to take over 2 minutes, with the files and links the line is about. A failed report never stops the work.
- Lists a file whose name is known only during the run on the run's page with `yok orchestrate artifact add NODE_RUN_ID`, before it is written. yok lists the ones with a fixed name itself.
- Retries `done` when the engine rejects the output as fixable (a schema or verifier issue); the third rejection fails the node for good. `yok orchestrate check` takes the same flags and names every such issue at once without counting as a try.
- Reads references and scripts through `yok orchestrate skill ref STAGE.REF` and `yok orchestrate skill run STAGE.REF ARGS`, so a project's overrides apply.
- Mirrors each node into the agent's task list. Reads a run through `yok orchestrate get`, `events` and `sessions`, and never writes `yok.db` by hand; a hook refuses the common ways to write it.

## Files

- `SKILL.md`: the full loop and every card kind.
- `references/claude-code.md`: which Claude Code tools to use for asking, background commands, the task list and resume.
- `references/codex.md`: the same for Codex, with the parts that differ (no context or model steps, plain-text questions).
- `evals/evals.json`: an eval suite.
