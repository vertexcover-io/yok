# Architecture

What runs on your machine, and how the parts talk. You do not need this to use yok. It helps when you run it for a team, or want to know what you are installing.

```
 you ──► yok command ──┐
                       ├──► yok server ──► agent, in tmux ──► code
 you ──► run page ─────┘        │               │
                                │               │  "what is next?"
                                │               ▼  "here is my result"
                                │         workflow engine
                                ▼               │
                             yok.db ◄───────────┘
```

## The parts

| Part | What it does |
|---|---|
| **yok command** | What you type. It asks the server to act, and prints the answer. |
| **yok server** | Starts runs, serves the run page, and keeps the schedules. It listens only on your own machine. It starts when you first need it. |
| **Agent** | Claude Code, Codex or Pi, in its own tmux terminal. It does the work. |
| **Workflow engine** | Reads the workflow, picks the next step and checks each result. The agent calls it through `yok orchestrate`. |
| **yok.db** | A SQLite database in `~/.yok`. It records every event of every run. |

The command, the server and the engine are one program, so there is one thing to install.

## Why it is built this way

- **The engine is code, not a prompt.** The order of steps and the checks do not depend on the agent remembering them.
- **Everything is recorded.** That is how a run can stop at any point and carry on from there.
- **The agent is a normal session.** You can enter its terminal and talk to it at any time.

## On a shared server

The same program can run on one machine for a whole team. People sign in with GitHub, and start runs from their laptop, Slack or a pull request comment. [How to set one up](https://github.com/vertexcover-io/yok/blob/main/docs/guide/07-setup-and-first-run.md#9-run-yok-on-a-server).

## Going deeper

The [contributor guide](https://github.com/vertexcover-io/yok/blob/main/docs/guide/04-architecture.md) covers the packages and the code. The [decision records](https://github.com/vertexcover-io/yok/blob/main/docs/adr/INDEX.md) say why each choice was made.
