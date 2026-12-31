# Config file

`orchestrate.config.yaml`, at the root of your repository, tells yok how your project is built and tested. `.yml` and `.json` work too. Keep exactly one.

An unknown key is an error, so a typo never passes silently. Check the file with `yok doctor`. A run keeps the settings it started with, even if you edit the file while it runs.

## A small example

```yaml
version: 2
baseline: npm run check          # one command that checks the whole repo
workspace:
  baseBranch: main               # new branches start here
  setup: npm ci                  # runs in every fresh copy of the code
packages:
  app:
    path: .
    commands:
      typecheck: npm run typecheck
      lint: npm run lint
      testAll: npm test
      testFile: npx vitest run {FILE}   # yok puts one test file here
```

## All keys

| Key | What it sets |
|---|---|
| `version` | always `2`. Required. |
| [`packages`](#packages) | the parts of your repo and their commands |
| `baseline` | one command that checks the whole repo. Its result shows later steps what was already broken. |
| [`workspace`](#workspace) | how each run's copy of the code is made |
| [`environments`](#environments) | how to start your app, so yok can test it |
| `workflowPath` | the folder of [your own workflows](./create-a-workflow.md) |
| [`extensions`](./extend.md) | your changes to yok's steps |
| [`subscribers`](./subscribers.md) | your code, run when something happens |
| [`agents`](#models-and-tiers) | which models to use |
| [`policies`](#policies) | rules for every run |
| [`gitHost`](#git-host) | `github` (the default) or `bitbucket` |
| [`pullRequest`](#pull-requests) | how yok watches a pull request that waits for its merge |
| [`notifier`](#notifications) | notifications in [your team chat](./team-chat.md) |
| [`env`, `envFile`](#environment-variables) | variables for the agent |
| [`systemPrompt`](./agent-settings.md#change-the-system-prompt) | standing instructions for the agent |
| [`mcpServers`](./agent-settings.md#give-the-agent-mcp-servers) | extra tools for the agent |
| `doctor` | your own check command, added to `yok doctor` |
| `samskara` | `{ enabled: true }` uploads each step's documents to Samskara |
| `eventHandlers` | functions that store your own values in a run's state |

## packages

```yaml
packages:
  api:
    path: services/api
    description: The public REST API
    timeoutSeconds: 600
    commands:
      typecheck: npm run typecheck
      lint: npm run lint
      testAll: npm test
      testFile: npx vitest run {FILE}
      build: null
    testTypes:
      e2e: ["e2e/**/*.spec.ts"]
```

| Key | What it sets |
|---|---|
| `path` | the folder, from the repository root. `.` is the root itself. Required. |
| `description` | one line that tells the agent what the package is |
| `runner` | the tool that runs its commands, such as `npm` |
| `timeoutSeconds` | how long a command may run. Default 300. |
| `commands` | `bootstrap`, `typecheck`, `lint`, `testAll`, `testFile`, `build`, or names of your own |
| `testTypes` | which files are `integration` or `e2e` tests, when `testAll` runs every kind |

In `testFile`, yok puts the test's path where `{FILE}` is. Write `null` for a command the package does not have.

A command can also be an object:

```yaml
      testAll: { command: npm test, cwd: services/api, timeoutSeconds: 900 }
```

## workspace

```yaml
workspace:
  layout: mono
  path: .worktrees/{{ branch }}
  baseBranch: main
  setup: npm ci
```

| Key | What it sets |
|---|---|
| `layout` | `mono`: one repository (the default). `multi`: a folder holding several; a run gets a copy of each one the task touches. |
| `path` | where the copy goes. <code v-pre>{{ branch }}</code> is the only placeholder. |
| `baseBranch` | what new branches start from. Default: origin's default branch. |
| `setup` | runs in each new copy, such as installing dependencies |
| `teardown` | runs when the copy is removed |

## environments

Tells the QA step how to start and stop your app.

```yaml
environments:
  default: local
  entries:
    local:
      stackUp: docker compose up -d
      stackUrls: echo http://localhost:3000
      seed: npm run seed
      stackDown: docker compose down
    ios:
      platform: ios
      app: com.acme.shop
      devices: ["iPhone 17", "iPhone SE (3rd generation)"]
      stackUp: ./scripts/run-ios.sh "{DEVICE}"
```

`platform` is `web` (the default), `ios` or `android`. A phone entry needs `app`, the app's id. With several `devices`, the first gets the main test and the others repeat it.

Steps are optional: `stackStatus`, `stackUp`, `stackWait`, `stackUrls`, `servicePort`, `seed`, `auth`, `stackDown`.

Pick another entry for one run with `--input environment=ios`.

## Models and tiers

A tier is a nickname for a model. Steps ask for a nickname, so you change a model in one place.

| Tier | Claude | Codex |
|---|---|---|
| `fast` | `claude-sonnet-5-6` | `gpt-6-luna` |
| `deep` (the default) | `claude-opus-5-6`, high effort | `gpt-6.2-sol`, high effort |

```yaml
agents:
  claude:
    tiers:
      default: deep
      models:
        deep: { model: claude-opus-5-6, effort: high }
```

`effort` is `low`, `medium`, `high` or `max`. A workflow can set its own `tiers`, which win over these. Pi has no built-in tiers.

## Policies

Rules for a whole run.

| Policy | Default | What it does |
|---|---|---|
| `interaction` | `true` | When `false`, the agent decides for itself; you can still ask it anything on the run's page. Designs and plans are approved automatically. A step that truly needs a person fails the run, except in review, QA and fix steps, which may ask one question and wait. On Codex and in scheduled runs they fail too. |
| `learning` | `true` | When `false`, yok suggests no learnings. |
| `questionTimeout` | `0` | How many minutes a question waits for you, up to `1440` (a day). Then yok [answers it](./unattended-runs.md#don-t-let-a-question-hold-up-the-night), and the agent goes on. `0` waits for ever. Claude only. |

```yaml
policies:
  interaction: false
  questionTimeout: 30
```

For one run: `yok run task --interaction false --question-timeout 30 --prompt "…"`. The command wins over the workflow, and the workflow over this file.

## Git host

`github` (the default) or `bitbucket`: where your pull requests live.

```yaml
gitHost: bitbucket
```

How to connect each one is in [GitHub and Bitbucket](./git-providers.md).

## Pull requests

A `task` or `quick` run [waits on its pull request](./life-of-a-run.md#while-it-waits-for-the-merge) until it is merged. This sets how yok watches it, on GitHub only:

```yaml
pullRequest:
  checkEvery: 2m
  waitAfterComment: 5m
```

| Key | What it sets |
|---|---|
| `checkEvery` | how often yok looks at the pull request. Default `2m`, at least `1m`. |
| `waitAfterComment` | how long people must be quiet before their comments wake the run. Default `5m`, at most `30m`. A bot's comment waits for one `checkEvery` only. A change started on the run's page waits for neither. |

Write a whole number, then `s` or `m`. A workflow's [`wait`](./workflow-file.md#wait) step can set its own, which win over these.

Each look reads the first 100 checks and the newest 100 comments of the pull request, so yok does not see those past that.

## Notifications

```yaml
notifier: { type: slack }
```

Sends updates about each run to Slack. It also needs keys in `.env`; see [Team chat](./team-chat.md). Turn it off with `notifier: { enabled: false }`.

## Environment variables

```yaml
env:
  NODE_ENV: test
envFile: .env.agent
```

The agent also gets your project's `.env`. When a name is set twice, `envFile` wins over `.env`, `env` wins over `envFile`, and a workflow's own values win over them all. Keep secrets in a file git ignores, never in `env`. The agent can read them, so use keys with the least access that works.
