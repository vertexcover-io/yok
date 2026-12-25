# Is yok safe? Access, keys and cost

Read this before your first run.

## What the agent can touch

The agent runs on your machine, as you. yok does not lock it in a container.

| | |
|---|---|
| **Your code** | Each run works in its own checkout under `.worktrees/`, on its own branch. Your open files stay as they are. |
| **The rest of your machine** | The agent can run commands, so it can reach what you can reach. The separate checkout keeps work apart; it is not a wall. |
| **Your git host** | A run pushes its branch and opens a pull request with your login. No shipped workflow merges. You do that. |

With Claude, your own Claude Code permission settings apply. Claude may stop and ask before a command, and the run waits for you.

yok also marks the project folder as trusted in Claude's config, so a run does not stop at Claude's first-time questions.

### Codex has no sandbox

yok starts Codex with approvals and the sandbox turned off, because inside the sandbox it cannot record its progress. Sandbox and approval settings in your `~/.codex/config.toml` are ignored. **A Codex run can change any file you can, without asking.**

For more distance, run yok on a separate machine or under a separate user account.

## Where your keys go

- Put keys in `.env` at the root of the repository, and keep `.env` out of git.
- The agent can read what is in `.env`. Give it keys with the least access that works.
- For MCP servers, the config holds the *name* of a key and `.env` holds its value.
- Never paste a key into a prompt. Prompts are saved with the run.

## What leaves your machine

- Your agent sends code to its own provider, as it does without yok.
- Slack gets updates and the documents a run writes, only when you turn it on.
- `samskara: { enabled: true }` in the config uploads each step's documents to Samskara. It is off unless you add it.

## What it costs

yok uses your own Claude or Codex account. A full `task` run uses many agent turns, so it costs far more than one chat message.

To see what a Claude run cost, open its page, go to **Sessions** and look at **Cost**. **Usage details** splits it by model.

yok has no spending limit. To spend less:

- use `quick` for small changes;
- point the `deep` [tier](./config-file.md#models-and-tiers) at a cheaper model;
- stop a run that is going nowhere with `yok stop RUN_NAME`.
