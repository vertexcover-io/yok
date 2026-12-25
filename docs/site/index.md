---
layout: home
hero:
  text: Software factories for high-performance teams
  tagline: yok is an AI workflow builder. Turn every kind of work your team does into a line of stages, and run it with Claude Code or Codex on your own machines.
  actions:
    - theme: brand
      text: Get started
      link: /getting-started
    - theme: alt
      text: View on GitHub
      link: https://github.com/vertexcover-io/yok
---

<script setup>
import FactoryFloor from "../.vitepress/theme/FactoryFloor.vue";
</script>

## One factory, many lines

Start with the lines yok ships. Change them, or build your own.

<FactoryFloor />

<div class="split">
<div>

## Build the line

A workflow is a YAML file. Most nodes are stages, and one stage's output feeds the next.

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

- **Every stage has a contract:** what it takes, what it must return, and the checks it has to pass.
- **Every step is on record.** Every start, finish and rejection is in the run's event log.
- **You step in where it counts.** On a feature, you approve the design and the plan, then walk away.

</div>
<div>

## Run it as a team

Put yok on a server, and everyone works from the same factory floor.

- **Start work from anywhere:** the terminal, Slack, a GitHub pull request comment, or a schedule.
- **See every run in one place,** live, with who started it and what needs a person.
- **Keep it yours.** Your server, your agent accounts, your workflows in your repo.

</div>
</div>
