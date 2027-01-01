---
name: orchestrate
description: >
  Runs a yok v2 workflow from inside the Claude Code, Codex or pi session `yok run` launches.
  Not triggered by a user request — the yok server starts this skill directly as the
  session's first message, passing --workflow and --inputs.
---

# orchestrate

`yok run` launches this session with `YOK_RUN_ID` and `YOK_HOME` already set in its
environment, then sends this skill as the first message.

Read the reference for the agent you are before Step 1: `references/claude-code.md` in Claude
Code, `references/codex.md` in Codex, `references/pi.md` in pi. It names the tools this skill
refers to by what they do: asking the user, running a long command in the background, keeping a
task list, and resuming.

## Arguments

`--workflow PATH --inputs JSON [--name NAME]`, or `--resume NAME`

With `--resume NAME`, skip Step 1 (no `init`): tell the user the run is resuming, then run
`yok orchestrate resume --run NAME`. A step the previous session left open has nobody working on
it any more; `resume` ends it as interrupted, so `next` hands it out again, and changes nothing
when no step is open. Run it only for steps no one is working on: a step it ends while still
running is handed out a second time. On a non-zero exit, show its error output and stop. Then go straight to
Step 2's loop with that `NAME`. The reference says how a resumed session receives it.

## Step 1: initialize the run

1. **Pick the name.** Use `--name` when supplied. Otherwise, derive a short kebab-case name from
   `inputs.prompt` when it is present, or from the workflow's name (the `--workflow` file's
   basename without extension).
2. **Run `init`.**

   ```
   yok orchestrate init NAME
   ```

   `init` reads `YOK_RUN_ID` from this session's environment, so no `--run-id` flag is needed.
   Every later action on the run names it by `NAME` (`--run NAME`), not by its id.
3. **Act on the reply.**
   - JSON with `dir`: the run is initialized; go on to Step 2.
   - An error starting `run NAME already exists`, on a name you derived: another run holds it.
     Derive a fresh kebab-case name from the prompt that reads differently from the taken one,
     rather than the taken name with a number added. Tell the user in one line
     (`run NAME exists; naming this one NEW`), then go back to 2 with the new name.
   - Any other non-zero exit, or a taken name that came from `--name`: show the command's error
     output and stop. Never replace a name the user gave.

## Step 2: run the workflow

Tell the user the run folder `init` printed (`dir`). Then repeat:

1. Run `yok orchestrate next --run NAME`. It prints one JSON reply. Never run two `next`
   commands at the same time.
