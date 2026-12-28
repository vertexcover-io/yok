# Comment and approve

Talk to the agent about its work, right on the document. It works like comments in a shared doc, except that the agent answers.

Open the run with `yok view RUN_NAME`, go to **Artifacts** and pick a document. In a long one, press its name again to list its headings.

![A run's page: its documents on the left, the open document in the middle, the agent's panel on the right](./public/screenshots/run-artifacts.png)

## Comment

1. Select the words you mean, and press **Comment** or the `C` key. Or point at a paragraph, a list item, a table row or a diagram, and press the **+** beside it.
2. Write your comment.
3. Pick who it is for: **Agent** or **Team**.
4. Press **Send**. Your comment shows in the panel on the right.

The agent replies under your comment and updates the document. A comment with replies shows how many it has: press that line to read them, and again to close them. Reply to go on, or press **Resolve** when it is settled. A long message shows its first lines; press the arrow under it for the rest.

A comment on a diagram or an image is on the whole of it, so name the part you mean.

To comment on the whole document, press **Comment on file**, or `C` with nothing selected.

You can comment at any time, not only when the run waits for you. If the agent is busy, it reads your comment when it is free.

## Approve

Some steps wait for your OK, such as [design](./skills.md#design) and [planning](./skills.md#planning). Press **Approve**, and the run carries on. If you ticked boxes in the document and have not sent them, the button sends them too.

You can also type `approve` in the agent's terminal.

> [!NOTE]
> When a run [asks no questions](./unattended-runs.md), these are approved automatically, and the agent takes no comments until the run has ended. To step in sooner, use the **Terminal** tab.

## Ask a question

Type in the box beside the run and press **Send**, to ask about the whole run, such as "why did you add a new table?". The box is beside every tab of the run's page, and the answer comes back above it. Until then, moving dots under your question show that the agent has it.

You can ask after a run has ended too. The agent then only answers, and changes nothing. To get changes, see [Ask for changes](./ask-for-changes.md).

## Talk to your team

To leave a note for people, pick **Team** in the comment box. The agent does not see it. The panel then has two sides, **Agent** and **Team**.

## Find a comment again

The panel puts the comments on what you have open first. The rest are under **Elsewhere**, one short line each. Press a line to go to its place. On tabs with nothing to comment on, such as **Overview**, all of them are listed by place.

A comment moves to **Outdated** when its words leave the file, or when the first or last line of its code changes. This is GitHub's own rule for code. A comment you resolve moves to **Resolved**. The number on **Agent** and **Team** counts every comment that is not resolved.

## Comment on code

Open **Code** and pick a line of code, or press **Comment on file**. For the whole pull request, press **Comment on pull request** on **Description**. The same box opens. **Agent** asks the run's agent. **Team** posts on GitHub under your name.

Every comment on the pull request in GitHub shows on the panel's **Team** side. The code holds only a small mark with the writer's name. Press it to open the comment in the panel, or press **Go to line** in the panel to find it in the code.

On the card of a comment on code, **Comment on GitHub** replies to it, and **Ask agent** asks the run's agent about that line instead.
