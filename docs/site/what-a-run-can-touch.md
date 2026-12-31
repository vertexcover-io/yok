# What a run can touch

A run is your coding agent, working on your machine, with your logins. yok decides the order of its work and checks the results. It does not put the agent in a box. Read this page before you leave runs alone, or set yok up for a team.

## What runs on the machine

| Process | How long it lives | What to know |
|---|---|---|
| **yok server** | until you stop it | One per machine. It listens on `127.0.0.1` only, so other machines cannot reach it. `yok server stop` ends it; the agents keep running, but a run that waits for its merge is not woken until the server is back. |
| **Agent** | as long as the run, except [while it waits for the merge](./life-of-a-run.md#while-it-waits-for-the-merge) | One per run, inside [tmux](https://github.com/tmux/tmux/wiki), a tool that keeps a terminal going after you close the window. A reboot ends it, and [`yok resume`](./get-a-run-going-again.md#its-terminal-is-gone) brings it back. |
| **yok commands** | a moment each | The agent calls `yok orchestrate` to ask for a step and to hand one in. One also runs each time the agent ends a turn, which is how yok [sends it back to work](./life-of-a-run.md#what-keeps-it-moving). |
| **Helpers** | minutes, sometimes hours | Small yok processes that wait: for a usage limit to end, or for the agent to be ready for a new model. |

On your own machine the server has no sign-in. Any program running as you can use it. It refuses requests from web pages on other sites.

## What it writes

| Where | What | Who removes it |
|---|---|---|
| `~/.yok/` | yok's own folder. `yok.db` holds [the record](./run-record.md) of every run. `sessions.db` holds a copy of each Claude Code and Codex conversation, for the **Sessions** tab. Also the server's log and its `.env`. | `yok rm RUN_NAME`, for one run's part |
| `.yok/RUN_NAME/` in your repository | The run's folder: its documents in `artifacts/`, and a copy of the workflow as it ran. | `yok rm RUN_NAME` |
| `.worktrees/` in your repository | The run's own copy of the code, on its own branch. Coding workflows make one, so you can keep working while a run goes on, and several runs can work side by side. | you. [yok never deletes it.](./troubleshooting.md#worktrees-is-getting-big) |

`yok init` adds `.yok/` and `.worktrees/` to your `.gitignore`. To put the copies somewhere else, set [`workspace.path`](./config-file.md#workspace).

The agent also keeps its own logs, where it always does.

## What the agent may do

yok starts the agent the way you would. It can read and change whatever your user account can, within the limits the agent sets for itself:

| Agent | Its limits in a run |
|---|---|
| **Claude Code** | The permission mode you already use. In auto mode it rarely stops to ask. In a stricter mode it asks, and the run waits for you. [Permissions](./coding-agents.md#permissions). |
| **Codex** | None. yok runs it with no sandbox and no approvals, because inside the sandbox it cannot record its progress. [Codex](./coding-agents.md#codex). |
| **Pi** | Pi's own. yok loads only its own extensions, not the ones you installed. [Pi](./coding-agents.md#pi). |

The steps tell the agent to work in the run's copy of the code. Nothing forces it to stay there.

yok adds two rules of its own, on every agent. They protect the run. They are not a security wall.

- The agent cannot write to, move or delete yok's database.
- In a run with [questions off](./unattended-runs.md), yok refuses the agent's questions, so it cannot sit waiting for an answer nobody will give.

**Comments on the pull request.** While a run waits for its merge, people who can write to the repository, and bots such as a review app, can give it work by commenting. Anyone else's own comment never wakes the run. A comment can lead to a change to that pull request's code and an answer, and nothing else. One from a person waits for your approval first, unless questions are off. A bot's needs no approval, and that includes words the bot repeats from someone else, so turn a bot off for the repository if you do not trust what it posts. A change can also be asked for on the run's page, which checks no repository access: whoever can open the page can ask, and on a [shared server](#on-a-shared-server) that is anyone who signs in.

**Secrets.** The agent gets the variables in your project's `.env`, and those you set under [`env` and `envFile`](./config-file.md#environment-variables). It can read them, so use keys with the least access that works. yok takes out of an env file any variable that would change the agent's own login, such as `ANTHROPIC_…` for Claude.

## What leaves the machine

yok sends no usage data to its makers. What leaves is what you turn on:

| What | Where it goes | When |
|---|---|---|
| Your prompt, and the code the agent reads | the company behind your agent's model | always. It is the agent's own traffic, under your own login. |
| The branch, the pull request and replies to its comments | GitHub or Bitbucket | in workflows with a commit or pull request step |
| Requests that read the pull request's checks, conflicts and comments | GitHub | every 2 minutes, while a run waits for its merge |
| The start of your prompt, each step's summary, questions, and the documents the steps wrote | Slack | only with [notifications](./team-chat.md) on |
| Each step's documents | Samskara | only with `samskara: { enabled: true }` |
| Whatever your code sends | where you send it | only with [subscribers](./subscribers.md) |
| Requests for fonts, and for the code that draws diagrams and the terminal | Google Fonts and jsDelivr | when your browser opens the run's page, or a plan page or proof report on its own |

Only files inside the run's `artifacts/` folder are ever posted. A symlink that points out of that folder is left out.

The agent also reads from what you connect: your [issue tracker](./issue-trackers.md), your [design tool](./design-tools.md), and any [MCP server](./agent-settings.md#give-the-agent-mcp-servers) you give it.

## On a shared server

The same program runs on one machine for a whole team, and everything above happens there, not on your laptop.

- People sign in with GitHub. You choose which GitHub organization may.
- Runs use the server's own logins: its agent account and its git access. A run started from Slack or from the **Home** page uses the GitHub login of the person who started it.
- Anyone who signs in can type to a running agent, and that agent can do whatever the server's user can. Let in only people you trust.
- That includes a run you started. A teammate who types in its terminal, asks its agent for something, or starts the changes on its page while it waits for its merge, makes it act with **your** GitHub login.

[yok for teams](./teams.md) has the reasons to run one, and [Set up a server](./shared-server.md) has the steps.

## Going deeper

This is the last page of the section. For the code behind it, see the [code map](./contribute/code-map.md). The [decision records](https://github.com/vertexcover-io/yok/blob/main/docs/adr/INDEX.md) say why each choice was made.
