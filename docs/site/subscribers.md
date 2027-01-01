# Connect your own tools

yok can run your code when something happens in a run, such as when it finishes, fails or needs a person.

| When | You could |
|---|---|
| a run finishes | add it to a sheet or a dashboard |
| a run fails | open a ticket |
| the agent asks something, or gets stuck | page whoever is on call |

For Slack messages you do not need this: [connect your team chat](./team-chat.md).

## Open an issue when a run fails

In `orchestrate.config.yaml`, for every run, or in one workflow:

```yaml
subscribers:
  workflow.failed:
    - name: open-issue
      blocking: false
      command: |
        run=$(jq -r .run.name)
        gh issue create --title "yok run failed: $run" --body "See why: yok view $run"
```

In the config, code that waits for an event is called a **subscriber**. It goes under the event's name, and gets JSON on its standard input:

| Field | What it holds |
|---|---|
| `event` | what just happened: its `type`, its time `ts`, and details in `payload` |
| `state` | [the run's state](./run-record.md) at that moment |
| `run` | the run's `id`, its `name`, and the folder it was started in, `cwd` |

**It worked when** the next failed run opens an issue. A change to `subscribers` applies to new runs only.

## Keep a list of finished runs

```yaml
subscribers:
  workflow.completed:
    - name: log-run
      blocking: false
      command: "jq -r '[.run.name, .state.workflow.name, .state.startedAt, .state.completedAt] | @csv' >> runs.csv"
```

## Events you can use

These are lines of the run's [event log](./run-record.md).

| Event | When |
|---|---|
| `workflow.started` | a run begins |
| `workflow.node.progressed` | a running step says what it is doing, in one line: `payload.text`, with the `payload.files` and `payload.links` it is about, if any |
| `artifact.registered` | yok or a step names files the step is about to write: `payload.artifacts`, each with a `type` and a `path`, which has a `*` for a group of files |
| `workflow.node.completed` | a step finishes |
| `workflow.completed` | a run finishes |
| `workflow.failed` | a run fails |
| `agent.question.asked` | the agent asks a person something |
| `agent.question.answered` | the agent has the answer: `payload.answers`. `payload.autoAfterMinutes` is there only when nobody answered in time and yok replied. |
| `agent.menu.cancelled` | yok closed the agent's menu so it could read a comment: `payload.menu`, `payload.reason` |
| `artifact.approval.requested` | a design or a plan waits for approval |
| `agent.stuck` | the agent stopped making progress |

## Should the run wait for it?

Usually not, so set `blocking: false`. Your code then runs in the background, for up to 60 seconds.

Without that line, the run waits for your code, for up to 20 seconds. `timeoutSeconds` changes either limit, but a run never waits more than 25.

A subscriber cannot stop or change a run, and yok does not try it again if it fails. The failure is in the event log, as `subscriber.called`.

## Write it in TypeScript

Use `module` and `handler` in place of `command`:

```yaml
subscribers:
  workflow.completed:
    - { name: announce, module: yok/subscribers.ts, handler: announce, blocking: false }
```

```ts
import type { SubscriberInput } from "@yok/sdk";

export const announce = async ({ event, run }: SubscriberInput): Promise<void> => {
  await fetch("https://example.com/hooks/yok", {
    method: "POST",
    body: JSON.stringify({ type: event.type, run: run.name }),
  });
};
```

yok supplies `@yok/sdk` and `zod` itself, so you do not install them. Run `yok types` to give your editor their types.
