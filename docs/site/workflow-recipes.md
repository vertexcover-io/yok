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
  dependsOn: [count]
  input:
    files: "{{ nodes.count.output.files }}"
```

A step can read only steps it depends on.

## Run two steps at the same time

Have both depend on the same earlier step. The one after them waits for both:

```yaml
- id: lint
  type: exec
  dependsOn: [implement]
  runtime: sh
  script: npm run lint
  input: {}

- id: types
  type: exec
  dependsOn: [implement]
  runtime: sh
  script: npm run typecheck
  input: {}

- id: commit
  type: agent
  stage: git-commit
  dependsOn: [lint, types]
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

This works on Claude. Codex and Pi run them one after the other.

## Skip a step

```yaml
- id: deep-review
  type: agent
  stage: code-review
  dependsOn: [count]
  when: "{{ nodes.count.output.files > 10 }}"
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

Steps that depend on a skipped step are skipped too.

## Choose between two paths

```yaml
- id: by-size
  type: switch
  dependsOn: [create-workspace]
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
  dependsOn: [implement]
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

[What the tiers are](./tiers-and-context.md).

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
  dependsOn: [implement]
  workflow: yok/workflows/checks.yaml
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

`checks.yaml` is a normal workflow with a `workspace` input, so you can run it by itself too.

## Check a step's result

- **In your own stage:** add [a verifier](./artifacts-and-verifiers.md#verifiers). The agent fixes its work until the check passes.
- **After a stage yok ships:** you cannot add a verifier to it. Add an `exec` step after it that fails when something is wrong, or use [a loop](./create-a-workflow.md#repeat-until-the-tests-pass) to have the agent fix it.

## Find out what went wrong

1. `yok verify YOUR_WORKFLOW` finds mistakes in the file.
2. The run's page, under **Workflow**, shows each step's input, result and error.
3. To see what the steps pass to each other without waiting for an agent, replace the slow steps with a script that prints a made-up result, such as `echo '{"verdict": "APPROVED"}'`.
