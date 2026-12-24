# Yok

Yok walks an AI coding agent through a workflow of stages, from a task to an open pull request. It keeps each run's history, so any step can be checked, resumed or audited.

## Workflows and runs

**Workflow**:
A named graph of nodes that says what a run does and in what order.
_Avoid_: Pipeline, flow

**Run**:
One execution of a workflow, from its start to its end, with its own inputs, history and status.
_Avoid_: Job, execution, task run

**Run id**:
The unique id a run gets when the server registers it.

**Run name**:
The short readable name a run takes at init, which names its folder.
_Avoid_: Spec name

**Input**:
A value given to a run when it starts, declared by the workflow.

**Registry**:
The machine-wide list of runs, the `runs` table in `yok.db`, shared by the server and the orchestrate commands.

**Task**:
The work a run is asked to do, taken from a prompt or a ticket.
_Avoid_: Request (for the fetched task)

**Ticket**:
An issue in a tracker (Linear or Asana) that a run fetches its task from.

## Nodes

**Node**:
One step in a workflow's graph, of one node type.
_Avoid_: Step (for the declaration), job

**Node run**:
One execution of a node inside a run. A node inside a loop gets a new node run on each iteration.

**Agent node**:
A node the agent carries out, either as a stage or from a plain prompt.

**Stage node**:
An agent node that runs a stage.

**Exec node**:
A node that runs a script or a module function, not the agent.

**Context node**:
A node that gives the agent a fresh context, by starting a new session or compacting the one it has.

**Loop node**:
A node that repeats its child nodes until a condition holds or it hits its iteration limit.

**Iteration**:
One pass through a loop node's children.

**Switch node**:
A node that picks one case of child nodes by the value of an expression.

**Include node**:
A node that runs another workflow inside this one.

**Wait node**:
A node that pauses the run for a set time.

**Always node**:
A node that still starts after an earlier node in its scope failed.

**Skipped**:
A node run the engine passed over, with the reason: its condition was false, a dependency was skipped, or no switch case matched.

**Interrupted**:
A node run that a dead session left open, ended by `yok orchestrate resume`. The next `next` starts the node again under a new node run.

## Stages

**Stage**:
A skill that can run as a node, declaring its inputs, outputs, artifacts and verifiers.
_Avoid_: Phase, step

**Skill**:
A packaged set of instructions an agent loads. A skill becomes a stage when it declares a stage contract.

**Artifact**:
A file a stage produces for later stages to consume, such as a design or a plan.
_Avoid_: Output file, deliverable

**Produces / consumes**:
The artifacts a stage writes and the artifacts it needs before it can start.

**Missing artifacts**:
A stage that `next` cannot hand out because an artifact it consumes does not exist yet. The code still names this `workflow.blocked` and `next`'s reply `kind: "blocked"`; it is not the run status **Blocked**.
_Avoid_: Blocked (for this)

**Verifier**:
A check a stage declares that must pass before the stage's node can finish.

**Finding**:
One problem a verifier or reviewer reports, optionally pinned to a file and line.

**Rejected**:
A finish attempt a verifier turned down, which sends the agent back to fix its findings.

**Extension**:
A project's change to a shipped skill: its own skill text, or references added, replaced or extended.

**Reference**:
A supporting file a skill lists and loads on demand.

**Variable**:
A named value a workflow's stage node passes to its stage.

## Stepping through a run

**Orchestrate**:
The skill and script a session uses to walk a run, running every node that is ready.

**Step**:
The node run that `next` hands the session, which it then carries out and reports back on with `done`.
_Avoid_: Task, turn

**Next**:
Asking the run for the step it is at now.

**Done**:
Reporting how a step ended, with its output or its error.

## Agents and sessions

**Agent**:
The coding tool that does the work: Claude or Codex.
_Avoid_: Bot, model (for the tool)

**Session**:
One conversation of an agent working on a run. A run can replace its session over time.

**Active session**:
A session working on a run right now.

**Tier**:
A named level of model power, such as `fast` or `deep`, that a node or stage asks for.
_Avoid_: Model level

**Model switch**:
Moving a run's session onto another model between stages, because the next node's tier needs it.

**Auto-resume**:
A run pausing until the agent's usage limit resets, or for a short backoff after an API error that may pass, then resuming the session.

**Stuck**:
An agent the Stop hook sent back too many times in a row, so yok let its turn end. An agent that ends its turn while a background task it started is still running is waiting, not stuck, even when that task never ends (a dev server).

## Events and state

