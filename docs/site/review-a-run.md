# Review a run

Every run has a page in your browser. It is where you read what the agent wrote, comment on it and approve it.

```sh
yok view RUN_NAME    # one run
yok view             # the list of runs
```

## The tabs

| Tab | What you do there |
|---|---|
| **Workflow** | see each step, its status and its result |
| **Artifacts** | read and comment on the design, the plan and the proof report |
| **Sessions** | read what the agent said and did, and what it cost |
| **PR** | read the diff, comment, see the checks and merge (GitHub only) |
| **Terminal** | type to the agent, while it is running |

## Comment on a design or plan

1. Open the document in **Artifacts**.
2. Select the text you mean and write your comment. **Comment on whole file** covers the rest.
3. Send it. The agent replies under your comment and updates the document.

This is the cheapest moment to change anything, because no code exists yet.

## Approve

Press **Approve**. The run carries on. If you have comments you have not sent, the button reads **Send 2 and approve** and does both.

You can also type `approve` in the agent's terminal.

> [!NOTE]
> With `--interaction false`, and in runs started by Slack or a schedule, nobody is there to approve. Designs and plans are then approved automatically.

## Ask about the whole run

Press **Ask or comment** at the top. The panel has two sides:

- **Agent:** the run's agent answers.
- **Team:** notes for people. On the PR tab, these are the pull request's comments on GitHub.

You can ask after a run has ended too, such as "why did you add a new table?". The agent then answers only and changes nothing. To get changes, see [Fix or change a task](./fix-a-task.md).
