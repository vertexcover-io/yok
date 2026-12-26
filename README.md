<h1 align="center">yok</h1>

<p align="center">
  <strong>Software factories for high-performance teams</strong>
</p>

<p align="center">
  yok is an AI workflow builder. Turn every kind of work your team does into a line of stages,<br>
  and run it with the coding agent you already have, on your own machines.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@vertexcover/yok"><img src="https://img.shields.io/npm/v/@vertexcover/yok" alt="npm version"></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="Platform: macOS and Linux">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="https://yok.vertexcover.io"><b>Docs</b></a> &nbsp;·&nbsp;
  <a href="#quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="#build-the-line">Build the line</a> &nbsp;·&nbsp;
  <a href="#run-it-as-a-team">Run it as a team</a>
</p>

![The yok dashboard: one run is waiting for an answer, two are working, three have finished and one has failed](./docs/site/public/screenshots/dashboard.png)

yok is a command-line tool, and its workflows are YAML files you can change or write yourself. It does not write code itself: it runs Claude Code, and gives it one step at a time. Your own workflows can also use Codex or Pi.

## One factory, many lines

A line is a workflow: the stages one kind of work goes through. Start with the lines yok ships. Change them, or build your own.

![Six workflows, each drawn as a line of stages. Build a feature: ticket, design, plan, build, review, QA, pull request. Ship a small change: ticket, build, review, pull request. Clear review comments: triage, design, plan, fix, review, QA, reply. Protect what works: flow, scenarios, tests, review, pull request. Write an agent skill: idea, write, audit, skill. Your own line: any stages you like](./docs/site/public/screenshots/workflow-lines.png)

- `yok run task` builds a feature
- `yok run quick` ships a small change
- `yok run pr-fix` clears the comments on a pull request
- `yok run regression` adds tests that protect what works
- `yok run skill` writes an agent skill

↺ fixes what it finds and checks again, a few times at most. Your own line [does not have to be about code](https://yok.vertexcover.io/any-repeatable-work).

## Quickstart

**1. Get ready.** You need macOS or Linux, and a git repository on GitHub or Bitbucket.

- Install Claude Code, Node.js, git, tmux 3.3+, Bun, jq and curl: [the commands](https://yok.vertexcover.io/install).
- Sign in to Claude Code: run `claude` once.
- Let yok open pull requests: install the [GitHub CLI](https://cli.github.com) and run `gh auth login`, or [connect Bitbucket](https://yok.vertexcover.io/git-providers#bitbucket).

**2. Install yok.**

```bash
npm i -g @vertexcover/yok
yok plugin install
```

**3. Set up your project,** once. An agent asks you a few questions, tries your test commands, and commits a config file.

```bash
cd my-project
yok init
```

**4. Run it,** with a small, real change from your own project:

```bash
yok run quick --prompt "Rename the Save button to Save changes"
```

yok opens the agent in your terminal and the run's page in your browser. When it is done, you have a pull request.

> [!NOTE]
> The agent runs on your machine, as you. [What a run can touch](https://yok.vertexcover.io/what-a-run-can-touch).

## Build the line

A workflow is a YAML file of steps, called nodes. Most nodes are stages: written instructions the agent follows. One stage's output feeds the next.

```yaml
# my-flow.yaml
name: my-flow
inputs:
  prompt: { type: string, required: true }
nodes:
  - id: create-workspace
    type: agent
    stage: create-workspace
    input:
      request: "{{ inputs.prompt }}"
  - id: implement
    type: agent
    stage: implement
    dependsOn: [create-workspace]
    input:
      workspace: "{{ nodes.create-workspace.output }}"
      task: "{{ inputs.prompt }}"
```

Save it in the folder that `workflowPath` names in `orchestrate.config.yaml`. Then:

```bash
yok verify my-flow
yok run my-flow --prompt "…"
```

This one stops once the change is made. Add the stages `git-commit` and `visual-pr` to end with a pull request.

- **Use the stages yok ships,** or turn any skill into your own.
- **Loop** until the work passes or a limit is reached, **switch** on a result, or run your own **script**.
- **Pick the model** for each stage: a strong one to design, a cheaper one for simple jobs.

[Create a workflow](https://yok.vertexcover.io/create-a-workflow) · [Recipes to copy](https://yok.vertexcover.io/workflow-recipes)

## The harness runs it

The harness is the code around the model. The model does the work. The harness decides what comes next, so a long run doesn't lose its way.

![A finished run that fixed two bugs in yok: each step with its time and model, and the documents the run wrote](./docs/site/public/screenshots/run-workflow.png)

- **A stage has a contract:** what it must hand in, and the checks it has to pass.
- **Every step is on record.** Every start, finish and rejection is in the run's event log.
- **It waits out Claude's usage limits,** then carries on.
- **You step in where it counts.** On a feature, you approve the design and the plan near the start. Then you can walk away.

**Comment on what the agent writes, and approve it.** It answers and changes the document.

![A document on the run's page, with a comment from a person and the agent's reply](./docs/site/public/screenshots/run-artifacts.png)

**Get proof that it works.** In `task` and `pr-fix`, the QA stage uses your app like a person would, films it, and says what it could not check.

![A proof report: ten checks passed and one could not be verified. One check is open, with its steps, a video and screenshots](./docs/site/public/screenshots/proof.png)

## Run it as a team

Put yok on a server, and everyone works from the same factory floor.

- **Start work from anywhere:** the terminal, Slack, a GitHub pull request comment, or a schedule.
- **See every run in one place,** live, with who started it and what needs a person.
- **Keep it yours.** Your server, your agent accounts, your workflows in your repo.

[yok for teams](https://yok.vertexcover.io/teams)

## Documentation

Everything is at **[yok.vertexcover.io](https://yok.vertexcover.io)**. Start with [How yok works](https://yok.vertexcover.io/how-yok-works), then [Run your first task](https://yok.vertexcover.io/first-task).

## Contributing

Bug reports and pull requests are welcome. Start with [CONTRIBUTING.md](./CONTRIBUTING.md).

## Inspired by

- **[Superpowers](https://github.com/obra/superpowers):** working methods, such as test-driven development, written as skills an agent follows
- **[Archon](https://github.com/coleam00/Archon):** a harness builder, not one harness: you describe the work in a workflow file
- **[AWS AI-DLC](https://github.com/awslabs/aidlc-workflows):** the agent does one step, then asks code what comes next
- **[HumanLayer](https://github.com/humanlayer/skills):** pull requests that are easy to review; yok's `visual-pr` skill is adapted from theirs
- **[Harness Engineering](https://github.com/vertexcover-io/harness-engineering):** our own first version, and what we learned from it

## License

[MIT](./LICENSE), copyright Codeshelf Technology. Files copied or adapted from other projects keep their own license.
