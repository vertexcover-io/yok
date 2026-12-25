# Tiers and context

Two things decide how well an agent works, and what it costs: which model it runs on, and how full its memory is. yok manages both, step by step.

## Tiers: the right model for each step

A tier is a nickname for a model. yok has two:

| Tier | For | On Claude |
|---|---|---|
| `deep` | hard thinking: design, planning, review | Opus, at high effort |
| `fast` | simple jobs: fetching a ticket, making a branch | Sonnet |

Each step asks for a tier, not a model. When a better model comes out, you change one line, and every step that uses that tier gets it:

```yaml
# orchestrate.config.yaml
agents:
  claude:
    tiers:
      models:
        deep: { model: claude-opus-5-6, effort: high }
```

You can add tiers of your own, and pick one for any step with `tier:` in the [workflow](./workflow-file.md#agent). yok looks in this order: the step in the workflow, then the skill, then the run's default.

When the next step needs another model, yok switches and keeps the conversation. Codex cannot switch, so it uses the default tier from start to finish.

## Context: keeping the agent's memory clear

An agent remembers everything in its session. After an hour of work, that is a lot of old detail. It gets slower, costs more, and starts to miss things.

yok has three ways to keep it clear:

| Way | What happens | Where |
|---|---|---|
| **Compact** | the conversation is shortened to what matters | a `context` step with `action: compact` |
| **New session** | the agent starts fresh | a `context` step with `action: new` |
| **Helper agent** | a step runs in a separate agent, and only its result comes back | `mode: subagent` on the step |

Nothing important is lost, because steps pass their work on in [documents](./artifacts-and-verifiers.md), not in the agent's memory.

In the `task` workflow, for example, yok compacts after planning. The agent starts building with the approved plan, not with an hour of discussion about it.

```yaml
- id: compact-after-planning
  type: context
  action: compact
  prompt: Keep the approved plan, the workspace path and the run name.
```

`prompt` says what to keep. Codex cannot compact this way, so it skips these steps.
