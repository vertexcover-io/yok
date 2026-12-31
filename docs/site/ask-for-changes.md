# Ask for changes

The work is not what you wanted. The earlier you say so, the cheaper it is to change, so this page follows a task from its design to its pull request.

| The task is at | The best way to change it |
|---|---|
| [the design or the plan](#at-the-design-or-the-plan) | comment on the document |
| [the build](#while-it-is-building) | tell the agent |
| [a pull request, and the run says `Waiting for merge`](#on-the-pull-request) | comment on the pull request, or ask on the run's page |
| [a pull request whose run has ended, one small change](#one-small-change-after-the-run-has-ended) | `yok resume`, and ask |
| [any other pull request, or a bigger change](#any-other-pull-request) | `yok run pr-fix` |

Has the run itself stopped or failed? See [Get a run going again](./get-a-run-going-again.md).

## At the design or the plan

Nothing is built yet, so this is the best place to change your mind. [Comment on the document](./comment-and-approve.md#comment). The agent updates it, and waits for you to approve.

## While it is building

Open the agent, and type what you want changed:

```sh
yok attach RUN_NAME
```

If it is going the wrong way fast, press `Esc` first to interrupt it. Leave with ``Ctrl-\``. The **Terminal** tab on the run's page does the same.

To see how far it is, open [**Code**](./follow-your-runs.md#watch-the-code) on that page: it shows the code as the agent changes it. You can also write to the agent in the box beside it. The agent reads that when it is free.

## On the pull request

A `task` or `quick` run stays on its pull request until it is merged, on GitHub. Say what you want there, the way you would to a colleague: on a line of the code, or in the conversation.

1. When you have been quiet for 5 minutes, the agent comes back and reads every new comment.
2. It writes one draft: what it will change, and the exact words it will answer. The run waits for you to [approve it](./comment-and-approve.md#approve).
3. It makes the changes, pushes once, and answers each comment in its own thread. Resolving a thread is up to you.

Failed checks and conflicts need no comment: the agent [works on them by itself](./life-of-a-run.md#while-it-waits-for-the-merge). When a comment asks for too much for one round, such as something that needs a design, the answer says so and leaves it to you.

Only people who can write to the repository, and bots such as a review app, can ask for changes this way.

You can also ask on the run's page, in the box beside it or in a comment on a document or a line of code. The change is saved, not begun: the comment says **Not started**, and it joins a list over the box. Ask for as many as you like, and press **Remove** on one you no longer want. A question about a change does not take it off the list. **Start** then brings the agent back within seconds, with all of them at once. It shows you a draft first here too, and answers under your comment, not on the pull request. If the agent cannot tell whether you want a change, it asks. If the pull request is merged or closed first, your comment says so.

**Do not start the comment with `/yok` here.** That starts a separate [`pr-fix`](#any-other-pull-request) run, and this run reads the comment too, so both would do the work. Yok does not check for this.

## One small change, after the run has ended

The run is over, but its agent still has the whole conversation. Bring it back and ask, with nothing to explain again:

```sh
yok resume RUN_NAME
```

> The reviewer wants the limit in the config, not hard-coded. Change it, run the tests and push.

The agent does only what you ask here. It does not review or test the change unless you say so.

## Any other pull request

Start a new run on the pull request. It can be any pull request, even one a person wrote. Yok does not check whether another run is working on it, so make sure none is:

```sh
yok run pr-fix --input pr=42 --prompt "fix the review comments and the conflict"
```

It reads the open comments, and shows you a design and a plan to [approve](./comment-and-approve.md#approve). Then it makes the changes, reviews and tests them, pushes to the same pull request and replies there.

- **To fix one thing only,** name it: `--prompt "only fix the comment about the missing index"`.
- **To skip the approvals,** add `--interaction false`.
- **To start it from GitHub,** comment `/yok fix the review comments` on the pull request. This needs [a shared server](./git-providers.md#start-a-run-from-a-pull-request-comment).

## When the idea was wrong

Starting again with a better prompt is often quicker than correcting the old run:

```sh
yok stop RUN_NAME            # if it is still going, or waits for its merge
yok run task --prompt "…"
```

If the old run opened a pull request, close it yourself.

## So it does not happen again

If the agent would make the same mistake next time, [save a learning](./project-rules.md#learnings).
