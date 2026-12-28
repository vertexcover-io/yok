# Workflow recipes

Short pieces to copy into your own [workflow](./create-a-workflow.md). Every key is in [Workflow file](./workflow-file.md).

## Start from one of yok's

Most workflows are an existing one with a change. Copy [`quick.yaml`](https://github.com/vertexcover-io/yok/blob/main/workflows/quick.yaml) or [another](https://github.com/vertexcover-io/yok/tree/main/workflows) into your `workflowPath` folder, and give it a new name:

```yaml
name: our-quick      # in yok/workflows/our-quick.yaml
```

Do not keep the name `quick`: yok looks for its own workflows first, so yours would never run.

## Pass a result to the next step

Read an earlier step's `output`. To read a field, have the script print JSON and say so with `output`:

```yaml
- id: count
  type: exec
  runtime: sh
  script: |
    echo "{\"files\": $(git ls-files | wc -l)}"
  output: { zodSchema: Json }
  input: {}

- id: report
  type: agent
  prompt: Say in one line whether this is a big repository.
  input:
    files: "{{ nodes.count.output.files }}"
```

Steps run in the order you write them, and a step can read only the steps above it.

## Run two steps at the same time

Put them in a `parallel` block. The step after the block waits for both:

```yaml
- id: checks
  type: parallel
  nodes:
    - id: lint
      type: exec
      runtime: sh
      script: npm run lint
      input: {}

    - id: types
      type: exec
      runtime: sh
      script: npm run typecheck
      input: {}

- id: commit
  type: agent
  stage: git-commit
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

This works on Claude. Codex and Pi run them one after the other.

## Skip a step

```yaml
- id: deep-review
  type: agent
  stage: code-review
  when: "{{ nodes.count.output.files > 10 }}"
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

A skip touches only that step: the step below it still runs. To skip several steps together, put them in a `group` and give the group the `when`:

```yaml
- id: publish
  type: group
  when: "{{ nodes.tests.output.passed }}"
  input:
    workspace: "{{ nodes.create-workspace.output }}"
    task: "{{ inputs.prompt }}"
  nodes:
    - { id: commit, type: agent, stage: git-commit, input: { workspace: "{{ inputs.workspace }}" } }
    - { id: pr, type: agent, stage: visual-pr, input: { workspace: "{{ inputs.workspace }}", task: "{{ inputs.task }}" } }
```

A step inside the group reads only the steps above it in the group, so the group passes in what they need as its `input`, and they read it as `inputs`.

To leave a step out of one run without changing the file, start it with `yok run my-flow --skip deep-review`.

## Choose between two paths

```yaml
- id: by-size
  type: switch
  expression: "{{ inputs.size }}"
  input:
    task: "{{ inputs.prompt }}"
  cases:
    - id: small
      value: small
      nodes:
        - id: just-do-it
          type: agent
          prompt: Make the change.
          input: { task: "{{ inputs.task }}" }
  default:
    - id: think-first
      type: agent
      stage: design
      input: { task: "{{ inputs.task }}" }
```

Inside a path, `inputs` means the switch's own `input`.

## Use a cheaper model for one step

```yaml
- id: summary
  type: agent
  tier: fast
  prompt: Summarize the change in two sentences.
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

[What the tiers are](./models-and-memory.md).

## Wait for my approval

A step asks for approval in its own instructions, so make it [a stage](./add-a-stage.md). The stage writes a document, then waits. [Ask for approval in any stage](./any-repeatable-work.md#ask-for-approval-in-any-stage) has the three steps to copy, inside a full example.

## Go on when a step fails

```yaml
- id: spell-check
  type: exec
  allowFailure: true
  runtime: sh
  script: npx cspell "docs/**/*.md"
  input: {}
```

## Always clean up

`always` runs a step even when an earlier one failed:

```yaml
- id: stop-database
  type: exec
  always: true
  runtime: sh
  script: docker compose down
  input: {}
```

It cannot read other steps' results, because they may never have run.

## Try a script again

For a script that sometimes fails for no good reason, such as a download:

```yaml
- id: fetch
  type: exec
  runtime: sh
  script: curl -fsS https://example.com/data.json -o data.json
  retry: { maxAttempts: 3, delayMs: 2000 }
  timeoutMs: 60000
  input: {}
```

## Reuse a workflow inside another

Put the shared steps in a file of their own, and include it:

```yaml
- id: checks
  type: include
  workflow: yok/workflows/checks.yaml
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

`checks.yaml` is a normal workflow with a `workspace` input, so you can run it by itself too.

## Check a step's result

- **In your own stage:** add [a verifier](./what-counts-as-done.md#verifiers). The agent fixes its work until the check passes.
- **After a stage yok ships:** you cannot add a verifier to it. Add an `exec` step after it that fails when something is wrong, or use [a loop](./create-a-workflow.md#repeat-until-the-tests-pass) to have the agent fix it.

## Find out what went wrong

1. `yok verify YOUR_WORKFLOW` finds mistakes in the file.
2. The run's page, under **Activity**, shows what happened in each step, its summary and its error.
3. To see what the steps pass to each other without waiting for an agent, replace the slow steps with a script that prints a made-up result, such as `echo '{"verdict": "APPROVED"}'`.
