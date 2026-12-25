<h1 align="center">yok</h1>

<p align="center">
  <strong>Hand a coding agent a task. Get back a pull request you can trust.</strong><br>
  yok walks Claude Code or Codex through design, tests, review and proof, one checked step at a time.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@vertexcover/yok"><img src="https://img.shields.io/npm/v/@vertexcover/yok" alt="npm version"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="Platform: macOS and Linux">
  <img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT">
</p>

<p align="center">
  <a href="./docs/site/install.md"><b>Install</b></a> &nbsp;·&nbsp;
  <a href="./docs/site/first-task.md">First task</a> &nbsp;·&nbsp;
  <a href="./docs/site/create-a-workflow.md">Create a workflow</a> &nbsp;·&nbsp;
  <a href="./docs/site/commands.md">Commands</a> &nbsp;·&nbsp;
  <a href="#documentation">All docs</a>
</p>

```
ticket → design → plan → build → review → test the running app → pull request
           ▲        ▲
           └────────┴── you approve these two; the rest runs on its own
```

## Why yok

Coding agents are fast, and careless when left alone. They skip the design, forget the tests, and say "done" with no proof. You end up watching every step.

With yok, the steps are written down and code enforces them. The agent does the work; it does not choose what comes next.

- **It cannot skip the review.** Every step is checked before the next one starts.
- **You decide early, when it is cheap.** Comment on the design and plan in your browser, before any code exists.
- **It shows its work.** The full pipeline films your app working and puts the videos in a proof report.
- **It keeps going.** When Claude hits a usage limit, yok waits and carries on.
- **It learns.** Correct the agent once, and yok can save that as a rule for every later run.
- **Your files stay yours.** Each run has its own copy of the code, so many can run side by side.

## Quickstart

You need macOS or Linux, Claude Code, Node.js, git, tmux 3.3+, Bun, jq, curl, and the GitHub CLI logged in. [Install](./docs/site/install.md) has the commands.

```bash
npm i -g @vertexcover/yok
yok plugin install

cd my-project
yok init                  # once per project; an agent sets it up with you
yok run quick --prompt "Rename the Save button on the settings page to Save changes"
```

The agent runs on your machine, as you. Read [Is yok safe?](./docs/site/safety.md) before your first run.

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

| | |
|---|---|
| **Get started** | [Install](./docs/site/install.md) · [Set up a project](./docs/site/set-up-a-project.md) · [Is yok safe?](./docs/site/safety.md) · [Run your first task](./docs/site/first-task.md) |
| **Work with runs** | [Review a run](./docs/site/review-a-run.md) · [Fix or change a task](./docs/site/fix-a-task.md) · [Troubleshooting](./docs/site/troubleshooting.md) |
| **Customize** | [Add learnings](./docs/site/add-learnings.md) · [Add an extension](./docs/site/extend.md) · [Create a workflow](./docs/site/create-a-workflow.md) · [System prompt and MCP](./docs/site/agent-settings.md) |
| **How it works** | [The big picture](./docs/site/how-yok-works.md) · [Life of a run](./docs/site/life-of-a-run.md) · [Architecture](./docs/site/architecture.md) |
| **Reference** | [Config file](./docs/site/config-file.md) · [Workflow file](./docs/site/workflow-file.md) · [Commands](./docs/site/commands.md) · [Skills](./docs/site/skills.md) |

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](./CONTRIBUTING.md) covers the setup and the checks, and the [contributor guide](./docs/guide/README.md) explains how yok is built.

## Thanks

yok's skills learned a lot from [obra/superpowers](https://github.com/obra/superpowers), [coelhoxyz/claude-code-global-config](https://github.com/coelhoxyz/claude-code-global-config), [abhishekray07/claude-md-templates](https://github.com/abhishekray07/claude-md-templates) and [citypaul/.dotfiles](https://github.com/citypaul/.dotfiles).

## License

[MIT](./LICENSE), copyright Codeshelf Technology. Files copied or adapted from other projects keep their own license, named in the file or beside it.
