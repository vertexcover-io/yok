# Coding agents

yok does not write code itself. It runs Claude Code, Codex or Pi, with your own account.

## Which one?

**Start with Claude Code.** The workflows yok ships run on it, and it supports everything yok does. Use Codex or Pi in workflows of your own.

| | Claude Code | Codex | Pi |
|---|---|---|---|
| Runs the shipped workflows | yes | setup only | no |
| Waits out a usage limit by itself | yes | no | no |
| Changes model between steps | yes | no | yes |
| Frees its memory between steps | yes | no | yes |
| Uses helper agents for steps | yes | no | yes |
| Runs steps side by side | yes | no | no |
| Takes [answers on the run's page](./follow-your-runs.md#answer-the-agent-s-question) | yes | no | no |
| Runs on a [schedule](./schedules.md) | yes | no | no |
| Checks risky commands first | yes, by your settings | no | no |

## Choose one

Set `agent` at the top of a workflow. One run uses one agent.

```yaml
name: my-flow
agent: codex      # claude (the default), codex or pi
```

After you install a new agent, run `yok plugin install` to give it yok's skills.

## Claude Code

```sh
npm i -g @anthropic-ai/claude-code
```

yok opens a normal session, so your own settings, plugins and `CLAUDE.md` apply.

### Permissions

yok uses the permission mode you already have. In current versions of Claude Code, that is **auto mode** unless you changed it: Claude checks each action itself, blocks the risky ones, and rarely stops to ask.

If you picked a stricter mode, Claude asks before some commands, and **the run waits until you answer**. For runs you want to leave alone, set auto mode in `~/.claude/settings.json`:

```json
{ "permissions": { "defaultMode": "auto" } }
```

A [schedule](./schedules.md) always uses auto mode, unless its `permissionMode` says otherwise. [How the modes work](https://code.claude.com/docs/en/permission-modes).

### Usage limits and cost

When Claude reaches a usage limit, yok [waits and carries on](./life-of-a-run.md#when-claude-hits-a-limit-or-an-error).

To see what a run cost, open its page and look at **Cost** on **Overview**. **Sessions** shows the cost of each session.

![A run's page on its Sessions tab, with the cost of the whole run at the top and of each session below](./public/screenshots/run-cost.png)

This is what Claude Code reports for each session. Codex reports none, so its runs say **Not available**.

yok has no spending limit; to spend less, use `quick` for small changes, or a cheaper model for the `deep` [tier](./config-file.md#models-and-tiers).

## Codex

```sh
npm i -g @openai/codex
```

- **It runs with no sandbox and no approvals,** because inside the sandbox it cannot record its progress. Your own sandbox settings are ignored, so a Codex run can change any file you can, without asking.
- It uses the model for the run's default [tier](./config-file.md#models-and-tiers) from start to finish.

## Pi

```sh
npm i -g @earendil-works/pi-coding-agent
```

yok needs Pi 1.4.0 or newer.

### Your Pi extensions are turned off

In a run, yok starts Pi without the extensions you installed, so a run behaves the same on every machine. It loads only:

- yok's own extension and skills;
- `pi-subagents`, for helper agents;
- `@juicesharp/rpiv-ask-user-question`, so it can ask you things;
- Pi's MCP support, when you set [`mcpServers`](./agent-settings.md#give-the-agent-mcp-servers).

There is no setting to add one of yours back. To give Pi more tools, use `mcpServers`. Pi on its own, outside yok, keeps all your extensions.

### Set its models

yok has no built-in models for Pi. With none set, every step uses Pi's own default. To choose, name both tiers, because the shipped steps ask for `fast` and `deep`:

```yaml
agents:
  pi:
    tiers:
      default: deep
      models:
        fast: { model: YOUR_FAST_MODEL }
        deep: { model: YOUR_BEST_MODEL, effort: high }
```

## What you can change for any agent

| To change | Use |
|---|---|
| the model for each kind of step | [tiers](./config-file.md#models-and-tiers) |
| its standing instructions | [`systemPrompt`](./agent-settings.md#change-the-system-prompt) |
| its tools | [`mcpServers`](./agent-settings.md#give-the-agent-mcp-servers) |
| the variables it sees | [`env` and `envFile`](./config-file.md#environment-variables) |
| project rules | `AGENTS.md` |

> [!NOTE]
> yok ignores `ANTHROPIC_…` and `CLAUDE_…` keys in your `.env` when it runs Claude, and `OPENAI_…` and `CODEX_…` keys when it runs Codex. Those are usually your app's keys, and would swap out your own login. To set one for the agent on purpose, put it under `env` in the config.
