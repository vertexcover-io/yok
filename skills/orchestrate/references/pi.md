# orchestrate in pi

Read this when you are pi. It names the tools that SKILL.md describes by what they do. Tools that
come from a pi package, not from pi itself, are named with their package. Items marked unverified
were not run against a live yok session.

- **Invoking:** pi loads this skill from the `--skill` folder `yok run` passes at launch, and yok
  starts it with `/skill:orchestrate --workflow PATH --inputs JSON`. A resumed or replaced session
  receives `/skill:orchestrate --resume NAME` as its first message. Every other yok skill is
  invoked the same way, as `/skill:NAME`.
- **Asking the user:** use the `ask_user_question` tool from the `rpiv-ask-user-question` package
  when you have it; yok hooks its calls for the question guards and records the answers. Each
  question needs a `question`, a `header` and two to four `options`, each with a `label` and a
  `description`. Without the tool, end the turn with one direct question: the Stop hook sends the
  turn back once if a node is still open, and the same question asked again goes through. A stage
  asking for approval runs `yok orchestrate await-approval` first; then end the turn with one line
  saying how to approve, so the viewer's comments can reach you. When the run's `interaction`
  policy is false, never ask: see `policies.md`.
- **Long commands:** run an inline `exec` through the `bash` tool with `timeout: 600`; pi's bash
  timeout is in seconds. A `mode: background` command, or an inline one that timed out, starts as
  `(command) > /tmp/yok-bg-NODE_ID.log 2>&1 &` and is polled until it ends, since pi's bash tool
  has no background mode.
- **Subagents:** use the `subagent` tool from the `pi-subagents` package.
  - Start one with `agent: "delegate"`, the step's brief as `task`, and `async: false`, so the call
    returns the subagent's output. A background subagent (`async: true`) can start without its
    tools and return nothing. If the tool is not offered yet, call `subagents_enable` first.
  - If the reply names a `tier`, look it up under `tiers.models` in the run's `state.json` and set
    `model` to its model id.
  - Brief it to send its questions and approval requests to you with `contact_supervisor`. Answer
    each as it comes.
  - It is finished only when its output carries a `YOK-RESULT` or `YOK-ERROR` line; output without
    that line means it did not finish, so start it again with the same brief.
  - Unverified: a subagent loads no yok extension, so the record and question guards do not watch
    its tool calls.
- **Task list:** mirror nodes with the `todo` tool from the `rpiv-todo` package when you have it,
  giving each task `activeForm: "Running NODE_ID"`. Without it, keep no list.
- **Context steps:** supported. A `context` node's `new` action replaces your session; its
  `compact` action runs `/compact` in your pane. You are not asked to do either yourself.
- **Model steps:** supported. A stage whose tier maps to another model replaces your session on
  that model; you are not asked to switch it yourself.
- **Subagent steps:** sent. A `stage` or `agent` reply with `mode: subagent` means start a
  subagent for that step.
- **Several steps at once:** never sent. A `steps` reply on pi always holds one entry.
