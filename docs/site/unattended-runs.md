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
| review, QA or fix, except on Codex or a [schedule](./schedules.md) | `blocked`, with its question | answer it on the run's page, in **Overview** or in the **Terminal** tab, or [set a time limit](#don-t-let-a-question-hold-up-the-night) |
| any other step | `failed`, with the questions listed | settle them, then `yok retry RUN_NAME --answered` |

A check that failed three times in a row on the waiting pull request is such a question. On Codex or a schedule, the run leaves the check, says so on the pull request, and goes on waiting.

## Don't let a question hold up the night

A question waits until somebody answers it. To let the run go on without you, give questions a time limit in minutes:

```sh
yok run task --interaction false --question-timeout 30 --prompt "…"
```

When nobody has answered after 30 minutes, yok tells the agent so. The agent takes the option it recommended if that is safe and can be undone, and the safest option if not. It writes down what it assumed. This is never permission for anything, such as a force push.

- **You can still answer first,** in the terminal or on the run's page. The question says when yok will reply. After that, **Activity** and Slack say "Auto-answered after 30 min".
- **It works with questions on or off.** With `--interaction false`, it covers the one question a review, QA or fix step may ask.
- **Designs and plans still wait for your approval,** unless you turn questions off.
- **It works with Claude only.** Codex and Pi keep waiting. So do Claude's own permission prompts.
- **If your computer sleeps past the limit,** the reply goes out when it wakes.

The limit can be up to 1440 minutes, a day. The default, 0, waits for ever.

## Make it go well

- Say more in the prompt. Nobody will be asked.
- Use a workflow that fits. `quick` rarely asks anything.
- Turn on [notifications](./team-chat.md), so you hear when it stops.
- Keep Claude in [auto mode](./coding-agents.md#permissions), or it may stop to ask permission.

## Set it for good

A flag covers one run. For every run, put it in the config. For one workflow, put the same lines in the workflow file:

```yaml
policies:
  interaction: false
  questionTimeout: 30
```

These are *policies*: rules for a whole run. [All policies, and which one wins](./config-file.md#policies).
