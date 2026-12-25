# Run without watching

To start a run and walk away for good, turn questions off:

```sh
yok run task --interaction false --no-attach --prompt "…"
```

Runs from [Slack](./team-chat.md), a [pull request comment](./git-providers.md#start-a-run-from-a-pull-request-comment), a [schedule](./schedules.md) or a [shared server](./shared-server.md) are like this already.

## What changes

- **Designs and plans are approved automatically.** You first see the work in the pull request.
- **The agent decides small things itself,** and writes down what it assumed.
- **It does not guess at big things.** If only a person can decide, such as a security trade-off, the run stops.

| Where it stops | What you see | What to do |
|---|---|---|
| review, QA or fix, on Claude | `blocked`, with one question | answer it in the **Terminal** tab |
| any other step | `failed`, with the questions listed | settle them, then `yok retry RUN_NAME --answered` |

## Make it go well

- Say more in the prompt. Nobody will be asked.
- Use a workflow that fits. `quick` rarely asks anything.
- Turn on [notifications](./team-chat.md), so you hear when it stops.
- Keep Claude in [auto mode](./coding-agents.md#permissions), or it may stop to ask permission.

## Policies

Turning questions off is a *policy*: a rule for a whole run. There are two.

| Policy | Default | What it controls |
|---|---|---|
| `interaction` | on | may the agent ask you things? |
| `learning` | on | may yok suggest [learnings](./project-rules.md#learnings)? |

Set one for every run in the [config file](./config-file.md#policies), for one workflow in its own `policies`, or for one run with `--interaction false`. The command wins over the workflow, and the workflow over the config.