**Event**:
One recorded fact about a run, such as a node starting or a comment arriving, in order.

**Event log**:
A run's full history, as an ordered list of events.
_Avoid_: Journal, history file

**State**:
A run's current picture, built by folding its events. It is never the history.

**Event handler**:
A function that folds one event type into the run's state.
_Avoid_: Reducer, subscriber

**Blocked**:
A run's status while it waits on the person; its **Blocker** says why. A blocked run is still live: `next` and the Stop hook treat it like a running one.

**Blocker**:
Why a run's status is `blocked`: the agent is waiting on the person for a question, a usage limit, a stuck turn or an agent error. It clears when that cause clears (the answer, the limit resuming), when the main agent makes its next Bash call or file edit (`agent.resumed`), or when the workflow ends.

**Custom state**:
Values a subscriber or skill keeps in a run's state between calls, under its own key.

## Subscribers and hooks

**Subscriber**:
Code the config or workflow attaches to an event type, called once after that event is stored.
_Avoid_: Run hook, event handler, listener

**Blocking subscriber**:
A subscriber the run waits on before it moves on.

**Detached subscriber**:
A subscriber that runs on its own, without holding up the run.

**Agent hook**:
A hook the agent itself fires at points in its session (start, tool use, stop) that yok answers. "Hook" means only this.
_Avoid_: Run hook

**Stop hook**:
The agent hook that decides whether the agent may end its turn or must go back to work.

## Workspace and project

In this section a project is a repository and its settings; a registered project (below) is the checkout itself.

**Project**:
A name the server knows for a checkout on its machine, kept in `yok.db` in the yok home. A run starts from a project's name and belongs to that project.

**Config**:
A project's yok settings: packages, commands, environments, tiers, extensions and subscribers.

**Workspace**:
The folder where a run makes its changes, holding one or more repositories.

**Layout**:
How a workspace holds its code: `mono` (one repository) or `multi` (several).

**Package**:
A part of a project the config names, with its own path and commands.

**Baseline**:
The project's test and quality numbers taken before a run changes anything, for later comparison.

**Environment**:
A named target a run verifies its change against, with its own commands.

**Doctor**:
The check that a machine, repository and config have everything a run needs.

**Remote server**:
A yok server on another machine, reached through the reverse proxy in front of it, which does https only.

**Server domain**:
`SERVER_DOMAIN` in the yok home's `.env`: the domain that proxy answers on. Dashboard links start with it, and the Host/Origin guard accepts it. Setting it also makes the server gated.

**Gated server**:
A server with `SERVER_DOMAIN` set, worked out once at start. Every route but a few open ones needs a caller. A server without it is local and open.

**Caller**:
Who a request comes from, found on every request: a yok user with a valid `yok_session` cookie, or with a CLI token sent as `Authorization: Bearer`. A user whose access was revoked is no caller.

**CLI token**:
A `yok_` secret a person's machine or a CI job sends as a Bearer header. The server keeps only its SHA-256, and the token never expires until it is revoked.

**Device login**:
How `yok login --server URL` gets a CLI token without a password: the CLI shows a short code, the person approves it in the browser, and the CLI receives the token once.

**Super-admin**:
A GitHub login named in `SUPER_ADMIN_LOGINS`, which may sign in to a gated server with no org. Everyone else needs `GITHUB_ORGS`.

## People and feedback

**Comment**:
A note a person leaves on a run's artifact, which yok types into the agent's session.
_Avoid_: Review comment (for PR review comments)

**Question**:
Something the agent asks the person and waits on.

**Notifier**:
The built-in subscriber that posts a run's progress to a chat thread.

**Retro**:
The stage that audits a finished run for yok defects.
_Avoid_: Post-mortem

## Audits

**Audit**:
A file in `audits/` that gives the audit its `name:`, its `type:` and the workflows it applies to. A per-run audit names the metrics to take of a finished run; a weekly audit names, in `fixFor:`, the metrics whose failed rows it fixes. yok's own audits are started by that name, a project's by the file's path.

**Audit run**:
The run an audit starts, with one agent node per metric that runs the metric's code and returns its rows; it stores its rows in `audit_metrics` while it goes and is never audited itself.

**Measured run**:
The finished run an audit measures, with its nodes and its passes. The audit run writes it to `measured-run.json` in its folder, and every metric node names that file, so the run reaches the metric's code as it was saved; stages the audit needs read it as `inputs.run`.

