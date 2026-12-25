# The run's record

yok writes down everything that happens in a run. When a run surprises you, you do not have to guess what the agent did: you can look.

There are two parts:

| | What it is | It answers |
|---|---|---|
| **Event log** | a diary: every start, finish, check, question, comment and failure, in order | what happened, and when? |
| **State** | where the run is now, worked out from the diary | what is it doing now? |

yok only ever adds to the log. It never edits an old line. The state comes from the log, so the two cannot disagree.

The lines about steps and checks are written by the engine, not by the agent. It writes one each time the agent [asks for a step or hands one in](./life-of-a-run.md#the-loop).

## Read the event log

The run's page shows most of this. For all of it, in your project's folder:

```sh
yok orchestrate events --run RUN_NAME
```

It prints JSON, so a tool such as [jq](https://jqlang.org) can pick out what you want. The steps, with their times:

```sh
yok orchestrate events --run RUN_NAME |
  jq -r '.[] | select(.type | startswith("workflow.node")) | "\(.ts[11:19])  \(.type[14:])  \(.nodeId)"'
```

```
11:12:57  started  ticket-fetcher
11:13:13  completed  ticket-fetcher
11:13:15  started  create-workspace
11:13:32  completed  create-workspace
11:13:44  started  implement
12:14:29  completed  implement
```

Times are in UTC.

Each time a [verifier](./what-counts-as-done.md#verifiers) runs, that is a line too. To see which checks a step failed, and on which try:

```sh
yok orchestrate events --run RUN_NAME |
  jq -r '.[] | select(.type == "orchestrate.verifier") | "\(.nodeId)  \(.payload.verifier)  try \(.payload.attempt)  \(.payload.status)"'
```

## Read the state

```sh
yok orchestrate get --run RUN_NAME           # all of it
yok orchestrate get status --run RUN_NAME    # one value
```

## What it is good for

- **Finding out why.** See which check a step failed, and how often it tried.
- **Picking up where it stopped.** After a crash or a reboot, yok reads the record and carries on. It does not rely on the agent's memory.
- **Telling your other tools.** Each new event can [run your own code](./subscribers.md).

## What is not in it

- **The agent's conversation.** For Claude Code and Codex, it is on the run's page, under **Sessions**.
- **The documents the steps wrote,** such as the design and the plan. They are in the run's folder, `.yok/RUN_NAME/`.

## Where it is kept

In `yok.db`, a database in `~/.yok` on the machine that runs yok. It is not in your repository. [Everything a run writes, and where](./what-a-run-can-touch.md#what-it-writes).

yok stops the agent from changing or deleting the file by accident.

`yok rm RUN_NAME` deletes a run's record for good, and `yok pack` does not include it. To keep a copy:

```sh
yok orchestrate events --run RUN_NAME > RUN_NAME-events.json
```

**Next:** the run is in the record and in its documents, not in the agent. So yok can change the agent's model and clear its memory in the middle of a run. [Models and memory](./models-and-memory.md).
