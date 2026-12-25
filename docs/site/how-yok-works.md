# The big picture

Coding agents are fast. Left alone, they skip the design, the tests and the proof. yok fixes the order of work: the agent does each step, and yok decides which step comes next and checks the result.

```
yok run task --prompt "…"
        │
        ▼
    workflow ──► design ──► plan ──► build ──► review ──► pull request
    a YAML file     each step: the agent does it, yok checks it
```

## The words you need

| Word | What it means |
|---|---|
| **Workflow** | A YAML file that lists the steps and their order. yok ships several, and you can write your own. |
| **Node** | One step in a workflow. Most give work to the agent. Others run a script, repeat steps or choose between them. |
| **Skill** | A folder with a `SKILL.md`: written instructions for the agent. |
| **Stage** | A skill used as a step in a workflow. `design`, `implement` and `qa` are stages. |
| **Run** | One go of a workflow, on one task. |
| **Artifact** | A document a step writes for you or for later steps, such as `design.md` or `plan.md`. |
| **Verifier** | A check yok runs on a step's work before accepting it. |
| **Tier** | A nickname for a model. `fast` is cheaper; `deep` thinks harder. |
| **Policy** | A rule for a whole run, such as "do not ask me questions". |

## What happens when you start a run

1. **`yok run` starts the yok server**, a small program on your machine, if it is not running.
2. **The server checks everything is ready.** If a tool or key is missing, the run does not start, and yok names the fix.
3. **It opens your agent in a terminal** that stays alive in the background.
4. **The agent asks yok for the next step**, does it, and hands back the result.
5. **yok checks the result.** Work that fails a check goes back to the agent. After three refusals, the step fails.
6. This repeats until the workflow ends.

The agent never decides what comes next. That is why it cannot skip the review.

## Where things live

| Path | What | In git? |
|---|---|---|
| `orchestrate.config.yaml` | your project's settings | yes |
| `docs/learnings/` | rules from past corrections | yes |
| `.env` | keys | **no** |
| `.yok/RUN_NAME/` | what a run wrote | no |
| `.worktrees/` | each run's copy of the code | no |
| `~/.yok/` | yok's database, settings and server log | outside your repository |

## Go deeper

- [Life of a run](./life-of-a-run.md): what can happen between start and finish
- [Architecture](./architecture.md): the parts and how they talk
- [The contributor guide](https://github.com/vertexcover-io/yok/blob/main/docs/guide/README.md): how yok is built
