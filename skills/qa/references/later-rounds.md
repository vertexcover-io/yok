# Later Rounds

**Read this whole file when:** `round` is 2 or more, before anything is started. Round 1 checks everything. A
later round checks what the fix round touched, and checks everything again only when nothing is left to fix, or
when no round follows.

**Contents:**

- 1. Take the fix stage's review
- 2. Shoot only what it did not settle
- 3. Triage
- 4. Run the flows of the touched screens
- 5. The closing check
- 6. The last round: revert what broke a flow

## 1. Take the fix stage's review

The fix stage had each screen it touched looked at on every device by blind reviewers, on the brief this stage
uses. That review stands as this round's design check of those screens.

```bash
yok orchestrate skill run qa.round adopt-review --round ROUND
```

It copies each frame's last shots, pairs and review from `artifacts/fixes/qa-ROUND/` over the ones in
`verification/design/`, and prints:

- `adopted`: the frames whose review now stands, with the `pass` it came from. Do not shoot or review them again
  here. `rejected` holds the ids of the review's `fix` differences that a second reviewer looked for and did not see.
- `owed`: the frames this round must look at itself, each with why: a bug or a missing shot no pass settled, or code
  that changed after the last pass.

It first keeps the last round's design check as `.yok/RUN/qa/design-check-N.json`, N being that round.

## 2. Shoot only what it did not settle

**The screens this round shoots are those of the `owed` frames**, each on every device, never the failed device
alone: `frame-shots` with one `--frame` each and no `--device`. Give every new or changed shot a fresh reviewer.

**With no `e2eShots` step in the environment**, the fix stage shot nothing. Then a screen the fixes *might have
changed* is owed too: read `git diff PARENT..HEAD`, where PARENT is the parent of the oldest commit with a line that starts `fix(qa-ROUND `, and take each screen that shows anything the diff touches, its own view, a component,
style, asset or text it uses, or the data it draws. Where the diff touches something every screen shares, or you
cannot tell which screens show it, take them all. The capture runners replay those frames' saved routes on each
device, and drive only where a step fails.

**A frame keeps its earlier review while its screenshot is the same on every device**: `changed` is false for each,
or, for a capture runner, the new file's hash is the `sha256` of the earlier `FRAME.capture.json`. Its entries in
`design-check.json` are marked `"carried": true` with the earlier `review`. When the screenshot changed on one
device, one fresh reviewer gets every device's pair, the unchanged ones included, since a fix for one size can
break another. A frame this round neither adopts nor shoots is carried the same way.

## 3. Triage

Start the triage runner as `visual-verification.md` says, and give it these too: `fixes/qa-ROUND.json`, each adopted
frame's `FRAME.verdicts.json` from its `pass`, what `adopt-review` printed, and the last round's `design-check.json`. It settles each earlier bug first:

- **`left`, or never seen by a reviewer and still in the new review**: the bug stays open.
- **`closed`, and its check held on every device**: the bug leaves the file. A `fix` difference of the same review that shows
  its relation broken keeps it open all the same.
- **A bug that stays open keeps its `id`, `hint` and `cites` word for word.** Only `covers` and `devices.seenOn`
  follow the new review, and `covers` is empty when the check failed and the review lists no such difference. Another reading of the same frame is no new bug and no reason to reword an old one.

**A difference in `rejected` is no bug**: list it under `dropped` with the next free `D` id, what it says as the `summary`, and `a second
reviewer did not see it` as the `reason`. Every other `fix` difference of a new review is merged like any other. A fault the fix brought in is a bug of its own.

## 4. Run the flows of the touched screens

Run each flow that walks a screen the fix round changed, and each bug's own test, on every device with the recording
on. `frame-shots --flows` always runs the whole suite, so for some flows run the package's `e2e` command with its runner's
own filter for those tests, once per device. Read each failure as SKILL.md's Step 5 says. The flows that walk no touched screen wait for the closing check.

## 5. The closing check

**It runs when this round has no bug left after 1 to 4, and always on the last round.** With a bug left and rounds
to come, return the bugs now.

1. **Shoot every frame and run every flow on every device, in one test run**: `frame-shots --with-flows` with no
   `--frame`, recorded. A fix to shared code can break a screen nobody thought it touched, and this is what sees it.
2. **Review each frame whose screenshot changed**, as 2 above says, and read the flows' results as SKILL.md's Step 5 says.
3. **Start triage again** over the whole set.

A clean closing check ends the loop. What it finds is a bug for the next round, or, on the last one, for the
report.

## 6. The last round: revert what broke a flow

No fix round follows, so a fix that broke a working flow is taken out. For each flow that passed in an earlier round,
by the ledger, and fails in the closing check with the app at fault:

1. **Find the commit.** In each repo, list with `git log` the commits whose subject starts `fix(qa-` and that landed after the
   flow last passed, newest first. The result files name only one commit of an item, so do not go by them. With a clean checkout, for each: `git switch --detach SHA^`, then run that flow alone, as 4 says, on the device it
   failed on. The first commit whose parent passes is the one that broke it. Then `git switch` back to the run's
   branch. When none passes, no fix broke the flow: revert nothing, and report it as a bug.
2. **Revert that item's fix**: every commit with its id in the subject, newest first, with `git revert --no-edit SHA`. When a later fix depends on it and the revert conflicts, run
   `git revert --abort`, revert that later fix first, then this one.
3. **Run the flow again** on every device it failed on, to confirm that it passes. When it still fails, put the
   fixes back by reverting the reverts, newest first, and report the flow as a bug.
4. **Reopen the bug of every reverted fix**, under its own id, `hint` and `cites`, read from the `design-check-N.json` of the round before
   its fix. The triage runner writes a design bug back into `design-check.json`. Its `summary` ends
   `Its fix was reverted: it broke FLOW.` Shoot and review its frames again, since the screen changed back.
5. **List each revert in the report**: one `extra[]` entry, `Fixes that were reverted`, with the bug, the flow it
   broke and the commit.

The loop ends after this round whatever the result. The report lists every open bug, every reverted fix and every
scenario that could not be driven, and the verdict says the feature did not pass while a bug is open.

## Done when

- every `owed` frame has a new result, and every other frame an adopted or carried one;
- every earlier bug is closed by a verdict, or open with its words unchanged;
- the flows of the touched screens ran;
- the closing check ran, or the round returns bugs with rounds left;
- on the last round, every flow a fix broke passes again with that fix reverted, or is a bug.
