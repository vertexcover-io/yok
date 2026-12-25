# Runs from Slack

Start a run by writing to `@yok` in a channel:

```
@yok run quick --project web --prompt "Fix the typo in the footer"
```

This needs a [shared server](./shared-server.md), because Slack must be able to reach it.

## Set it up

**1. Create the Slack app,** or use the one you made for [notifications](./team-chat.md#get-notifications). Its bot needs the scopes `app_mentions:read`, `chat:write` and `files:write`.

**2. Point Slack at your server.** In the app, turn on **Event Subscriptions**. Set the request URL to `https://yok.example.com/api/hooks/slack`, with your own domain, and subscribe to the bot event `app_mention`.

**3. Create a private channel** for the people allowed to use yok, and invite the app. yok answers in this channel only.

**4. Give the server the keys.** On the server, write `~/.yok/secrets.env`:

```sh
SLACK_SIGNING_SECRET=…             # on the app's Basic Information page
SLACK_BOT_TOKEN=xoxb-…
SLACK_COMMAND_CHANNEL=C0123456789  # the channel from step 3
SLACK_CHANNEL_ID=C0123456789       # where runs started elsewhere post
```

The service in [Set up a server](./shared-server.md#set-it-up) loads this file. Restart it with `systemctl --user restart yok`.

> [!WARNING]
> Keep these out of `~/.yok/.env`. yok could answer you, but the runs it starts would not get the keys. Do not make the service load `~/.yok/.env` either: it holds the server's own secrets, and every agent would see them.

**5. Turn notifications on** in each project's `orchestrate.config.yaml`, so runs post their progress under your message:

```yaml
notifier: { type: slack }
```

**6. Add your projects,** if they are not on the server yet:

```
@yok project add web --git https://github.com/acme/web.git
```

## Each person, once

1. In the channel, type `@yok login` and follow the link.
2. On the page `/settings` of your server, press **Connect GitHub**.

Do not skip the second one. A run from Slack pushes and opens pull requests **as the person who started it**, and stops at that step if their GitHub is not connected.

**It worked when** `@yok whoami` shows your GitHub login.

## What you can type

| Write | To |
|---|---|
| `@yok run WORKFLOW --project NAME --prompt "…"` | start a run |
| `@yok ls` | list runs |
| `@yok run status RUN` | see one run |
| `@yok project list` | list projects |
| `@yok trigger list` | list [schedules](./schedules.md) |
| `@yok help` | see everything |

Runs from Slack [ask no questions](./unattended-runs.md).
