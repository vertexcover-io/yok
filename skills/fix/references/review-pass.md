# The Review Pass

**Read this whole file when:** step 2 committed a fix for at least one look item (SKILL.md, step 3). It runs
once every item is fixed and committed, and before step 4's full checks.

A look item is `closed` on what a blind reviewer sees. The reviewer is a fresh sub-agent that compares each
changed screen with its design on every device, as QA's reviewers do, and is never told that anything was
fixed. You shoot, brief and settle; you grade no screen yourself.

`yok orchestrate skill ref qa.visual-verification` is QA's own account of the script, the files it writes
and the reviewers. This file points at its parts by their headings and repeats none of them.

## Files

```
.yok/RUN/artifacts/fixes/SOURCE-ROUND/pass-N/
├── shots-K.json           what run K of the frame-shots script printed in this pass
├── DEVICE/                each shot, its pair, its bands and its capture record, as the script writes them
├── FRAME.checks.json      the checks asked of the frame, and the differences already accepted on it
├── FRAME.review.json      the reviewer's list of differences, in the shape of QA's reviews
├── new-differences.json   which defects are new since before the fix, and which of those a second reviewer saw
├── FRAME.second.json      a second reviewer's list, for a frame whose first list has a new defect
└── FRAME.verdicts.json    the reviewer's answer to each check, on each device
```

`FRAME` and `DEVICE` are named as *Files* in `qa.visual-verification` names them. PASS_DIR below is this
folder's absolute path. Beside the passes, `stale.json` lists the frames whose code changed after their last pass (step 7).

**Everything is made in SCREENS first and copied to PASS_DIR once the pass is settled.** SCREENS is a new empty folder for each
pass, from `mktemp -d "${TMPDIR:-/tmp}/screens.XXXXXX"`. A reviewer is given paths in SCREENS only: PASS_DIR's own path says a fix was made, and the
folder beside it holds an earlier reviewer's answers.
 QA's captures, reviews and `design-check.json` stay in `verification/design/`,
which this pass reads and never writes.

**Every pass is a new folder, and every file in it is written once.** N is one more than the highest
`pass-N` the round already has, so a pass after a rework, or after a restart, adds files beside the earlier
answers and changes none of them. QA takes the last pass that shot each frame as its own design check of that frame.

## 1. Write one check per look item

A check is the relation one look item's bug requires, stated as how the built screen relates to the design
on every device.

1. **Take the relation from the item's `hint`**, without its closing `Breaks:` and `Must hold on:` lists.
2. **Word it as true of a correct screen, in the present tense**: which element is pinned, centred, stacked,
   whole or lined up with which, and which region gives up room when the screen is short. Name each element
   as it appears on the screen.
3. **Keep the fix out of it.** A check holds no word that says the screen changed, was wrong or was
   repaired, and no value, file or commit.
4. **Give it the item's `id`.**

A check goes to every frame its bug's `frames` lists.

## 2. List the frames to shoot

Take every frame a check goes to, and every frame of each screen the round's commits might have changed.
Read those commits with `git diff PARENT..HEAD`, where PARENT is the parent of the round's first
`fix(SOURCE-ROUND …)` commit, and pick the screens as `qa.later-rounds`, item 2, picks the
ones that *might have changed*: a change to something several screens share takes every screen that shows
it. A screen's frames are its rows in `plan.md`'s `## Design Frames` table.

## 3. Shoot every frame on every device, in one run

Create SCREENS, then run the script QA shoots with, once, after the last item is committed:

```bash
yok orchestrate skill run qa.frame-shots --name fix-ROUND-pass-N --environment ENVIRONMENT \
  --dir SCREENS --frame design/FILE --frame design/FILE > SCREENS/shots-1.json
```

- **ENVIRONMENT** is what `yok orchestrate get input.environment` prints, and `default` when the run has
  no such input.
- **One `--frame` per frame of step 2, and no `--device`**, so the app is built once and every frame is
  shot on every device the environment's entry lists. A fix seen on one device is tuned to it.
- **Run it in the background with a long timeout**, since it builds the app and starts the devices.
- **`--frame` runs only the sections that save those frames.** The e2e flows run in
  SKILL.md's step 4, so `--flows` is never passed here.

Read what it printed as *Shots from the sections* in `qa.visual-verification` says, then:

- **`status` is `SKIPPED`**: no screen can be shot, and `reason` says why, such as an environment with no
  `e2eShots` step. Every look item is `closed` on the code, with its commit, and named under `Not looked at`
  in the reply with that reason. The pass ends here.
- **A frame in `left` because no section saves it, or its section failed before it**: write or correct the
  section as that part says and shoot it alone, with its `--frame`, the `--device` it was left on, a new
  `--name`, and the output saved as the next `shots-K.json`. Commit the section as `test:`. A frame still
  left on a device after two corrections was not shot there.
- **A device in `failed`**: read its log. A failure in the app that one of the round's commits caused goes
  back to that commit's item: the item did not pass (step 5).

## 4. Start one blind reviewer per frame

**Frames that show one picture share a reviewer.** Each group in `same` of `shots-1.json` is one screen drawn and built alike
on every device. Review its first frame only, with every check and every accepted difference of the whole group in its
checks file. Once its answers are written, give them to the others, and again after a second reviewer's answer:

```bash
yok orchestrate skill run qa.round share-review design/FIRST design/OTHER... --dir SCREENS
```

A frame shot again alone, after a section was corrected, leaves its group and gets its own reviewer.

For each other frame shot on at least one device, and the first of each group:

