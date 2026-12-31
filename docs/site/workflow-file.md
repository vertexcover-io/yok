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
| `trigger` | a [schedule](./schedules.md) |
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
| `type` | one of the nine types below. Required. |
| `input` | the values the step gets. Required, except on `context`, `wait` and a block (`parallel`, `group`, `loop`, `switch`, `include`), which passes on the inputs it sees; write `{}` for none. |
| `when` | run only if this is true. Not on `switch`. |
| `allowFailure` | `true`: if it fails, the run goes on |
| `always` | `true`: run it even after an earlier step failed. It cannot read other steps' results. |
| `skippable` | `false`: refuse `yok run --skip` for this step, or for a block around it |

`agent` and `exec` nodes also take `notify: false`, which keeps the step out of Slack.

### Order

- Steps run in the order they are written: each waits for the one above it.
- Steps in a [`parallel`](#parallel) block run side by side.
- A skipped step skips only itself. To skip several together, put them in a [`group`](#group).
- A step reads only the steps above it in its own list. A step inside a block also reads the block's `input` as `inputs`.
- A workflow that names `dependsOn` is refused: yok shows the `parallel` and `group` form instead.

### Skipping a step for one run

`yok run my-flow --skip review` leaves `review` out of this run; name a step inside a block by the ids down to it, `--skip checks.review`. The run's agent can do the same mid-run, for a step that has not started, with `yok orchestrate skip PATH`. yok refuses the skip, before it changes anything, when:

- the step, or one inside it, has `skippable: false`;
- a later step reads its result without first checking <code v-pre>{{ nodes.review.status }}</code> in the same expression, or without a `??` fallback, as in <code v-pre>{{ nodes.review.output ?? null }}</code>;
- a later stage needs a file that step writes, even when another stage writes it too.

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

### parallel

Runs its `nodes` side by side. It ends once they all have, with no result of its own. Its steps cannot read each other.

```yaml
- id: checks
  type: parallel
  input: { workspace: "{{ nodes.create-workspace.output }}" }
  nodes:
    - { id: lint, type: exec, runtime: sh, script: npm run lint, input: {} }
    - { id: review, type: agent, stage: code-review, input: { workspace: "{{ inputs.workspace }}" } }
```

Claude runs them at once. Codex and Pi run them one after the other.

### group

Runs its `nodes` in order, as one unit: one `when` or one skip covers them all. Its result is its last step's.

```yaml
- id: publish
  type: group
  when: "{{ nodes.tests.output.passed }}"
  nodes: [ … ]
```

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

Runs another workflow in place. `input` fills that workflow's inputs. `workflow` is a file's path, or a name: one of yok's own workflows, such as `quick`, else one in your `workflowPath` folder.

```yaml
- id: ship
  type: include
  workflow: yok/workflows/ship.yaml
  input: { task: "{{ inputs.prompt }}" }
```

### context

Frees the agent's memory in a long run. `compact` shortens the conversation; `new` starts a fresh one. Codex cannot do this: it skips the step and carries on.

```yaml
- id: tidy
  type: context
  action: compact
  prompt: Keep the approved plan and the workspace path.
```

### wait

Pauses the run: for a set time, or until something happens on the pull request it opened.

```yaml
- id: pause
  type: wait
  durationMs: 60000

- id: pr-update
  type: wait
  trigger: pull-request
```

| Key | What it does |
|---|---|
| `durationMs` | how long to pause. Give this or `trigger`, not both. |
| `trigger` | `pull-request`: pause until the pull request is merged or closed, something on it needs work, or someone starts the changes asked for on the run's page. The agent's session closes meanwhile, and [the server opens it again](./life-of-a-run.md#while-it-waits-for-the-merge). |
| `checkEvery`, `waitAfterComment` | with `trigger`, this step's own value for a [`pullRequest` setting](./config-file.md#pull-requests) |

The result of a `trigger` wait has two fields to use:

- `state`: `open`, `merged` or `closed`. It is `none`, at once, when there is nothing to watch: the run opened no pull request, or it is on Bitbucket.
- `items`: what is new while it is `open`. Each has a `type`: `check` for a failed check, `conflict`, `comment`, or `request` for a change someone asked for, and started, on the run's page.

Put the step in a `loop` that ends when `state` is not `open`, as [`quick.yaml`](https://github.com/vertexcover-io/yok/blob/main/workflows/quick.yaml) does. Do not put it in a `parallel` beside another step: the session closes on that step too.

## Expressions

Anything in double braces is filled in when the step starts. Always put quotes around it.

| Write | To get |
|---|---|
| <code v-pre>{{ inputs.prompt }}</code> | an input. Inside a loop, switch or include, that block's own `input`. |
| <code v-pre>{{ nodes.design.output }}</code> | an earlier step's result |
| <code v-pre>{{ nodes.tests.output.passed }}</code> | one field of it |
| <code v-pre>{{ nodes.tests.status }}</code> | how it ended |
| <code v-pre>{{ nodes.checks.nodes.review.output }}</code> | a step inside a block, reached by the ids down to it. Inside a loop, its last pass. |
| <code v-pre>{{ nodes.review.output ?? null }}</code> | the right side when the left cannot be read or is null |
| <code v-pre>{{ iteration.index }}</code>, <code v-pre>{{ iteration.max }}</code> | in a loop: this pass, and the last allowed |
| <code v-pre>{{ iteration.previous }}</code> | in a loop: the last step's result from the pass before; `null` on the first |
| <code v-pre>{{ iteration.nodes.check.output.ok }}</code> | in `until`: a step's result from this pass |

Compare with `==`, `!=`, `<`, `<=`, `>` and `>=`. Join with `and`, `or`, `not` and brackets.

```yaml
when: "{{ inputs.strict and nodes.tests.output.passed != true }}"
```

From outside a block, reach a step inside it by the ids down to it. A step in a switch case that did not run, or in a skipped block, reads as `skipped`. A block's own result is that of the last step it ran; a `parallel` has none.
