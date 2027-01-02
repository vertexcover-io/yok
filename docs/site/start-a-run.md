# Start a run

A run takes one task through one [workflow](./how-yok-works.md). You pick the workflow and describe the task:

```sh
yok run WORKFLOW --prompt "what you want"
```

## Pick a workflow

| Workflow | Use it when | Asks you things? |
|---|---|---|
| `quick` | you could describe the change in two sentences | a mockup, when a screen changes |
| `co-design` | the idea is rough and you want to talk it through, then have it built | in rounds, until the spec is ready for you to approve |
| `task` | the change needs decisions, touches several parts, or must be proven in the running app | a mockup, when a screen changes, then design and plan |
| `pr-fix` | an open pull request needs changes | design and plan |
| `regression` | the code works and you want tests that keep it so | which cases to cover |
| `skill` | you want to write or edit an agent skill | the plan |
| `setup` | your project's commands changed | yes |

`yok orchestrate workflows` lists these and your own. To run a file directly, give its path: `yok run ./my-flow.yaml`.

## Write a good prompt

Say what should change, where, and how you will know it is right.

> **Weak:** Fix the login
>
> **Good:** Login fails when the email has a capital letter. Compare emails without case in the sign-in API. Signing in as Ana@x.com must reach the account ana@x.com.

For `quick`, add `--input qa=true` to have the change [proven in the running app](./verification.md) before the pull request. `co-design` settles that with you, in the design.

When a change adds or alters a screen and the task brings no design frames, `quick` and `task` first show you a [mockup](https://github.com/vertexcover-io/yok/blob/main/skills/mockup/README.md) to approve. Leave it out of one run with `--skip mockup` in `quick`, or `--skip prep.plan.mockup` in `task`. `co-design` makes one as part of its conversation.

Name the limits too: "do not change the database", "keep the old endpoint working".

With [Linear or Asana](./issue-trackers.md) set up, you can give `task` or `quick` a ticket instead:

```sh
yok run task --prompt "https://linear.app/acme/issue/ENG-123"
```

`co-design` does not read tickets, so give it the idea in words.

## Useful options

| Option | What it does |
|---|---|
| `--name login-fix` | names the run yourself |
| `--no-attach` | starts it without taking over your terminal |
| `--input KEY=VALUE` | sets another input the workflow takes |
| `--interaction false` | [nobody will be there to answer](./unattended-runs.md) |
| `--question-timeout 30` | [a question should not wait longer than 30 minutes](./unattended-runs.md#don-t-let-a-question-hold-up-the-night) |

## Other ways to start one

- **In your browser:** run `yok view` and go to **Home**. Type the task, pick the project and the workflow, and press **Start run**. It asks you questions along the way, unless you clear that box. Next time, Home starts with the project, that project's workflow and the box as you last started a run with them.
- **From a chat:** [think it through with an agent first](./chats.md), then ask it to start the run.
- **Inside a Claude Code session:** type `/yok:run` and say what you want.
- **On a shared server:** [`yok --remote run`](./teams.md#join-your-team-s-server), from your own terminal.
- **From Slack:** [write to `@yok`](./runs-from-slack.md).
- **From a pull request:** [comment `/yok`](./git-providers.md#start-a-run-from-a-pull-request-comment).
- **On a schedule:** [set a time](./schedules.md).
