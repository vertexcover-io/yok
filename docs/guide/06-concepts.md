# Concepts, one at a time

Each section here is one idea: what it is, the shape it has in code, and where it showed up in [One task, end to end](05-one-task-end-to-end.md). The glossary at [GLOSSARY.md](../../GLOSSARY.md) has the one-line definitions. This page has the detail.

## Workflow

A YAML file listing nodes in the order they run. The engine walks it top to bottom and starts each node once the node above it has ended. Nodes that run side by side sit in a `parallel` block, and a lane of several steps that run, or are skipped, as one sits in a `group`. [workflows/task.yaml](../../workflows/task.yaml) is the shipped one.

```yaml
name: task
inputs:
  prompt: { type: string, required: true }
  environment: { type: string, default: default }
doctor:
  - { check: binary, key: gh, fix: Install the GitHub CLI and run gh auth login }
nodes:
  - id: prep
    type: parallel
    input:
      task: "{{ nodes.ticket-fetcher.output.task }}"
    nodes:
      - { id: baseline, type: agent, stage: baseline, input: {} }
      - id: plan
        type: group
        nodes:
          - id: design
            type: agent
            stage: design
            input:
              task: "{{ inputs.task }}"
```

Top-level keys: `name`, `inputs` (each with a type, `required`, and `default`), `doctor` (extra checks `yok run` makes before starting), `nodes`, and optionally `tiers`, `subscribers`, `notifier`, `samskara`, `env`, `envFile`, and `trigger` (see [Trigger](#trigger)). A workflow's copy is frozen into `.yok/RUN_NAME/workflow.yaml` at init.

`yok verify workflows/task.yaml` compiles a workflow and prints the first error, so you can check a change without starting a run.

## Node

One step in the workflow. Nine types. The schemas are in [workflow/types.ts](../../packages/core/src/workflow/types.ts).

| Type | What it does | Its own fields |
|---|---|---|
| `agent` | the agent does it: a `stage`, or a plain `prompt` | `stage`, `prompt`, `variables`, `output`, `tier`; `mode: inline\|subagent` |
| `exec` | runs a script or a function, no agent | `runtime: sh\|bun` + `script`, or `module` + `functionName`; `mode: inline\|background`; `output` |
| `wait` | pauses the run | `durationMs` |
| `context` | gives the agent a fresh context | `action: new\|compact`, `prompt` for compact |
| `parallel` | runs its children side by side; ends with no output | `nodes` |
| `group` | runs its children in order as one unit; ends with its last child's output | `nodes` |
| `loop` | repeats its children | `until`, `maxIterations`, `nodes` |
| `switch` | picks one case of children by a value | `expression`, `cases` (each `id`, `value`, `nodes`), `default` |
| `include` | runs another workflow file inside this one | `workflow` |

Every node has `id`, `input`, `allowFailure`, `always`, and `skippable`. All but `switch` also take `when`. The leaf types (`agent`, `exec`, `wait`, `context`) also take `cwd`, `timeoutMs`, and `retry`. A container (`parallel`, `group`, `loop`, `switch`, `include`) may leave out `input`; its children then see the inputs it sees (an `include` passes on only the ones its workflow declares). A workflow that names `dependsOn` is refused at compile.

- `when` is an expression. False means skipped, with the reason recorded. A skip touches only that node: the node below it still runs. To skip several steps together, put them in a `group` and give the group the `when`.
- `allowFailure: true` means this node failing does not fail the run.
- `always: true` means this node still starts after an earlier node in its scope failed. The retro node uses it.
- `skippable: false` refuses a per-run skip of this node, or of a container around it. task.yaml's `design` and `planning` use it.

Every container is closed. Its children read the container's `input` as `inputs`, and the nodes above them in their own list; a `parallel` child reads none of its siblings. A node after the container reads one inside it by walking in by id, `{{ nodes.prep.nodes.plan.nodes.planning.output }}`. Walking into a loop reads its last pass; a node in a switch case that did not run, or inside a skipped container, reads as `skipped`. Compile refuses a read of a node below, or beside in a `parallel`, and a walk to an id the container does not hold. [ADR 0022](../adr/0022-workflow-nodes-run-in-written-order-with-parallel-and-group.md).

A **node run** is one execution of a node. A node inside a loop gets a new node run on each pass, so state keeps them apart.

## Expression

Anything in double braces, resolved by [evaluate.ts](../../packages/core/src/workflow/evaluate.ts) when `next` builds a node's input.

| Reads | Means |
|---|---|
| `{{ inputs.prompt }}` | a run input |
| `{{ nodes.design.output }}` | an earlier sibling node's whole output |
| `{{ nodes.ticket-fetcher.output.task }}` | one field of it |
| `{{ nodes.prep.nodes.plan.nodes.planning.output }}` | a node inside a container above, walked into by id |
| `{{ iteration.index }}`, `{{ iteration.max }}` | inside a loop, which pass this is |
| `{{ iteration.previous.bugs }}` | the previous pass's output |
| `{{ iteration.nodes.qa.output.status }}` | a child's output in this pass, used by `until` |
| `{{ inputs.mode == 'quick' }}`, `{{ a != 'FAIL' }}`, `{{ n > 1 }}` | comparisons, for `when` and `until` |
| `{{ nodes.qa-loop.output ?? null }}` | the right side when the left read fails or gives null; binds tighter than comparisons |

## Skipping a stage

A person can leave a stage out of one run: `yok run WORKFLOW --skip PATH` (repeatable) at start, or `yok orchestrate skip PATH` from the run's session for a stage that has not started. A run started with `interaction: false` refuses the mid-run skip, since no person is there to ask for it. PATH is the node's id, or the container ids down to it (`prep.baseline`). A skipped stage ends `skipped` with the reason `user-skipped`, and the run page shows "skipped by you". Inside a loop it is skipped on every pass, and only that node is skipped.

Yok checks a skip before it stores it ([checkSkips](../../packages/core/src/workflow/compile.ts)) and refuses it when:

- the path names no node;
- the node, or a node inside it, is `skippable: false`;
- a later expression reads its input or output without first checking `nodes.X.status` in the same expression, or without a `??` fallback;
- a later stage needs, and has not marked optional, an artifact the node writes.

task.yaml's `publish` shows the guarded form: `when: "{{ nodes.qa-loop.status == 'skipped' or nodes.qa-loop.output.status != 'BLOCKED' }}"` and `qa: "{{ nodes.qa-loop.output ?? null }}"`. [ADR 0023](../adr/0023-a-per-run-skip-is-checked-before-it-is-stored.md).

## Stage

A skill that can run as a node. Its `SKILL.md` frontmatter is the contract, parsed by [StageSchema](../../packages/core/src/stage.ts#L75).

```yaml
name: planning              # must equal the folder name
description: …
mode: inline
allowed-tools: [Agent, Bash, Read, Write, …]
tier: deep
inputs:  { description: …, schema: planning.input.v1 }
outputs: { description: …, schema: planning.output.v1, module: scripts/plan.ts }
consumes: [{ artifact: design }]
produces: [{ artifact: plan }]
references:
  plan-format: { path: references/plan-sections.md, description: … }
verifiers:
  - { id: has-phases, module: scripts/verify.ts, functionName: hasPhases }
variables:
  provider: { description: …, default: auto }
```

- `outputs.schema` names a key in the `schemas` object the `module` file exports. `done` parses the output with it.
- `produces` and `consumes` are artifact names. A required produced artifact must be passed to `done`. A consumed one must exist before `next` will start the stage.
- `references` are files the agent loads on demand with `yok orchestrate skill ref STAGE.REF`, never by path, so a project's extension applies. A reference that is a script runs with `yok orchestrate skill run STAGE.REF ARGS`.
- `verifiers` run inside `done`. Each is a function (`module` + `functionName`) or a script (`runtime` + `script`) and must return `{ pass, findings }`.
- `variables` are named values the workflow's node can set, handed to the skill with the card.
- `tier` names the model class the stage wants.
- `mode` is the default for a node that sets none: `subagent` hands the whole stage to a subagent on its tier. A stage that starts its own subagents (implement, code-review, design, planning) stays `inline`, since a subagent cannot start subagents. `scopes` and `protocols` are parsed and checked but nothing reads them yet. See "Not built yet" at the end of this page.

## Artifact

A file a stage writes under `.yok/RUN_NAME/artifacts/` and names when it calls `done`:

```bash
yok orchestrate done NODE_RUN_ID --run RUN_NAME --output - --artifact design=artifacts/design.md <<'OUT'
…
OUT
```

`done` checks the file is a real file inside `artifacts/`. Later, a stage that `consumes: [design]` gets the newest such artifact from any completed node. The lookup is [findConsumedArtifacts](../../packages/core/src/workflow/done.ts#L169). Outputs carry small values between nodes; artifacts carry documents.

## Verifier

A check a stage declares, which `done` runs before it accepts the stage's work. The check sees what the stage was asked to do, what it produced (its output and the files it handed over), and any settings the stage gives the check. It either passes, or fails with findings, each saying what is wrong and where, so the agent knows what to fix. A failure always names at least one problem.

A failed check sends the agent back to fix the work and call `done` again on the same step. A check that cannot run to an answer counts as a failure too, so a broken check never lets work through. Every run of a check is recorded in the run's history. The exact shape is in [verifier.ts](../../packages/sdk/src/verifier.ts).

## Extension

A project's change to a shipped skill, in `orchestrate.config.yaml`:

```yaml
extensions:
  implement:
    skill: .yok/extensions/implement.md          # read after the skill; wins on conflict
    references:
      testing: { extend: docs/our-testing.md }   # appended after the skill's reference
      style:   { replace: docs/style.md }        # used instead of the skill's
      runbook: { add: docs/runbook.md, description: … }   # a new reference
  baseline:
    references:
      script: { command: "python tools/baseline.py" }  # runs instead of the skill's script
```

`next` puts the extension skill's path on the card. `yok orchestrate skill ref` and `skill run` apply the reference changes. The code is [loadSkill](../../packages/core/src/stage.ts#L323).

## Config

`orchestrate.config.yaml` at the repo root, `version: 2`. The schema is [ConfigSchema](../../packages/sdk/src/config.ts#L208).

| Key | What |
|---|---|
| `packages` | each part of the repo: `path`, `runner`, `commands` (`typecheck`, `lint`, `testAll`, `testFile`, `build`, …), `timeoutSeconds`, and optional `testTypes` (globs marking `integration` and `e2e` test files, for a package whose `testAll` runs them all) |
| `baseline` | one command whose output the baseline stage stores |
| `doctor` | an extra check command |
| `environments` | named targets qa verifies against, with a `default`; each entry is its steps (`stackUp`, `stackDown`, `seed`, `auth`, …) plus `platform` (`web`, `ios` or `android`, default `web`) and, on a device, the `app` id it opens and an optional `devices` list (the first is the main walk, each later one a replay) |
| `workspace` | `layout: mono\|multi`, `path` template, `baseBranch`, `setup`, `teardown` |
| `agents.claude.tiers`, `agents.codex.tiers` | model per tier, and the default tier |
| `extensions` | see above |
| `workflowPath` | the folder of your own workflows; `yok run NAME` finds `NAME.yaml` there after yok's own, and `yok orchestrate workflows` lists both |
| `subscribers` | see below |
| `eventHandlers` | project functions that fold an event into `state.custom` |
| `env`, `envFile` | variables every session starts with |
| `notifier` | `{ enabled, type: slack }` |
| `samskara` | `{ enabled }`: upload each completed node's artifact files, or the subfolder of `artifacts/` they sit in, to the run's Claude session in samskara |

Init freezes which config file a run uses into the run's state, so a run keeps its settings even if you edit the file mid-run.

## Tier

A named model class. Built in for Claude: `fast` is `claude-sonnet-5-5`, `deep` is `claude-opus-5-5` at high effort, default `deep`. Layers merge in order: built-in, then the config's `agents.AGENT.tiers`, then the workflow's `tiers`. A later layer replaces a tier of the same name. An agent node runs on its own `tier`, else its stage's, else the run's default.

The server resolves the merged set once at launch and init copies it into state. When the next agent node's tier maps to a different model than the session is on, `next` replies `kind: model` and the Stop hook relaunches Claude on it with `--resume`. Codex does not switch.

## Event and state

An event is one row of the run's log in `yok.db`: `seq`, `ts`, `type`, `source`, `runId`, optional `nodeId`, `nodeRunId`, `stage`, and a `payload`. The types are listed in [events.ts](../../packages/sdk/src/events.ts#L463). Families: `workflow.*` for the engine's decisions, `orchestrate.*` for each command call, `hooks.*` for agent hook calls, `agent.*` for limits, API errors, questions, and getting stuck, `artifact.comment.*`, `subscriber.called`, `workspace.*`, `custom.state.updated`.

A run's state is the fold of every event through `applyEvent` in [state.ts](../../packages/sdk/src/state.ts). Its fields: `status`, `blocker`, `nodeRuns` (one entry per node, nested for containers), `workspace`, `activeSessions`, `tiers`, `stopHook`, `custom`, `config`. It is stored beside the events in `yok.db`, in the same transaction as each event. Nobody edits it. `yok orchestrate get KEY` prints one value from it.

A run's `status` is `running`, `blocked`, `completed`, `failed` or `cancelled`. A run is `blocked` while it waits on the person: the agent asked a question, hit its usage limit, is waiting out an API error, got stuck, or stopped on an agent error. `blocker` says which (`question`, `usage-limit`, `api-error`, `stuck`, `agent-error`), the step that was running (`node`), since when, and the details: the questions, the time the limit resets, the error and the time of its retry, or the error. A question's answer clears a `question` blocker, the limit resuming clears a `usage-limit` one, and the retry typing `continue` clears an `api-error` one. When the main agent makes its next Bash call or file edit on a blocked run, the PreToolUse hook records `agent.resumed` with the blocker's reason (a sub-agent's call never does), which clears it and puts the run back to `running`; this also closes a question the person dismissed without answering. The workflow completing or failing drops any blocker. Nothing else clears one; the agent moves the workflow only through `yok orchestrate` Bash calls, which the hook hears first. Each agent step's node run also records its `agentState`: the agent, tier, model and session it started on.

`failed` is not final. `yok retry` records `workflow.node.retried` for each step whose failure stopped the run and for every loop, switch or include around it, then `workflow.resumed`, which sets the run back to `running`. A retried step folds to `interrupted`, so `next` starts it again as a new node run; a retried container runs again in place, so a loop stays on the pass that failed and keeps its `iteration.previous`. Steps that finished stay finished. A failure recorded as `needs-input` is retried only with `--answered`.

## Subscriber

Code your config or workflow attaches to an event type. It runs right after the event is stored and receives `{ event, state, run }`.

```yaml
subscribers:
  workflow.node.completed:
    - { name: notify-team, module: .yok/subs.ts, handler: onNodeDone }
    - { name: log-it, command: "jq .event.type >> /tmp/yok.log", blocking: false }
```

A module subscriber is an exported function. A command subscriber reads the JSON on stdin. Blocking subscribers are awaited, with a cap of 25 seconds because they may run inside an agent hook that Claude kills at 30. Detached ones get 60 seconds in a background runner. Config subscribers run before the workflow's. A subscriber fires at most once per event and is never retried. None can halt the run. The built-in Slack notifier is a subscriber named `notifier`. [ADR 0002](../adr/0002-a-subscriber-fires-at-most-once-per-event.md).

## Agent hook

A point in the agent's own session where it calls out and waits for an answer. Yok registers five for Claude through `--settings` at launch, each answered by `yok orchestrate hook NAME --handler HANDLER`:

| Hook | Handler | What it does |
|---|---|---|
| SessionStart | `link-session` | records the session id on the run |
| Stop | `continue-workflow` | sends the agent back when it ends a turn with work owed, unless the open node waits for approval |
| StopFailure | `resume-after-limit`, `record-agent-error` | on a usage limit, or an API error that may pass (`server_error`, `unknown`), pauses and resumes the run; otherwise records the error |
| PreToolUse | `record-guard`, `record-resumed`, `bash-antipatterns`, `question-notice` | refuses writes to the run's records, records `agent.resumed` for the main agent's Bash call or file edit on a blocked run, flags risky shell, records a question being asked |
| PostToolUse | `answer-notice` | records the person's answers to questions |

Agent hooks are about the session. Subscribers are about the run. They are different things with the same English word. The handlers live in [packages/core/src/hooks](../../packages/core/src/hooks).

## Context step and model switch

A `context` node with `action: new` replaces the session with a fresh one in the same tmux pane. `compact` compacts the one it has. Both start only when the agent ends its turn, because the Stop hook is what launches the helper. The new or compacted session receives `/yok:orchestrate --resume RUN_NAME` and continues. Before typing a line, yok reads Claude's pane as one of five states. Ready is the input box: the lines from a `❯` line down to the next rule, between two rules, however many status lines sit under it; yok clears the box line by line and types, even while Claude finishes its turn, since Claude queues the line. If a draft still holds a line break after clearing, yok types nothing. Busy is a spinner, or the queued-messages hint in the box. Menu is a `❯` cursor under the lowest plain `─` line, or between it and the plain `─` line above (a titled rule when there is no plain one), as in the question dialog: a permission prompt, the trust dialog, a question or `/config`. With no box on screen, yok waits through busy and menu, up to 30 seconds, and never sends a key to a menu, since its keys belong to a person. Popup is anything else with no cursor, such as a `/config` status panel; yok sends Escape, up to three, to close it. A blank pane is unknown, and yok sends no key. Footer text and option numbers are not read. If the box never shows, yok types nothing on that try and logs the last 15 lines of the screen. For `compact`, yok waits up to 30 seconds for Claude to show neither busy nor a menu, logs any draft in its input box, and relaunches the same session with `claude --resume SESSION "/compact PROMPT"`; the session's SessionStart with source `resume` is ignored, and the compaction's SessionStart with source `compact` confirms it. A relaunch that fails leaves the node `applied: false`, and the resume line is typed as usual. Yok waits at least 180 seconds for that SessionStart, and longer while Claude shows the compaction busy: it gives up 30 seconds after Claude last looked busy, and at 10 minutes in all. The resume line counts once the run records `orchestrate.resume`, which the `--resume` skill runs first; yok waits for 30 seconds of continuous idle, starting the count again whenever Claude shows busy or a menu and stopping at 180 seconds in all, and types the line once more if it does not come. A context step whose action did not happen still completes, so the steps after it run. Only the resume line pings a person, since nobody else would drive the run without it: when no try could reach Claude's input box, so nothing was typed, yok records `agent.input.unreachable` and the Slack notifier posts it, asking the person to close whatever covers the box and type the resume line. A line typed at a visible box that Claude did not take on either try is only logged. The notice does not change the run's status. A model switch works the same way but keeps the conversation, using `claude --resume` on the new model. Codex has neither. The code is [context-step.ts](../../packages/core/src/context-step.ts).

## Auto-resume

When Claude reports a usage limit, the StopFailure hook reads the reset time from the screen and starts a helper that waits, then types `continue`. With no reset time it waits 15 minutes and tries again, up to 20 times. Events `agent.limit.reached`, `agent.limit.waiting`, `agent.limit.resumed` record it.

When Claude's turn ends on an API error that may pass, `server_error` (such as a dropped connection) or `unknown`, the same helper waits 30 seconds, then 1, 2 and 4 minutes on each error in a row, and types `continue`. Events `agent.error.reached`, `agent.error.waiting`, `agent.error.resumed` record it, and Slack hears nothing about these retries. The count starts again when the session's turn ends, when a new session starts, when a hook denies a tool call, or at an error that comes after the agent called a tool since its last message, such as yok's `continue`: the StopFailure hook reads that from the session's transcript and records it as `progressed` on `agent.error.reached`. A usage limit in between neither resets nor adds to it.

The helper (`yok orchestrate auto-resume`) skips the retry when the session moves on during the wait, such as when a person types `continue` and the agent goes back to work. When it gives up, on the 5th API error or the 21st usage limit in a row, or because it cannot reach the agent's terminal or type `continue` there, it records `agent.stopped`, and the Slack notifier pings the person. The code is [auto-resume.ts](../../packages/core/src/auto-resume.ts).

## Comment

A note you leave on an artifact in the viewer at `http://127.0.0.1:PORT/runs/RUN_ID`. The server stores it in `yok.db`, then types it into the run's tmux session the next time Claude's input box is empty. The agent answers with `yok orchestrate comments reply`. Nothing in a skill watches for comments. A design or plan page that waits for approval leaves the input box empty, so comments reach the agent while it waits.

To ask about the run as a whole, or to comment on the whole pull request, press "Ask or comment" in the run page's top bar. The comments panel has two tabs: Agent, for comments to the run's agent, and Team, for comments for people. On the PR tab the Team tab holds the pull request's comments on GitHub; on the Artifacts tab it holds team comments, which stay in yok. In a Markdown artifact each thread also shows as a card under the text it is on. A whole-run question has no file, and its thread shows under "Whole run" in the Agent tab. While a run with interaction off is going, the server refuses every agent comment, and the page shows the same reason on its disabled "Ask agent".

Once a run has ended, its questions are asked in a headless call of the run's own agent type instead (`claude -p` or `codex exec`), with the model, permission mode (`auto` when the run stored none) and env the run's agent has. The call's system prompt tells the agent to answer only and change nothing; nothing else limits it. It can look the run up with `yok orchestrate history show|search|read`. The server posts each answer under its question as `answered` or `declined`, and declines a question that gets no answer within 10 minutes. The server links the call's session to the run as a chat (`mode: "chat"` in the run's sessions; a session with no mode is a workflow session). A follow-up resumes the run's last session when it is a chat, and starts a new chat when it is not or when the resume fails. A run whose folder is gone refuses questions after it ends. [ADR 0021](../adr/0021-a-finished-runs-questions-go-to-a-headless-call-of-the-runs-own-agent.md).

## Workspace

Where a run writes code. `layout: mono` means one repo: a worktree at `.worktrees/RUN_NAME` on a new branch off `baseBranch`. `layout: multi` means a folder with one worktree per repo the task touches. The create-workspace stage makes it and reports it as output. Every later stage reads `workspace` from its input and works in the `worktreeDir`.

## Registry and homes

The `runs` table in `yok.db`, in the yok home, lists every run on the machine: id, project, workflow, inputs, name, tmux session, agent session ids, tiers. A run's folder is `.yok/NAME` under its project's checkout. The server adds a run; init names it; the SessionStart hook links workflow sessions, and the server links the chat sessions that answer questions after the run. The server and the orchestrate commands each open the database, and SQLite transactions keep their writes apart. A run's name stays taken in its project until `yok rm RUN` deletes the run.

The release binary's home is `~/.yok`. The dev build's is `~/.yok-dev`. Each has its own server, port, and `yok.db`, so a dev run never reaches the release server or the other way round. `YOK_HOME` points either at another folder.

## Doctor

`yok doctor` checks what a run needs: git and a repo, jq, curl, tmux 3.3 or newer, the agent binary, the plugin at the binary's version, `.yok/` in `.gitignore`, and exactly one `orchestrate.config.yaml`. A stage adds the tools it runs through `requires` in its frontmatter, as the qa stage does for `agent-browser` and `ffmpeg`, so a workflow without qa never needs them. `gh`, `samskara` and `agent-device` (which the qa stage uses to drive iOS and Android apps) are optional, but while `samskara` is on, the `samskara-upload` row requires a paired CLI that has `artifacts upload`. A workflow adds its own `doctor` block. `yok doctor --workflow NAME` adds NAME's checks and its stages' tools. The server runs the same checks when a run starts, and refuses the run on any failure. Adding a project runs no checks. The list is [CHECKS](../../packages/core/src/doctor.ts#L194).

## Trigger

A cron schedule that starts a workflow by itself, with nobody attached. The workflow declares it:

```yaml
name: daily-digest
trigger:
  cron: "0 9 * * 1-5"          # 5 fields, no seconds
  timezone: Asia/Kolkata       # optional; default is the server's zone
  permissionMode: auto         # optional; default auto, so no run waits on a permission menu
  inputs:
    prompt: "Summarise yesterday's merged PRs"
inputs:
  prompt: { type: string, required: true }
nodes:
  - ...
```

Compile checks the block: the cron must parse and fire, the zone must be real, `trigger.inputs` must fit the workflow's `inputs`, and the workflow's `agent` must be `claude`, since Codex launches with no sandbox or approvals and must not run unattended. `yok trigger add WORKFLOW` registers it for a project: the one `--project NAME` names, or the checkout you are in, added as a project under its folder's name the first time, as `yok run` does. Adding the same workflow again updates it, and a second workflow with the same `name` in that project is refused. `list`, `fire NAME` (run it now), `log NAME` (last 20 firings) and `rm NAME` do the rest, each taking `--project NAME` or the checkout's project. The trigger's name is the workflow's `name`, unique per project. A project that still has triggers cannot be removed.

The server keeps only the schedule, in `yok.db` in the yok home, so an edited `cron` or `timezone` takes effect only after you run `yok trigger add` again, while edited `inputs` or `permissionMode` apply at the next firing. Every 15 seconds it starts each trigger whose `nextFireAt` has passed, through the same start-up path as `yok run`: a `git pull --ff-only` on a project yok cloned, the doctor, the env, then a run named `NAME-YYYYMMDD-HHMMSS` with `interaction: false` and the block's `permissionMode`. Each firing is one row in `yok.db`: `started` with the run id, `skipped` (the previous run's agent is still working, or started under 5 minutes ago and has not named its run yet; the slot is over 6h old; earlier slots were slept through; or the trigger was removed while the doctor ran), or `failed` with the reason, such as a doctor check or a failed pull. After a sleep, only the latest missed slot fires. Triggers fire only while the server is up. A trigger saved before triggers named projects names a folder; `yok import-files` moves it to the project at that folder, and adds one under the folder's name when there is none. [ADR 0008](../adr/0008-the-yok-server-fires-cron-triggers-from-a-15-second-tick.md).

## Sign-in gate

A server with `SERVER_DOMAIN` in its `.env` is **gated**, worked out once at start; one without it is local and open. On a gated server `requireCaller`, one middleware in `createRoot` right after the Host/Origin guard, works out the **caller** of every request: a yok user with the signed `yok_session` cookie, or a **CLI token** sent as `Authorization: Bearer`. It refuses a request with no caller, and a user whose `access_revoked_at` is set. A browser navigation goes to `/login?next=…`, an `/api/*` call gets 401 JSON with the code `unauthenticated`, dashboard data routes get 401 text, and the terminal websocket gets a 401 before the upgrade. `/api/health`, `/login`, the GitHub OAuth routes, the device-login routes and `/api/hooks/slack` stay open. A cookie caller that is not reading must send an `Origin` header, and routes that create or revoke credentials accept a cookie only, except `DELETE /api/tokens/current`, which a token calls to revoke itself. A test walks every route of the app with the gate on and checks that each one outside the open list refuses a bare request, so a new route is gated by default. [ADR 0014](../adr/0014-yok-checks-the-caller-on-every-route-of-a-gated-server.md). The code is [identity.ts](../../packages/server/src/identity.ts).

Who may sign in is decided at GitHub sign-in only. A **super-admin** is a login in `SUPER_ADMIN_LOGINS`; anyone else must belong to an org in `GITHUB_ORGS`, which yok reads from GitHub's `/user/orgs`. Both keys are read on each sign-in. A refused sign-in revokes the GitHub token it was just given and creates no user. [ADR 0015](../adr/0015-sign-in-is-decided-by-github-org-or-a-super-admin-login.md).

**Device login** gives the CLI a token the way `gh auth login` does. `yok login --server URL` posts the machine's name to `POST /api/auth/device` and gets a device code and a short user code like `ABCD-EFGH`. The person opens `/device`, signed in, checks the code and approves. Meanwhile the CLI polls `POST /api/auth/device/token` until it receives the token once. The server keeps pending requests in memory for 10 minutes and stores only the token's SHA-256, with its last use (written at most every 5 minutes), in `api_tokens`. `/settings` lists tokens, revokes them and creates one for CI. The CLI saves `YOK_SERVER_URL` and `YOK_SERVER_TOKEN` to `~/.yok/.env` with mode 0600; `yok logout` revokes the token. [ADR 0016](../adr/0016-the-cli-logs-in-by-device-code-and-holds-a-hashed-non-expiring-token.md).

A token must never reach an agent session: `ensureServer` strips `YOK_SERVER_TOKEN` from the server's environment and `sessionEnv` sets it to an empty string.

## Not built yet

These show up in schemas or in conversation but have no behaviour behind them today. Knowing the list saves you a search.

| Thing | Where you see it | What it will mean |
|---|---|---|
| detached stages | conversation | a stage running as its own headless session |
| `scopes` | a stage's frontmatter | a named level of rigour for a run, such as experiment or enterprise, that stages would read to decide how much to do |
| `protocols` | a stage's frontmatter | shared rules, such as a writing style, loaded into a stage without the skill naming them |
| `pi`, `opencode` | the agent type enum | more agents; only Claude and Codex have providers |
| auto mode | the roadmap | an unattended run that reports over chat when a ticket is beyond it, instead of asking questions |

Next: [Setup and first run](07-setup-and-first-run.md).
