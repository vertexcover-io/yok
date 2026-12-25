# Add an extension

An extension changes how a step yok ships works, in your project only. You never edit yok's own files.

First check whether something smaller does the job. To correct one habit, use [a learning](./add-learnings.md). To change which steps run, [create a workflow](./create-a-workflow.md).

## Add instructions to a step

**1.** Write them in a file, such as `yok/extensions/implement.md`:

```markdown
- Never edit files under `generated/`. Change the schema and run `npm run codegen`.
- Every new endpoint needs an entry in `docs/api.md`.
```

**2.** Name the file in `orchestrate.config.yaml`:

```yaml
extensions:
  implement:                              # the step's skill name
    skill: yok/extensions/implement.md    # a path from the repository root
```

The agent reads your file right after the step's own instructions. Where the two disagree, yours wins.

**3.** Check it and commit both files:

```sh
yok verify task
```

`yok verify` names any file or reference it cannot find.

> [!WARNING]
> Do not keep extension files in `.yok/`. Git ignores that folder, so your team would never get them.

## Change one of a step's reference files

Steps keep longer guidance in separate files called references. `code-review`, for example, has one per reviewer. List a skill's references with:

```sh
yok orchestrate skill ref --list code-review
```

Then change one, or add your own:

```yaml
extensions:
  code-review:
    references:
      security: { extend: yok/extensions/security.md }
      payments: { add: yok/extensions/payments.md, description: Rules for code that moves money }
```

| Key | What it does |
|---|---|
| `extend` | adds your file after yok's |
| `replace` | uses your file instead of yok's |
| `add` | adds a new reference, with a `description` that tells the agent when to read it |
| `command` | for a reference that is a script: runs your command instead |

`replace` means you no longer get yok's improvements to that file. Prefer `extend`.

To see what the agent will read:

```sh
yok orchestrate skill ref code-review.security
```

## Run your own code when something happens

A subscriber runs a command or function each time a kind of event happens in a run.

```yaml
subscribers:
  workflow.completed:
    - name: log-finish
      command: "jq -r .run.name >> finished-runs.txt"
      blocking: false
```

The command gets JSON on its standard input: `event`, `state` and `run`. Events you will use most:

| Event | When |
|---|---|
| `workflow.started` | a run begins |
| `workflow.node.completed` | a step finishes |
| `workflow.completed` | a run finishes |
| `workflow.failed` | a run fails |
| `workflow.blocked` | a run starts waiting for a person |

With `blocking: false` it runs in the background, for up to 60 seconds. Otherwise the run waits for it, for up to 25. A subscriber cannot stop or change a run, and is not retried if it fails.

To write one in TypeScript, use `module` and `handler` in place of `command`:

```yaml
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
