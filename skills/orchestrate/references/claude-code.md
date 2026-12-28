# orchestrate in Claude Code

Read this when you are Claude Code. It names the tools that SKILL.md describes by what they do.

- **Asking the user:** use `AskUserQuestion`. Never end your turn with a question in plain text,
  except for a stage's approval after `yok orchestrate await-approval`: then end the turn with
  one line saying how to approve, so the viewer's comments can reach you. Before a question that points at a design frame, read
  `yok orchestrate skill ref planning.frame-names` and name the frame as it says.
- **Long commands:** an inline `exec` runs through the Bash tool with `timeout: 600000`. A
  `mode: background` command, or an inline one that timed out, runs with Bash's
  `run_in_background: true`. Claude Code sends a task-finished notice when it ends. Start every
  background entry of a `steps` reply before you begin the inline one.

  The same holds for any command a stage runs, `skill run` commands and shell commands included:
  give a slow one an explicit Bash `timeout`. If Bash still moves it to the background, end the
  turn and wait for the task-finished notice, then read its output. A command is never dead
  because it is slow: a node fails only on a non-zero exit or an error in its output. Tell
  whether a parked command is still running only by that notice or its output file, never
  with `pgrep` on a script name: `yok orchestrate skill run` loads the script inside the yok
  process, so no process's command line holds the script's file name.
- **Subagents:**
  - Start one with the `Agent` tool, `subagent_type: "general-purpose"` and
    `run_in_background: true`.
  - If the reply names a `tier`, print the run's tier models with
    `yok orchestrate get tiers.models --run NAME` and look the tier up there.
    Set `model` to the family in its model id (one of `opus`, `sonnet`, `haiku`, `fable`;
    `claude-opus-5-5` means `opus`). Set `effort` to the tier's `effort` when it has one.
  - Brief it to send its questions and approval requests with `SendMessage` to `main`. Those
    reach you between your own tool calls, even while you work on an inline node; a message sent
    to a name waits until your turn ends. Answer each as it comes.
  - Reply with `SendMessage` to its name.
  - It is finished only when one of its messages carries a `YOK-RESULT` or `YOK-ERROR` line.
    An idle notice without that line means it is still working: wait.
- **Task list:** mirror nodes with `TaskCreate` and `TaskUpdate`, or `TodoWrite` where those are
  absent. Give each task `activeForm: "Running NODE_ID"`. Send each task call in the same message
  as a command you run anyway.
- **Resume:** a resumed or replaced session receives `/orchestrate --resume NAME` as its
  first message.