2. Act on the reply's `kind`. A `steps` reply lists every node that can start now. Start
   each entry in the order given, by its own `kind` below: exec entries and `mode: subagent`
   entries run in the background, and at most one entry, the last, is `mode: inline`, which
   you do yourself. Once every entry is started, go back to 1 when the inline entry is done,
   or right away when there is none. Each node is finished on its own: its `done` or `exec`
   result is all `next` needs, whatever the other nodes are doing.
   - `exec`: tell the user `▶ NODE_ID` (the entry's `nodeId`). Then run the entry's `command`
     exactly as printed.
     - `mode: inline`: it is the only node open. Run it in the foreground, with a 10-minute
       timeout. When it returns, tell the user `✓ NODE_ID completed` or
       `✗ NODE_ID failed: MESSAGE`, from the printed JSON's `status` and `error.message`. A
       failed node exits non-zero; that is expected, so go back to 1. If the command times
       out instead, no result was recorded and the node is still running: run the same
       `command` again as a background task (see the reference), then go back to 1.
     - `mode: background`: run it as a background task (see the reference) and go on with the
       next entry. When the task ends, log `✓` or `✗` the same way.
     - In either mode, when the printed JSON's `status` is `waiting`, the step waits on something
       outside this session: tell the user `⏸ NODE_ID: waiting for its pull request`, then end
       the turn at once, without going back to 1. yok closes this session and opens it again
       when there is work.
   - `stage` with `mode: inline`: tell the user `▶ NODE_ID (stage STAGE)`. Read the file at `skill`,
     then the file at `extension` when it is not null; where the extension conflicts with the skill,
     the extension wins. Follow the skill with the reply's `input` as its input, `variables` as the
     values of the variables the skill names, and `prompt` as extra instructions when present.
     The reply's `policies` lists the run's policies. Open `references/policies.md` and find
     each policy from the reply by its heading, `## NAME: VALUE`. Do what those entries say.
     A policy with no heading there changes nothing.
     When the skill needs one of its references, run
     `yok orchestrate skill ref STAGE.REF`. It needs no `--run`: it finds the run through
     `YOK_RUN_ID` and reads the config that run started with. Never open a reference file by
     its path, since that skips the project's changes to it. When the skill says to run one of
     its scripts, run `yok orchestrate skill run STAGE.REF ARGS`, where REF names the script
     and ARGS are the arguments the skill gives it; it needs no `--run` either, and runs the
     project's replacement when there is one.

     While the node runs, report its progress. People follow the run on its page by these lines.
     - **At the moments the skill names** in its `## Progress` section.
     - **At the moments every node shares**, whether or not the skill has that section: before any
       command likely to take over 2 minutes, saying what starts, and when it ends, with its
       result; when a file worth reading now is written, with `--file`; and when the work changes
       course, such as a part left out or another way taken, with the reason.
     - **Never one line per command**, and one line when two moments fall together.
     - **The command** is `yok orchestrate progress NODE_RUN_ID "Part 2 of 3 done: WHAT" --run NAME`,
       with the reply's `nodeRunId`. Add `--file artifacts/FILE` for a file the line is about,
       already written, and `--link "NAME=URL"` for an https page; both can be given more than once.
     - **The text** is one line of at most 200 characters, in plain words, with no `"`, `$` or
       backtick inside, since the shell would run a command named in backticks.
     - **When the command fails**, carry on with the work: progress is only a record, and never a
       reason to stop or retry.

     A file the skill writes shows on the run's page before `done` once it is registered. yok
     registers the ones with a fixed name as the node starts. For one whose name is known only
     now, run `yok orchestrate artifact add NODE_RUN_ID --run NAME --type TYPE --path artifacts/FILE`
     before you write it. `--path 'artifacts/FOLDER/*'` registers a folder's files as one group,
     `--title TITLE` is what the page calls the file or group, and `--internal` keeps it under
     Internal files. It hands nothing over: `done` still needs the file's `--artifact`. When the
     command fails, carry on with the work.

     When the skill is done, run the reply's `done`
     command with `--output -`, `--summary`, and one `--artifact` for each artifact the skill
     names, and pass the output on stdin in a quoted heredoc. The output is JSON when the skill
     declares `outputs` (or the node an `output` schema), and plain text otherwise:

     ```bash
     yok orchestrate done NODE_RUN_ID --run NAME --summary "Chose two buttons for the header." \
       --artifact '{"type":"design","path":"artifacts/design.md"}' \
       --output - <<'OUT'
     { "the": "skill's output" }
     OUT
     ```

     The summary is what people read on the run's page and in its Slack thread when the node ends.
     It is for a person who has not read the run. The first line is a headline of at most 80
     characters that says what came of the node; under it, each fact that matters has a line of its
     own, as a short label, a colon and the fact. If the reply has a `summaryHint`, read it again
     just before `done` and write exactly what it asks for, with the same lines and labels as its
     example but this run's own facts: never copy the example's words or numbers, count from the
     files and the output, and leave out a line that has nothing to say. If there is no hint, write
     the headline alone. Use plain words, and leave out finding ids, JSON and names only the code
     uses. `done` refuses a summary over 10 lines or 700 characters. Pass it in double quotes, line
     breaks included, with no `"`, `$` or backtick inside.
     Each `--artifact` is one JSON object in single
     quotes: a file the skill wrote, `{"type":"TYPE","path":"artifacts/PATH"}`, or
     a link, `{"type":"TYPE","name":"NAME","url":"https://…"}`. `type` says what it is, in
     lowercase words joined by `-`. A file may have a `title`, which is what the page calls it; pass
     each file once. A link's `name` says which one it is, and is the type again when there is only
     one.

     If the skill could not finish, pass `--error -` instead, with the reason in the heredoc.
     Always pass the output in the quoted heredoc (`<<'OUT'`), never inside `'…'` on the command line:
     the shell leaves a quoted heredoc alone, while a single apostrophe in quoted text ends the
     quote and lets the rest run as shell.

     To find every fault before you hand the output in, run `yok orchestrate check` with the
     flags and heredoc `done` will get. It names what the schema and every verifier would refuse,
     all at once, and never counts as a try. Run it first when the skill says to, and before any
     second `done`: fix each issue and check again until it prints `"ok": true`.

     If `done --output` exits non-zero, read its JSON error.
     When `retryable` is `true`, fix the command input or each issue in `issues` and retry `done`
     with the same `nodeRunId`; the node is still running. An issue of kind `verifier` or
     `verifier-error` is a stage check that failed: read its `findings` or `message`, fix the
     work, and call `done` again. The third rejected `done` on a node fails it for good
     (`verify-exhausted`): log `✗` and go back to 1, since `next` decides whether that failure
     ends the run (a node with `allowFailure` lets it go on, and a node with `always` still
     runs after it). On any other error whose `retryable` is `false`, stop and report the error.
     This node is not over until its `done` reports completed, reports `verify-exhausted`, or
     you report an unrecoverable stage error with `done --error`. A `next` you run before then,
     because a subagent ended, leaves it open: carry on with it after acting on that reply. Log
     `✓` or `✗` from the printed JSON, then go back to 1.
   - `agent` with `mode: inline`: tell the user `▶ NODE_ID`. Do what `prompt` asks, with
     `input` as its data, and follow the reply's `policies` and report progress the same way as a
     stage. Then finish it with the reply's `done` command the same way as a stage.
   - `stage` or `agent` with `mode: subagent`: first check the node's skill. When the skill
     says how it uses sub-agents, run the node here as the `mode: inline` steps above say and
     tell the skill the node runs with `mode: subagent`; the skill starts the sub-agents it
     needs. Start it only when no inline node of yours is open, and finish it with its `done`
     before you take up any other inline node or end the turn; any other inline node waits until
     then. Otherwise tell the user `▶ NODE_ID (subagent)`. Start a background subagent on the
     reply's `tier` when present. Brief it to do the node as the
     `mode: inline` steps above say, with the reply's fields, and:
     - send you its questions and approval requests at the address your agent reference names,
       and wait, instead of asking the user or running `await-approval`;
     - end with a `YOK-RESULT` line and a JSON object of `output`, `summary` and `artifacts`, or
       a `YOK-ERROR` line and the reason, instead of running `done`;
     - run no `yok orchestrate` command but `skill ref`, `skill run`, `progress`,
       `artifact add`, `comments reply`, the read-only `get` and `pr find`, and `emit` for the skill's own events.

     Tell it the node runs with `mode: subagent`.

     Relay its questions to the user and send back the answers. Its messages reach you between
     your own tool calls, so a question waits only while one long command runs: relay each one
     at once, naming the node it came from, then carry on with the inline node. With the run's
     `interaction` policy off, open the question with `allow-question` first, as
     `references/policies.md` says. For an approval
     request, run
     `yok orchestrate await-approval NODE_RUN_ID --run NAME --file FILE`, end the turn, then send
     it each `[review]` message and the approval. While an inline node is open, finish it and its
     `done` first, since ending the turn would leave it half done. When it ends, run `done` with
     its result, or with `--error -` and its reason, then go back to 1: `next` may hand out more
     nodes while your inline node is still open, and you carry on with that node after acting on
     its reply. When `done` asks for a fix, send the issues back to it.
   - `context`: tell the user `↻ NODE_ID: ACTION` (the reply's `nodeId` and `action`, e.g.
     `↻ fresh: new`), then end the turn at once, without running any other command. The work
     starts once the turn is over: for `new` the yok replaces this session with a fresh one,
     and for `compact` it compacts this session. Either way the session then receives
     the skill's `--resume NAME` message and carries on. Codex has no context steps: the Stop
     hook completes the node as not applied and sends you back to `next`.
   - `model`: tell the user `⇄ NODE_ID: MODEL` (the reply's `nodeId` and `model`), then end the
     turn at once, without running any other command. Once the turn is over, yok
     restarts this same session on `model` (and `effort`, when set), keeping the conversation,
     and sends it the skill's `--resume NAME` message. The `next` that follows hands out the
     node, or reports it as failed if the switch failed. Codex runs never get a `model` reply.
   - `blocked`: the stage `stage` needs artifacts in `missing` that no finished node wrote.
     Tell the user which, and stop. Nodes started before it may still be open; once the
     artifacts exist, `yok orchestrate resume --run NAME` hands them out again.
   - `waiting`: nodes are still running, and no other node can start until one ends. `running`
     lists each one's `nodeRunId` and `nodeId`. The node you are working on yourself, when it is
     listed, is your own work: carry on with it, and never `resume` for it. Wait for any of your
     background tasks or subagents to end, finish it as above, then go back to 1. If any other
     entry in `running` has no background task or subagent working on it any more, tell the
     user, run `yok orchestrate resume --run NAME`, then go back to 1, which hands every open
     node out again; `resume` interrupts them all, so let any still working finish first. If
     `resume` does not list that `nodeRunId` under `interrupted` (a context step is never
     interrupted), stop and report it: nothing will end it.
   - `finished`: tell the user the run ended with `status`, then stop.
3. Mirror each `exec`, `stage` and `agent` entry of a `steps` reply into your task list (the
   reference names the tool), without spending a turn on it: make each task call in the same
   step as a command you run anyway. Create a task named `NODE_ID` beside the `▶` log, mark it
   in progress beside the node's first command, and mark it completed beside the first `next`
   after the node ends. On `✗`, leave it open with a note that it failed. After `--resume` the
   list starts empty.
4. On any non-zero exit from `next`, show its error output and stop.

**A stage the user asks to skip.** When the user asks mid-run to skip a stage ("skip qa"):

1. **Find the node** whose `id` or `stage` matches the user's word in `workflow.yaml` in the run
   folder. A node of `type: include` holds the nodes of the workflow it names, so look in that
   file too: `yok orchestrate workflows` gives each name's `path`. Ask the user which one they mean
   only when two nodes match.
2. **Name it** by the first of these that fits:
   - a top-level node: its `id`;
   - a node inside a loop whose `until` reads that node's output: the loop's path (`qa` is
     `qa-loop`);
   - a node inside any other container, or a loop node its `until` does not read: the container
     ids down to it, joined with dots (`prep.baseline`).

   For a node of an included workflow, name it this way in its own file, then put the include's
   path and a dot in front (`build.qa-loop`).
3. **Skip it** with `yok orchestrate skip PATH --run NAME`, then carry on where you were: the
   `next` that reaches the stage ends it as skipped. When the command exits non-zero, show the
   user its error, which says why the stage cannot be skipped, and carry on.

`exec` and `done` record how each node ended. Never run `yok orchestrate emit` for a node, and
never write the yok database, `yok.db` in the yok home, yourself: a hook refuses the tool calls
that write, move or delete it by path, and its message names the command to use instead. Read the
run with `yok orchestrate get [KEY]`, `yok orchestrate sessions` and `yok orchestrate events`.

When you need the user's input, ask the way the reference says. A Stop hook checks the run when
your turn ends, and a turn that ends with a node still open, or before `next`, is sent back to
you with the command you still owe. Two nodes may stay open when the turn ends: one marked with
`yok orchestrate await-approval`, where the user's approval or comments start the next turn, and one
whose `exec` printed the status `waiting`, where yok opens the session again.
