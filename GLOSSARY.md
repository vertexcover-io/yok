# Yok

Yok walks an AI coding agent through a workflow of stages, from a task to a merged pull request. It keeps each run's history, so any step can be checked, resumed or audited.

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

**Chat**:
One long conversation with one agent in one project, on the Chats page. It is a run of the `chat` workflow, whose one step never finishes, and it changes no code.
_Avoid_: Session, thread

**Run request**:
A chat agent's request to start a **Run**. It blocks the **Chat** until the person starts the run or cancels it on the page.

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

**Parallel node**:
A node whose children all start at once; each child reads only the container's input, not its siblings.

**Group node**:
A node whose children run in order as one unit, so one `when` or one skip covers them all.

**Switch node**:
A node that picks one case of child nodes by the value of an expression.

**Include node**:
A node that runs another workflow inside this one.

**Wait node**:
A node that pauses the run, for a set time or until a **Trigger** ends the wait. On a trigger the run is **Blocked** and its session closes.

**Trigger**:
A rule that says "when this happens, do that". A cron trigger starts a run; a pull-request trigger wakes a run that waits.

**Item**:
One new thing for a waiting run: a failed check, a conflict or a comment on its pull request, or a **Change request** from its page. Each has an id and is sent to the run once.

**Always node**:
A node that still starts after an earlier node in its scope failed.

**Skipped**:
A node run the engine passed over, with the reason: its condition was false, no switch case matched, or the person asked for the skip (`yok run --skip`, `yok orchestrate skip`). A skip never spreads to the node below.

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
A run's status while it waits on the person, or on a **Trigger**; its **Blockers** say why. A blocked run is still live: `next` and the Stop hook treat it like a running one.

**Blocker**:
One reason a run's status is `blocked`: the agent is waiting on the person for a question, a usage limit, an API error, a stuck turn or an agent error, a step waits for the person to approve a file, or a **Wait node** waits on a trigger, which people see as `Waiting for merge`. A run holds a list of them (`blockers`), one per reason, with one approval per waiting step and one question per question call, and is blocked while the list is non-empty; the newest is the one the dashboard and statusline show. One clears when its cause clears (the answer, the limit resuming), when the main agent makes its next Bash call or file edit, or asks something else after the person dismissed a question (`agent.resumed`), or when the workflow ends. An approval clears only when the file is approved (the viewer's Approve button, or `yok orchestrate approve` after the person types approve) or its step ends; the agent's work on the person's comments, and any other blocker coming and going, leaves it in the list. A trigger clears only when its wait step ends.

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
A note a person leaves on a run's page: on an artifact, on code or on the whole run. yok types it into the agent's session while the run goes. While the run waits on a **Trigger**, and after it ends, a separate call of the agent answers it.
_Avoid_: Review comment (for PR review comments)

**Change request**:
A **Comment** that asks a waiting run for a change. The call that reads the comment marks it `requested`. It is saved, and does nothing, until a person presses **Start** on the run's page; then the server wakes the run at once.

**Question**:
Something the agent asks the person and waits on. The person answers in the agent's own menu or, for Claude, in the form on the run's Overview; the first answer counts. With the `questionTimeout` policy set, yok replies itself when nobody answers in time, and that reply is marked as automatic.

**Notifier**:
The built-in subscriber that posts a run's progress to a chat thread.

**Retro**:
The stage that audits a finished run for yok defects.
_Avoid_: Post-mortem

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
- "Stuck" means two things. An agent is **Stuck** when the Stop hook sent it back too often. A failed check **Item** is marked `stuck` when that check failed three times in a row, and at every third failure after that; the run then asks the person whether to try again or leave it.
- "Event handler" and "subscriber" both react to events. Resolved: an **Event handler** changes state; a **Subscriber** only reacts.
