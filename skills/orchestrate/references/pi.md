# orchestrate in pi

Read this when you are pi. It names the tools that SKILL.md describes by what they do.

- **Invoking:** pi finds this skill under the `--skill` path `yok run` passes at launch, and yok
  starts it with `/skill:orchestrate --workflow PATH --inputs JSON`. A resumed or replaced session
  receives `/skill:orchestrate --resume NAME` as its first message.
- **Asking the user:** use the `ask_user_question` tool if it is available (a common pi
  extension; yok hooks its calls for the question guards). It takes one or more `questions`, each
  with `question`, an optional `header`, and `options` (each a `label`). Without it, end the turn
  with one direct question and the Stop hook sends the turn back once if a node is still open; ask
  the same question again and the second stop goes through. Except for a stage's approval after
  `yok orchestrate await-approval`: then end the turn with one line saying how to approve, so the
  viewer's comments can reach you. When the run's `interaction` policy is false, never ask: see
  `policies.md`.
- **Long commands:** an inline `exec` runs through the `bash` tool with `timeout: 600000`. A
  `mode: background` command, or an inline one that timed out, starts with
  `(command) > /tmp/yok-bg.log 2>&1 &` and is polled until it ends — pi's bash tool has no
  background mode of its own. Start every background entry of a `steps` reply before you begin the
  inline one.
- **Subagents:**
  - Start one with the `Agent` tool, `subagent_type: "general-purpose"` and
    `run_in_background: true`.
  - If the reply names a `tier`, look it up under `tiers.models` in the run's `state.json` and set
    `model` to its model id.
  - Brief it to send its questions and approval requests to `main`. Those reach you between your
    own tool calls, even while you work on an inline node. Answer each as it comes.
  - It is finished only when one of its messages carries a `YOK-RESULT` or `YOK-ERROR` line. An
    idle notice without that line means it is still working: wait.
- **Task list:** mirror nodes with the `todo` tool. Give each task `activeForm: "Running NODE_ID"`.
- **Context steps:** supported. A `context` node's `new` action replaces your session; its
  `compact` action runs `/compact` in your pane. You are not asked to do either yourself.
- **Model steps:** supported. A stage whose tier maps to another model replaces your session on
  that model; you are not asked to switch it yourself.
- **Subagent steps:** supported. A `stage` or `agent` reply with `mode: subagent` means start a
  subagent for that step.
- **Several steps at once:** supported. A `steps` reply can hold several entries; start the
  background ones first, then work the inline one.
