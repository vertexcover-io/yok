# React to events

A subscriber runs your own code when something happens in a run. Use it to update a dashboard, write a log, or tell another tool that a run finished.

For Slack messages you do not need one: [connect your team chat](./team-chat.md).

## Run a command

In `orchestrate.config.yaml`, for every run, or in one workflow:

```yaml
subscribers:
  workflow.completed:
    - name: log-finish
      command: "jq -r .run.name >> finished-runs.txt"
      blocking: false
```

This adds each finished run's name to a file. The command gets JSON on its standard input: `event`, `state` and `run`.

## Events you can use

| Event | When |
|---|---|
| `workflow.started` | a run begins |
| `workflow.node.completed` | a step finishes |
| `workflow.completed` | a run finishes |
| `workflow.failed` | a run fails |
| `workflow.blocked` | a run starts waiting for a person |

## Should the run wait for it?

With `blocking: false` it runs in the background, for up to 60 seconds. Without it, the run waits for your code, for up to 20 seconds. `timeoutSeconds` changes either limit; a run never waits more than 25. A subscriber cannot stop or change a run, and is not retried if it fails.

## Write it in TypeScript

Use `module` and `handler` in place of `command`:

```yaml
subscribers:
  workflow.completed:
    - { name: announce, module: yok/subscribers.ts, handler: announce }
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
