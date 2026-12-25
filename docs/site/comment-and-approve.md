# Comment and approve

Talk to the agent about its work, right on the document. Open the run with `yok view RUN_NAME` and go to **Artifacts**.

![A run's page: its documents on the left, the open document in the middle, comments on the right](./public/screenshots/run-artifacts.png)

## Comment

1. Turn on **Comment mode**, or press `C`.
2. Select the words you mean, and write your comment.
3. Press **Send**. To send several together, press **Add to batch** on each one, then send them all.

The agent replies under your comment and updates the document. Reply to go on, or press **Resolve** when it is settled.

To comment on all of it, press **Comment on whole file**.

## Approve

Some steps wait for your OK, such as [design](./skills.md#design) and [planning](./skills.md#planning). Press **Approve**, and the run carries on. If you have comments you have not sent, the button sends them too.

You can also type `approve` in the agent's terminal.

> [!NOTE]
> When a run [asks no questions](./run-unattended.md), these are approved automatically.

## Ask a question

Press **Ask or comment** at the top to ask about the whole run, such as "why did you add a new table?".

You can ask after a run has ended too. The agent then only answers, and changes nothing. To get changes, see [Fix or change a task](./fix-a-task.md).

## Talk to your team

The comments panel has two sides. **Agent** is for the run's agent. **Team** is for people, and the agent does not see it. On the **PR** tab, Team shows the pull request's comments on GitHub, and what you write there is posted under your name.
