# System prompt and MCP servers

Two settings that shape the agent itself. Both go in a workflow, or in `orchestrate.config.yaml` to cover every workflow. To choose models, see [Models and tiers](./config-file.md#models-and-tiers).

## Change the system prompt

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

## Give the agent MCP servers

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
