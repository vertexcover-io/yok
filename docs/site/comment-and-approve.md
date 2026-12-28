# Comment and approve

Talk to the agent about its work, right on the document. It works like comments in a shared doc, except that the agent answers.

Open the run with `yok view RUN_NAME`, go to **Artifacts** and pick a document. In a long one, press its name again to list its headings.

![A run's page: its documents on the left, the open document in the middle, the agent's panel on the right](./public/screenshots/run-artifacts.png)

## Comment

1. Select the words you mean, and press **Comment** or the `C` key.
2. Write your comment.
3. Press **Send**. To send several together, press **Add to batch** on each one, then send them all. Until you send them, you can still change or discard each one in the agent's panel.

The agent replies under your comment and updates the document. Reply to go on, or press **Resolve** when it is settled.

To comment on all of it, press **Comment on file**, or `C` with nothing selected.

You can comment at any time, not only when the run waits for you. If the agent is busy, it reads your comment when it is free.

## Approve

Some steps wait for your OK, such as [design](./skills.md#design) and [planning](./skills.md#planning). Press **Approve**, and the run carries on. If you have comments you have not sent, the button sends them too.

You can also type `approve` in the agent's terminal.

> [!NOTE]
> When a run [asks no questions](./unattended-runs.md), these are approved automatically, and the agent takes no comments until the run has ended. To step in sooner, use the **Terminal** tab.

## Ask a question

Type in the box beside the run and press **Send**, to ask about the whole run, such as "why did you add a new table?". The box is beside every tab of the run's page, and the answer comes back above it. Until then, moving dots under your question show that the agent has it.

You can ask after a run has ended too. The agent then only answers, and changes nothing. To get changes, see [Ask for changes](./ask-for-changes.md).

## Talk to your team

To leave a note for people, select text in a document, press **Comment**, then pick **Team**. The agent does not see it. The panel then has two sides, **Agent** and **Team**.

To comment on a pull request, open **Code and PR** and press **Comment on GitHub** on **Description**, or pick a line of code first. It is posted on GitHub under your name. The pull request's comments from GitHub show there too, under their lines and on **Description**. Under a comment on the code, **Comment on GitHub** replies to it, and **Ask agent** asks the run's agent about that line instead.
