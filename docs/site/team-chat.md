# Team chat

yok can send notifications about your runs to your team's chat, and take commands from it. Slack is the one it supports today.

## Get notifications

**1. Create a Slack app** at [api.slack.com/apps](https://api.slack.com/apps). Give its bot the scopes `chat:write` and `files:write`, install it, and invite it to your channel.

**2. Put three values in `.env`:**

```sh
SLACK_BOT_TOKEN=xoxb-…
SLACK_CHANNEL_ID=C0123456789
SLACK_MEMBER_ID=U0123456789    # you, so yok can mention you
```

Without `SLACK_MEMBER_ID`, messages arrive but nobody is mentioned.

**3. Turn it on** in `orchestrate.config.yaml`:

```yaml
notifier: { type: slack }
```

**4. Check it:** `yok doctor`. The `notifier` row says `slack on`. On your own computer, the **Integrations** page in your browser then says Slack is connected.

> [!IMPORTANT]
> With this on and a key missing, runs refuse to start. Everyone who starts runs needs the keys. To turn it off, set `notifier: { enabled: false }`.

## What you get

Each run has one thread.

| Message | Mentions you |
|---|---|
| the run started, finished or failed | yes |
| a question, or something to approve | yes |
| a question yok [answered because nobody did](./unattended-runs.md#don-t-let-a-question-hold-up-the-night) | no |
| the agent stopped or got stuck | yes |
| waiting for a usage limit | yes |
| a step started or finished, with a summary | no |

The files a step makes, such as the plan and the proof report, are posted in the thread too. You answer and approve in yok, not in Slack, on the [run's page](./follow-your-runs.md#answer-the-agent-s-question) or in its terminal.

To keep a step out of the thread, set `notify: false` on it in the [workflow](./workflow-file.md).

## Start runs from Slack

With a [shared server](./shared-server.md), your team can also start runs by writing to `@yok`. See [Runs from Slack](./runs-from-slack.md).
