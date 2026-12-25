# Workflow file

Every key of a workflow. New to this? Start with [Create a workflow](./create-a-workflow.md).

Paths to stages, modules and included workflows start from the repository root. Check a file with `yok verify FILE`.

## Top-level keys

| Key | What it sets |
|---|---|
| `name` | the workflow's name. Required. |
| `nodes` | the list of steps. Required. |
| `description` | one line on when to use it |
| `agent` | `claude` (the default), `codex` or `pi` |
| [`inputs`](#inputs) | what `yok run` must or may be given |
| `doctor` | extra checks before a run starts |
| `trigger` | a schedule. See [Triggers](https://github.com/vertexcover-io/yok/blob/main/docs/guide/06-concepts.md#trigger). |
| `tiers`, `policies`, `env`, `envFile`, `systemPrompt`, `mcpServers`, `subscribers`, `notifier`, `samskara` | as in the [config file](./config-file.md), for this workflow only |

A `doctor` check looks for a `binary`, `env`, `package` or `file`:

```yaml
doctor:
  - { check: binary, key: docker, fix: Install Docker Desktop }
```

## inputs

```yaml
inputs:
  prompt: { type: string, required: true }
  strict: { type: boolean, default: false }
```

`type` is `string`, `number`, `boolean`, `object` or `array`. `prompt` is filled by `--prompt`, and any other by `--input strict=true`.

## Keys every node has

| Key | What it does |
|---|---|
| `id` | the step's name: letters, digits, `_` and `-`. Required. |
| `type` | one of the seven types below. Required. |
| `input` | the values the step gets. Required, except on `context`; write `{}` for none. |
| `dependsOn` | steps that must finish first |
| `when` | run only if this is true. Not on `switch`. |
| `allowFailure` | `true`: if it fails, the run goes on |
| `always` | `true`: run it even after an earlier step failed. It cannot read other steps' results. |

`agent` and `exec` nodes also take `notify: false`, which keeps the step out of Slack.

### Order

- A step with no `dependsOn` waits for the one above it.
- Two steps run side by side when both name the same earlier step in `dependsOn`.
- If a step is skipped, the steps that depend on it are skipped too.
- A step can read another's result only if it depends on it, directly or through others.

## Node types

### agent

The agent does it. Give a `stage`, a `prompt`, or both.

```yaml
- id: review
  type: agent
  stage: code-review
  tier: deep
  mode: subagent
  input:
    workspace: "{{ nodes.create-workspace.output }}"
```

| Key | What it does |
|---|---|
| `stage` | a skill yok ships, by name, or your own, by its folder's path |
| `prompt` | instructions in your own words. Values go in `input`, not in this text. |
| `tier` | which model runs it |
| `mode` | `inline`: in the main conversation. `subagent`: in a helper with its own memory. |
| `variables` | settings the stage offers |
| `output` | the shape the result must have |

### exec

Runs a script, or a TypeScript function. No agent.

```yaml
- id: count
  type: exec
  runtime: sh
  script: |
    jq -c '{total: (.items | length)}'
  output: { zodSchema: Json }
  input:
    items: "{{ inputs.items }}"
```

| Key | What it does |
|---|---|
| `runtime`, `script` | `sh` or `bun`, and the code. It gets `input` as JSON on standard input. |
| `module`, `functionName` | instead of a script: a file and the function it exports |
| `output` | `{ zodSchema: Json }` reads what the script prints as JSON. Without it, the result is plain text. |
| `mode` | `background` lets other steps start while it runs |
| `cwd` | the folder it starts in. Default: your main checkout. |
| `timeoutMs` | stop it after this long |
| `retry` | `{ maxAttempts: 3, delayMs: 1000 }` |

A script that exits with an error fails the step.

### loop

Repeats its `nodes` until `until` is true.

```yaml
- id: polish
  type: loop
  until: "{{ iteration.nodes.check.output.ok }}"
  maxIterations: 3
  input: { task: "{{ inputs.prompt }}" }
  nodes: [ … ]
```

If `until` is still false after `maxIterations` passes, the loop fails. To carry on anyway, add `or iteration.index == iteration.max` to `until`.

### switch

Takes one branch, by a value.

```yaml
- id: by-size
  type: switch
  expression: "{{ inputs.size }}"
  input: {}
  cases:
    - id: small
      value: small
      nodes: [ … ]
  default: [ … ]
```

With no match and no `default`, it is skipped.

### include

Runs another workflow file in place. `input` fills that workflow's inputs.

```yaml
- id: ship
  type: include
  workflow: yok/workflows/ship.yaml
  input: { task: "{{ inputs.prompt }}" }
```

### context

Frees the agent's memory in a long run. `compact` shortens the conversation; `new` starts a fresh one. Claude only: other agents skip it and carry on.

```yaml
- id: tidy
  type: context
  action: compact
  prompt: Keep the approved plan and the workspace path.
```

### wait

Pauses the run.

```yaml
- id: pause
  type: wait
  durationMs: 60000
  input: {}
```

## Expressions

Anything in double braces is filled in when the step starts. Always put quotes around it.

| Write | To get |
|---|---|
| <code v-pre>{{ inputs.prompt }}</code> | an input. Inside a loop, switch or include, that block's own `input`. |
| <code v-pre>{{ nodes.design.output }}</code> | an earlier step's result |
| <code v-pre>{{ nodes.tests.output.passed }}</code> | one field of it |
| <code v-pre>{{ nodes.tests.status }}</code> | how it ended |
| <code v-pre>{{ iteration.index }}</code>, <code v-pre>{{ iteration.max }}</code> | in a loop: this pass, and the last allowed |
| <code v-pre>{{ iteration.previous }}</code> | in a loop: the last step's result from the pass before; `null` on the first |
| <code v-pre>{{ iteration.nodes.check.output.ok }}</code> | in `until`: a step's result from this pass |

Compare with `==`, `!=`, `<`, `<=`, `>` and `>=`. Join with `and`, `or`, `not` and brackets.

```yaml
when: "{{ inputs.strict and nodes.tests.output.passed != true }}"
```

You cannot read a step inside a loop, switch or include from outside it. The block's own result is that of the last step it ran.
