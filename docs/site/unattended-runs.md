# Unattended runs

To start a run and walk away for good, turn questions off:

```sh
yok run task --interaction false --no-attach --prompt "…"
```

Runs from [Slack](./team-chat.md), a [pull request comment](./git-providers.md#start-a-run-from-a-pull-request-comment), a [schedule](./schedules.md) or `yok --remote` on a [shared server](./shared-server.md) are like this already. To start one in your browser, clear **Ask me questions along the way** on **Home**.

## What changes

- **Designs and plans are approved automatically.** You first see the work in the pull request.
- **Comments on the pull request are, too.** While the run [waits for its merge](./life-of-a-run.md#while-it-waits-for-the-merge), the agent makes the changes people ask for there, or start on the run's page, and answers them, with no draft for you to approve.
- **You can still talk to it.** Only the agent stops asking. It takes your questions and comments on [the run's page](./comment-and-approve.md) at any time.
- **The agent decides small things itself,** and writes down what it assumed.
- **It does not guess at big things.** If only a person can decide, such as a security trade-off, the run stops.

| Where it stops | What you see | What to do |
|---|---|---|
| review, QA or fix, except on Codex or a [schedule](./schedules.md) | `blocked`, with its question | answer it on the run's page, in **Overview** or in the **Terminal** tab |
| any other step | `failed`, with the questions listed | settle them, then `yok retry RUN_NAME --answered` |

A check that failed three times in a row on the waiting pull request is such a question. On Codex or a schedule, the run leaves the check, says so on the pull request, and goes on waiting.

## Make it go well

- Say more in the prompt. Nobody will be asked.
- Use a workflow that fits. `quick` rarely asks anything.
- Turn on [notifications](./team-chat.md), so you hear when it stops.
- Keep Claude in [auto mode](./coding-agents.md#permissions), or it may stop to ask permission.

## Turn questions off for good

`--interaction false` covers one run. For every run, put it in the config. For one workflow, put the same lines in the workflow file:

```yaml
policies:
  interaction: false
```

This is a *policy*: a rule for a whole run. [All policies, and which one wins](./config-file.md#policies).
