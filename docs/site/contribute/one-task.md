# One task, through the code

This page follows one real run from the moment you type `yok run` to the moment its pull request is merged. Every hop names the code that does it, so you can open the file and see for yourself.

The example throughout:

```bash
cd ~/code/my-app
yok run task --prompt "Add a --json flag to the doctor command"
```

`task` is the workflow Yok ships at [workflows/task.yaml](https://github.com/vertexcover-io/yok/blob/main/workflows/task.yaml). It has sixteen steps, counting each loop as one. The run takes about an hour to its pull request, then waits for the merge. We will not read every stage's instructions. We will watch how the pieces hand work to each other, because that is the same for every stage.

## The five players

| Player | What it is | Where it lives |
|---|---|---|
| **The `yok` CLI** | The command you type. Names the project, then asks the server for a run. | `packages/cli` |
| **The yok server** | One small HTTP server per yok home, on loopback behind a Host/Origin guard. Compiles the workflow, runs the doctor, starts agent sessions, keeps the list of projects and runs, serves the viewer page. | `packages/server` |
| **The agent session** | A Claude Code (or Codex) conversation running inside a tmux window. It does the actual work. | started by `packages/core/src/agents` |
| **The orchestrate commands** | `yok orchestrate init`, `next`, `done`. The agent calls these to ask "what now?" and to report "finished". They are the workflow engine. | `packages/core/src/orchestrate.ts`, `runs.ts`, `workflow/` |
| **The run folder** | `.yok/RUN_NAME/` inside your repo. Every file a stage produced. The event log and the current state are in `yok.db`, in the yok home. | written by `packages/sdk` |

One point to hold on to: the CLI, the server, and the orchestrate commands are the **same binary**. `yok run` is a person calling it. `yok orchestrate next` is the agent calling it. The server is it running in the background. There is no second program to install.

```mermaid
sequenceDiagram
    participant You
    participant CLI as yok run
    participant Server as yok server
    participant Agent as Claude in tmux
    participant Orch as yok orchestrate
    participant Disk as yok.db

    You->>CLI: yok run task --prompt "…"
    CLI->>Server: POST /runs { project, workflow, inputs }
    Server->>Server: compile workflow, load env, run doctor
    Server->>Disk: add run r-1a2b3c4d
    Server->>Agent: tmux new-session claude "/yok:orchestrate --workflow … --inputs …"
    Server-->>CLI: run id, attach command, view URL
    CLI-->>You: prints them, opens the browser

    Agent->>Orch: init add-json-flag-to-doctor
    Orch->>Disk: name, first state, event #1 workflow.started
    loop until finished
        Agent->>Orch: next --run add-json-flag-to-doctor
        Orch->>Disk: read state + events, decide, write node.started
        Orch-->>Agent: {kind: stage, skill: …/SKILL.md, input, done: "yok orchestrate done nr-… --run …"}
        Agent->>Agent: read the skill, do the work
        Agent->>Orch: done nr-… --output - <<'OUT' … OUT
        Orch->>Disk: check output, artifacts, verifiers; write node.completed
        Orch-->>Agent: {status: completed}
    end
    Orch-->>Agent: {kind: finished, status: completed}
```

## The loop, step by step

The sequence above is the whole run. This is the loop inside it, the part that repeats for every node. Read it once now and come back to it after hops 4 and 5.

```mermaid
flowchart TD
    A([yok run task --prompt …]) --> B[CLI: ensure server, name the project]
    B --> C[Server: compile workflow, run doctor, add run to registry, launch Claude in tmux]
    C --> D[Agent: yok orchestrate init RUN_NAME]
    D --> E[Engine: create .yok/RUN_NAME, write event 1 workflow.started]
    E --> N[Agent: yok orchestrate next --run RUN_NAME]

    N --> W{Engine walks the nodes.<br/>What is the next step?}
    W -->|stage or agent| S[Reply: skill path, input, done command.<br/>Event: node.started]
    W -->|exec or wait| X[Reply: exec command]
    W -->|model| M[Reply: switch to MODEL]
    W -->|blocked| BL([Stop: a consumed artifact is missing])
    W -->|finished| F([Run over. Event: workflow.completed])

    S --> R[Agent reads SKILL.md and the project's extension]
    R --> K[Agent does the work, writes artifacts]
    K --> DN[Agent: yok orchestrate done NODE_RUN_ID --output -]
    DN --> G{Engine gates:<br/>output schema, required artifacts, verifiers}
    G -->|all pass| OK[Event: node.completed with output]
    G -->|an issue, attempt < 3| RJ[Reply: rejected, retryable. Node stays open]
    RJ --> K
    G -->|third rejection| FL[Event: node.failed]
    OK --> N
    FL --> N

    X --> XR[Agent: yok orchestrate exec NODE_RUN_ID]
    XR --> XE[Engine runs the script, records completed or failed]
    XE --> N

    M --> T[Agent ends its turn]
    T --> SH[Stop hook relaunches Claude on MODEL with --resume]
    SH --> N

    style BL fill:#fdd,stroke:#c33
    style F fill:#dfd,stroke:#3a3
```

Two things the picture makes plain. First, every arrow back to `next` goes through a recorded event, so the engine always knows where the run stands. Second, the agent box never holds the workflow. It holds only the cards it was handed.

## Hop 1. The CLI gets ready

[packages/cli/src/run.ts:115](https://github.com/vertexcover-io/yok/blob/main/packages/cli/src/run.ts) is where `yok run` starts work. It does two things before it asks for the run.

**It makes sure the server is up.** [ensureServer](https://github.com/vertexcover-io/yok/blob/main/packages/cli/src/client.ts) calls `GET /api/health` on `127.0.0.1` at the port in `~/.yok-dev/server.port` (or `~/.yok/server.port` for the release binary). No answer means no server, so it spawns `yok server start` detached and waits up to five seconds for health. A file lock stops two CLIs from starting two servers. From source (`yok-dev`), a server that started before this command is stopped and started again, so it runs the current code; two commands started together do not restart each other's server. A server of another version is never replaced: `yok run`, `yok resume` and `yok retry` stop and ask for a restart, any other command warns and carries on, and `yok server restart` or whatever runs the server restarts it. The API is under `/api` on that port, and the run pages are on every other path.

**It names the project.** A project is a name the server knows for a checkout on its machine. With `--project`, that name is used. Without it, the CLI looks for the checkout it stands in among the server's projects, and the first time it is not there, adds it under its folder's name.

Then it sends one request: `POST /runs { project, workflow, inputs }`. A workflow file goes as an absolute path; a bare name like `task` goes as it is.

## Hop 2. The server starts the run

[startRun](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/run.ts) handles that request. It is the only route a run needs. Before anything is recorded, it does the start-up work on the project's checkout:

- **It finds the project** with [pickProject](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/projects.ts). With no name and one project, that one is used; otherwise the reply names the missing or unknown project and never lists the server's projects.
- **It finds the workflow file.** A bare name like `task` means one of Yok's own workflows. A name with a slash or a `.yaml` ending means a file in the project. The rule is at [packages/core/src/stage.ts:169](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/stage.ts).
- **It compiles the workflow.** [compilePlan](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/compile.ts) reads the YAML and turns it into a plan. It checks that every `stage:` names a skill that exists and that every <code v-pre>{{ nodes.X }}</code> reads a node written above it. A typo in the YAML fails here, in a second, not forty minutes in.
- **It loads the env and runs the doctor.** [checkCheckout](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/server.ts) builds the env from the checkout's `.env`, the config and the workflow, then checks tmux, the agent binary, the Yok plugin, and whatever the workflow asked for in its `doctor:` block. For `task` that is `bun` and `gh`. One failing check answers 400 with the doctor's report as `findings`, and the CLI prints `BLOCKED` with the fix.

Then:

1. It mints a run id, `r-` plus eight hex characters, for example `r-1a2b3c4d`.
2. It adds the run to `yok.db` in [run.ts](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/run.ts). The name is still `null`. The agent will pick one.
3. It builds the session's environment at [run.ts:116](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/run.ts): `YOK_RUN_ID=r-1a2b3c4d`, `YOK_HOME`, and a `PATH` whose first entry is a shim folder, so that plain `yok` inside the session means the same program that launched it. That is [ADR 0004](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0004-skills-call-plain-yok-a-per-program-path-shim-picks-the-program.md).
4. It launches Claude in a new tmux session. The launch args, built by [claudeArgs](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/agents/claude.ts), carry a `--settings` JSON that registers Yok's hooks: SessionStart, Stop, StopFailure, PreToolUse, PostToolUse, PermissionRequest, and the status line. Every hook is just `yok orchestrate hook …` run as a subprocess.
5. The first message to Claude is the orchestrate skill with its arguments, from [run.ts:115](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/run.ts):

```
/yok:orchestrate --workflow /…/workflows/task.yaml --inputs {"prompt":"Add a --json flag to the doctor command","environment":"default"}
```

The server replies with the run, an attach command, and a view URL. The CLI prints them and opens the viewer in your browser:

```
r-1a2b3c4d
yok-dev attach --run-id r-1a2b3c4d
view: http://127.0.0.1:PORT/runs/r-1a2b3c4d
```

If Claude fails to launch, the server deletes the registry entry again. A run that never started leaves nothing behind.

## Hop 3. The session wakes up and names the run

Two things happen before the agent does any work.

**The SessionStart hook fires.** [linkSession](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks/session-start.ts) reads `YOK_RUN_ID` from the environment and writes Claude's session id into the registry. From now on the Stop hook can find this run from this session.

**The agent reads the orchestrate skill.** [skills/orchestrate/SKILL.md](https://github.com/vertexcover-io/yok/blob/main/skills/orchestrate/SKILL.md) is the whole protocol the agent follows. Its Step 1 says: pick a short kebab-case name from the prompt and run `init`.

```bash
yok orchestrate init add-json-flag-to-doctor
```

[initializeRun](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) and [fillRunDir](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) do the setup:

- Create `.yok/add-json-flag-to-doctor/` in your repo.
- Copy `task.yaml` in as `workflow.yaml`. The run keeps its own copy, so editing the shipped file later cannot change a run in flight.
- Store the name and the run's first state in `yok.db` in one write, with the tiers the server resolved and the config file it was started with.
- Store event number one, `workflow.started`.
- Rename the tmux window to `claude-add-json-flag-to-doctor-3c4d`.

It prints `{"runId":"r-1a2b3c4d","dir":"/…/.yok/add-json-flag-to-doctor"}`. The agent tells you the folder and moves to Step 2.

When another run already holds the name, `init` writes nothing and exits 1 with the old run's status, the node it is at, and how to reach it (`yok attach NAME` while it runs, `yok resume NAME` once it has ended). If the agent derived the name, it picks a fresh one and runs `init` again. If you gave the name with `--name`, the run stops: start it again with another `--name`.

## Hop 4. `next`: asking what to do

Step 2 is a loop. It begins with:

```bash
yok orchestrate next --run add-json-flag-to-doctor
```

This is the heart of the engine, so slow down here.

[walkToNextStep](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) reads the run's state and events from `yok.db`, recompiles `workflow.yaml`, and hands all of it to [decideNext](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/next.ts). `decideNext` walks the nodes top to bottom. For each one, [decideStart](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/next.ts) asks three questions:

1. Has the node above it ended? Inside a `parallel`, a node waits for nothing.
2. Is its `when:` expression true, or absent?
3. If it is a stage, does every artifact it `consumes` exist from an earlier node?

Every node that passes and has not run yet is started, unless it must wait for open work: a context or model step waits until nothing is open, and a second inline agent node waits for the first. Its `input:` block is filled in by [resolveValue](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/evaluate.ts), which replaces every <code v-pre>{{ … }}</code> with a value from the inputs or from an earlier node's output. Then [recordStart](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/next.ts) appends a `workflow.node.started` event for each, and `next` prints them as one `steps` list.

For our run the first node is `ticket-fetcher`. Nothing is above it and its input is <code v-pre>request: "{{ inputs.prompt }}"</code>. Nothing else is ready yet, so the list holds one card:

```json
{
  "kind": "steps",
  "steps": [
    {
      "kind": "stage",
      "nodeRunId": "nr-5e6f7a8b9c0d1e2f",
      "nodeId": "ticket-fetcher",
      "mode": "inline",
      "stage": "ticket-fetcher",
      "skill": "/…/skills/ticket-fetcher/SKILL.md",
      "extension": null,
      "input": { "request": "Add a --json flag to the doctor command" },
      "variables": { "provider": "auto" },
      "done": "yok orchestrate done nr-5e6f7a8b9c0d1e2f --run add-json-flag-to-doctor"
    }
  ]
}
```

The shape is [StepReply](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts), built by [buildReply](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts). Notice what is in it: the exact file to read, the exact data to work on, and the exact command to run when finished. The agent does not have to know the workflow, only these cards.

Notice also what is *not* anywhere: a process holding the run in memory. `next` rebuilt everything from files and exited. If the session crashes, gets compacted, or is replaced, the next `next` gives the same answer. That is the decision in [ADR 0001](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0001-session-drives-workflow-step-by-step-through-stateless-orchestrate-commands.md), and it is why a run can survive a laptop reboot.

## Hop 5. The agent does the stage, then `done`

The agent reads the file at `skill`. A stage's `SKILL.md` has two parts. The frontmatter is its **contract**, parsed by [StageSchema](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/stage.ts): its tier, the tools it may use, the artifacts it produces and consumes, the schema its output must match, and its verifiers. The body is the instructions.

If your project has an **extension** for this stage in `orchestrate.config.yaml`, `next` would have set `extension` to that file's path, and the agent reads it second. Where the two disagree, the extension wins. That is how a project changes a shipped skill without forking it.

For `ticket-fetcher` with a plain prompt, the work is small: the prompt is the task. The skill says to report it as JSON, so the agent runs the `done` command from the card, with the output on stdin in a quoted heredoc:

```bash
yok orchestrate done nr-5e6f7a8b9c0d1e2f --run add-json-flag-to-doctor --output - <<'OUT'
{ "task": "Add a --json flag to the doctor command" }
OUT
```

[finishStep](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) and [recordStepEnd](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) take it from there. Before anything is accepted, [checkCompletion](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts) runs three gates:

| Gate | What it checks | Code |
|---|---|---|
| Output schema | The JSON matches the stage's declared `outputs.schema`. For this stage that is `ticket-fetcher.output.v1`, defined by the skill's own script. | [findDefaultIssues](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/done.ts) |
| Artifacts | Every artifact the stage `produces` and did not mark optional was passed with `--artifact '{"type":"NAME","path":"artifacts/FILE"}'`, and each file really exists inside `.yok/RUN_NAME/artifacts/`. | same |
| Verifiers | Each verifier the stage declares runs and reports no findings. | [verifiers.ts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/verifiers.ts) |

Any gate failing means [rejectDone](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/runs.ts): the node stays open, `done` exits non-zero, and its JSON names each issue with `retryable: true`. The agent fixes the work and calls `done` again with the same node run id. The third rejection fails the node for good.

When all gates pass, `done` appends `workflow.node.completed` with the output and artifacts, and prints:

```json
{ "nodeRunId": "nr-5e6f7a8b9c0d1e2f", "nodeId": "ticket-fetcher", "status": "completed", "attempts": 1 }
```

The agent logs `✓ ticket-fetcher completed` and goes back to `next`.

## Hop 6. How data moves between stages

There is no message bus. Nodes talk through two things: outputs in the run's state, and artifact files.

**Outputs.** The second node's input is <code v-pre>request: "{{ nodes.ticket-fetcher.output.task }}"</code>. When `next` reaches `create-workspace`, it reads the ticket-fetcher node run from the run's state, takes `.output.task`, and puts the string into the new card. Later nodes do the same with <code v-pre>{{ nodes.create-workspace.output }}</code>, which is the whole workspace object: layout, branch, folder, and repos.

**Artifacts.** Larger things go in files. The `design` stage writes `artifacts/design.md` and passes `--artifact '{"type":"design","path":"artifacts/design.md"}'` to `done`. The `planning` stage declares that it consumes `design`, and [findConsumedArtifacts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/done.ts) picks the newest one when several completed nodes listed it. `planning` marks it `optional: true`, since a person may skip `design`. For an artifact not marked optional, such as the `factors` that `write-scenarios` consumes in the `regression` workflow, `decideStart` checks before the stage starts that some completed node listed it. If none did, `next` replies `{"kind": "blocked", "stage": "write-scenarios", "missing": ["factors"]}` and the agent stops and tells you.

This is why artifacts are declared in the contract and not just written to disk. The engine can refuse to start a stage whose inputs do not exist yet.

## Hop 7. The nodes, in order

Every node in `task.yaml` goes through hops 4 and 5 the same way. Here is what each one hands the next.

| Node | Stage | Tier | Takes | Gives |
|---|---|---|---|---|
| `ticket-fetcher` | ticket-fetcher | fast | your prompt | `task` text, maybe a `ticket` artifact, maybe a `design-spec` artifact |
| `create-workspace` | create-workspace | fast | the task | branch, worktree folder, repos |
| `prep` | parallel of `baseline` + the `plan` group | | task, workspace | nothing; the stages inside it give theirs |
| `prep.baseline` | baseline | fast | nothing | `baseline` artifact: test and lint numbers before any change |
| `prep.plan.design` | design | deep | the task | `design` artifact |
| `prep.plan.planning` | planning | deep | task, workspace, consumes `design` | `plan` artifact |
| `implement` | implement | deep | task, workspace, consumes `plan` | `implementation` artifact, commits in the worktree |
| `review-loop` | loop of the `fix-round` group (`compact-before-fix` + `fix`) + `code-review` | deep | workspace | `verdict` APPROVED or CHANGES_REQUESTED, `findings` |
| `qa-loop` | loop of `fix` + `qa` | deep | workspace, task | `status` of PASS, FAIL or BLOCKED, `bugs` |
| `publish.commit` | git-commit | deep | workspace | tidy commits, whatever the qa verdict |
| `publish.pr` | visual-pr | deep | workspace, task, consumes `plan` and `proof-report` | the open pull request |
| `publish.merge-loop` | loop of the `pr-update` wait + the `round` group (`triage`, `resolve-conflicts`, `fix`, `reply`) | deep | workspace | `state` of merged; fixes and answers on the pull request until then |
| `retro` | retro | deep | nothing | a report of what the harness itself got wrong |

Five nodes do something the others do not.

**`qa-loop` is a loop node.** Its children are `fix` and `qa`. `fix` has <code v-pre>when: "{{ iteration.index &gt; 1 }}"</code>, so on the first pass `next` records it as skipped and hands out `qa` straight away. If `qa` reports `FAIL`, the loop's `until` is false, so the next pass runs `fix` (the `fix` skill) with <code v-pre>fixes: "{{ iteration.previous.bugs }}"</code>, then `qa` again. It stops after a pass that is not `FAIL`, or after four passes: `until` also holds on the last pass, so bugs that are left never fail the run.

**`review-loop` works the same way, at most twice.** Pass 1 skips the `fix-round` group (its `when` is `iteration.index > 1`) and runs `code-review` alone. If its `verdict` is `CHANGES_REQUESTED`, pass 2 runs `fix-round`: it compacts the session (`compact-before-fix`), runs `fix` with <code v-pre>fixes: "{{ iteration.previous.findings }}"</code>, then runs `code-review` with `round: 2` and <code v-pre>previous: "{{ iteration.previous }}"</code>. That review covers only the fix commits, starting from the head each repo was at in `previous.reviewed`. `until` also holds on the last pass, so running out of passes never fails the run.

**`publish` is a `group`** holding `commit`, `pr` and `merge-loop`, so skipping it skips all three, and a run that published nothing never waits; a skip never spreads to the node below on its own. It runs whatever qa's verdict: after a FAIL or a BLOCKED, meaning qa could not verify at all, the pull request still opens and its QA section says so. A qa the person skipped with `--skip qa-loop` gives `pr` `qa: null`.

**`publish.merge-loop` waits for a person.** Its first child, `pr-update`, is a `wait` with `trigger: pull-request`. The agent's `exec` of it prints `status: waiting`, the turn ends, and the Stop hook closes the terminal: no session is open while the pull request waits. The server reads the pull request every 2 minutes ([pr-watch.ts](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/pr-watch.ts)). When something new is there, it ends the step with the list and opens the session again, which runs the `round` and waits once more. `until` holds when the state is no longer `open`; the merge brings the session back for `retro`. Fifty passes without a merge fail the loop. [Waiting on a pull request](./internals.md#waiting-on-a-pull-request) has the rules.

**`retro` has `always: true` and `allowFailure: true`.** It runs even when an earlier node failed, so a broken run still gets audited. If retro itself fails, the run's status does not change.

## Hop 8. Changing the model between stages

`ticket-fetcher` is tagged `tier: fast`. `design` is tagged `tier: deep`. Built in, `fast` is Sonnet and `deep` is Opus at high effort, from [config.ts:69](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/config.ts). Your `orchestrate.config.yaml` can override either.

The session is running on one model. So when `next` is about to hand out `design` and the session is on the fast model, it does not hand out the stage. It replies:

```json
{ "kind": "model", "nodeId": "design", "model": "claude-opus-5-6", "effort": "high" }
```

The skill tells the agent to log `⇄ design: claude-opus-5-6` and end its turn with no other command. Ending the turn fires the Stop hook. The hook sees a pending switch and starts a helper that restarts Claude on the new model with `claude --resume`, keeping the whole conversation. The resumed session receives `/yok:orchestrate --resume add-json-flag-to-doctor` and goes back to `next`, which now hands out `design`.

Codex does not switch. It runs the whole workflow on its launch model.

## Hop 9. The safety net: the Stop hook

Agents drift. They finish a step and forget to report it, or they answer you and wait, or they declare victory early. The Stop hook is what keeps a run moving without a person watching.

Every time Claude tries to end its turn, [runStopHook](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks/stop.ts) runs. [decideStop](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks/stop.ts) reads the run's state and answers one question: is the agent allowed to stop?

| State of the run | Decision |
|---|---|
| The run is over, or it waits on its pull request | Allow, and close the terminal. |
| A context or model node is waiting for the turn to end | Allow, and start that switch. |
| Claude reports a background task (a helper agent, a background shell command) still running | Allow. The task's end wakes the agent. |
| An inline stage or exec node is still open | Send the agent back with the exact `done` or `exec` command it owes. |
| Between nodes, and the agent ran no orchestrate command since your last message | Allow. You were chatting with it. |
| Between nodes, and it did run orchestrate commands | Send it back: "run `yok orchestrate next --run …`". |

It sends the agent back at most once in a row by default. If the agent stops again at the same spot with no progress, the hook records `agent.stuck` and lets the turn end, so a confused agent cannot loop forever. A turn that ends while a background task runs is never sent back and never records `agent.stuck`, even with an inline node open, since ending the turn is how the agent waits for a slow command. Claude lists those tasks in the Stop hook's `background_tasks` input; with Codex, or a Claude Code too old to send it, the hook behaves as if none were running. Every kind of task counts, so an agent that stops mid-step while a job that never ends, such as a dev server, runs in the background is never marked stuck. yok accepts that miss so an agent waiting on a background test run or build is never marked stuck. Every hook call is itself an event, `hooks.stop.called`, so you can read later why a turn was or was not allowed to end.

A second hook guards the records. [recordGuard](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks/pre-tool-use.ts) is a PreToolUse hook that refuses the tool calls that write, move or delete `yok.db` or its `-wal` and `-shm` files by path: a file write, or a shell command such as `rm`, `mv`, `cp` or a redirect onto it. It does not read the SQL a client such as `sqlite3` runs. The agent reads a run through `yok orchestrate get`, `sessions`, and `events`. Only the orchestrate commands and the hooks write it. Beside it on the same Bash and file-write calls, [recordResumed](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks/pre-tool-use.ts) records one `agent.resumed` per blocker, but for an approval or a trigger, when the main agent makes such a call on a blocked run. That closes every blocker but those two: only approving the file or the step ending clears an approval, and only the step ending clears a trigger; the run goes back to `running` once none is left. A sub-agent's call never does, since a sub-agent can keep working while the main agent waits on the person.

## Hop 10. The end

After `retro` reports, the agent runs `next` once more. `decideNext` walks all the nodes and finds every one completed or skipped. It appends `workflow.completed` and replies:

```json
{ "kind": "finished", "status": "completed" }
```

The agent tells you the run finished and stops. The Stop hook sees status `completed`, allows it and closes the tmux session; `yok resume` opens the conversation again. The viewer still serves the run's artifacts, and [answers a question you leave there](./internals.md#comment).

## What is on disk afterwards

```
~/code/my-app/
  .yok/
    add-json-flag-to-doctor/
      workflow.yaml        the run's own copy of task.yaml
      artifacts/
        baseline.json
        design.md
        plan.md
        phases/phase-1.md
        implementation.md
        verification/proof-report.html
        retro.md
  .worktrees/
    add-json-flag-to-doctor/   the git worktree the code was written in

~/.yok-dev/                    or ~/.yok for the release binary
  yok.db                       every run with its events, state and comments; users, projects, triggers
  server.port                  the port the server listens on at 127.0.0.1
  .env                         SERVER_DOMAIN, the domain a proxy in front of yok answers on
  server.log
  shims/HASH/yok               the PATH shim from hop 2
```

## Events are the truth, state is a summary

Everything above wrote events: `workflow.started`, `workflow.node.started`, `orchestrate.next`, `workflow.node.completed`, `hooks.stop.called`, and so on. The full list is in [events.ts](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/events.ts). Each event has a sequence number, a timestamp, a type, a source, and a payload.

The run's state is never written by hand. [appendRunEvent](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/state.ts) reads the state, folds the event into it with `applyEvent`, then stores the event and the new state in one `yok.db` transaction. The transaction lands only if no other process stored an event since the read; otherwise it reads again and retries. Fold the events again and you get the same state. The reverse is not true.

Right after an event is stored, its **subscribers** run. A subscriber is a function or shell command your config or workflow attaches to an event type. The built-in Slack notifier is one. Subscribers only observe. None of them can stop or change the run.

The first eight events of our run, trimmed:

```
1  workflow.started          orchestrate   inputs, workflow name
2  orchestrate.next          orchestrate   the reply it printed
3  workflow.node.started     workflow      ticket-fetcher, nr-5e6f…, input
4  hooks.pre-tool-use.called hooks         a hook checked one of the agent's tool calls
5  orchestrate.done          orchestrate   nodeRunId, output, artifacts
6  workflow.node.completed   workflow      ticket-fetcher, output
7  orchestrate.next          orchestrate
8  workflow.node.started     workflow      create-workspace, input resolved from event 6
```

## The one rule to remember

**The engine decides and records. The agent only performs.**

`next` evaluates `when`, loops, switches, and templates, and writes the start event. `done` validates and writes the end event. The agent never sees the workflow as a whole. It reads its cards, does that work, reports each, and asks for more. Every piece of state lives in files, so any process can pick up where another left off.

When you add a stage, a node type, or a hook, ask where it falls on that line. Deciding goes in `packages/core/src/workflow`. Performing goes in a skill. Recording goes through `appendRunEvent` and nowhere else.
