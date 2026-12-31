# Life of a run

An agent left alone for an hour tends to skip steps, stop early, or say it is done when it is not. So in a run, the agent never decides what comes next. yok does. This page follows a run from start to finish.

## The parts

| Part | What it does |
|---|---|
| **yok command** | What you type. It asks the server to act, and prints the answer. |
| **yok server** | Starts runs and serves yok's pages in your browser. It starts by itself when you first need it. |
| **Agent** | Claude Code, Codex or Pi, in a terminal of its own. It does the work. |
| **Engine** | Reads the workflow, picks the next step and checks each result. It is code, not a prompt, so the order of the steps does not depend on the agent remembering it. |
| **Record** | A database where yok writes down every step, check and question. |

The command, the server and the engine are one program, so there is one thing to install.

## The loop

```
 you ──► yok run ──► server ──► opens the agent in a terminal
                                          │
            ┌─────────────────────────────┘
            ▼
   agent:  "what is next?"  ◄──────────────────────────┐
            │                                           │
            ▼                                           │
   engine: picks the step, records that it started      │
            │                                           │
            ▼                                           │
   agent:  does the step, hands in the result  ◄──┐     │
            │                                     │     │
            ▼                                     │     │
   engine: checks the result                      │     │
            ├── refused: says what is wrong ──────┘     │
            └── accepted: records that it completed ────┘

   no step left ──► the run is finished
```

1. **You start a run.** The server checks that the machine has what the workflow needs. Then it opens the agent in a terminal and sends it one message: run this workflow.
2. **The agent asks what is next.** It does this with a command, `yok orchestrate next`.
3. **The engine answers.** It reads the workflow and the record, picks the step, writes down that the step started, and replies with the step's instructions and its input.
4. **The agent does the step,** as it would do any task you gave it.
5. **The agent hands in the result,** with `yok orchestrate done`: a small output, a summary for people (a headline and a few labelled facts), and the documents it wrote.
6. **The engine checks the result.** If it passes, the step is recorded as completed. If it does not, the agent is told what is wrong, and hands it in again. [What counts as done](./what-counts-as-done.md) has the checks.
7. **Back to 2,** until the engine replies that the run is finished. yok then closes the agent's terminal. It also closes it [while the run waits for its merge](#while-it-waits-for-the-merge).

Only the engine can record that a step started or completed. If the agent tries to write those lines itself, or to change the record's file, the call is refused.

