# chat

Thinks an idea through with you in a live terminal, and writes the specs, mockups and notes that come out of it beside the conversation.

## When it runs

It is the one step of the `chat` workflow, which the Chats page starts when you press "Start chat". You never invoke it yourself. See [Chats](https://github.com/vertexcover-io/yok/blob/main/docs/site/chats.md) for the page.

## What it does

1. Talks it through: reads the part of the project your idea touches, answers, and asks about one open choice at a time.
2. Writes down what is worth keeping, in the chat's `artifacts/` folder. Every file there shows on the page at once, and your comments on one reach the agent as messages.
3. Starts a run when you ask: it uses the [run](../run/README.md) skill, which asks yok to start it, and you confirm on the page.

It changes no code, and it never finishes by itself: the conversation stays open until you stop the chat, and opening the chat again carries it on.

## Inputs and outputs

- Reads: `idea`, your first message.
- Writes: any file under `.yok/CHAT_NAME/artifacts/`. It declares no artifacts, since a chat shows every file in that folder.

## Files

- `SKILL.md`: the rules that hold throughout and the three parts of a chat.
- `evals/evals.json`: eval cases for the skill.
