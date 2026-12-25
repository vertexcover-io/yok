# Proof that it works

Passing tests do not prove a feature works. In the `task` and `pr-fix` workflows, the `qa` step uses your app the way a person would, films it, and writes a proof report.

## What it does

1. Starts your app.
2. Goes through each thing the task promised, on the real screens.
3. Records a video of each flow, and marks every check passed or failed.
4. Looks for ways to break it.
5. Writes the proof report.

If something fails, yok fixes it and checks again, up to 4 rounds.

| Your app | What yok drives it with |
|---|---|
| a website | [agent-browser](https://www.npmjs.com/package/agent-browser), a real browser the agent controls |
| an iOS or Android app | [agent-device](https://www.npmjs.com/package/agent-device), on a simulator or device |
| no screen, such as an API | real requests, and a check of what was saved |

## Set it up

**1. Install the tools:**

```sh
brew install ffmpeg                                # on Ubuntu: sudo apt install ffmpeg
npm i -g agent-browser && agent-browser install    # websites
npm i -g agent-device@latest && agent-device doctor   # phone apps
```

**2. Tell yok how to start your app**, in `orchestrate.config.yaml`:

```yaml
environments:
  default: local
  entries:
    local:
      stackUp: docker compose up -d
      stackUrls: echo http://localhost:3000
      seed: npm run seed
      stackDown: docker compose down
```

Phones, several devices and every step are in [Config file](./config-file.md#environments).

**3. Check it:** `yok doctor --workflow task`.

## Read the report

![A proof report, with a list of scenarios and their results](./public/screenshots/proof.png)

Open the run's page, go to **Artifacts** and pick `proof-report.html`. It is written for people who have never seen the code. Each part is a question, such as "Can a customer sign in with a capital letter in their email?", with the steps, the checks and the video.

The pull request sums it up, and with [Slack](./team-chat.md) on, the report is posted in the run's thread.

| Result | What it means |
|---|---|
| `PASS` | everything promised was seen working |
| `PARTIAL` | it works, but something could not be checked. The report says what. |
| `FAIL` | something is broken |
| `BLOCKED` | yok could not test it, often because the app did not start. No pull request is opened. |

## Prove something on its own

In a Claude Code session in your project, type `/yok:qa` and say what to check. In Codex it is `$qa`.
