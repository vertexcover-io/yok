<h1 align="center">Yok</h1>

<p align="center">
  <strong>Engineering discipline for AI-assisted development</strong><br>
  A Claude Code and Codex plugin that adds the engineering your AI skips: design docs before code, tests before implementation, quality gates before merging
</p>

<p align="center">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey" alt="Platform: macOS and Linux">
  <a href="https://docs.anthropic.com/en/docs/claude-code"><img src="https://img.shields.io/badge/Claude%20Code-plugin-blueviolet" alt="Claude Code plugin"></a>
  <img src="https://img.shields.io/badge/Codex-plugin-111111" alt="Codex plugin">
</p>

<p align="center">
  <a href="#requirements">Requirements</a> &nbsp;·&nbsp;
  <a href="#installation"><b>Installation</b></a> &nbsp;·&nbsp;
  <a href="#project-setup">Project setup</a> &nbsp;·&nbsp;
  <a href="#your-first-run">First run</a> &nbsp;·&nbsp;
  <a href="#workflows">Workflows</a> &nbsp;·&nbsp;
  <a href="#commands">Commands</a> &nbsp;·&nbsp;
  <a href="#skills">Skills</a> &nbsp;·&nbsp;
  <a href="#learn-more">Learn more</a>
</p>

## What it is

AI coding tools are fast and careless: no design, no tests, no proof the change works. Yok takes a task and a coding agent (Claude Code or Codex) and walks the agent through a workflow of stages until a pull request is open. Each stage has clear inputs, outputs and pass/fail checks, and every step is written to an event log.

```
Ticket → Workspace → Baseline → Design → Plan → Implement → Review → QA → Commit → PR → Retro
```

You type one command. The engine decides what comes next, checks each stage's result with code, and keeps the agent moving when nobody is watching. A workflow is a YAML file: yok ships four, and you can write your own ([Workflows](#workflows)). Each stage is a skill you can also call on its own inside a normal agent session ([Skills](#skills)).

Yok is open source. The install script downloads it through the GitHub CLI, which needs you logged in to GitHub; any account works.

For the reasons behind the design, read the [Yok guide](./docs/guide/README.md). [What it is, in 60 seconds](./docs/guide/02-what-it-is.md) is the one-minute version.

## Requirements

Yok runs on macOS and Linux, arm64 and x64. The `yok` binary has no runtime of its own, but a run uses these tools. Install the ones you are missing, then let `yok doctor` confirm.

