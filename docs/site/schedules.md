# Schedules

A workflow can start by itself, such as every weekday at 9. Schedules run on Claude only, and only while the yok server is running, so a [shared server](./shared-server.md) suits them better than a laptop.

## 1. Add a trigger to the workflow

```yaml
name: test-health
agent: claude
trigger:
  cron: "0 9 * * 1-5"          # 9:00, Monday to Friday
  timezone: Asia/Kolkata
  inputs:
    prompt: "Find the slowest and flakiest tests and list them"
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: look
    type: agent
    prompt: Do what the input asks. Write what you find to .yok/RUN_NAME/artifacts/report.md, where RUN_NAME is the run's name. Change no code.
    input:
      task: "{{ inputs.prompt }}"
```

| Key | What it sets |
|---|---|
| `cron` | when. Five parts: minute, hour, day, month, weekday. [Crontab.guru](https://crontab.guru) helps you write one. |
| `timezone` | default: the server's |
| `inputs` | what `yok run` would otherwise ask for |
| `permissionMode` | what [Claude may do](./coding-agents.md#permissions). Default: `auto`. |

## 2. Turn it on

```sh
yok trigger add test-health
yok trigger fire test-health    # try it now
```

**It worked when** `yok trigger list` shows the next time it will run.

Run `yok trigger add` again after you change `cron` or `timezone`. Other changes to the workflow apply by themselves.

## Good to know

- **Nobody is asked anything.** Designs and plans are [approved automatically](./unattended-runs.md), and a run that needs a person fails.
- **It skips a turn** when the last run is still going.
- **After a sleep,** only the latest missed turn runs, and none that is over 6 hours late.
- `yok trigger log test-health` shows the last 20 turns, and why any was skipped or failed.
- `yok trigger rm test-health` turns it off.
