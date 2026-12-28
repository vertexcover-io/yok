# orchestrate in Codex

Read this when you are Codex. It names the tools that SKILL.md describes by what they do. Items
marked unverified come from Codex's documentation and were not run against a live yok session.

- **Invoking:** Codex loads this skill from the yok plugin, which names it `yok:orchestrate`, and
  the yok starts it with `$yok:orchestrate --workflow PATH --inputs JSON`. A resumed or retried
  session receives `$yok:orchestrate --resume NAME`. The plugin's name keeps a skill of the
  person's own named `orchestrate` from taking the run. Codex starts a skill named this way only
  when exactly one skill has the name: in a yok checkout, whose `.agents/skills` also gives
  `yok:orchestrate`, with the release plugin installed too, it starts neither.
- **Asking the user:** Codex has no `AskUserQuestion` tool. End the turn with one direct question.
  The Stop hook sends the turn back once if a node is still open; ask the same question again and
  the second stop goes through. A stage asking for approval runs `yok orchestrate await-approval`
  first, and then the first stop goes through. Between nodes, a turn that ran no orchestrate
  command is treated as a chat with the user and is not sent back. Unverified: a structured
  question tool, which Codex offers only in some modes, would also work. When the run's
  `interaction` policy is false, never ask, and never run `allow-question`: Codex records no
  question, so the run would never wait for the answer. Use a default, or fail the step, as
  `policies.md` says. Before a question that points at a design frame, read
  `yok orchestrate skill ref planning.frame-names` and name the frame as it says.
- **Long commands:** run an inline `exec` as a normal shell call and allow it up to 10 minutes.
  For a `mode: background` command, or an inline one that timed out, start it as a long-running
  shell command and poll it until it ends. Unverified: Codex's background-process behavior varies
  by version; if it cannot background a command, run it in the foreground.
- **Task list:** keep the list with `update_plan`, one item per node named `NODE_ID`. Call it in
  the same turn step as a command you run anyway.
- **Context steps:** not supported. A `context` node is completed as not applied for you.
- **Model steps:** never sent. A Codex run keeps the model it launched with for every stage.
- **Subagent steps:** never sent. Every `stage` and `agent` reply says `mode: inline`.
- **Several steps at once:** never sent. A `steps` reply on Codex always holds one entry.
