# Create a workflow

A workflow is a YAML file that lists steps. This page builds a small one: make a change, run the tests, open a pull request.

## 1. Pick a folder

Tell yok where your workflows live, in `orchestrate.config.yaml`:

```yaml
workflowPath: yok/workflows
```

## 2. Write the file

`yok/workflows/small-fix.yaml`:

```yaml
name: small-fix
description: Make one small change, run our tests, and open a pull request.
inputs:
  prompt:
    type: string
    required: true
nodes:
  - id: create-workspace
    type: agent
    stage: create-workspace
    input:
      request: "{{ inputs.prompt }}"

  - id: implement
    type: agent
    stage: implement
    dependsOn: [create-workspace]
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"

  - id: tests
    type: exec
    dependsOn: [implement]
    runtime: sh
    script: |
      cd "$(jq -r '.workspace.repos[0].worktreeDir')" && npm test
    input:
      workspace: "{{ nodes.create-workspace.output }}"

  - id: commit
    type: agent
    stage: git-commit
    dependsOn: [tests]
    input:
      workspace: "{{ nodes.create-workspace.output }}"

  - id: pr
    type: agent
    stage: visual-pr
    dependsOn: [commit]
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"
```

How to read it:

- **`nodes`** are the steps.
- **`type: agent`** gives the step to the agent. `stage` names the skill it follows.
- **`type: exec`** runs a script, with no agent. If the script fails, the run fails.
- **`dependsOn`** says what must finish first.
- **Double braces** pass a value along. Here every step gets the folder that `create-workspace` made.

> [!IMPORTANT]
> A script starts in your main checkout, not in the run's own copy of the code. That is why `tests` changes folder first. The script gets the step's `input` as JSON on its standard input, and `jq` reads the folder from it.

## 3. Check it

```sh
yok verify small-fix
yok doctor --workflow small-fix
```

`verify` prints `ok: workflow small-fix compiles (5 nodes)`, or the first mistake. `doctor` checks that your machine has what the steps need.

## 4. Run it

```sh
yok run small-fix --prompt "Fix the typo in the footer"
```

## Repeat until the tests pass

A `loop` runs its steps again until a condition is true. This one replaces both `implement` and `tests`:

```yaml
  - id: until-green
    type: loop
    dependsOn: [create-workspace]
    until: "{{ iteration.nodes.tests.output.passed }}"
    maxIterations: 3
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"
    nodes:
      - id: work
        type: agent
        prompt: >-
          Do the task in the workspace. When previous is not null, its log says
          why the tests failed; fix that.
        input:
          workspace: "{{ inputs.workspace }}"
          task: "{{ inputs.task }}"
          previous: "{{ iteration.previous }}"

      - id: tests
        type: exec
        dependsOn: [work]
        runtime: sh
        script: |
          cd "$(jq -r '.workspace.repos[0].worktreeDir')"
          if log=$(npm test 2>&1); then passed=true; else passed=false; fi
          jq -n --argjson passed "$passed" --arg log "$(printf %s "$log" | tail -50)" \
            '{passed: $passed, log: $log}'
        output: { zodSchema: Json }
        input:
          workspace: "{{ inputs.workspace }}"
```

Change `commit` to `dependsOn: [until-green]`. Inside a loop, `inputs` means the loop's own `input`. If the tests still fail after the third pass, the run fails.

`work` has a `prompt` in place of a `stage`: write what you want, and no skill is needed.

## Add your own step

When you want to reuse a prompt, or check its result, make it a stage: a folder with a `SKILL.md`. For example, `yok/stages/release-note/SKILL.md`:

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

`name` must match the folder's name. Use it by its path from the repository root:

```yaml
  - id: release-note
    type: agent
    stage: yok/stages/release-note
    dependsOn: [commit]
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"
```

yok can write one for you: `yok run skill --prompt "Write release notes for a change" --input yok=true`.

## Next

- Every node type and key: [Workflow file](./workflow-file.md)
- Real ones to copy: [the workflows yok ships](https://github.com/vertexcover-io/yok/tree/main/workflows) and [small demos of each node type](https://github.com/vertexcover-io/yok/tree/main/demo-workflows)