1. **Write `SCREENS/FRAME.checks.json`**:

   ```json
   { "accepted": ["WHAT DIFFERS, AS QA RECORDED IT"],
     "checks": [ { "id": "THE ITEM'S ID", "relation": "THE CHECK, AS STEP 1 WORDED IT" } ] }
   ```

   `accepted` is the `text` of each `approved` entry of QA's `design-check.json` whose `covers` names this
   frame. `checks` holds every check that goes to this frame, and is empty for a frame no check goes to:
   that frame is still reviewed, for its list of differences.
2. **Start the reviewer as *Review runners* in `qa.visual-verification` says**: a fresh sub-agent on the
   model QA's reviewers run on, one per frame, all frames at once, its prompt holding the things that part lists. The
   pairs and bands are the ones in SCREENS, for every device the frame was shot on, and the answer's path
   is `SCREENS/FRAME.review.json`.
3. **Add one last line to its prompt**, where BRIEF is `SCREENS/checks-brief.md`, a
   copy of the file `yok orchestrate skill ref --path fix.check-reviewer` prints:

   ```
   Once that file is written, read BRIEF and do what it says. The checks file is SCREENS/FRAME.checks.json. Write your answers at SCREENS/FRAME.verdicts.json.
   ```

**Give it nothing else.** The prompt and the checks file hold no diff, no commit, no item `summary` or
`trigger`, no earlier review or answer, and no word that anything was changed. No path in either holds `fix`, `qa-N` or `pass-N`. A reviewer told what was
fixed sees it fixed. The checks sit in a file it opens only after its list is written, so they do not steer
what it lists.

## 5. Settle each look item

**First, a device whose `sameState` is `false`** in a review was shot in another state than the frame draws. Correct the section that
saves the frame, commit it as `test:`, shoot the frame again on that device and give it a fresh reviewer, once. A
device still in another state was not shot.

Read every `FRAME.verdicts.json` of the pass. For each look item, take its check's answer on each of its
frames and each device that frame was shot on:

- **Every answer is `holds`**: the item passed. It is `closed` with its commit.
- **Any answer is `does_not_hold` or `cannot_tell`**: the item did not pass. Go to step 6.
- **A frame or a device that was not shot has no answer.** The item stands on the code there, and the reply
  names it under `Not looked at` with that frame or device. An item none of whose frames was shot is
  `closed` on the code and named there whole.

**Then find what the fixes broke.** Compare each frame's list with the review from before the fix:

```bash
yok orchestrate skill run fix.new-differences --before DESIGN_DIR --after SCREENS > SCREENS/new-differences.json
```

DESIGN_DIR is the run's `artifacts/verification/design`. Two differences are the same when their region and property
are, however each reviewer worded them. One that now shows on a device it did not show on before is new there. Only what is
new is printed:

- **`toConfirm`**: one reader sees what another leaves out, so one list proves nothing new. Start a second fresh reviewer for
  each of these frames, one for a group that shared its reviewer, with the first one's prompt, its answer's path `SCREENS/FRAME.second.json` and without the
  checks line, then run the command again.
- **`confirmed`**: both reviewers list it. Unless `accepted` names it, a commit of this round caused it: go to step 6.
- **`rejected`**: the second reviewer did not see it. Nothing is done about it, and qa raises no bug for it.
- **`notCompared`**: the frame has no earlier review that names regions. Nothing is concluded from it.

**Then copy SCREENS, whole, to PASS_DIR.** The pass is settled, and its files are not written again.

## 6. Rework once what did not pass, and review again

1. **Read what the reviewer saw** on each device, in the item's answers, or in the confirmed new difference.
2. **Correct the cause.** Where the screen is wrong, change the code as SKILL.md's step 2 says for a look
   item, so the relation holds on every device, and commit it as `fix(SOURCE-ROUND ID):`. Where the answer is
   `cannot_tell` because a device showed another state than the frame draws, correct the section that saves
   the frame, and commit it as `test:`. For a new difference, find the round's commit that caused it and correct
   that change so its own check still holds, under that item's id.
3. **Run steps 2 to 5 again as a new pass**, over the reworked items' frames and every frame the rework's
   commits might have changed. Each frame gets a fresh reviewer and every check that goes to it, the ones
   that passed included, since a rework can break what held.

**The last pass that shot a frame gives its answers.** An item is settled on those, whatever an earlier
pass said.

**Two passes, no more**, not counting one that ended before every frame had its verdicts. A new difference still confirmed after the second goes under `Other defects seen` in the
reply. An item that has not passed after the second is `left`, its reason what the
reviewer saw on each device where the check did not hold.

**Keep a left item's commits only where they brought the screen nearer the design**: its check now holds
on at least one device of its bug's `devices.seenOn`, still holds on every device outside that list, and
no other item's check that held in the first pass has stopped holding. Otherwise revert every commit made
for the item, and say so in its reason.

## 7. Name the frames whose code changed since

QA takes over the last pass that shot each frame, so it must know which of those pictures are out of date. Whenever app code
changes after a frame's last pass, by a revert here or by a revert or a change in SKILL.md's step 4, add each frame that shows it,
picked as in step 2, to `artifacts/fixes/SOURCE-ROUND/stale.json`, a JSON array of `design/FILE` paths. A closed item on such a frame is named
under `Not looked at`.

## Done when

Every look item step 2 fixed is `closed` or `left`; each closed one passed in the last pass that shot its
frames, or is noted for `Not looked at` with the frames and devices nobody saw; each left one's reason
quotes the reviewer; every new difference was confirmed or dropped by a second reviewer; and every pass's folder holds what the script printed and each reviewer's two files,
as first written; and `stale.json` names every frame whose code changed after its last pass.
