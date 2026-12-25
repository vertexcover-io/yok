---
layout: home
hero:
  text: Build your own software factory
  tagline: yok is an AI workflow builder. Chain stages into a line, and its harness runs Claude Code or Codex through every one, from ticket to pull request.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: View on GitHub
      link: https://github.com/vertexcover-io/yok
---

<script setup>
import FactoryLine from "../.vitepress/theme/FactoryLine.vue";
</script>

<FactoryLine />

<div class="split">
<div>

## Build the line

A workflow is a YAML file. Each node is a stage, and one stage's output feeds the next.

- **Use the stages yok ships,** or turn any skill into your own.
- **Loop** until the work passes, **switch** on a result, or run your own **script**.
- **Pick the model** for each stage: a strong one to design, a cheaper one for simple jobs.

</div>
<div>

```yaml
# my-flow.yaml
name: my-flow
inputs:
  prompt: { type: string, required: true }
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
```

</div>
</div>

<div class="split">
<div>

## The harness runs it

The model does the work. Code decides what comes next, so a long run doesn't lose its way.

- **Every stage has a contract.** It can't finish until its checks pass.
- **Every step is on record.** Read what happened in the event log, not in a transcript.
- **You step in where it counts.** Approve the design and the plan, then walk away.

</div>
<div>

## Or start with a ready-made line

| Workflow | Makes |
|---|---|
| `task` | a feature, designed, reviewed and proven |
| `quick` | a small change, built and reviewed |
| `regression` | tests for a flow that already works |
| `pr-fix` | fixes for a pull request's review comments |
| `skill` | a new agent skill, checked against a rubric |

</div>
</div>
