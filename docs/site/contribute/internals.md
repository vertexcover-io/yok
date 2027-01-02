# Internals

One idea a section: what it is, the shape it has in code, and why. The keys people set are in [Config file](../config-file.md) and [Workflow file](../workflow-file.md). The glossary at [GLOSSARY.md](https://github.com/vertexcover-io/yok/blob/main/GLOSSARY.md) has one-line definitions.

## Order and containers

A workflow's nodes run in the order they are written: [isReady](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/next.ts) starts a node once every node above it in its list has settled. A `parallel` starts all its children at once; a `group` runs its children in order as one unit, so one `when` or one skip covers them all. Every container is closed: its children read the container's `input` as `inputs` and the nodes above them in their own list, and code outside walks in by id (<code v-pre>{{ nodes.prep.nodes.plan.nodes.planning.output }}</code>). A skip touches only the node it names and never spreads to the node below. Compile refuses `dependsOn`, a read of a node below or beside in a `parallel`, and a walk to an id the container does not hold (not checked inside an `include`, whose nodes are read when the run reaches them). [ADR 0022](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0022-workflow-nodes-run-in-written-order-with-parallel-and-group.md).

## Skipping a stage

A person can leave a stage out of one run: `yok run WORKFLOW --skip PATH` (repeatable) at start, or `yok orchestrate skip PATH` from the run's session for a stage that has not started. A run started with `interaction: false` refuses the mid-run skip, since no person is there to ask for it. PATH is the node's id, or the container ids down to it (`prep.baseline`). A skipped stage ends `skipped` with the reason `user-skipped`, and the run page shows "skipped by you". Inside a loop it is skipped on every pass, and only that node is skipped.

Yok checks a skip before it stores it ([checkSkips](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/compile.ts)) and refuses it when:

- the path names no node;
- the node, or a node inside it, is `skippable: false`;
- a later expression reads its input or output without first checking `nodes.X.status` in the same expression, or without a `??` fallback;
- a later stage needs, and has not marked optional, an artifact the node writes.

task.yaml's `publish` shows the fallback form: <code v-pre>qa: "{{ nodes.qa-loop.output ?? null }}"</code>. [ADR 0024](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0024-a-per-run-skip-is-checked-before-it-is-stored.md).

## Stage

A skill that can run as a node. Its `SKILL.md` frontmatter is the contract, parsed by [StageSchema](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/stage.ts).

```yaml
name: planning              # must equal the folder name
description: …
mode: inline
allowed-tools: [Agent, Bash, Read, Write, …]
tier: deep
inputs:  { description: …, schema: planning.input.v1 }
outputs: { description: …, schema: planning.output.v1, module: scripts/plan.ts }
consumes: [{ artifact: design, optional: true }]
produces: [{ artifact: plan, path: plan.md }]
references:
  plan-format: { path: references/plan-sections.md, description: … }
verifiers:
  - { id: has-phases, module: scripts/verify.ts, functionName: hasPhases }
variables:
  provider: { description: …, default: auto }
```

- `outputs.schema` names a key in the `schemas` object the `module` file exports. `done` parses the output with it.
- `produces` and `consumes` are artifact names. A required produced artifact must be passed to `done`. A required consumed one must exist before `next` will start the stage. `done` saves `internal` and `title` with each file, and an entry whose `path` has a `*` as one `artifacts` row whose path is the pattern; the run page lists its files from that table, never by searching the folder. Up to v0.0.33 a file also had a `name`, and a group was `files` with a `name`: `fromOlderArtifact` in `contracts.ts` and `OlderGroupSchema` in `stage.ts` still read both.
- A step has one row for each path, kept by a unique index. `name` is only on a link, and says which one of its type it is, such as the repo of a pull request.
- A row's `status` is `draft` or `final`, and null on a row only a comment made. When a stage starts, `next` stores one `artifact.registered` event with every `path` its `produces` has, and `yok orchestrate artifact add` stores one for a name known only then; the write that stores the event adds the draft rows. `workflow.node.completed` makes the files passed to `done`, and the node run's groups, final in the same rows, so their comments stay. A rejected `done`, or a step that fails or stops, leaves them drafts. In a loop each pass has its own rows, and the page keeps showing the earlier pass's until the new one writes the file. A file's stage comes from the `workflow.node.started` event of the row's node run, since the run's state forgets a loop's finished passes.
- `references` are files the agent loads on demand with `yok orchestrate skill ref STAGE.REF`, never by path, so a project's extension applies. A reference that is a script runs with `yok orchestrate skill run STAGE.REF ARGS`.
- `verifiers` run inside `done`. Each is a function (`module` + `functionName`) or a script (`runtime` + `script`) and must return `{ pass, findings }`.
- `variables` are named values the workflow's node can set, handed to the skill with the card.
- `tier` names the model class the stage wants.
- `mode` is the default for a node that sets none: `subagent` hands the whole stage to a subagent on its tier. A stage that starts its own subagents (implement, code-review, design, planning) stays `inline`, since a subagent cannot start subagents. `scopes` and `protocols` are parsed and checked but nothing reads them yet. See "Not built yet" at the end of this page.

## Artifact

A file a stage writes under `.yok/RUN_NAME/artifacts/` and names when it calls `done`:

```bash
yok orchestrate done NODE_RUN_ID --run RUN_NAME --output - \
  --artifact '{"type":"design","path":"artifacts/design.md"}' <<'OUT'
…
OUT
```

`done` checks the file is a real file inside `artifacts/`. Later, a stage that `consumes: [design]` gets the newest such artifact from any completed node. The lookup is [findConsumedArtifacts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/workflow/done.ts). Outputs carry small values between nodes; artifacts carry documents.

## Verifier

A check a stage declares, which `done` runs before it accepts the stage's work. The check sees what the stage was asked to do, what it produced (its output and the files it handed over), and any settings the stage gives the check. It either passes, or fails with findings, each saying what is wrong and where, so the agent knows what to fix. A failure always names at least one problem.

A failed check sends the agent back to fix the work and call `done` again on the same step. A check that cannot run to an answer counts as a failure too, so a broken check never lets work through. Every run of a check is recorded in the run's history. The exact shape is in [verifier.ts](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/verifier.ts).

## Tier

A named model class. Built in for Claude: `fast` is `claude-sonnet-5-6`, `deep` is `claude-opus-5-6` at high effort, default `deep`. Layers merge in order: built-in, then the config's `agents.AGENT.tiers`, then the workflow's `tiers`. A later layer replaces a tier of the same name. An agent node runs on its own `tier`, else its stage's, else the run's default.

The server resolves the merged set once at launch and init copies it into state. When the next agent node's tier maps to a different model than the session is on, `next` replies `kind: model` and the Stop hook relaunches Claude on it with `--resume`. Codex does not switch.

## Event and state

An event is one row of the run's log in `yok.db`: `seq`, `ts`, `type`, `source`, `runId`, optional `nodeId`, `nodeRunId`, `stage`, and a `payload`. The types are listed in [events.ts](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/events.ts). Families: `workflow.*` for the engine's decisions, `orchestrate.*` for each command call, `hooks.*` for agent hook calls, `agent.*` for limits, API errors, questions, and getting stuck, `artifact.comment.*`, `subscriber.called`, `workspace.*`, `custom.state.updated`.

A run's state is the fold of every event through `applyEvent` in [state.ts](https://github.com/vertexcover-io/yok/blob/main/packages/sdk/src/state.ts). Its fields: `status`, `blockers`, `nodeRuns` (one entry per node, nested for containers), `workspace`, `activeSessions`, `tiers`, `stopHook`, `custom`, `config`. It is stored beside the events in `yok.db`, in the same transaction as each event. Nobody edits it. `yok orchestrate get KEY` prints one value from it.

A run's `status` is `running`, `blocked`, `completed`, `failed` or `cancelled`. A run is `blocked` while it waits on the person: the agent asked a question, hit its usage limit, is waiting out an API error, got stuck, stopped on an agent error, or a step waits for the person to approve a file. It is also `blocked` while a `wait` step waits on its pull request, which the pages and the status line show as `Waiting for merge`. `blockers` lists why, oldest first: each entry has a reason (`question`, `usage-limit`, `api-error`, `stuck`, `agent-error`, `approval`, `trigger`), the step that was running (`node`), since when, and the details: the questions, the time the limit resets, the error and the time of its retry, the error, the step run and file to approve, or the kind of trigger and the step run that waits on it. A run holds at most one entry per reason, except approvals, one per waiting step run, and questions, one per question call; a new entry of the same kind replaces the old one and goes last, and the run is `blocked` exactly while the list is non-empty. The web pages and the statusline show the last, newest entry. A question's answer clears a `question` entry, the limit resuming clears a `usage-limit` one, and the retry typing `continue` clears an `api-error` one. When the main agent makes its next Bash call or file edit on a blocked run, the PreToolUse hook records one `agent.resumed` per reason in the list but `approval` and `trigger` (a sub-agent's call never does), which clears those entries; this also closes a question the person dismissed without answering. An `approval` entry is the exception: `yok orchestrate await-approval` adds it (never when the interaction policy approves the file itself), the agent's work on the person's comments leaves it, and only approving the file or the step ending removes it. The person approves with the viewer's Approve button, which sends an `approve` comment, or by typing approve in the session, after which the skill runs `yok orchestrate approve` to record `artifact.approval.granted`. A question or limit during the wait sits beside the approval, so once it clears the run is still blocked on the approval. The workflow completing or failing empties the list. A `trigger` entry goes only when its wait step ends. Nothing else clears one; the agent moves the workflow only through `yok orchestrate` Bash calls, which the hook hears first. Each agent step's node run also records its `agentState`: the agent, tier, model and session it started on.

`failed` is not final. `yok retry` records `workflow.node.retried` for each step whose failure stopped the run and for every loop, switch or include around it, then `workflow.resumed`, which sets the run back to `running`. A retried step folds to `interrupted`, so `next` starts it again as a new node run; a retried container runs again in place, so a loop stays on the pass that failed and keeps its `iteration.previous`. Steps that finished stay finished. A failure recorded as `needs-input` is retried only with `--answered`.

## Agent hook

A point in the agent's own session where it calls out and waits for an answer. Yok registers six for Claude through `--settings` at launch, each answered by `yok orchestrate hook NAME --handler HANDLER`:

| Hook | Handler | What it does |
|---|---|---|
| SessionStart | `link-session` | records the session id on the run |
| SessionStart | `remind-progress` | after a compaction, tells the agent again when to report progress |
| Stop | `continue-workflow` | sends the agent back when it ends a turn with work owed, unless the open node waits for approval; closes the terminal when the run has finished or waits on a trigger |
| StopFailure | `resume-after-limit`, `record-agent-error` | on a usage limit, or an API error that may pass (`server_error`, `unknown`), pauses and resumes the run; otherwise records the error |
| PreToolUse | `record-guard`, `record-resumed`, `bash-antipatterns`, `question-notice` | refuses writes to the run's records, records `agent.resumed` for the main agent's Bash call or file edit on a run blocked on anything but an approval or a trigger, flags risky shell, records a question being asked |
| PostToolUse | `answer-notice` | records the answers to questions, and who sent them: a person on the run's page, or yok itself |
| PermissionRequest | `answer-wait` | runs beside Claude's question menu, for up to a week, and hands Claude an answer sent from the run's page, or yok's own reply once `questionTimeout` is over |

An answer from the run's page goes through the run's events. `answer-wait` records `agent.question.waiting` with its process id, which goes on the `question` blocker, and then looks for new events once a second. The page shows its form while that process is alive. Sending the form records `agent.question.submitted`, which the server refuses once the question is closed, is already answered, or no hook waits for it. The hook records `agent.question.delivered` and gives Claude the answers, Claude closes its menu, and `answer-notice` records `agent.question.answered`, as it does for an answer in the terminal. Until then the page shows the answer as sent if it was delivered or the hook is still alive, and says at once that it did not reach the agent if the hook died first. Once `questionTimeout` is over, the hook stores yok's own reply the same way, marked `autoAfterMinutes`, unless somebody answered first ([ADR 0062](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0062-a-question-nobody-answers-gets-a-reply-that-grants-nothing.md)). The hook also ends when the run stops waiting on the question, such as when a [comment](#comment) closed its menu, or Claude's process is gone. Claude never runs it in `dontAsk` mode, where it refuses the question itself.

Agent hooks are about the session. Subscribers are about the run. They are different things with the same English word. The handlers live in [packages/core/src/hooks](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/hooks).

## Context step and model switch

A `context` node with `action: new` replaces the session with a fresh one in the same tmux pane. `compact` compacts the one it has. Both start only when the agent ends its turn, because the Stop hook is what launches the helper. The new or compacted session receives `/yok:orchestrate --resume RUN_NAME` and continues. Before typing a line, yok reads Claude's pane as one of five states. Ready is the input box: the lines from a `❯` line down to the next rule, between two rules, however many status lines sit under it; yok clears the box line by line and types, even while Claude finishes its turn, since Claude queues the line. If a draft still holds a line break after clearing, yok types nothing. Busy is a spinner, or the queued-messages hint in the box. Menu is a `❯` cursor under the lowest plain `─` line, or between it and the plain `─` line above (a titled rule when there is no plain one), as in the question dialog: a permission prompt, the trust dialog, a question or `/config`. With no box on screen, yok waits through busy and menu, up to 30 seconds, and never sends a key to a menu, since its keys belong to a person; only a [comment](#comment) can close one. Popup is anything else with no cursor, such as a `/config` status panel; yok sends Escape, up to three, to close it. A blank pane is unknown, and yok sends no key. Footer text and option numbers are not read. If the box never shows, yok types nothing on that try and logs the last 15 lines of the screen. For `compact`, yok waits up to 30 seconds for Claude to show neither busy nor a menu, logs any draft in its input box, and relaunches the same session with `claude --resume SESSION "/compact PROMPT"`; the session's SessionStart with source `resume` is ignored, and the compaction's SessionStart with source `compact` confirms it. A relaunch that fails leaves the node `applied: false`, and the resume line is typed as usual. Yok waits at least 180 seconds for that SessionStart, and longer while Claude shows the compaction busy: it gives up 30 seconds after Claude last looked busy, and at 10 minutes in all. The resume line counts once the run records `orchestrate.resume`, which the `--resume` skill runs first; yok waits for 30 seconds of continuous idle, starting the count again whenever Claude shows busy or a menu and stopping at 180 seconds in all, and types the line once more if it does not come. A context step whose action did not happen still completes, so the steps after it run. Only the resume line pings a person, since nobody else would drive the run without it: when no try could reach Claude's input box, so nothing was typed, yok records `agent.input.unreachable` and the Slack notifier posts it, asking the person to close whatever covers the box and type the resume line. A line typed at a visible box that Claude did not take on either try is only logged. The notice does not change the run's status. A model switch works the same way but keeps the conversation, using `claude --resume` on the new model. Pi has context steps too; Codex has none. The code is [context-step.ts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/context-step.ts).

## Auto-resume

When Claude reports a usage limit, the StopFailure hook reads the reset time from the screen and starts a helper that waits, then restarts Claude in its pane on the same session (`claude --resume`). The restarted session's first message is a note, not the `--resume` skill, which would restart the open step from scratch: it says background helpers and shells are gone and asks Claude to check their output, restart any that did not finish and carry on. The restart counts once the session's SessionStart hook reports source `resume`; a restart that fails, or no SessionStart within 60 seconds, records `agent.stopped`. With no reset time it waits 15 minutes and tries again, up to 20 times. Events `agent.limit.reached`, `agent.limit.waiting`, `agent.limit.resumed` record it.

When Claude's turn ends on an API error that may pass, `server_error` (such as a dropped connection) or `unknown`, the same helper waits 30 seconds, then 1, 2 and 4 minutes on each error in a row, and tells the agent to carry on with `sendMessage`, as a [comment](#comment) is sent. Events `agent.error.reached`, `agent.error.waiting`, `agent.error.resumed` record it, and Slack hears nothing about these retries. The count starts again when the session's turn ends, when a new session starts, when a hook denies a tool call, or at an error that comes after the agent called a tool since its last message, such as yok's own: the StopFailure hook reads that from the session's transcript and records it as `progressed` on `agent.error.reached`. A usage limit in between neither resets nor adds to it.

The helper (`yok orchestrate auto-resume`) skips the retry when the session moves on during the wait, such as when a person types `continue` and the agent goes back to work. When it gives up, on the 5th API error or the 21st usage limit in a row, or because it cannot reach the agent's terminal, send it the message or restart it, it records `agent.stopped`, and the Slack notifier pings the person. The code is [auto-resume.ts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/auto-resume.ts).

## Waiting on a pull request

A `wait` node with `trigger: pull-request` ends when the server says so, not after a set time. The run's `exec` of it stores `workflow.trigger.waiting`, which blocks the run with the reason `trigger`, and prints `status: waiting`; the agent ends its turn, and the Stop hook closes its terminal. With no pull request in the run's artifacts, or on Bitbucket, the step ends at once with `state: none`.

The server's 15-second trigger loop does the watching, side by side with starting the due schedules and with taking up the questions left open on a run that has ended or waits, so a slow GitHub never holds up a schedule. `checkWaitingRuns` in [pr-watch.ts](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/pr-watch.ts) finds the runs blocked on a trigger and reads each one's pull requests at its own `checkEvery`. `decideUpdate`, a pure function, compares what GitHub shows with the run's earlier events and returns the update to send, or nothing yet:

- An **item** is a failed check, a conflict, a comment, or a change asked for on the run's page. Its id is built from what GitHub shows (a check's name, commit and link), or from the page comment's id and the position of the message in its thread. So nothing is sent twice, and a new push, a re-run or a follow-up makes a new item.
- The run wakes once every check has ended and people were quiet for `waitAfterComment`, or 30 minutes after the oldest new item.
- A change asked for on the run's page (type `request`) does nothing until a person presses Start. That stores `artifact.comment.started` with the item ids the page listed, and only the server may write it. A started one skips all of that, `checkEvery` too: it wakes the run at the loop's next tick. One nobody started stays behind when something else wakes the run, and is declined when the pull request is merged or closed. The items that are ready go with it. A check still running, and comments while people still write, stay for a later wake.
- A check's failures in a row are counted from the log. A pass, stored as `workflow.trigger.check-passed`, or a person's comment or request starts the count again. At every third failure the item is marked `stuck`.
- Comments count from people who may write to the repo and from bots. A bot gets three rounds with no person's comment or request between them.
- A comment that starts with `/yok` is an item like any other, and the GitHub Action starts a `pr-fix` run for it too. Nothing checks whether another run is working on the pull request; that is left to the person who starts one.

To wake a run, the server stores `workflow.trigger.fired`, ends the step with that event's payload as its output, and only then opens the session through the code behind `yok resume`. In the other order the agent would start the wait again. A pull request closed without a merge cancels the run and opens nothing. A request still unsent when the pull request is merged or closed is declined with that reason. A session that cannot open is logged and left for `yok resume`. When each run is checked next is kept only in memory, so a server that has just started checks every waiting run at once.

What to do about the items is the workflow's business: the `merge-loop` in `task.yaml` and `quick.yaml` runs [pr-update-triage](https://github.com/vertexcover-io/yok/blob/main/skills/pr-update-triage/SKILL.md), `resolve-merge-conflict`, `fix` and `pr-reply`, then waits again. [ADR 0063](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0063-a-run-waits-on-its-pull-request-with-its-session-closed-and-the-server-polls-github.md).

## Comment

A note you leave on an artifact in the viewer at `http://127.0.0.1:PORT/runs/RUN_ID`. The server stores it in `yok.db`, then sends it to the agent with the provider's `sendMessage`.

- **Claude** takes it on its inbox: a socket each Claude Code session listens on for messages from other sessions. The SessionStart hook stores the socket's path with the session, and a resumed session reports a new one. The server writes one line of JSON there. Claude reads it between tool calls, or at once when idle, and text left in its input box stays. Claude Code documents the socket but not the line's format, so yok copies what Claude Code 2.1.358 sends.
- **pi** takes it on a socket too. pi has none of its own, so yok's pi extension opens one in a new temporary folder when a session starts, reports the path through the same hook, and submits what arrives as the person's message. While pi works, the message goes in after the running tool call. The code is `openInbox` in [yok-extension.ts](https://github.com/vertexcover-io/yok/blob/main/pi/yok-extension.ts).
- **Codex** gets it typed into the run's tmux session, since its own channel needs its experimental app-server.

A message is also typed for a Claude or pi session with no socket or one that refuses, and for a Claude session that bypasses permission prompts, since Claude Code would hold the message there for a person to allow. yok types only when it sees the input box, and first clears what the box holds with Ctrl+K and Ctrl+U, so a draft is lost. Then it waits a second and a half and looks again: Claude hands the keyboard to a question open above a draft once the draft is gone, and Enter would answer it. The code is `typeOver` in [common.ts](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/agents/common.ts).

The comment is delivered once it is sent. It never waits for the model below, except when it has to be typed.

An open menu keeps the agent from reading a comment on its inbox, or yok from typing one. One path looks for it, for every agent:

1. **Look.** The provider's `readScreen` gives the visible screen and what the input box holds: nothing, a draft, or no box at all. An empty box means no menu, and nothing more happens.
2. **Ask.** One headless call on the run's `fast` tier gets the whole screen and the comments as data, with no tools, hooks, MCP servers or settings. It says whether a menu is open, copies the menu's lines, and answers cancel or wait with a reason. A Claude subagent's permission prompt counts as no menu, since Claude reads its messages while one is open.
3. **Close.** On cancel, yok presses Escape once, and only when the copied lines were on the screen the model read, are not the draft, and are still there unchanged on a fresh look. It then watches for up to 3 seconds, and records `agent.menu.cancelled` with the menu's text and the reason once the menu is gone, which also closes the run's open question. A comment that has to be typed is typed then.

On wait, on an unclear answer, when the call fails or takes over 20 seconds, or when one Escape does not close the menu, as with Claude's `/config`, the menu stays, and the page shows the reason on the comment until the menu closes. The model is asked once per menu: a moved cursor or a ticked box is the same menu. A menu that replaced the first is asked about again only for a comment that has to be typed. An agent that has the comment on its inbox may have opened the new one because of it, so yok closes only a menu that was already open when the comment was sent. yok presses nothing while an answer sent from the page is on its way. Claude's usage-limit menu is answered in code, with "wait". The code is [menu.ts](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/menu.ts).

The agent answers with `yok orchestrate comments reply`. Nothing in a skill watches for comments. A design or plan page that waits for approval leaves the input box empty, so comments reach the agent while it waits.

To ask about the run as a whole, a person writes in the box of the panel beside every tab of the run's page. Once a run has a comment for the team, the panel has two tabs: Agent, for comments to the run's agent, and Team, for comments for people. Every new comment is written in one box (`openComposer` in `comment-card.ts`), which sends it to either. A team comment on an artifact stays in yok; one on a pull request is posted on GitHub. The Team tab also lists the comments GitHub holds on the run's pull requests, read when the page opens, when the Code tab opens, on Refresh and after a post. The code holds only marks, which open the cards in the panel. An artifact holds only the numbered marks of its threads, whose cards are in the panel. Pressing a card opens or closes its replies, and **Reply** opens its box. A whole-run question has no file and no number. The `interaction` policy does not matter here: it stops the agent from asking a person, and never a person from asking the agent.

Once a run has ended, or while it waits on its pull request, its session is closed, so its comments are read in a headless call of the run's own agent type instead (`claude -p` or `codex exec`), with the model, permission mode (`auto` when the run stored none) and env the run's agent has. The call's system prompt tells the agent to answer only and change nothing; nothing else limits it. It can look the run up with `yok orchestrate history show|search|read`. The server posts each answer under its question as `answered` or `declined`, and declines a question that gets no answer within 10 minutes. On a waiting run the call also tells a question from a change request, which it marks `requested`. The server posts that the change is saved and, once a person presses Start, [wakes the run](#waiting-on-a-pull-request), whose own agent makes the change and replies on the thread. The server links the call's session to the run as a chat (`mode: "chat"` in the run's sessions; a session with no mode is a workflow session). A follow-up resumes the run's last session when it is a chat and the run has not worked since. Otherwise, or when the resume fails, it starts a new chat. A run whose folder is gone refuses questions after it ends. [ADR 0021](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0021-a-finished-runs-questions-go-to-a-headless-call-of-the-runs-own-agent.md) and [ADR 0064](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0064-a-headless-call-sorts-a-waiting-runs-page-comments-and-the-server-wakes-the-run.md).

## Workspace

Where a run writes code. `layout: mono` means one repo: a worktree at `.worktrees/RUN_NAME` on a new branch off `baseBranch`. `layout: multi` means a folder with one worktree per repo the task touches. The create-workspace stage makes it and reports it as output. Every later stage reads `workspace` from its input and works in the `worktreeDir`.

## Registry and homes

The `runs` table in `yok.db`, in the yok home, lists every run on the machine: id, project, workflow, inputs, name, tmux session, agent session ids, tiers. A run's folder is `.yok/NAME` under its project's checkout. The server adds a run; init names it; the SessionStart hook links workflow sessions, and the server links the chat sessions that answer questions after the run. The server and the orchestrate commands each open the database, and SQLite transactions keep their writes apart. A run's name stays taken in its project until `yok rm RUN` deletes the run.

The release binary's home is `~/.yok`. The dev build's is `~/.yok-dev`. Each has its own server, port, and `yok.db`, so a dev run never reaches the release server or the other way round. `YOK_HOME` points either at another folder.

## Doctor

`yok doctor` checks what a run needs: git and a repo, jq, curl, tmux 3.3 or newer, the agent binary, the plugin at the binary's version, `.yok/` in `.gitignore`, and exactly one `orchestrate.config.yaml`. A stage adds the tools it runs through `requires` in its frontmatter, as the qa stage does for `agent-browser` and `ffmpeg`, so a workflow without qa never needs them. `gh` and `agent-device` (which the qa stage uses to drive iOS and Android apps) are optional. A workflow adds its own `doctor` block. `yok doctor --workflow NAME` adds NAME's checks and its stages' tools. The server runs the same checks when a run starts, and refuses the run on any failure. Adding a project runs no checks. The list is [CHECKS](https://github.com/vertexcover-io/yok/blob/main/packages/core/src/doctor.ts).

## Sign-in gate

A server with `SERVER_DOMAIN` in its `.env` is **gated**, worked out once at start; one without it is local and open. On a gated server `requireCaller`, one middleware in `createRoot` right after the Host/Origin guard, works out the **caller** of every request: a yok user with the signed `yok_session` cookie, or a **CLI token** sent as `Authorization: Bearer`. It refuses a request with no caller, and a user whose `access_revoked_at` is set. A browser navigation goes to `/login?next=…`, an `/api/*` call gets 401 JSON with the code `unauthenticated`, dashboard data routes get 401 text, and a websocket, the terminal's or a page's live one, gets a 401 before the upgrade. `/api/health`, `/login`, the GitHub OAuth routes, the device-login routes and `/api/hooks/slack` stay open. A cookie caller that is not reading must send an `Origin` header, and routes that create or revoke credentials accept a cookie only, except `DELETE /api/tokens/current`, which a token calls to revoke itself. A test walks every route of the app with the gate on and checks that each one outside the open list refuses a bare request, so a new route is gated by default. [ADR 0014](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0014-yok-checks-the-caller-on-every-route-of-a-gated-server.md). The code is [identity.ts](https://github.com/vertexcover-io/yok/blob/main/packages/server/src/identity.ts).

Who may sign in is decided at GitHub sign-in only. A **super-admin** is a login in `SUPER_ADMIN_LOGINS`; anyone else must belong to an org in `GITHUB_ORGS`, which yok reads from GitHub's `/user/orgs`. Both keys are read on each sign-in. A refused sign-in revokes the GitHub token it was just given and creates no user. [ADR 0015](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0015-sign-in-is-decided-by-github-org-or-a-super-admin-login.md).

**Device login** gives the CLI a token the way `gh auth login` does. `yok login --server URL` posts the machine's name to `POST /api/auth/device` and gets a device code and a short user code like `ABCD-EFGH`. The person opens `/device`, signed in, checks the code and approves. Meanwhile the CLI polls `POST /api/auth/device/token` until it receives the token once. The server keeps pending requests in memory for 10 minutes and stores only the token's SHA-256, with its last use (written at most every 5 minutes), in `api_tokens`. `/settings` lists tokens, revokes them and creates one for CI. The CLI saves `YOK_SERVER_URL` and `YOK_SERVER_TOKEN` to `~/.yok/.env` with mode 0600; `yok logout` revokes the token. [ADR 0016](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0016-the-cli-logs-in-by-device-code-and-holds-a-hashed-non-expiring-token.md).

A token must never reach an agent session: `ensureServer` strips `YOK_SERVER_TOKEN` from the server's environment and `sessionEnv` sets it to an empty string.

## Not built yet

These show up in schemas or in conversation but have no behaviour behind them today. Knowing the list saves you a search.

| Thing | Where you see it | What it will mean |
|---|---|---|
| detached stages | conversation | a stage running as its own headless session |
| `scopes` | a stage's frontmatter | a named level of rigour for a run, such as experiment or enterprise, that stages would read to decide how much to do |
| `protocols` | a stage's frontmatter | shared rules, such as a writing style, loaded into a stage without the skill naming them |
| `opencode` | the agent type enum | one more agent; Claude, Codex and Pi have providers |
| auto mode | the roadmap | an unattended run that reports over chat when a ticket is beyond it, instead of asking questions |

Next: [Setup and first run](./dev-setup.md).