Not every step is the agent's own work. A workflow can also run a script, repeat a group of steps, choose between two paths, or clear the agent's memory. The engine decides and records those in the same way. [All step types](./workflow-file.md#node-types).

On Claude, steps that do not wait for each other run at the same time. In the `task` workflow, `baseline` runs beside `design`. Codex and Pi run one step at a time.

The agent is an ordinary session of your coding agent. You can [enter its terminal](./follow-your-runs.md#inside-the-agent) and talk to it at any time.

## What keeps it moving

An agent does not always keep to the loop. These are the ways it leaves it, and what yok does about each:

| What happens | What yok does |
|---|---|
| The agent ends its turn with a step still open, or without asking what is next | Sends it back, with the command it still owes. If it stops again at the same place without doing any work, the run becomes `blocked` and you are told. In a run with [questions off](./unattended-runs.md), the step fails instead. |
| The agent asks you a question | Marks the run `blocked` until you answer, or until its [time limit](./unattended-runs.md#don-t-let-a-question-hold-up-the-night) is over. |
| The agent asks a question in a run with questions off | Refuses the question. The agent must pick a sensible default and write it down, or fail the step and list what it needed to know. A review, QA or fix step may ask one question and wait, but not on Codex and not in a scheduled run. |
| A design or a plan waits for [your approval](./comment-and-approve.md#approve) | Lets the agent stop. Your approval, or your comments, start it again. |
| Claude reaches a usage limit, or its servers return an error | Waits, then carries on. See below. |
| The terminal closes, after a reboot or a crash | Nothing is lost, because the run is in the record and not in the terminal. `yok resume` reopens the same conversation, and the engine hands out the open step again. |

### When Claude hits a limit or an error

| What happened | What yok does |
|---|---|
| Claude's usage limit | Waits until the limit resets, then restarts Claude in the same conversation. If Claude gives no reset time, yok waits 15 minutes and tries again, up to 20 times in a row. |
| A temporary error from Claude's servers | Waits 30 seconds and tells Claude to continue. If the error comes back, it waits 1, then 2, then 4 minutes. |
| Claude's context is full | Nothing, because Claude [compacts the conversation](./models-and-memory.md#when-the-context-is-full) and carries on. If compacting fails, the run becomes `blocked` at once and yok tells you. |

While yok waits, the run is `blocked`. In your browser it reads **Paused**, with the time it goes on. If the tries run out, the run stays `blocked` and yok tells you, in [your team chat](./team-chat.md) if you have connected it. Then see [Get a run going again](./get-a-run-going-again.md#it-is-blocked).

> [!NOTE]
> yok does this for Claude only. With [Codex or Pi](./coding-agents.md), wait until the agent works again, then use `yok attach` or `yok resume`.

## While it waits for the merge

A `task` or `quick` run does not end when it opens its pull request. It stays on it until you merge or close it:

1. **The run waits.** Its page says `Waiting for merge`, and the agent's terminal closes. No agent runs while it waits.
2. **The server looks at the pull request** every 2 minutes. A failed check, a conflict with the base branch or a comment is new work.
3. **It lets things settle.** It waits until every check has ended and people have been quiet for 5 minutes, but no longer than 30 minutes. Then it opens the agent again, in the same conversation, with one list of what is new.
4. **The agent does one round.** It fixes what it can, pushes once and answers on the pull request. Before it does anything about a person's comment, it asks for [your approval](./comment-and-approve.md#approve). Then the run waits again.
5. **You end it.** When you merge the pull request, the run finishes as `completed`; `task` runs its last step, `retro`, first. When you close it, the run is `cancelled`. If you merged the work by hand, or yok cannot see the pull request, press **Mark as merged** or **Mark as closed** on the run's page: the run ends the same way, and nothing changes on GitHub.

- **Ask on the run's page too.** A question there is answered without waking the run. The [changes you ask for](./ask-for-changes.md#on-the-pull-request) are saved until you press **Start**. The agent then comes back at once with all of them, without the wait of step 3. When it comes back for something else first, your list stays until it is done.
- **What stays yours:** yok never merges or approves a pull request, never resolves a person's thread, and never runs a CI job again.
- **A check that keeps failing:** at the third failure in a row, the agent asks you whether to try again or leave it. A check that fails on the base branch too is left alone, and named on the pull request.
- **The server must be running.** One that was off, or a laptop that slept, looks at every waiting run as soon as it is back.

You can change [the 2 and the 5 minutes](./config-file.md#pull-requests). To end one run at the pull request instead, [skip the step](./commands.md#options-of-yok-run). On Bitbucket, a run always ends there.

## Statuses

```
 starting ──► running ◄──► blocked
                 │
       ┌─────────┼──────────┐
       ▼         ▼          ▼
   completed   failed   cancelled
```

| Status | What it means |
|---|---|
| `starting` | The agent's terminal is opening. The run has no name yet. |
| `running` | The agent is working. |
| `blocked` | The agent cannot go on by itself. It asked a question, it waits for you to approve a document, yok is waiting out a limit or an error, or the agent stopped making progress. A run that [waits for its merge](#while-it-waits-for-the-merge) is `blocked` too; its page says `Waiting for merge`. |
| `completed` | No step is left, and no failure stopped the run. |
| `failed` | A step failed, and the workflow did not allow for that. |
| `cancelled` | Someone stopped it with `yok stop`, or closed its pull request without merging it. |
| `gone` | The run was still going, but its terminal has closed. A run that waits for its merge is never `gone`. |

`failed`, `cancelled` and `gone` are not the end. Finished steps are kept, so the run can carry on from where it stopped. [Get a run going again](./get-a-run-going-again.md) says what to do for each status.

Two more are rare: `missing` and `unreadable` mean yok cannot read the run's state.

**Next:** a step ends only when the engine accepts it. [What counts as done](./what-counts-as-done.md).

Working on yok itself? [One task, through the code](./contribute/one-task.md) follows the same loop with file names.
