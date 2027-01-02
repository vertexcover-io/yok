# Chats

A chat is a place to think an idea through with an agent before anything is built. You talk in a live terminal, the files the agent writes show beside it, and when you are ready you have it start a [run](./start-a-run.md).

A chat changes no code. Its agent reads the project, writes specs, mockups and notes, and asks yok to start runs. The code changes happen in those runs.

## Start one

Run `yok view` and open **Chats** in the menu. Say what you want to figure out, pick the project and the agent (Claude, Codex or Pi), and press **Start chat**.

The chat is called "New chat" until the agent has named it from your first message.

## Find a chat again

The list on the left holds every chat you started, the one used last first. Press `/` and type part of a name, a project or an agent to narrow it. Under each name stands what the chat is doing:

| Status | What it means |
|---|---|
| **Your turn** | the agent waits for your next message |
| **Working** | the agent is busy |
| **Asked you a question** | it shows a question or a menu in its terminal |
| **Wants to start a run** | open the chat to start the run or cancel it |
| **Stopped** | you stopped it, or its agent ended by itself; open the chat to carry on |
| **Resuming** | its agent is starting again, in the same conversation |

The number beside **Chats** in the menu counts the chats that asked you a question or want to start a run. Chats show only here, never on **Home** or **Runs**.

On a [shared server](./shared-server.md) the list holds only your own chats. A chat's link opens it only for its owner. But chats are not private: a teammate who has a chat's id can open it at `/runs/CHAT_ID`, as they can any run, and type in its terminal.

## Read and comment on its files

Everything the agent writes in `.yok/CHAT_NAME/artifacts/` shows under **Artifacts** as soon as it is there. Press a file to read it, and **All files** to go back.

Comments work as they do [on a run's page](./comment-and-approve.md): select some words and press the **+**, press the **+** beside a part of an HTML page, or press **Comment on file**. **Send to terminal** gives that comment to the agent at once, and the agent answers in the terminal. The words stay marked with the comment's number.

Press **»** to fold the files away and give the terminal the room.

## Start a run from it

Ask for it in the terminal: "start a run for the API part". The agent works out the workflow and the prompt, and a box shows them to you. Change what you like, then press **Start run**. yok tells the agent, in the terminal, whether the run started or you cancelled it.

The run is like any other: it has its own page and its own terminal, and a notice links to it. Its prompt names the chat's files by their full path, so keep them where they are until the run has read them.

## Stop and resume

**Stop chat** closes the agent and frees its place. The chat stays in the list, and opening it picks up the same conversation. One that is still called **New chat** has none yet, so it starts again from your first message. A message sent to a stopped chat waits until you open it.

## How many run at once

Each person has two limits on chats whose agent is running. Runs do not count.

| Setting | Default | What happens there |
|---|---|---|
| `YOK_CHATS_SOFT_LIMIT` | 4 | starting or opening one more closes idle agents, the one used longest ago first |
| `YOK_CHATS_HARD_LIMIT` | 6 | a chat that is not running does not open until you stop one, or one finishes |

A chat closed to make room still reads **Your turn**. Opening it resumes its agent.

yok never closes the chat you have on screen, an agent that is working, or one that shows a question. If every other chat is like that, you go over the soft limit.

To change a limit, put it in `~/.yok/.env`:

```sh
YOK_CHATS_SOFT_LIMIT=6
YOK_CHATS_HARD_LIMIT=10
```
