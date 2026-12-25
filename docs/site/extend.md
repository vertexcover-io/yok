# Extend a stage

A stage extension changes how one of yok's own stages works, in your project only. Use it to add rules to `code-review`, for example, without copying it. You never edit yok's files, and you keep getting its updates.

To add a stage yok does not have, see [Add your own stage](./add-a-stage.md).

## Add instructions to a stage

**1.** Write them in a file, such as `yok/extensions/implement.md`:

```markdown
- Never edit files under `generated/`. Change the schema and run `npm run codegen`.
- Every new endpoint needs an entry in `docs/api.md`.
```

**2.** Name the file in `orchestrate.config.yaml`:

```yaml
extensions:
  implement:                              # the stage's name
    skill: yok/extensions/implement.md    # a path from the repository root
```

The agent reads your file right after the stage's own instructions. Where the two disagree, yours wins.

**3.** Check it and commit both files:

```sh
yok verify task
```

`yok verify` names any file or reference it cannot find.

> [!WARNING]
> Do not keep extension files in `.yok/`. Git ignores that folder, so your team would never get them.

## Change one of its reference files

Stages keep longer guidance in separate files called references. `code-review`, for example, has one per reviewer. List a skill's references with:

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

## What an extension cannot change

It can change what the stage is told, and its reference files and scripts. It cannot change which model it runs on, what it hands on, or [the checks](./artifacts-and-verifiers.md#verifiers) on its result.

- **For another model,** set `tier` on the step in [your workflow](./workflow-recipes.md#use-a-cheaper-model-for-one-step).
- **For another check,** [add a step after it](./workflow-recipes.md#check-a-step-s-result).
