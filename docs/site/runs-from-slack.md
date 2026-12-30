# Runs from Slack

Write to `@yok` in a channel, and it starts a run. Its progress and its pull request come back in the thread.

![A Slack thread: Ana asks yok to fix a typo, yok starts a run, reports each step, and ends with a pull request](./public/screenshots/slack-run.png)

Is yok in your Slack already? Start with [your first time](#your-first-time). If not, one person has to [set it up](#set-it-up).

## Your first time

yok works as you, so it needs to know who you are:

1. In yok's channel, type `@yok login` and open the link it gives you.
2. On your server's **Integrations** page, press **Connect** beside GitHub, unless it says you are connected. Without this, your runs stop when they try to push.

**It worked when** `@yok whoami` shows your GitHub login.

## Start a run

```
@yok run quick --project web --prompt "Fix the typo in the footer"
```

You always name the [workflow](./start-a-run.md#pick-a-workflow), the project and the prompt. The pull request is opened under your name.

The run [asks no questions](./unattended-runs.md), so say everything it needs in the prompt. yok mentions you when it finishes, or when it needs you. You answer on the run's page, not in Slack.

## Other things to type

| Write | To |
|---|---|
| `@yok ls` | list runs |
| `@yok run status RUN` | see how one run is doing |
| `@yok project list` | see the projects you can use |
| `@yok trigger list` | see the [schedules](./schedules.md) |
| `@yok help` | see every command |

## Set it up

One person does this, once. You need a [server](./shared-server.md), because Slack has to be able to reach yok. Keep to this order: Slack checks your server in step 4, and it can answer only after step 3.

**1. Create the Slack app.** At [api.slack.com/apps](https://api.slack.com/apps), choose **Create New App**, then **From a manifest**, and paste this:

```yaml
display_information:
  name: yok
features:
  bot_user:
    display_name: yok
oauth_config:
  scopes:
    bot: [app_mentions:read, chat:write, files:write]
```

Install it to your workspace. If you already made an app for [notifications](./team-chat.md), use that one, and add the scope `app_mentions:read`.

**2. Create a private channel,** and invite the app and the people who may use yok. yok answers in this channel only.

**3. Give the server the keys.** On the server, write `~/.yok/secrets.env`, then run `systemctl --user restart yok`:

```sh
SLACK_SIGNING_SECRET=…             # the app's Basic Information page
SLACK_BOT_TOKEN=xoxb-…             # the app's OAuth & Permissions page
SLACK_COMMAND_CHANNEL=C0123456789  # the channel from step 2
SLACK_CHANNEL_ID=C0123456789       # where runs started elsewhere post
```

Use this file, not `~/.yok/.env`. Runs need these keys too, and they never see `.env`, which holds the server's own secrets.

**4. Connect Slack to the server.** In the app, turn on **Event Subscriptions**. Set the request URL to `https://yok.example.com/api/hooks/slack`, with your own domain. When Slack says **Verified**, add the bot event `app_mention` and save. If Slack asks you to reinstall the app, do.

**5. Turn on updates.** In each project's `orchestrate.config.yaml`, so its runs report in the thread:

```yaml
notifier: { type: slack }
```

**6. Add your projects.** Link yourself first, as in [your first time](#your-first-time). Then, in the channel:

```
@yok project add web --git https://github.com/acme/web.git
```

**It worked when** `@yok project list` shows it.

## When it does not work

| What you see | Do this |
|---|---|
| Slack cannot verify the URL | check `SLACK_SIGNING_SECRET`, and that you restarted yok after adding it |
| yok does not answer | write in the channel from step 2, and check that the app is in it |
| it only runs commands for people signed in | `@yok login` |
| GitHub is not connected | press **Connect** beside GitHub on the **Integrations** page |
| the project's notifier is off | do step 5, and push it: the server uses the config in your repository |
| `BLOCKED`, with a row about the notifier | a key from step 3 is missing |