| Tool | Needed for | macOS | Debian / Ubuntu |
|---|---|---|---|
| Claude Code or Codex | the agent | `npm install -g @anthropic-ai/claude-code` or `npm i -g @openai/codex` | same |
| GitHub CLI, logged in | installing yok, and the PR stage | `brew install gh` | see [GitHub's Linux install page](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) |
| git | the run works in a git worktree | `brew install git` | `sudo apt install git` |
| tmux 3.3 or newer | every agent session lives in a tmux window | `brew install tmux` | `sudo apt install tmux` on Ubuntu 24.04 or newer; 22.04 ships 3.2a, so build from source there |
| Bun | the scripts the `task` workflow's skills run | `brew install oven-sh/bun/bun` | `curl -fsSL https://bun.sh/install \| bash` |
| jq, curl | shell steps inside skills | `brew install jq curl` | `sudo apt install jq curl` |
| ffmpeg, agent-browser | the QA stage films proof of the feature; only workflows with a qa stage need them, and `yok init`'s setup run installs them | `brew install ffmpeg`, then `npm i -g agent-browser && agent-browser install` | `sudo apt install ffmpeg`, then the same npm commands |
| agent-device (optional) | the QA stage drives iOS and Android apps | `npm i -g agent-device@latest && agent-device doctor` | same |

## Installation

### 1. Install the binary and the plugin

Log in to GitHub with any account, then run the installer. `gh auth setup-git` lets git use the same login, which a run needs to push its branch when your remote is an HTTPS URL:

```bash
gh auth login
gh auth setup-git
gh api repos/vertexcover-io/yok/contents/install.sh -H "Accept: application/vnd.github.raw" | sh
```

The installer downloads the `yok` binary for your OS and CPU, checks it against the release's `checksums.txt`, puts it in `~/.yok/bin`, adds that folder to `PATH` in `~/.zshrc`, `~/.bashrc` or `~/.profile` (whichever matches your shell), and installs the yok plugin into every agent it finds (`claude`, `codex`).

Options, set as environment variables before the command:

- `YOK_VERSION=v0.0.2-rc.1` installs one exact release instead of the newest.
- `YOK_AGENTS=claude` limits the plugin install to one agent.

#### Or with Homebrew or npm

Both install only the binary, so install the plugin yourself. Neither step needs a GitHub login; the PR stage of a run still does.

```bash
brew install vertexcover-io/tap/yok      # or: npm i -g @vertexcover/yok
yok plugin install                       # every agent found on PATH; --agent claude limits it
```

### 2. Check it

Open a new shell, then:

```bash
yok --version
yok doctor
```

The doctor prints one row per check marked `OK`, `WARN` or `FAIL`, with the first fix step beside each. Fix every `FAIL`. A `WARN` costs you the one stage it unblocks. `agent-browser` and `ffmpeg` show up only with `--workflow` for a workflow whose qa stage needs them, such as `task`.

### 3. Codex only: merge the config

Yok's stages start several subagents at once and can nest them, so Codex needs limits that allow both. Add this to `~/.codex/config.toml`, creating the file if it does not exist:

```toml
[agents]
max_concurrent_threads_per_session = 6
max_depth = 2
```

If the file already has an `[agents]` table, put the two keys inside it: TOML rejects a second table of the same name, and Codex then fails to start. If that table sets `max_threads`, replace it, because that is the old name of `max_concurrent_threads_per_session`.

yok launches Codex with approvals and the sandbox bypassed (`--dangerously-bypass-approvals-and-sandbox`), so a run can reach the network, `.git` and the yok home. A Codex session can write anywhere the user running it can, and any `sandbox_mode` or approval policy in `~/.codex/config.toml` is ignored.

### Upgrading

Run the install command again, or:

```bash
yok update                    # newest stable release; the plugin moves with it for every agent on PATH
yok update --agent claude     # move the plugin for claude only (repeat --agent for several)
yok update --pre-release      # release candidates too
```

On a curl install, `yok update` swaps the binary in place, and the new binary's plugin install writes the `yok-remote` shortcut beside it, so an update from any version leaves the same files a fresh install does. On a Homebrew or npm install, `yok update` runs `brew upgrade yok` or `npm install -g @vertexcover/yok@latest` (`@next` with `--pre-release`; Homebrew has stable releases only) and then does the same plugin move. After a plain `brew upgrade` or `npm i -g`, run `yok plugin install` yourself.

`yok update` reads `GH_TOKEN`, else `GITHUB_TOKEN`, else the token `gh auth token` prints. A running server keeps running the old version, and `yok update` never restarts it: it prints a warning asking you to. If yok started the server for you, run `yok server restart`; if something else runs it, such as systemd, restart it there. Until then every command that needs the server prints `warning: this CLI is B, the yok server is A` and carries on, except `yok run`, `yok resume` and `yok retry`: they stop and ask for the restart, because a server of another version refuses the run at its plugin check. A restart leaves the tmux sessions running.

The binary and the plugin always ship at the same version, and `yok doctor` and `yok run` stop when they differ. `yok plugin install` puts the plugin back at the binary's version. Agent sessions that are already open keep the old skills until `/reload-plugins` or a restart.

## Project setup

Do this once per repository.

Run `yok init` in the repository. It writes a starter `orchestrate.config.yaml`, adds `.yok/` and `.worktrees/` to `.gitignore`, and starts a setup run whose agent fills in your packages' commands, runs each one, asks which ticket tracker, chat and git host you use, and runs the doctor until the project is ready. Where a package has no working tests, it offers to set up a unit and an end-to-end test framework. It then commits the config on your current branch. A second stage works through the conventions your code follows with you, writes them to a short `AGENTS.md` with the detail under `docs/`, makes `CLAUDE.md` a symbolic link to it, and commits those files too. The setup run works on Claude; `yok init --agent codex` runs it on Codex instead, though the `task` workflow the project is readied for still runs on Claude. The steps below are what it does, for doing it by hand.

1. **Add the config.** Create `orchestrate.config.yaml` at the repository root. It names the baseline command, the worktree layout, and each package's typecheck, lint and test commands. This repo's own [orchestrate.config.yaml](./orchestrate.config.yaml) is a working example.

   ```yaml
   version: 2
   baseline: bun run check
   workspace:
     layout: mono
     path: .worktrees/{{ branch }}
     baseBranch: main
     setup: bun install
   packages:
     app:
       path: .
       runner: bun
       commands:
         typecheck: bun run typecheck
         lint: bun run lint
         testAll: bun test
         testFile: bun test {FILE}
   ```

2. **Add secrets, if you need them.** Put `LINEAR_API_KEY` or `ASANA_API_KEY` in a `.env` file at the repository root if your prompts name tickets. Slack notifications need `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`. A plain prompt needs neither.

3. **Ignore run output.** Add `.yok/` to `.gitignore`. Run artifacts land there.

4. **Check the project.**

   ```bash
   yok doctor --workflow task
   ```

   This runs the machine checks plus the ones the `task` workflow declares.

## Your first run

Start in the repository you set up:

```bash
yok run task --prompt "Add rate limiting to the API"
```

`yok run` starts the yok server, opens an agent session in tmux, and hands it the task. It prints the run id, an attach command and the run's page URL, opens that page in your browser, and puts your terminal inside the agent's session. Detach with `Ctrl-b d`; pass `--no-attach` to keep your terminal from the start.

When it finishes you have:

- a branch in a worktree under `.worktrees/`, with tidy conventional commits;
- an open pull request with a visual change outline and a proof report;
- a folder `.yok/RUN_NAME/` holding the design, the plan, the baseline, the QA proof and the full event log;
- a retro report that says what yok itself should do better next time.

To watch a run later:

```bash
yok attach RUN_NAME    # the agent's terminal; detach with Ctrl-b d
yok view RUN_NAME      # reopen the run's page in the browser
```

[One task, end to end](./docs/guide/05-one-task-end-to-end.md) follows a real run hop by hop and names the code behind each one.

## Workflows

A workflow is a YAML file of nodes. Yok ships seven: `task`, `quick`, `regression`, `skill`, `pr-fix`, `setup`, which `yok init` starts, and `setup-codex`, the same setup on Codex. A bare name runs a shipped one, else one from the folder your config's `workflowPath` names; a path, or a name ending in `.yaml` or `.yml`, runs a file from your project. `yok orchestrate workflows` lists them all with their descriptions.

### task: the full pipeline

[workflows/task.yaml](./workflows/task.yaml) runs twelve stages. Each one is a skill under `skills/`.

| Stage | What it does | What it needs |
|---|---|---|
| `ticket-fetcher` | Turns your prompt into the task. A plain prompt passes through unchanged; a Linear or Asana URL or key is fetched into a ticket bundle. With a Figma export it also writes `spec.yaml`: every element of the design with its exact values, which planning, implement and code-review work from. | `LINEAR_API_KEY` or `ASANA_API_KEY` in `.env`, only for a ticket |
| `create-workspace` | Creates the run's branch in a worktree under `.worktrees/`. | the `workspace` block in the config |
| `baseline` | Runs the config's `baseline` command and saves the result, so later stages know what was already broken. | the `baseline` command in the config |
| `design` | Reads the code, asks you about the choices that change the shape of the build, writes a one-page `design.md` you approve. | you, at the terminal and in the browser |
| `planning` | Turns the design into phases, each change written as a diff with its test scenarios, in `plan.md`. You approve it. | you |
| `implement` | Builds each phase test-first with unit and integration tests, which start no simulator, and commits it. Runs the end-to-end flows once, at the end. | each package's commands in the config |
| `fix` | Fixes a list from qa or code-review test-first, one commit per item, and records what happened to each. Reruns only failing tests, and never the end-to-end ones. Runs inside the review and qa loops. | each package's commands in the config |
| `code-review` | Five reviewer personas read the diff in parallel, and never start the app. If they ask for changes, `fix` repairs them and the personas re-check only the fix commits, up to 2 passes. | nothing extra |
| `qa` | Runs the end-to-end flows on every device, drives what they cannot, films the proof, and writes a proof report. A `FAIL` sends the bugs to `fix`, up to 4 rounds. | `agent-browser`, `ffmpeg` |
| `git-commit` | Squashes the branch, then regroups the changes into conventional commits. Skipped when QA ended `BLOCKED` (it could not verify the change). | git |
| `visual-pr` | Pushes the branch and opens a pull request with a visual change outline and the proof. Skipped with `git-commit`. | `gh`, logged in |
| `retro` | Audits the run's transcripts and writes a ranked report of yok's own defects. Runs after a failed stage too. | nothing extra |

`ticket-fetcher` is optional in practice. With a plain prompt it changes nothing. Your own workflow can drop it and pass `{{ inputs.prompt }}` straight to `create-workspace`, as the example below does.

### quick: small tickets, fast execution

[workflows/quick.yaml](./workflows/quick.yaml) runs `ticket-fetcher → create-workspace → implement → review loop (code-review, fix) → git-commit → visual-pr`. There is no baseline, design, planning or QA stage, so it asks you nothing up front and films no proof of the change.

```bash
yok run quick --prompt "Rename the Customer.fullName getter to displayName"
```

Pick `quick` when you already know what the change is and could describe it to a colleague in two sentences: a rename, a copy change, a small bug with an obvious fix. Pick `task` when the change needs decisions, touches more than one part of the system, or must be verified in the running app.

### regression: tests for a flow that already works

[workflows/regression.yaml](./workflows/regression.yaml) runs `ticket-fetcher → create-workspace → find-factors → write-scenarios → baseline → write-regression-tests → review loop → git-commit → visual-pr → retro`. `find-factors` lists what changes the flow's behavior as a checklist, and in the run's page you untick the factors to leave out; `write-scenarios` writes scenarios for the rest as a checklist, and you untick the ones to leave out and approve; `write-regression-tests` writes and pushes the tests. The review loop runs `review-regression-tests` against the scenarios and the testing standard; while it finds problems, `write-regression-tests` fixes them and it reviews again, at most twice.

```bash
yok run regression --prompt "Signing up with an email invite"
```

Pick `regression` when the code already does the right thing and you want tests that keep it that way. It changes no product code.

### skill: write or edit an agent skill

[workflows/skill.yaml](./workflows/skill.yaml) runs `skill-author → audit loop (skill-audit, skill-fix)` on the `high` tier, which it maps to `claude-fable-5-2` at high effort. `skill-author` plans the skill from Anthropic's skill-creator steps and Matt Pocock's writing-for-agents rules, shows you the plan, and writes the skill so any agent can run it. Each audit pass checks it against a rubric; while blockers or majors remain, `skill-fix` fixes them, at most twice.

```bash
yok run skill --prompt "Pull every table out of a PDF into CSV files"
yok run skill --prompt "..." --input scope=user --input folder=.agents
yok run skill --prompt "..." --input path=~/tools/skills
yok run skill --prompt "Also handle scanned PDFs" --input skill=pdf-tables
yok run skill --prompt "Make it a yok stage" --input skill=pdf-tables --input yok=true
```

To edit, pass `skill` as the skill's folder or name, or name the skill in the prompt. A name is looked up in `.agents/skills` and `.claude/skills`, in the repo and then in your home folder; if it matches more than one, `skill-author` asks which. An edit changes only what the prompt asks for. Skills inside a plugin cache are never edited.

With `yok=true`, or a prompt that asks for it, the skill becomes a yok stage: `skill-author` works out its contract (`outputs`, `produces`, `consumes`, `verifiers` and the rest) from what the skill does, writes the schema and verifier modules with their tests, and runs `yok verify` on a one-node workflow until the contract loads. A skill that already is a stage stays one, and the audit checks its contract too.

A new skill with no `path` goes to `FOLDER/skills/NAME` in the repo (`scope=project`) or in your home folder (`scope=user`), where `FOLDER` is `.agents` or `.claude`. Whatever you leave out, `skill-author` asks in the same question as the plan. A `path` overrides both. The workflow writes evals but never runs them.

### pr-fix: pick up an open pull request

[workflows/pr-fix.yaml](./workflows/pr-fix.yaml) runs `pr-triage → create-workspace → resolve-merge-conflict → design → planning → implement → review loop → qa loop → pr-reply` on the pull request's own branch. It never opens a branch of its own and never force-pushes. Start it from a terminal, or with a `/yok` comment on the pull request once the repo has the Action in [.github/workflows/yok.yml](./.github/workflows/yok.yml) (see the setup guide).

```bash
yok run pr-fix --input pr=42 --prompt "fix the review comments and the conflict"
```

### Write your own

Put a file in your project, check it, run it:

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
  - id: review
    type: agent
    stage: code-review
    dependsOn: [implement]
    input:
      workspace: "{{ nodes.create-workspace.output }}"
```

```bash
yok verify ./my-flow.yaml                     # compile it and print the first error
yok doctor --workflow ./my-flow.yaml          # also run the checks it declares
yok run ./my-flow.yaml --prompt "…"
```

Every node has an `id`, an `input`, and optionally `dependsOn`, `when` (an expression that skips the node when false), `allowFailure` and `always`. The node types:

- `agent`: the agent runs a `stage` (a shipped or project skill) or a free `prompt`. `tier` picks the model. `mode: subagent` hands it to a subagent on that tier, so its work stays out of the session's context. A stage that starts its own subagents (implement, code-review, design, planning) runs inline.
- `exec`: runs a `script` with `runtime: sh` or `bun`, or calls `functionName` from a TypeScript `module`. `mode: background` lets it run alongside later nodes.
- `loop`: repeats its `nodes` `until` an expression is true, at most `maxIterations` times.
- `switch`: evaluates an `expression` and runs the `nodes` of the matching case, else `default`.
- `include`: runs another `workflow` file in place.
- `context`: gives the agent a fresh context, `action: new` or `action: compact`.
- `wait`: pauses for `durationMs`.

[demo-workflows/](./demo-workflows/) has a small workflow for each: `kitchen-sink.yaml` uses every node type, `step-demo.yaml` is all `exec` and `wait`, `context-demo.yaml` shows `context`, and `ticket-demo.yaml` adds a ticket provider of your own.

### Change the agent's system prompt

The system prompt is the standing instructions an agent starts with, before it reads your task. The `systemPrompt` setting adds text of your own to it, or replaces it. Use `mode: append`:

```yaml
# in my-flow.yaml, or in orchestrate.config.yaml as the default for every workflow
systemPrompt:
  mode: append
  file: prompts/house-rules.md
```

Give the text in a `file`, or write it in the setting as `text`, as in `systemPrompt: { mode: append, text: "Answer in French." }`. A setting has one or the other, never both.

- `append` keeps the agent's built-in instructions and adds your text after them.
- `replace` drops the built-in instructions. The agent gets your text and nothing else, so write in it everything the agent needs, such as how to use its tools and to ask before risky actions.

Use `replace` only in a workflow that does no coding, such as one that plans a trip or sorts a mailbox. The built-in instructions it removes include the agent's safety rules and its guidance on using its tools.

> **Warning:** `replace` in `orchestrate.config.yaml` applies to every workflow that has no `systemPrompt` of its own, including coding ones such as `task` and `quick`. Put `replace` in the one workflow that needs it.

**Which setting wins.** A workflow's own `systemPrompt` beats the config's, and the two are never merged. `systemPrompt: none` in a workflow skips the config's default, so the agent starts with its built-in instructions alone; the config itself does not take `none`. When a workflow includes another, only the outer workflow's setting counts.

**Where the file is.** A relative path in a workflow starts from the folder the run starts in, not from the workflow file's folder. A relative path in the config starts from the config's folder.

**When the file is read.** Once, when the run starts. Yok saves the text with the run and uses that copy each time it starts the agent again, for example on `yok resume`, so editing or deleting the file mid-run changes nothing in that run.

**What stops a run from starting.** `yok run` names the file and records no run when the file is missing, unreadable, empty, or too long, and refuses a `text` that is empty or too long the same way. The limit is 8000 bytes, shared with the run's `mcpServers` when it has some. It is set so a start launches on a typical machine: for Claude, Pi, and Codex with `append`, the text shares one tmux command of about 16 KB with the run's inputs, environment variables and hooks. When those are large, a file below the limit can still fail to start with `command too long`.

What yok passes to each agent:

| Agent | `append` | `replace` |
|---|---|---|
| Claude Code | `--append-system-prompt` | `--system-prompt` |
| Codex | `developer_instructions` | `model_instructions_file`, naming a file yok writes |
| Pi | `--append-system-prompt` | `--system-prompt` |

With `replace` on Codex, only Codex's built-in instructions go: `AGENTS.md`, skills and hooks still load. We checked this on Codex 0.172.0.

### Give the agent MCP servers

The `mcpServers` setting lists the MCP servers once, and yok gives them to whichever agent the run launches: Claude Code, Codex or Pi. The servers each agent finds in its own project or user files still load beside them.

```yaml
# in my-flow.yaml, or in orchestrate.config.yaml for every workflow
mcpServers:
  linear:
    url: https://mcp.linear.app/mcp
    tokenEnv: LINEAR_TOKEN
  mytool:
    command: npx
    args: ["-y", "my-mcp-server"]
    env: [MYTOOL_KEY]
```

- A server is either HTTP, with a `url` and an optional `tokenEnv`, or stdio, with a `command` and optional `args` and `env`. It is never both, and any other key is refused.
- A name holds only letters, digits, `_` and `-`. Two names that differ only in `-` and `_`, such as `my-tool` and `my_tool`, are refused, since Pi reads them as one.
- `tokenEnv` and `env` hold the **names** of environment variables, never their values. The agent sends `tokenEnv`'s value as a bearer token, and starts a stdio server with each `env` variable set.

**Where the values go.** Put the values in `.env`, or in the workflow's or config's `env` or `envFile`, as for any variable a run needs:

```sh
# .env, which stays out of git
LINEAR_TOKEN=lin_api_...
MYTOOL_KEY=...
```

Yok saves only the names with the run, so no value is written to `yok.db`, the run's events or yok's logs. A `url` is different: it is saved and passed to the agent as written, so never put a key in it. Only a bearer token has a variable form, `tokenEnv`; a server that wants its key in the url cannot be given one safely. Each time it starts the agent, the agent reads the values from its own environment, which gets them, like every variable a run has, through the `tmux -e` that starts the agent's pane.

**Which entry wins.** The config's servers and the workflow's are joined by name. When both have a server of the same name, the workflow's entry replaces the config's whole: no field of the config's entry is kept. When a workflow includes another, only the outer workflow's servers count.

**When the list is read.** Once, when the run starts. Yok saves the list with the run and uses it for every later launch: `yok resume`, `yok retry`, a context step and a model switch. Editing the config or workflow mid-run changes nothing in that run.

**What stops a run from starting.** A variable that a server names and the run's environment leaves unset or empty. `yok run` then records no run and names the server and the variable:

```
BLOCKED mcp-servers
mcp-servers: linear needs LINEAR_TOKEN, which is not set
```

`yok doctor` shows the same `mcp-servers` row. The list also shares the system prompt's 8000 bytes, since both travel in the one tmux command that starts the agent. It counts as the longest form an agent writes it in: its JSON, plus 48 bytes per server, plus each variable name again and 6 more, since Claude writes every name a second time as `${NAME}`. A list longer than what the system prompt leaves is refused, naming both sizes.

**Servers that sign in through a browser (OAuth).** Yok does not sign in for you. Sign in once by hand in the agent: `/mcp` in Claude Code, `codex mcp login NAME`, or `pi mcp login NAME`.

What yok passes to each agent, and what happens when the agent's own files have a server of the same name:

| Agent | What yok passes | A server of the same name in the agent's own files |
|---|---|---|
| Claude Code | `--mcp-config=JSON`, its variables written `${NAME}` for Claude to fill in. No `--strict-mcp-config`, so `.mcp.json` and your own servers still load. | Yok's entry wins over the project's `.mcp.json` and over a server in your user settings (`~/.claude.json`). We checked both on Claude Code 2.1.358, the user one with a temporary `CLAUDE_CONFIG_DIR`. |
| Codex | One `-c mcp_servers.NAME={…}` per server: `url` and `bearer_token_env_var`, or `command`, `args` and `env_vars`. | Codex merges the two key by key. Yok's keys win; a key yok never sets, such as `cwd`, stays from the file. That includes the file's credentials: its `bearer_token_env_var` when yok's entry has no `tokenEnv`, its `http_headers` and `env_http_headers`, and a stdio server's `env` all stay and go to the url or command yok names. Give yok's server a name your `config.toml` does not use to keep them apart. When one is HTTP and the other stdio, Codex refuses to start. We checked this on Codex 0.172.0. |
| Pi | The list in `YOK_MCP_SERVERS`, which yok's Pi extension registers with `pi.registerMcpServer`, tools `direct`. Yok also turns on Pi's built-in MCP and codemode extensions, which its `--no-extensions` would turn off, so a run with servers also loads your `mcp.json`, and its servers' tools, `codemode` by default, can be called. | The server in `mcp.json` wins, with the exposure the file gives it. We checked this on Pi 1.11.0, with the file's entry set to `direct` and with no exposure. |

Pi has had `registerMcpServer` since 0.99.0, older than the Pi 1.4.0 yok needs, so any Pi `yok doctor` accepts can run these servers.

Not supported: SSE servers, and lists of the tools a server may offer.

### Run without the notifier

To run with a project's Slack notifier turned off, pass a local config:

```bash
printf 'version: 2\nnotifier: { enabled: false }\n' > /tmp/yok-local.yaml
yok run task --prompt "…" --config /tmp/yok-local.yaml
```

## Commands

| Command | What it does |
|---|---|
| `yok run WORKFLOW` | Start a run. `--prompt TEXT` (when the workflow takes one), `--name`, `--input KEY=VALUE` (repeatable), `--config FILE`, `--no-attach`, `--no-open` |
| `yok init` | Set this project up: write a starter config, ignore `.yok/` and `.worktrees/`, and start the setup run that finishes and commits the config, then writes and commits `AGENTS.md` with `CLAUDE.md` linked to it. `--agent claude\|codex`, `--no-attach`, `--no-open` |
| `yok attach [NAME]` | Attach to a run's agent terminal. `--run-id ID`, `--print` |
| `yok view [NAME]` | Open a run's page in the browser. `--run-id ID`, `--print` |
| `yok pack [NAME]` | Zip a run's `.yok/NAME` folder into `.yok/NAME.zip` and print the zip's path. `--run-id ID` |
| `yok ls` | List runs, newest 20 first, across every project. `--limit N`, `--all`, `--project NAME`, `--status S1,S2`, `--json`; works with `--remote` |
| `yok verify WORKFLOW` | Compile a workflow and print the first error |
| `yok doctor` | Check the tools, repository and config a run needs. `--json`, `--workflow NAME_OR_PATH` |
| `yok login --server SERVER_URL` | Sign in to a shared server: approve a code in the browser, then save `YOK_SERVER_URL` and `YOK_SERVER_TOKEN` to `~/.yok/.env`. `--no-open` prints the page's address without opening it; needs no `--remote` |
| `yok logout` | Revoke this machine's token on the server and remove it from `~/.yok/.env` |
| `yok server start \| status \| stop \| restart` | Manage the local server. `start` runs it in the foreground; `restart` stops it if it is running and starts it in the background. Stopping it leaves tmux sessions running |
| `yok update` | Install the newest release, move the plugin to it for every agent on PATH, and warn when a running server needs a restart. `--agent NAME` (repeatable) limits it, `--pre-release` |
| `yok plugin install` | Reinstall the plugin at the binary's version for every agent on PATH. `--agent NAME` (repeatable) limits it |
| `yok uninstall` | Remove yok from this machine. `--plugin`, `--no-plugin` |
| `yok types` | Write the SDK's type files to `.yok/types/` for your editor |
| `yok claude` / `yok codex` | Open an agent session by hand with the yok plugin loaded |
| `yok orchestrate …` | Called by skills during a run, not typed by hand |

## Skills

Each skill is a folder under `skills/`. In Claude Code every one is a slash command, `/yok:NAME`. In Codex it is `$NAME`. Both work inside any session, with or without a run. Click a name for its README.

| Skill | What it does |
|---|---|
| [design](./skills/design/README.md) | Reads the code, asks you the questions that shape the build, writes a one-page design you approve |
| [planning](./skills/planning/README.md) | Turns an approved design into phases, each change as a diff with its test scenarios |
| [implement](./skills/implement/README.md) | Builds a change or a plan test-first and commits each phase |
| [fix](./skills/fix/README.md) | Fixes a list another stage found, test-first, one commit per item |
| [tdd](./skills/tdd/README.md) | The RED-GREEN-REFACTOR cycle `implement` follows |
| [code-review](./skills/code-review/README.md) | Five reviewer personas read a diff; in a run a separate fix pass repairs and they re-check it |
| [refactor](./skills/refactor/README.md) | Assesses code for extraction, simplification and naming, then applies the changes |
| [code-quality](./skills/code-quality/README.md) | Strict types, immutability, pure functions, early returns; the rules every coding skill follows |
| [qa](./skills/qa/README.md) | Drives the feature, films the proof, writes the proof report |
| [git-commit](./skills/git-commit/README.md) | Groups a dirty tree into conventional commits with hunk-level staging |
| [visual-pr](./skills/visual-pr/README.md) | Creates or updates a PR with a visual change outline and validation evidence |
| [resolve-merge-conflict](./skills/resolve-merge-conflict/README.md) | Resolves a stopped merge or rebase, or a conflicting PR, by recovering each side's intent; pr-fix's merge stage |
| [pr-triage](./skills/pr-triage/README.md) | Reads an open pull request and turns the prompt into the work list pr-fix builds from |
| [pr-reply](./skills/pr-reply/README.md) | Posts pr-fix's one free-text reply on the pull request: what was done, or which step failed |
| [test-audit](./skills/test-audit/README.md) | Finds broken, flaky, slow and redundant tests, then proposes and applies a cleanup plan |
| [run-tests](./skills/run-tests/README.md) | Runs each repo's suite three times and once with coverage |
| [test-duplicates](./skills/test-duplicates/README.md) | Finds tests added in the audit's period that duplicate another test, each with its keeper |
| [learn](./skills/learn/README.md) | Turns a correction into a short learning in `docs/learnings/` after you pick between fixes, and logs every proposal |
| [adr](./skills/adr/README.md) | Records one architecture decision in `docs/adr/` and adds it to the index |
| [retro](./skills/retro/README.md) | Audits a finished run's transcripts and writes a ranked report of yok defects |
| [ticket-fetcher](./skills/ticket-fetcher/README.md) | Fetches a Linear or Asana ticket into a bundle the other stages read |
| [create-workspace](./skills/create-workspace/README.md) | Creates the run's branch and worktree |
| [baseline](./skills/baseline/README.md) | Records the project's checks before any code changes |
| [setup](./skills/setup/README.md) | Sets a project up for yok: writes and proves the config, asks how the team works, runs the doctor until ready |
| [test-setup](./skills/test-setup/README.md) | Recommends unit and end-to-end test frameworks for a project that has none, sets up the ones you pick, and proves each with one sample test |
| [agents-md](./skills/agents-md/README.md) | Finds the conventions your code follows, settles the open ones with you, and writes a short `AGENTS.md` with `CLAUDE.md` linked to it |
| [writing-style](./skills/writing-style/README.md) | How every document a person reads is written: reports, PR bodies, READMEs |
| [orchestrate](./skills/orchestrate/README.md) | Drives a run from inside the agent session. The server starts it; you never type it |
| [run](./skills/run/README.md) | Starts a yok run from inside your session: picks the workflow, builds the inputs, launches `yok run` |

## Uninstall

```bash
yok uninstall               # asks whether to remove the plugin from claude and codex too
yok uninstall --plugin      # remove the plugin without asking
yok uninstall --no-plugin   # keep the plugin without asking
```

This stops the yok server, deletes `~/.yok` (the binary, the run registry and the server log), and removes the `PATH` line the installer added to `~/.zshrc`, `~/.bashrc` or `~/.profile`. Run folders inside your projects stay, and so do running tmux sessions. Without a terminal to answer the question, the plugin stays. A Homebrew or npm install keeps its binary; finish with `brew uninstall yok` or `npm rm -g @vertexcover/yok`.

## Extending yok

A project can extend yok without forking it: replace one of a shipped skill's scripts, react to run events with its own subscribers, add a ticket provider, or add a stage of its own. These are TypeScript files in your project that import `@yok/sdk` and `zod`; the binary answers both imports itself, so you install neither. For your editor, run `yok types` and add the path mapping it prints to `tsconfig.json`. [How to change it](./docs/guide/08-how-to-change-it.md) has one recipe per kind of change.

## Learn more

- [The Yok guide](./docs/guide/README.md): why it exists, what it is, the core principles, the architecture, and one task followed end to end.
- [GLOSSARY.md](./GLOSSARY.md): the project's words, one line each.
- [docs/adr/INDEX.md](./docs/adr/INDEX.md): every architecture decision and why.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](./CONTRIBUTING.md) covers the dev setup, the checks to run, and how releases are cut.

## Inspiration

The skills and CLAUDE.md in this repo were heavily inspired by these projects:

- [obra/superpowers](https://github.com/obra/superpowers): the primary reference for many of the skills here (TDD, code quality, planning, brainstorm, refactor, testing, and more).
- [coelhoxyz/claude-code-global-config](https://github.com/coelhoxyz/claude-code-global-config): inspired the global CLAUDE.md structure and approach to shaping Claude Code's behavior across projects.
- [abhishekray07/claude-md-templates](https://github.com/abhishekray07/claude-md-templates/blob/main/global/CLAUDE.md): another reference for CLAUDE.md patterns, particularly around workflow preferences and coding style directives.
- [citypaul/.dotfiles/claude](https://github.com/citypaul/.dotfiles/tree/main/claude/.claude): a well-organized Claude Code configuration that served as a reference for the overall repo layout and settings.

## License

Yok is released under the [MIT License](./LICENSE). Files copied or adapted from other projects keep their own license, named in the file or beside it.
