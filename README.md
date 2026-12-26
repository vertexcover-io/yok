<h1 align="center">yok</h1>

<p align="center">
  <strong>Build software factories for your team.</strong><br>
  yok is an AI workflow builder. Turn each kind of work your team does into a line of steps,<br>
  and run it with Claude Code or Codex on your own machines.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@vertexcover/yok"><img src="https://img.shields.io/npm/v/@vertexcover/yok" alt="npm version"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="Platform: macOS and Linux">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT">
</p>

<p align="center">
  <a href="https://yok.vertexcover.io"><b>Read the docs</b></a> &nbsp;·&nbsp;
  <a href="./docs/site/install.md">Install</a> &nbsp;·&nbsp;
  <a href="./docs/site/first-task.md">First task</a> &nbsp;·&nbsp;
  <a href="./docs/site/create-a-workflow.md">Create a workflow</a> &nbsp;·&nbsp;
  <a href="./docs/site/commands.md">Commands</a>
</p>

```
 build a feature     design → plan → build → review → prove it works → pull request
 make a small fix    build → review → pull request
 fix a pull request  read comments → plan → build → review → reply
 cover old code      find cases → write scenarios → write tests → review
 your own            any steps you like
```

![The yok dashboard, with runs from several workflows](./docs/site/public/screenshots/dashboard.png)

## Why yok

Coding agents are fast, and careless when left alone. They skip the design, forget the tests, and say "done" with no proof. So everyone on the team watches every step, each in their own way.

With yok, your way of working is written down in your repository, and code enforces it. The agent does the work; it does not choose what comes next.

- **It cannot skip the review.** Every step is checked before the next one starts.
- **You decide early, when it is cheap.** Comment on the design and plan in your browser, before any code exists.
- **It shows its work.** The full pipeline films your app working and puts the videos in a proof report.
- **It keeps going.** When Claude hits a usage limit, yok waits and carries on.
- **It learns.** Correct the agent once, and yok can save that as a rule for every later run.
- **It works for a team.** Put it on a server, and start runs from your terminal, Slack, a pull request or a schedule.
- **Your files stay yours.** Each run has its own copy of the code, so many can run side by side.

## Quickstart

You need macOS or Linux, Claude Code, Node.js, git, tmux 3.3+, Bun, jq and curl. [Install](./docs/site/install.md) has the commands. To open pull requests, [connect GitHub or Bitbucket](./docs/site/git-providers.md).

```bash
npm i -g @vertexcover/yok
yok plugin install

cd my-project
yok init                  # once per project; an agent sets it up with you
yok run quick --prompt "Rename the Save button on the settings page to Save changes"
```

The agent runs on your machine, as you. See [what each agent is allowed to do](./docs/site/coding-agents.md).

## Pick a workflow

| Workflow | Use it when |
|---|---|
| `quick` | you could describe the change in two sentences |
| `task` | the change needs decisions, or must be proven in the running app |
| `pr-fix` | an open pull request has comments or conflicts to fix |
| `regression` | the code works, and you want tests that keep it so |
| `skill` | you want to write or edit an agent skill |

Or [write your own](./docs/site/create-a-workflow.md). A workflow is a YAML file:

```yaml
nodes:
  - id: implement
    type: agent            # the agent does this one
    stage: implement
    input:
      task: "{{ inputs.prompt }}"

  - id: check
    type: exec             # a plain script does this one
    dependsOn: [implement]
    runtime: sh
    script: ./scripts/check.sh
    input: {}
```

## Documentation

The full guide is at **[yok.vertexcover.io](https://yok.vertexcover.io)**, with search. The same pages, here on GitHub:

| | |
|---|---|
| **Get started** | [Why yok](./docs/site/why-yok.md) · [How yok works](./docs/site/how-yok-works.md) · [Install](./docs/site/install.md) · [Set up a project](./docs/site/set-up-a-project.md) · [Run your first task](./docs/site/first-task.md) |
| **Work with runs** | [Start a run](./docs/site/start-a-run.md) · [Follow your runs](./docs/site/follow-your-runs.md) · [Comment and approve](./docs/site/comment-and-approve.md) · [Verification](./docs/site/verification.md) · [Ask for changes](./docs/site/ask-for-changes.md) · [Get a run going again](./docs/site/get-a-run-going-again.md) · [Schedules](./docs/site/schedules.md) |
| **Run yok as a team** | [yok for teams](./docs/site/teams.md) · [Set up a server](./docs/site/shared-server.md) · [Runs from Slack](./docs/site/runs-from-slack.md) |
| **Build workflows** | [Create a workflow](./docs/site/create-a-workflow.md) · [Any repeatable work](./docs/site/any-repeatable-work.md) · [Workflow recipes](./docs/site/workflow-recipes.md) · [Add your own stage](./docs/site/add-a-stage.md) · [Extend a stage](./docs/site/extend.md) |
| **Customize** | [Ways to customize](./docs/site/customize.md) · [Project rules and learnings](./docs/site/project-rules.md) · [System prompt and MCP](./docs/site/agent-settings.md) · [Connect your own tools](./docs/site/subscribers.md) |
| **Integrations** | [Coding agents](./docs/site/coding-agents.md) · [Git providers](./docs/site/git-providers.md) · [Issue trackers](./docs/site/issue-trackers.md) · [Team chat](./docs/site/team-chat.md) · [Design tools](./docs/site/design-tools.md) |
| **Inside a run** | [Life of a run](./docs/site/life-of-a-run.md) · [What counts as done](./docs/site/what-counts-as-done.md) · [The run's record](./docs/site/run-record.md) · [Models and memory](./docs/site/models-and-memory.md) · [What a run can touch](./docs/site/what-a-run-can-touch.md) |
| **Reference** | [Config file](./docs/site/config-file.md) · [Workflow file](./docs/site/workflow-file.md) · [Commands](./docs/site/commands.md) · [Skills](./docs/site/skills.md) · [Troubleshooting](./docs/site/troubleshooting.md) |

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](./CONTRIBUTING.md) covers the setup and the checks, and the [Contribute pages](./docs/site/contribute/code-map.md) explains how yok is built.

## Thanks

yok's skills learned a lot from [obra/superpowers](https://github.com/obra/superpowers), [coelhoxyz/claude-code-global-config](https://github.com/coelhoxyz/claude-code-global-config), [abhishekray07/claude-md-templates](https://github.com/abhishekray07/claude-md-templates) and [citypaul/.dotfiles](https://github.com/citypaul/.dotfiles).

## License

[MIT](./LICENSE), copyright Codeshelf Technology. Files copied or adapted from other projects keep their own license, named in the file or beside it.
