# Comment and approve

Talk to the agent about its work, right on the document. It works like comments in a shared doc, except that the agent answers.

Open the run with `yok view RUN_NAME`, go to **Artifacts** and pick a document. Its sections stand under its name: press one to go there, or press the name to fold them. Press **«** over the files to hide them and read with more room.

![A run's page: its documents on the left, the open document in the middle, the agent's panel on the right](./public/screenshots/run-artifacts.png)

## Comment

1. Select the words you mean, and press the **+** beside them or the `C` key. Or point at a paragraph, a list item, a table row or a diagram, and press the **+** beside it.
2. Write your comment or question in the box that opens, which quotes what you picked.
3. Pick who it is for: **Agent** or **Team**.
4. Press **Send**. Your comment shows in the panel on the right.

The agent replies under your comment and updates the document. A comment with replies shows how many it has: press that line, or the arrow at the top right, to read them. Its header stays at the top while you scroll through them. Press the arrow again to close them. Reply to go on, or press **Resolve** when it is settled. A long message shows its first lines; press **Show more** for the rest.

To read a long answer in comfort, press **Open large**, the two small arrows at the top right of its comment. The whole conversation opens in the middle of the page, over about 80% of the window, and you can reply and resolve there too. Press `Esc` to close it.

A comment on a diagram, a picture or a video is on the whole of it, so name the part you mean.

To comment on the whole document, press **Comment on file**, or `C` with nothing selected.

You can comment at any time, not only when the run waits for you. A line over the box says what will happen to your message. If the agent is busy, it reads your comment when it is free. While the run waits for its merge, you can [ask a question](#ask-a-question) or [ask for a change](./ask-for-changes.md#on-the-pull-request) the same way.

If the agent is waiting on a menu, such as a question or a request to run a command, yok checks whether your comment changes that choice. "Stop, we're dropping caching" closes a question about the cache, so the agent reads your comment at once. An unrelated comment leaves the menu open, and your comment says why it waits. yok never picks an option for you.

Text you left in the agent's input box usually stays there. When yok has to type the comment, as it always does for Codex, that text is lost.

## Approve

Some steps wait for your OK, such as [design](./skills.md#design) and [planning](./skills.md#planning). Press **Approve**, and the run carries on. If you ticked boxes in the document and have not sent them, the button sends them too.

You can also type `approve` in the agent's terminal.

When someone comments on [the pull request a run waits on](./ask-for-changes.md#on-the-pull-request), or starts the changes asked for on the run's page, the agent writes a draft first: the change it will make for each comment, and the exact words it will post. Nothing is pushed or posted until you approve it. Comment on the draft to change either.

> [!NOTE]
> When a run [asks no questions](./unattended-runs.md), these are approved automatically. You can still comment and ask the agent anything here.

## Ask a question

Type in the box beside the run and press **Send**, such as "why did you add a new table?". The top of the box says what you are asking about:

| What is open | Your question is about |
|---|---|
| **Overview**, **Activity**, **Terminal** or **Sessions** | the entire run |
| **Artifacts** | the open file |
| **Code** | the repository and its branch |

Selecting words or lines does not change that. To ask about them alone, press the **+** beside them. The answer comes back above the box. Until then, the line under your question says how long it has waited.

If the answer comes where you cannot see it, a notice in the corner says **Agent answered**. Press **Open** to go to it. The notice stays until you do, reach the answer another way, or close it with **×**.

You can ask while a run waits for its merge, which does not wake it. A [change you ask for](./ask-for-changes.md#on-the-pull-request) there is saved until you press **Start**. You can ask after a run has ended too. The agent then only answers, and changes nothing. To get changes, see [Ask for changes](./ask-for-changes.md).

## Talk to your team

To leave a note for people, pick **Team** in the comment box. The agent does not see it. The panel then has two sides, **Agent** and **Team**.

## Find a comment again

The panel lists the comments on what you have open, in the order they were begun, so the newest is just above the box. A reply does not move a comment. In a document, the number beside the words is the number on the comment. The bar under them counts the run's comments elsewhere: press it to list those too. Under the writer's name, each one says what it is on. Press that to go there.

Comments are written in Markdown: tables, code and mermaid diagrams show as they do in a document, in comments from GitHub too. **Open large**, at the top of the card, gives a diagram more room. A diagram that cannot be drawn, or that uses a picture from another site, shows as its code.

Every comment has an address you can share. Press **Copy link** at the top of its card to copy it: the run's address with `#comments/ID` after it, such as `#comments/c3`. It opens what the comment is on, with its replies beside it. Comments written on GitHub have one too.

A comment moves to **Outdated** when its words leave the file, or when the first or last line of its code changes. This is GitHub's own rule for code. A comment you resolve moves to **Resolved**. The number on **Agent** and **Team** counts every comment that is not resolved.

## Comment on code

Lines and files take comments once the repository has a pull request on GitHub. Until then, ask about the whole repository in the box beside the run.

Open **Code** and press the **+** beside a line of code, or press **Comment on file**. To comment on several lines, drag over the code or over the line numbers, then press the **+** beside the last of them. On a touch screen, the box opens as soon as you pick lines by their numbers. A press on the code clears the lines you picked. For the whole pull request, press **Comment on pull request** on **Description**. The same box opens. **Agent** asks the run's agent. **Team** posts on GitHub under your name.

Every comment on the pull request in GitHub shows on the panel's **Team** side. The code holds only a small mark with the writer's name. Press it to open the comment in the panel, or press what the comment is on, in the panel, to find it in the code.

On the card of a comment on code, **Comment on GitHub** replies to it, and **Ask agent** asks the run's agent about that line instead.
