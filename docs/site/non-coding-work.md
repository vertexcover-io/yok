# Non-coding work

yok does not care whether a step writes code. Anything you do the same way each time fits: a weekly update, a research brief, sorting support mail.

The workflows yok ships are all for software, so you write your own. This page builds one: it turns a folder of notes into a weekly update that you approve.

## 1. Make a home for it

yok needs a git repository with a config, even for plain documents:

```sh
mkdir weekly && cd weekly && git init
printf 'version: 2\nworkflowPath: yok/workflows\n' > orchestrate.config.yaml
echo '.yok/' > .gitignore
mkdir -p notes yok/workflows yok/stages/weekly-update
```

Do not run `yok init` here. It sets up a software project.

Put a note or two in `notes/`.

## 2. Teach the step

`yok/stages/weekly-update/SKILL.md`:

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

Parts 1 and 2 are the job. Parts 3 to 5 are how any step asks for your approval, so you can copy them into others.

## 3. Write the workflow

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

## 4. Run it

```sh
yok run weekly-update
```

The agent writes the update and waits. [Comment on it, or approve it](./comment-and-approve.md), and yok saves it in `updates/`.

**It worked when** `updates/` holds a file with today's date.

## Make it yours

- **Other tools:** give the agent your mail, calendar or wiki through [MCP servers](./agent-settings.md#give-the-agent-mcp-servers).
- **Every Friday:** [put it on a schedule](./schedules.md). A scheduled run approves itself, so have it write a draft, not send anything.
- **Checks:** add [a verifier](./artifacts-and-verifiers.md#verifiers), such as a word limit.
