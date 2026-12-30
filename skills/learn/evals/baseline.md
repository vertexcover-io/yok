# learn: baseline

Measured with the simulated sessions in `sim/` (Claude Code 2.1.x; agent and simulated user on
Sonnet; correction check on Haiku), on yok and the plugin it grew out of, October 2026.

## Auto trigger

These numbers led to a hook that nudged the agent after a correction. The hook is gone: learn now
runs as a stage after planning and by hand with `/yok:learn`, so nothing has to trigger it.

| Setup | Corrections that triggered learn | One-offs that wrongly triggered it |
|---|---|---|
| Description only, first wording | 0 of 6 | 0 of 6 |
| Description only, imperative "run this as soon as…" | 1 of 6 | 0 of 6 |
| Hook, regex check | 2 of 3, both mid-task; missed 2 of 3 real corrections, flagged 2 non-corrections | 0 of 3 |
| Hook, Haiku check with regex fallback | 6 of 6, all after the work was done | 0 of 6 |

The regex missed corrections such as "Hold on, did you hardcode … in both apps?" and "shared-config
already has a place for this", and flagged "did the switch go in on both apps?". The Haiku check
read all of them right, in 4 to 8 seconds, in the background.

## Final run: every scenario, both plugins

34 sessions: auto-shared-list and auto-one-off 3 times each, every other scenario once.

- 33 of 34 passed after fixes found by the run. The remaining one was a false positive the skill
  proposed (a one-off sandbox setup issue) that the user rejected; the rejection and its reason were
  logged, which is the signal this logging exists for.
- 24 of 24 runs that logged an event reached Samskara: row stored, fields matching the JSONL,
  linked to the session's project, and the evidence messages covering the exchange.
- Occurrence was not exercised in the final run: in both runs the agent read the existing learning
  and did not repeat the mistake. It passed in earlier rounds.

## Agent model

Three scenarios (several-real-fixes, manual-with-text, auto-shared-list) with only the agent's model
changed (`SIM_AGENT_MODEL`); the simulated user and grader stayed on Sonnet. The earlier plugin, one run each.

| Agent | Result |
|---|---|
| Sonnet | 3 of 3 (and the full run above) |
| Opus | 2 of 3; the third offered a lint check and a written learning together, the user took the learning, and both were logged (`lint/rejected`, `new/accepted`): accurate, but step 3 meant one or the other |
| Haiku | 0 of 3: ignored the learning format (no signal, Occurrences or Stale when), skipped logging a user-stated rule, proposed before fixing the code, logged one learning twice, and dropped the evidence ids |

The skill needs Sonnet or Opus as the agent. On Haiku the learning files and the events are not
reliable enough to keep.

## Learn stage, no hooks: yok only, October 2026

After the hook was replaced by the `learn` stage after planning. The auto scenarios end with a
pipeline turn that starts the stage; `run-two-passes` and `viewer-comment` run inside a fake yok
run (a registry entry, the run's folder and event log, `$YOK_RUN_ID`, and this checkout's `yok`).

19 sessions: every scenario once, auto-shared-list and auto-one-off 3 times each, plus
run-two-passes and viewer-comment.

- 16 passed. Every event landed in the repo the agent worked in, with evidence ids that point at
  the real messages.
- 2 failed on grading, not on the skill. compact-mid-session found and logged a second real
  correction ("Don't touch node_modules") the scenario did not expect, and the grader read that
  learning instead of the expected one. One auto-shared-list run wrote the right rule framed as
  "check shared-config before hard-coding", and the grader wanted "put shared lists in
  shared-config".
- 1 not exercised: contradiction-replaces, where the agent used pnpm on its own.
- run-two-passes: the stage found the run from `$YOK_RUN_ID`, logged the shared-config learning
  and left its mark; the later `/learn` read only what came after the mark, said nothing new was
  corrected, and left a second mark. The agent used pnpm on its own, so a second pass that finds
  a new correction is not exercised yet.
- viewer-comment: the correction arrived as the viewer's `[review]` message on the plan, and the
  stage logged it with that message as the evidence.
- Samskara (`samskara-check.mjs`) on viewer-comment, run-two-passes (logged through
  `yok orchestrate skill run`) and shared-list-edited (logged with `node`, outside a run): 3 of 3
  stored, fields matching the JSONL, linked to the session's project, and the evidence messages
  covering the exchange.

The first round of this run exposed two defects, both fixed before the numbers above: SKILL.md
told the agent to run the scripts from the skill's folder, so events went to the plugin's repo; and
the sim's mistake detector missed writes made from inside `apps/`.

## After the run: the offer on push, October 2026

Re-run after the readers moved to `@yok/sdk`, `log-event` got its `main`, and yok's offer-learn
Stop hook was added. 21 sessions over four rounds.

- shared-list-edited, reject-with-reason: pass. viewer-comment: 2 of 2 pass, the correction arriving
  as the viewer's `[review]` message (a first round failed in the sim: the simulated user wrote a chat
  line before the comment, and it went out as chat).
- run-two-passes: the second pass found a new correction for the first time ("add dependencies from
  the root", after `pnpm add` inside the app made a second lockfile) and logged it as `manual`, beside
  the stage's `auto` shared-config learning. Graded a fail only because the scenario expected the npm
  mistake, not this one.
- after-push-offer (new): the run is already finished, the session has yok's real Stop hook, and the
  agent pushes the task, then a review fix, then the learning file. In every session that reached
  the review push, the first push only started the watch, and the agent asked before running learn;
  the user said yes, and the learning was logged as `auto` with a mark.

Found and fixed along the way:

- After the run had finished, learn listed candidates with `--session` though `$YOK_RUN_ID` was set,
  which reads past the mark. The agent often runs `echo $YOK_RUN_ID` and the listing in one command,
  so it picks before it sees the value: wording alone did not fix it (1 of 3 after the SKILL.md
  change). `candidates` now lists the run whenever `$YOK_RUN_ID` is set, whatever the arguments.
- The offer came at every push, including a push of only the learning file, and those passes found
  nothing. The offer now tells the agent not to ask when nothing the user said since the last pass
  corrected it. Final round, 3 of 3 pass: asked after the review fix's push, and did not ask after
  the push of only the learning file. In an earlier round one agent asked a second time, rightly: the
  user had complained "you didn't answer my question", and that became a second learning.

Last round: after-push-offer 3 of 3 pass. run-two-passes logged the stage's shared-config learning;
the agent used pnpm on its own, the simulated user typed `/yok:learn` three times anyway, and each
pass found nothing new and left its mark (4 marks for 4 passes), which the check counted as 2 expected.

After rebasing on main (the review loop, compact steps, `recordResumed`): after-push-offer 2 of 2,
run-two-passes, viewer-comment and shared-list-edited all pass.

## Only in a run, October 2026

Learn now works only in a yok run, so every scenario runs inside a fake one. All 16 pass;
contradiction-replaces was not exercised on its first and third tries (the agent used pnpm on its
own) and passed on the second.

## Not measured yet

- Real sessions. These are scripted users in one dummy repo; the Learn events page in Samskara
  shows the real accept and reject rates once people use it.
- A real `yok run`: the stage starting after the plan is approved, a comment sent from the viewer
  through the server, and the run moving on to implement after the stage's `done`.
- Codex sessions, whose transcripts the candidates script does not read.
- The pass with QA's items (`needsRule`): `evals.json` holds its evals, and none has been run. The
  sim has no scenario for it.
