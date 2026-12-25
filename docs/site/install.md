# Install

About ten minutes. yok runs on macOS and Linux, arm64 and x64.

## 1. Install the tools yok uses

You need Node.js, for `npm`. Then:

::: code-group

```sh [macOS]
brew install gh git tmux jq curl oven-sh/bun/bun
npm i -g @anthropic-ai/claude-code
```

```sh [Ubuntu 24.04+]
sudo apt install git tmux jq curl
curl -fsSL https://bun.sh/install | bash
npm i -g @anthropic-ai/claude-code
```

:::

On Linux, install the GitHub CLI from [its install page](https://github.com/cli/cli/blob/trunk/docs/install_linux.md). yok needs tmux 3.3 or newer; Ubuntu 22.04 ships 3.2a, so build tmux from source there.

Sign in to both:

```sh
gh auth login
claude          # sign in, then leave with /exit
```

yok uses the `gh` login to open pull requests. If your code is on Bitbucket, see [`gitHost`](./config-file.md#git-host) instead.

## 2. Install yok

```sh
npm i -g @vertexcover/yok
yok plugin install
```

The first command installs the `yok` program. The second adds yok's skills to every agent it finds: Claude Code, Codex or Pi.

## 3. Check it

In any git repository:

```sh
yok --version
yok doctor
```

The doctor prints one row per check, with the fix beside each. `FAIL` stops a run; `WARN` does not.

**It worked when** only `orchestrate-config` and `yok-gitignored` still fail. The next page fixes those two.

Next: [Set up a project](./set-up-a-project.md).

## Using Codex

```sh
npm i -g @openai/codex
yok plugin install
```

Let Codex run helpers side by side by adding this to `~/.codex/config.toml`. If the file already has an `[agents]` section, put the lines in that one.

```toml
[agents]
max_concurrent_threads_per_session = 6
max_depth = 2
```

The shipped `task` and `quick` workflows run on Claude. A [workflow of your own](./create-a-workflow.md) picks Codex with `agent: codex`. Read [Is yok safe?](./safety.md#codex-has-no-sandbox) first.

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
