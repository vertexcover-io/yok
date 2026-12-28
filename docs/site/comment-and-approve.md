# Comment and approve

Talk to the agent about its work, right on the document. It works like comments in a shared doc, except that the agent answers.

Open the run with `yok view RUN_NAME`, go to **Artifacts** and pick a document.

![A run's page: its documents on the left, the open document in the middle, comments on the right](./public/screenshots/run-artifacts.png)

## Comment

1. Turn on **Comment mode**, or press `C`.
2. Select the words you mean, and write your comment.
3. Press **Send**. To send several together, press **Add to batch** on each one, then send them all.

The agent replies under your comment and updates the document. Reply to go on, or press **Resolve** when it is settled.

To comment on all of it, press **Comment on whole file**.

You can comment at any time, not only when the run waits for you. If the agent is busy, it reads your comment when it is free. While the run waits for its merge there is no agent, so it reads your comment when it next comes back; to bring it back, comment on the pull request instead.

## Approve

Some steps wait for your OK, such as [design](./skills.md#design) and [planning](./skills.md#planning). Press **Approve**, and the run carries on. If you have comments you have not sent, the button sends them too.

You can also type `approve` in the agent's terminal.

When someone comments on [the pull request a run waits on](./ask-for-changes.md#on-the-pull-request), the agent writes a draft first: the change it will make for each comment, and the exact words it will post. Nothing is pushed or posted until you approve it. Comment on the draft to change either.

> [!NOTE]
> When a run [asks no questions](./unattended-runs.md), these are approved automatically, and the agent takes no comments on this page until the run has ended. To step in sooner, use the **Terminal** tab.

## Ask a question

Press **Ask or comment** at the top, then **Ask agent**, to ask about the whole run, such as "why did you add a new table?".

You can ask after a run has ended too. The agent then only answers, and changes nothing. To get changes, see [Ask for changes](./ask-for-changes.md).

## Talk to your team

The comments panel has two sides. **Agent** is for the run's agent. **Team** is for people, and the agent does not see it. On the **PR** tab, Team shows the pull request's comments on GitHub, and what you write there is posted under your name.