**Metric**:
A named measurement, defined in `metrics/metrics.yaml`, with a limit, a preferred direction and an implementation: code in any form, such as a TypeScript file or a shell script, or a stage folder (a bare name is yok's `skills/NAME`), that the metric's node runs as it is at audit time and turns into its rows.

**Metric node**:
The node of an audit run that measures one metric. It runs yok's `measure-metric` stage (`skills/measure-metric/SKILL.md`), whose agent runs the metric's implementation as it is, reads what it printed or returned, and finishes with rows in `metric.output.v1`, which the stage's output schema checks, so a wrong shape fails that metric alone. yok writes no code around the metric's own. A metric whose implementation is a stage folder runs that stage instead, told the row shape in its prompt and checked against `metric.output.v1`.

**Metric row**:
One value a metric returns for a stage or repo, stored with its status in `audit_metrics`.

**Needed stage**:
A stage an audit run runs first because a metric reads its output through `needs`.

**not_measured**:
The status of a metric row that could not be measured because something went wrong, such as a crash, a failed checkout or no coverage command, with the reason why; one such row makes the audit `partial`.

**Run-end trigger**:
A row in the triggers table, added by `yok trigger add AUDIT`, that starts its per-run audit once for each run of the audit's workflows that passes or fails after the row was added. The row keeps the workflows the audit listed then: after editing them, run `yok trigger add` again, and only runs that end after that are audited. An audit file's `trigger: { on: run-end }` only allows the row; without the row nothing starts.

**Audit-cron trigger**:
A trigger row, added by `yok trigger add AUDIT` for a per-run audit whose file says `trigger: { cron }`, that at each slot audits each run of the audit's workflows that ended that day or the day before and whose PR has a comment from someone other than yok and the PR's author; once per run.

**skipped**:
The status of a metric row with nothing to measure, such as no changed lines or a stage that did not run in the measured run, with the reason why; it leaves the audit `complete`.

**Weekly audit**:
An audit with `type: weekly` that, for a period (the 7 days before its cron slot, or `yok audit NAME --from DATE --to DATE`), turns the failed rows of its `fixFor` metrics from its workflows' runs into proposed fixes. Its audit run is `collect`, then one fix step per group of rows, then `merge`.

**Fix stage**:
A stage that turns one group of failed rows into fix rows in `audit.fixes.v1`. A weekly audit's `fixStages:` maps a stage of its workflows to the fix stage that takes the rows of the metrics it declares in `handles:`; every other row goes to `audit-fixes`.

**Fix step**:
The node of a weekly audit run that runs one fix stage on one group: one stage (or the whole run) × one workflow × one fixer. It reads the input file `collect` wrote for it, and is skipped when `collect` found no rows for it.

**Audit fix**:
One proposed fix for one metric, a row of `audit_fixes` written once by its weekly audit run, with its `kind`, its `state` (`auto`, `need approval` or `not clear`), its `details` `{ problem, proof, solution }` and, in `audit_fix_rows`, the metric rows it explains. A fix is open until a person accepts or rejects it; a row an open or accepted fix covers is left out of the next weekly audit.

## Relationships

- A **Workflow** has many **Nodes**; a **Run** executes one **Workflow** and holds one **Node run** per node it reaches.
- A **Stage node** runs exactly one **Stage**; a **Stage** is a **Skill** with a stage contract.
- A **Stage** **produces** and **consumes** **Artifacts**; a missing consumed **Artifact** is a case of **Missing artifacts**: `next` cannot hand out that stage yet.
- A **Verifier** can **Reject** a **Done**; each rejection carries **Findings**.
- A **Run** stores every change as an **Event**; **Event handlers** fold events into **State**; **Subscribers** react to events after they are stored.
- **Agent hooks** belong to the **Agent's** session, not to the run's events.

## Flagged ambiguities

- "Hook" meant two things: hooks the agent fires and hooks the run calls on events. Resolved: **Agent hook** and **Subscriber**.
- "Pipeline" and "workflow" were used for the same thing. Resolved: **Workflow**.
- The orchestrate help text calls a run's name its "spec name". Resolved: **Run name**.
- "Blocked" meant two things: a stage `next` cannot hand out until its consumed artifacts exist, and a run whose status is `blocked` because it waits on the person. Resolved: **Missing artifacts** for the first (the code's `workflow.blocked` and `kind: "blocked"` keep their names for now), **Blocked** and **Blocker** for the second.
- "Event handler" and "subscriber" both react to events. Resolved: an **Event handler** changes state; a **Subscriber** only reacts.
