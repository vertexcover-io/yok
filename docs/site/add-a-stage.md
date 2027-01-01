# Add your own stage

A stage is a step of a workflow, written once and used anywhere. It is a folder with a `SKILL.md`: instructions for the agent, plus a few lines that tell yok what the step takes and makes.

**A prompt or a stage?** For a one-off step, write a `prompt` in the [workflow](./create-a-workflow.md). Make it a stage when you want to use it twice, or want yok to check its work.

## Let yok write it

```sh
yok run create-skill --prompt "Write release notes for a change" --input yok=true
```

yok plans the stage, writes it in a worktree of its own, checks it and opens a pull request.

## Or write it yourself

**1.** Create `yok/stages/release-note/SKILL.md`:

```markdown
---
name: release-note
description: Writes a one-paragraph release note for the change in this run.
mode: inline
allowed-tools: [Bash, Read, Write]
tier: fast
produces:
  - artifact: release-note
protocols: []
scopes: []
---

# Release note

The input is `{ "workspace": WORKSPACE, "task": TASK }`.

1. Read the diff in `workspace.repos[0].worktreeDir`.
2. Write one paragraph, for customers, to `.yok/RUN_NAME/artifacts/release-note.md`, where
   `RUN_NAME` is the run's name.
3. Finish the node with
   `--artifact '{"type":"release-note","name":"release-note","path":"artifacts/release-note.md"}'`
   and reply with one line saying what the note covers.
```

**2.** Use it in a workflow, by its path from the repository root. Steps run in the order they are written, so put it below `commit`:

```yaml
  - id: release-note
    type: agent
    stage: yok/stages/release-note
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"
```

**3.** Check it with `yok verify YOUR_WORKFLOW`.

## What goes at the top

| Key | What it does |
|---|---|
| `name` | must match the folder's name. Required. |
| `description` | one line on what it does. Required. |
| `mode` | `inline`: in the main conversation. `subagent`: in a helper with its own memory. Required. |
| `allowed-tools` | the tools it needs. Required. |
| `protocols`, `scopes` | required, but not used yet. Write `[]`. |
| `tier` | the kind of model it needs, `fast` or `deep` |
| `produces`, `consumes` | the [documents](./what-counts-as-done.md#what-a-step-hands-in) it makes and needs, and which ones the page keeps under **Internal files** |
| `verifiers` | [checks](./what-counts-as-done.md#verifiers) on its result |
| `variables` | settings a workflow can pass in |
| `references` | extra files the agent opens only when needed |
| `requires` | tools the machine must have. `yok doctor` checks them. |

## Good instructions

- **Number the steps,** and say what each one makes.
- **Say what the input is,** and exactly what to reply at the end.
- **Say what not to do,** where a careful person might still go wrong.

- **Name the moments to report,** such as each finished part, a long check as it starts, and its result. People follow the run by these lines.

The agent reports with this command:

```sh
yok orchestrate progress NODE_RUN_ID "Read 40 of 120 files" --run RUN_NAME --file artifacts/notes.md --link "Source=https://example.com/report"
```

`NODE_RUN_ID` is the id in the step's `done` command. The text is one line, up to 200 characters, in plain words with no `"`, `$` or backtick, and goes in the run's [event log](./run-record.md). `--file` names a file in the run's `artifacts/` folder and `--link` an https page. Leave them out, or give each more than once. **Activity** shows the line with a button for each file and link, and a closed box shows the latest line.

Every stage is also told to report before a command likely to take over 2 minutes, and never once per command. If the command fails, the step goes on.

To make a stage wait for a person's approval, copy [the three approval steps](./any-repeatable-work.md#ask-for-approval-in-any-stage) from the weekly update's stage.
