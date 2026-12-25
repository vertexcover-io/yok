# Run any repeatable work

The workflows yok ships are all for software. Yours can make a weekly update, a research brief or a sorted support queue. Nothing in a workflow file is about code: each step is an agent following your instructions, or a script. Whatever the work, yok decides what comes next, checks what each step hands over, and waits where you want to approve.

## What fits

Work you do again and again, that should come out the same way each time. **yok ships none of the four below.** This page builds the first. The other three are ideas.

| Work | What goes in | The steps | What comes out |
|---|---|---|---|
| **Weekly update** (built below) | a folder of notes | write it → you approve → save it under today's date | one page in `updates/` |
| Research brief (idea) | a question and a folder of sources | read → draft → check that every claim names a source, and redo until it does → you approve | a brief with its sources |
| Support triage (idea) | a folder of exported tickets | label each one → count them with a script → draft replies to the urgent ones → you approve | a labelled list and reply drafts |
| Monthly numbers (idea) | a CSV export | work out the totals with a script → write what changed → you approve | a report whose numbers come from the script |

All four use the same parts: [agent steps, scripts and loops](./create-a-workflow.md), and [an approval](#ask-for-approval-in-any-stage).

## Build the weekly update

You need [yok installed](./install.md). You do not need a software project.

### 1. Make a home for it

yok needs a git repository with a config, even for plain documents:

```sh
mkdir weekly && cd weekly && git init
printf 'version: 2\nworkflowPath: yok/workflows\n' > orchestrate.config.yaml
echo '.yok/' > .gitignore
mkdir -p notes yok/workflows yok/stages/weekly-update
```

Do not run `yok init` here. It sets up a software project.

Put a note or two in `notes/`.

### 2. Write the stage

A stage is the agent's instructions for one step. `yok/stages/weekly-update/SKILL.md`:

```markdown
---
name: weekly-update
description: Writes a one-page weekly update from a folder of notes and gets it approved.
mode: inline
allowed-tools: [Bash, Read, Write]
produces:
  - artifact: weekly-update
protocols: []
scopes: []
---

# Weekly update

The input is `{ "notes": FOLDER, "audience": WHO }`. RUN is the run's name.

1. Read every file in FOLDER. Use only what is in them. Never fill a gap with a guess.
2. Write the update for WHO to `.yok/RUN/artifacts/weekly-update.md`: three headings, **Done**,
   **Waiting** and **Next**, one line per item, under 200 words. When a later note settles an
   earlier one, keep only the later one.
3. Ask for approval. Run
   `yok orchestrate await-approval NODE_RUN_ID --run RUN --file artifacts/weekly-update.md`, where
   NODE_RUN_ID is the id in this step's `done` command. If it says the file was approved
   automatically, go to step 5. Otherwise end your turn with one line: approve on the run's page,
   or type approve here.
4. Comments arrive as `[review]` messages. Reply to each, change the file, and end your turn
   again. An `approve` entry, or the person typing approve, is the approval.
5. Finish the step with
   `--artifact '{"type":"weekly-update","name":"weekly-update","path":"artifacts/weekly-update.md"}'`.
   The output is only the file's path from the repository root:
   `.yok/RUN/artifacts/weekly-update.md`.
```

### 3. Write the workflow

`yok/workflows/weekly-update.yaml`:

```yaml
name: weekly-update
description: Turn the notes folder into a one-page weekly update that a person approves.
tiers:
  default: fast
inputs:
  audience:
    type: string
    default: the whole company
nodes:
  - id: write
    type: agent
    stage: yok/stages/weekly-update
    input:
      notes: notes
      audience: "{{ inputs.audience }}"

  - id: save
    type: exec
    dependsOn: [write]
    runtime: sh
    script: |
      mkdir -p updates
      cp "$(jq -r .file)" "updates/$(date +%F).md"
    input:
      file: "{{ nodes.write.output }}"
```

`write` is your stage. `save` is a script: it gets the file's path from `write` and copies the file.

```sh
yok verify weekly-update
```

**It worked when** it prints `ok: workflow weekly-update compiles (2 nodes)`.

### 4. Run it

```sh
yok run weekly-update
```

The agent writes the update and waits. [Comment on it, or approve it](./comment-and-approve.md), and yok saves it in `updates/`.

**It worked when** `updates/` holds a file with today's date.

To write for someone else, add `--input audience="the sales team"`.

## Ask for approval in any stage

Parts 3 to 5 of the stage above are not about weekly updates. Copy them into any stage of yours, and change the file's name and the artifact's `type` and `name`.

| Part | What it does |
|---|---|
| 3 | shows the file on the run's page with an **Approve** button, and waits |
| 4 | takes your comments, and has the agent change the file |
| 5 | finishes the step, and hands the file's path to the next one |

The file must be in the run's `artifacts/` folder. A run that [asks no questions](./unattended-runs.md) approves it automatically.

## Make it yours

- **Other tools:** give the agent your mail, calendar or wiki through [MCP servers](./agent-settings.md#give-the-agent-mcp-servers) you add.
- **Every Friday:** [put it on a schedule](./schedules.md). Nobody approves a scheduled run, so have it write a draft, not send anything.
- **Checks:** add [a verifier](./artifacts-and-verifiers.md#verifiers), such as a word limit.
