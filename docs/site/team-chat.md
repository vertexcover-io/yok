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

**4. Check it:** `yok doctor`. The `notifier` row says `slack on`.

> [!IMPORTANT]
> With this on and a key missing, runs refuse to start. Everyone who starts runs needs the keys. To turn it off, set `notifier: { enabled: false }`.

## What you get

Each run has one thread.

| Message | Mentions you |
|---|---|
| the run started, finished or failed | yes |
| a question, or something to approve | yes |
| the agent stopped or got stuck | yes |
| waiting for a usage limit | yes |
| a step started or finished, with a summary | no |

The files a step makes, such as the plan and the proof report, are posted in the thread too. You answer and approve in yok, not in Slack: use the run's page or its terminal.

To keep a step out of the thread, set `notify: false` on it in the [workflow](./workflow-file.md).

## Start runs from Slack

This needs a [shared server](./shared-server.md), because Slack must be able to reach it.

**1.** In your Slack app, turn on **Event Subscriptions**. Set the request URL to `https://yok.example.com/api/hooks/slack`, with your own domain, and subscribe to the bot event `app_mention`.

**2.** Create a private channel for the people allowed to use yok, and invite the app.

**3.** On the server, add to `~/.yok/.env`:

```sh
SLACK_SIGNING_SECRET=…             # on the app's Basic Information page
SLACK_BOT_TOKEN=xoxb-…
SLACK_COMMAND_CHANNEL=C0123456789  # the only channel yok answers in
```

**4.** In the channel, type `@yok help`. Each person types `@yok login` once.

Then:

```
@yok run quick --project web --prompt "Fix the typo in the footer"
@yok ls
@yok run status fix-footer-typo
```

These runs [ask no questions](./run-unattended.md), and post their updates under your message.
