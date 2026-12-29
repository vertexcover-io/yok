# Schedules

Have yok start a workflow by itself. People use this for work that is easy to forget:

| When | What |
|---|---|
| Monday morning | [update dependencies](#update-dependencies-every-week), and open a pull request |
| every weekday | [sum up yesterday's changes](#sum-up-yesterday-every-morning) |
| every night | [run the slow tests](#run-the-tests-every-night), and explain a failure |

Schedules run on Claude only, and only while the yok server is running. A laptop that sleeps at night misses its turns; a [shared server](./shared-server.md) does not.

## Add a time to a workflow

Any workflow becomes a scheduled one when you add a `trigger`:

```yaml
name: morning-digest
trigger:
  cron: "0 9 * * 1-5"          # 9:00, Monday to Friday
  timezone: Asia/Kolkata
```

| Key | What it sets |
|---|---|
| `cron` | when. Five parts: minute, hour, day, month, weekday. [Crontab.guru](https://crontab.guru) helps you write one. |
| `timezone` | default: the server's |
| `inputs` | what `yok run` would otherwise ask for, such as `prompt` |
| `permissionMode` | what [Claude may do](./coding-agents.md#permissions). Default: `auto`. |

## Turn it on

```sh
yok trigger add morning-digest
yok trigger fire morning-digest    # try it now
```

**It worked when** `yok trigger list` shows the next time it will run.

The **Automations** page in your browser shows the same list, with each schedule's last result. Press **Run now** there to try one.

Run `yok trigger add` again after you change `cron` or `timezone`. Other changes to the workflow apply by themselves.

## Update dependencies every week

This one is yok's own `quick` workflow with a time added. Copy [`quick.yaml`](https://github.com/vertexcover-io/yok/blob/main/workflows/quick.yaml) to `yok/workflows/dependency-updates.yaml`, change its `name`, and add the `trigger`:

```yaml
name: dependency-updates
trigger:
  cron: "0 6 * * 1"            # 6:00 on Mondays
  timezone: Asia/Kolkata
  inputs:
    prompt: >-
      Update our dependencies to their newest minor and patch versions.
      Leave major versions alone, and list them in the pull request.
```

You find a pull request waiting on Monday morning. The run [stays on it](./life-of-a-run.md#while-it-waits-for-the-merge) until you merge it. Any other workflow yok ships can be scheduled the same way.

## Sum up yesterday every morning

```yaml
name: morning-digest
description: Every weekday morning, sum up the latest changes in a short note.
trigger:
  cron: "0 9 * * 1-5"
  timezone: Asia/Kolkata
tiers:
  default: fast
nodes:
  - id: changes
    type: exec
    runtime: sh
    script: |
      since="1 day ago"
      if [ "$(date +%u)" = 1 ]; then since="3 days ago"; fi   # Monday covers the weekend
      git log --since="$since" --format="%h %an: %s"
    input: {}

  - id: digest
    type: agent
    prompt: >-
      Sum up these changes for the team in under 150 words, grouped by what they
      mean for users. Write it to .yok/RUN_NAME/artifacts/digest.md, where
      RUN_NAME is the run's name. Change no code.
    input:
      changes: "{{ nodes.changes.output }}"
```

The digest is a document on the run's page.

## Run the tests every night

```yaml
name: nightly-tests
description: Every night, run the full test suite. Explain it only when it fails.
trigger:
  cron: "0 2 * * *"            # 2:00 every night
  timezone: Asia/Kolkata
tiers:
  default: fast
nodes:
  - id: tests
    type: exec
    runtime: sh
    script: |
      if npm test > .yok/nightly.log 2>&1; then echo '{"passed": true}'; else echo '{"passed": false}'; fi
    output: { zodSchema: Json }
    input: {}

  - id: explain
    type: agent
    tier: deep
    when: "{{ nodes.tests.output.passed == false }}"
    prompt: >-
      Read .yok/nightly.log. Say which tests failed and the likely cause, in
      .yok/RUN_NAME/artifacts/report.md, where RUN_NAME is the run's name.
      Change no code.
    input: {}
```

On a good night the `explain` step is skipped, so the run costs little. On a server, put `npm ci &&` before `npm test`, so new dependencies are installed.

## Good to know

- **Nobody is asked anything.** Designs and plans are [approved automatically](./unattended-runs.md), and a run that needs a person fails. A check that keeps failing on its pull request is left, and named there.
- **It skips a turn** when the last run is still going. A run that only waits for its merge does not count.
- **After a sleep,** only the latest missed turn runs, and none that is over 6 hours late.
- `yok trigger log morning-digest` shows the last 20 turns, and why any was skipped or failed.
- `yok trigger rm morning-digest` turns it off.
