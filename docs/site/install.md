# Install

About ten minutes. yok runs on macOS and Linux, arm64 and x64.

## What you are installing

| Part | What it is |
|---|---|
| **The `yok` program** | One file that holds the command you type, the server that runs your work, and the engine that picks each step. There is nothing else to host. |
| **yok's skills** | Written instructions, added to your coding agent as a plugin. |

yok does not write code itself. It runs a coding agent you already have, and uses a few common tools:

| Tool | What yok uses it for |
|---|---|
| Claude Code, Codex or Pi | the agent that does the work |
| git | a separate copy of your code for each run |
| tmux 3.3+ | keeps the agent running after you close the window |
| jq, curl | small jobs inside yok's steps |
| Bun | scripts in the `task` and `pr-fix` workflows |
| Node.js | `npm`, which installs yok |

Some workflows need more: `task`, `quick` and `co-design` also need [tools that test your app](./verification.md#set-it-up). If something is missing, yok tells you when you set up a project.

## 1. Install the tools

You need [Node.js](https://nodejs.org/en/download) first, and on macOS [Homebrew](https://brew.sh). Then:

::: code-group

```sh [macOS]
brew install git tmux jq curl oven-sh/bun/bun
npm i -g @anthropic-ai/claude-code
```

```sh [Ubuntu 24.04+]
sudo apt install git tmux jq curl unzip
curl -fsSL https://bun.sh/install | bash
npm i -g @anthropic-ai/claude-code
```

:::

Ubuntu 22.04 ships tmux 3.2a, which is too old. Build tmux from source there.

Run `claude` once and sign in.

Want Codex or Pi as well? See [Coding agents](./coding-agents.md).

## 2. Install yok

```sh
npm i -g @vertexcover/yok
yok plugin install
```

The first command installs the program. The second adds the skills to every agent it finds.

## 3. Check it

```sh
yok --version
```

**It worked when** this prints a version number. If the command is not found, open a new terminal and try again.

Next: [Set up a project](./set-up-a-project.md). It checks that the other tools are there too.

## Update

```sh
yok update
yok server restart
```

The first command updates the program and the skills together. The second makes the running server use the new version. Runs in progress keep going.

## Uninstall

```sh
yok uninstall
npm rm -g @vertexcover/yok
```

This deletes `~/.yok`, which holds the record of past runs. The `.yok/` folders inside your projects stay.
