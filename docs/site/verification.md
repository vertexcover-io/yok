# Verification

Passing tests do not prove a feature works. In the `task` and `pr-fix` workflows, and in `quick` when you add `--input qa=true`, the `qa` step uses your app the way a person would, films it, and writes a proof report.

## What it does

1. Starts your app.
2. Goes through each thing the task promised, on the real screens.
3. Records a video of each flow, and marks every check passed or failed.
4. Looks for ways to break it.
5. Writes the proof report.

If something fails, yok fixes it and checks again, up to 4 rounds. If it still fails after that, the run goes on. `task`, `quick` and `co-design` open a pull request that says `FAIL`; `pr-fix` opens none, and says in its reply on the open one that the change is not verified. The bugs are in the report.

| Your app | What yok drives it with |
|---|---|
| a website | [agent-browser](https://www.npmjs.com/package/agent-browser), a real browser the agent controls |
| an iOS or Android app | [agent-device](https://www.npmjs.com/package/agent-device), on a simulator or device |
| no screen, such as an API | real requests, and a check of what was saved |

## Read the report

![A proof report: the list of checks, and for one of them its steps, video and screenshots](./public/screenshots/proof.png)

Open the run's page, go to **Artifacts** and pick `proof-report.html`. It is written for people who have never seen the code. Each entry is one thing the feature should do, with the steps, the checks, and the video or screenshots.

Play the video, or open the screenshots, to see it happen.

**Read the ones marked `NOT VERIFIED` first.** yok could not check them, so you should.

The pull request, or the reply on it, sums it up, and with [notifications](./team-chat.md) on, the report is posted in the run's thread.

| Result | What it means |
|---|---|
| `PASS` | everything promised was seen working |
| `PARTIAL` | what was checked works, but something could not be checked. The report says what. |
| `FAIL` | something is broken |
| `BLOCKED` | yok could not test it at all, often because the app did not start. There is no report; the run's page and the pull request say why. |

## Set it up

**1. Install the tools:**

| For | Run |
|---|---|
| video, always needed | `brew install ffmpeg`, or `sudo apt install ffmpeg` on Ubuntu |
| websites | `npm i -g agent-browser && agent-browser install` |
| phone apps | `npm i -g agent-device && agent-device doctor` |

`yok init` offers to install what is missing.

**2. Tell yok how to start your app.** `yok init` asks you this too. In `orchestrate.config.yaml`:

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

| Step | What it does |
|---|---|
| `stackUp` | starts the app |
| `stackUrls` | prints its address |
| `seed` | adds test data, such as a user to sign in with |
| `stackDown` | stops it again |

Phones, several devices and every step are in [Config file](./config-file.md#environments).

**3. Check it:** `yok doctor --workflow task`.

## Prove something on its own

In a Claude Code session in your project, type `/yok:qa` and say what to check. In Codex it is `$qa`.
