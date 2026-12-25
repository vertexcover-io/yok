# Follow your runs

A run keeps going whether you watch it or not. There are four ways to keep up with it.

| Way | Best for | Command |
|---|---|---|
| [In the browser](#in-the-browser) | seeing every run, and what needs you | `yok view` |
| [Inside the agent](#inside-the-agent) | watching it work, and talking to it | `yok attach RUN_NAME` |
| [From the command line](#from-the-command-line) | a quick check | `yok ls` |
| [In your team chat](#in-your-team-chat) | hearing from yok, without looking | none; set it up once |

## In the browser

```sh
yok view              # the dashboard: every run, from every project
yok view RUN_NAME     # one run
```

![The yok dashboard: a banner for a run that needs an answer, cards for the active runs, and a list of recent ones](./public/screenshots/dashboard.png)

It updates by itself, so you can leave it open. Click a run to see its steps, read its documents and [review them](./comment-and-approve.md).

- **To find a run,** press `/` and type part of its name, prompt or project.
- **To move to your terminal,** press a run's copy button, then paste. You get the right command for its state: attach, resume or retry.

## Inside the agent

Each run has a real session of your coding agent. Step into it with:

```sh
yok attach login-email-case
```

You see what you would see if you had started the agent yourself. Claude Code:

![A run inside Claude Code: the agent writes a test, and the bottom line shows the step and progress](./public/screenshots/terminal-claude.png)

Codex:

![The same run inside Codex](./public/screenshots/terminal-codex.png)

With Claude Code, the bottom line is yok's: the step it is on, how many are done, and how full the agent's memory is.

- **To talk to it,** type, as in any session.
- **To leave,** press `Ctrl-b`, then `d`. The run keeps going. Do not type `/exit`: that closes the agent.

The run's page has the same screen in its **Terminal** tab. The session closes when the run finishes; [`yok resume`](./life-of-a-run.md#resume-retry-stop-or-delete) opens it again.

## From the command line

```sh
yok ls
```

![The yok ls command, listing four runs with their status and steps](./public/screenshots/terminal-ls.png)

Narrow it down:

```sh
yok ls --status blocked           # waiting for something
yok ls --status running,blocked   # everything not finished
yok ls --project api              # one project
yok ls --all                      # not only the newest 20
yok ls --json                     # for a script
```

[What each status means](./life-of-a-run.md#the-five-statuses).

## In your team chat

Connect Slack once, and yok writes to you. Each run gets its own thread:

![A thread for one run: it started, asked a question, wanted an approval, and finished with a pull request](./public/screenshots/team-chat.png)

It mentions you when it needs you, and when a run finishes or fails. You answer in yok, not in Slack.

[How to set it up](./team-chat.md).

## When a run needs you

A `blocked` run is waiting. The dashboard says why:

| It says | Do this |
|---|---|
| a question | attach, and answer it |
| a usage limit | nothing; [yok carries on](./life-of-a-run.md#when-claude-hits-a-limit-or-an-error) when it resets |
| an API error | nothing at first; yok tries again by itself |
| it stopped making progress | attach, read the screen, and tell the agent what to do |

> [!NOTE]
> A run waiting for you to **approve** a design or plan shows as `running`, not `blocked`. [Your team chat](#in-your-team-chat) tells you about those too.
