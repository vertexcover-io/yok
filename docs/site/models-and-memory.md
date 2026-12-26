# Models and memory

A run does not live inside the agent. Its work is in [documents](./what-counts-as-done.md#what-a-step-hands-in), and its history is in [the record](./run-record.md). So yok can do two things to the agent in the middle of a run that would lose work anywhere else: change its model, and clear its memory.

Both decide how well an agent works, and what it costs.

## Tiers: the right model for each step

A tier is a nickname for a model. yok ships two:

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

You can add tiers of your own, and pick one for any step with `tier:` in the [workflow](./workflow-file.md#agent). yok looks in this order: the step in the workflow, then the skill, then the run's default, which is `deep` unless you change it.

When the next step asks for another model, yok restarts the agent on that model, in the same conversation.

[The models behind each tier, for each agent](./config-file.md#models-and-tiers).

## Context: keeping the agent's memory clear

An agent remembers everything in its session. After an hour of work, that is a lot of old detail. It gets slower, costs more, and starts to miss things.

yok has three ways to keep it clear:

| Way | What happens | Where |
|---|---|---|
| **Compact** | the conversation is shortened to what matters | a `context` step with `action: compact` |
| **New session** | the agent starts fresh | a `context` step with `action: new` |
| **Helper agent** | a step runs in a separate agent, on its own tier's model, and only its result comes back | `mode: subagent` on the step |

After a compact or a new session, the agent is told to carry on with the run. The engine then gives it the next step, with that step's input and the documents it needs. What the agent forgot was never what the run depended on.

In the `task` workflow, for example, yok compacts after planning. The agent starts building with the approved plan, not with an hour of discussion about it.

```yaml
- id: compact-after-planning
  type: context
  action: compact
  prompt: Keep the approved plan, the workspace path and the run name.
```

`prompt` says what to keep. A `new` step takes no `prompt`, because nothing is kept.

With Claude Code, the bottom line of [the agent's terminal](./follow-your-runs.md#inside-the-agent) shows how full the memory is. To see what a run cost, open **Sessions** on its page.

## What each agent can do

| | Claude | Codex | Pi |
|---|---|---|---|
| Change model between steps | yes | no. It uses the default tier from start to finish. | yes, once you [set its tiers](./coding-agents.md#set-its-models) |
| Compact, or start a new session | yes | no. It skips the step and carries on. | yes |
| Helper agents | yes | no. The step runs in the main conversation. | yes |

**Next:** what a run runs as, what it writes, and what it may reach. [What a run can touch](./what-a-run-can-touch.md).
