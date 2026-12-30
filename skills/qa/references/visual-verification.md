# Visual Verification

**Read this whole file when:** the flows are filmed and the devices or browser sessions are free (Step 2b), and
again when a frame's result lands. It is the design check: every frame the plan builds is captured in the state
it draws, compared with the screen as built by a reviewer who has seen nothing else, and what the reviewer marks `fix` is
merged into bugs. You orchestrate it; runners do the work.

**A drawn screen passes on a list of what differs, never on a look.** A runner shoots the screen in the state the
frame draws, a script puts the two side by side at one scale, a fresh reviewer lists every difference and marks
each `fix`, `report` or `not-app`, and a triage runner turns the `fix` differences into bugs and lists the `report`
ones for the user. You wrote the scenarios and know
what to expect, which is why your reading is not what the check rests on, and why you grade nothing yourself.

**Contents:**

- The baseline and its fidelity
- The frame list and its routes
- Files
- Shots from the sections
- Capture runners
- Review runners
- The triage runner
- Needs a rule
- Dropping a bug
- A screen nobody drew
- Spec rules
- Done when

## The baseline and its fidelity

Where `plan.md`'s `## Design Frames` names a frame, **that frame is the baseline** for the state it draws, named
by the plan's own `design/FILE` path, in `.yok/RUN/artifacts/design/`.

**The task's own work follows the design, and the rest of the app stays as it is.** A part of a screen the task builds
or changes is held to the frame. A part the task reuses is held to the app as it was: where it differs from the frame,
the frame is wrong there, not the build. The screen's `Reused:` line in plan.md's `## Screen Decisions`, its
`## Screen Reuse` entry and the `## Design Clashes` entries say which is which.

**A difference is sorted by what it does to the screen, never by how large it looks.** The reviewer's brief asks, in
order: is it not the app's doing (`not-app`); is something broken on the built side, is a relation broken, or does it
say or show something different (`fix`); and anything else, a size, a gap, a weight or a nearby shade with everything
working, is `report`. Only a `fix` can become a bug. A `report` is listed for the user, who says after the run which
of them to fix. The questions are the same for every project: nothing in a project's files replaces them.

**The plan's `Fidelity:` line says what the frames fix**, and a plan with no line means `exact`:

- **`exact`** and **`approximate`**: the frame was drawn for this surface, and the questions hold as written.
- **`sketch`**: the frame fixes what is on the screen, in what order, with which controls and what words. How it
  looks is the product's own style, so the reviewer is told the design is a sketch, and a difference of colour,
  font or finish is `report`.

Record the value as `design.fidelity`. It approves nothing.

**A baseline is a frame file from the table, and nothing else.** A screen no frame draws has no baseline and is
read as *A screen nobody drew* says. A desktop frame is no baseline for a phone layout, which is supposed to
differ from it.

**On a device walk, every frame is checked on every device** the entry's `devices` lists, or on the one booted
device where it lists none. A frame is one example of the layout at one size, and no device needs the frame's
exact size: a small phone, a large phone and a tablet are each put beside the same frame, and one reviewer judges
the three together, so a layout that works on one size and breaks on another is caught. A wider or taller screen
showing the same design with more room is not a difference while its order, alignment and look hold; a layout
defect is a defect on any device. A browser walk has one surface, captured at the width the plan gives each frame.

**What a screen is held to, in this order**, where two of them name the same element:

1. **a screen decision**: a row of the screen's entry in plan.md's `## Screen Decisions`;
2. **the app as it was**, for a part the task reuses;
3. **the frame**, for a part the task builds or changes. At the size it was drawn for, it settles everything the
   decisions leave alone. At any other size it fixes what is on the screen, its order and its look, and the decisions
   say how the space is shared.

A run with no plan is held to the frame alone.

## The frame list and its routes

**The `## Design Frames` table is the one frame list**: one row per frame, with its `Screen`, `File`, `Width` and
`Route`. Every row whose `File` is not `— not built: REASON` is captured, and nothing else is. A run with no plan
takes its frames from `design/INDEX.md`, with no index from the `frames:` lists of the export's `spec.yaml`, and
with neither from the `screens` of its `manifest.json`; there the route is what the planning row would have said, worked out from the screen's name.

**`Route` says how to reach the state the frame draws, in words**: the launch options the project documents for
opening a screen or state directly, the state (what is selected, typed, open, which kind of user), and the few
user steps after launch. The section that saves the frame walks it.

**The design export beside the frames** is a plugin export's `manifest.json` and `nodes/`, or a `spec.yaml`.

**The project's launch options and test modes live in its `AGENTS.md` and `.yok/extensions`**, never in this
skill. A route that names a test mode for a slow or paid backend call is run in that mode.

## Files

```
.yok/RUN/artifacts/verification/design/
├── DEVICE/
│   ├── FRAME.png                  the screen as built on that device, in the state the frame draws
│   ├── FRAME/pair.png             the pair, from the design-pair script
│   └── FRAME.capture.json         the capture runner's result for the frame on that device
├── FRAME.review.json              the reviewer's answer for the frame, on every device at once
├── design-check.json              the triage runner's result for the round: frames, bugs, what differs, approvals,
│                                  dropped bugs and open questions
└── needs-rule.json                the second agent's answer about each open question

.yok/RUN/qa/routes/DEVICE/FRAME.json  the replayable route on that device, kept across rounds
```

`FRAME` is the frame file's name without its folder and extension. `DEVICE` is the device's name in kebab-case,
as the `stack-up` reference names its session (`iphone-se-3rd-generation`), and `browser` on a browser walk; it
is also each file's `device`, written as `agent-device devices` prints the name, or `browser`. Inside these files,
`frame` is the plan's own `design/FILE` path, which only the report page prefixes with `../`; `build`, `pair`
and `review` are report-relative, `design/DEVICE/FRAME.png`, `design/DEVICE/FRAME/pair.png` and
`design/FRAME.review.json`. The captures are per device; the review is per frame, since one reviewer judges the
frame on every device together.

## Shots from the sections

A section is a short e2e test that opens one screen the quickest way, goes through its states and saves each one a
frame draws, so no agent drives there and no long flow has to pass there. Step 1b shoots them with this command, in the
background, since it may build the app:

```bash
yok orchestrate skill run qa.frame-shots --run RUN --name qa-ROUND --environment ENVIRONMENT
```

It tells the tests which frames are wanted, so only the sections run, on every device the entry lists; nothing else may
use them meanwhile. `--frame design/FILE` shoots only that frame, so only its section runs, and `--device NAME` runs on
only that device: use both, repeated as needed, to try or correct a section. Give each run its own `--name`. Each
device's output is in `artifacts/frame-shots/NAME/DEVICE/flows.log`. It writes each shot, its pair and its
`FRAME.capture.json` as *Files* draws them, and prints:

- `shots`: the frames done, one entry per device. `changed` is false when the screenshot is the one the last round's
  design check had, however many times the frame was shot since.
- `left`: the frames it could not shoot, one entry per device, with why: no section saves the frame, one failed
  before it, the device's `width.txt` is missing, the pair could not be made, or two frames share a file name. Write or correct the section and run it alone. A frame its section still cannot reach after two
  corrections is *not reached*: `tried` is the section and its last step, `stopped` the runner's error. Nobody drives
  there by hand.
- `failed`: each device a test failed on, with the end of its log. A failure in the app is a bug.
- `same`: groups of frames that show one picture: one screen, drawn alike and built alike on every device. Designers repeat
  a screen at the start of each flow. *Review runners* gives a group one reviewer.
- `flowsRan`, with `--with-flows`: the devices the long flows ran on beside the sections, in the same test run. A device
  missing here has a project whose flows sit out while frames are shot: run them there with `--flows`.
- `status` `SKIPPED`: the environment has no `e2eShots` step, or the plan builds no frame. With frames, every row
  goes to the capture runners.

**A section's shot is judged like any other.** Where the review says a device shows another state than the frame
draws, correct the section so it reaches that state, and shoot its frames again on that device, once. A step that
differs by device, such as a popover on a tablet, is a branch inside the page's action.

## Capture runners

**Only for an environment with no `e2eShots` step**: a project whose e2e framework cannot save the frames, or that
has none. **On a device walk, start one capture runner per device, all at once**, as background subagents, each
with every row: every frame is captured and paired on every device, and each frame's pairs are reviewed together.
Three devices and six frames are eighteen captures and six reviews, whoever takes the shots. **On a browser walk,
start one capture runner per free browser session**, each with its share of the rows, so that frames of one screen
go to one runner where you can, since a route often continues the row above it. Give each runner the same brief:
this section, the rows it owns with every cell, the width the plan gives each frame, its device's name and session,
or the browser session it may use (one of its own, opened and signed in as `driving-the-browser.md` says, since a
session takes one command at a time), the path of the design export, and the project's `AGENTS.md`.

For each row, in order, a runner:

1. **Reaches the state by the row's route.** With no script for the frame under `qa/routes/DEVICE/`, it drives
   the route as the surface's reference says, with the recorder off, and once the state is on screen saves what
   worked as `qa/routes/DEVICE/FRAME.json`, since a tablet may reach a state another way than a phone:
   `{ "open": "the exact command or address that launched into the route", "steps": [ ... ] }`, the steps being the driver's own batch steps (`driving-the-device.md` *Batches*;
   `driving-the-browser.md` *Film the take*). With a script, it runs `open` and then the steps as one batch,
   with no turn of its own per step, and drives again only when a step fails, then saves the script that
   worked. A route whose row says it cannot be reached, or one it could not reach after driving, ends as *not
   reached* below.
2. **Takes the screenshot in the frame's state**, to `verification/design/DEVICE/FRAME.png`: the same thing open,
   selected, typed, expanded, scrolled, loading or covered, with the keyboard, sheet or dialog up where the frame
   has one. In a browser, at the width the plan gives the frame. On a device, at the export's pixels per point
   where the driver offers it (`agent-device screenshot --pixel-density 2` on an iOS simulator for a two-times
   export), so the build side is as sharp as the frame. A picture of another state is never saved in its place.
3. **Pairs the pictures** with the `design-pair` script, into `verification/design/DEVICE/FRAME/`:

   ```bash
   bun "$(yok orchestrate skill ref --path qa.design-pair)" DESIGN BUILD \
     .yok/RUN/artifacts/verification/design/DEVICE/FRAME --design-width POINTS --build-width POINTS
   ```

   `--design-width` is the frame's `Width`; `--build-width` is the viewport's width in a browser and the device's
   width in points on a device. The script prints `ok` for `pair.png`; a `FAILED` line
   means the picture does not exist, so fix its input and run it again.
4. **Writes `verification/design/DEVICE/FRAME.capture.json`**, one of two shapes:

   ```json
   { "frame": "design/FILE", "device": "DEVICE NAME", "screen": "SCREEN", "build": "design/DEVICE/FRAME.png",
     "pair": "design/DEVICE/FRAME/pair.png", "sha256": "HASH OF FRAME.png" }
   { "frame": "design/FILE", "device": "DEVICE NAME", "screen": "SCREEN", "tried": "THE LAST STEP TRIED",
     "stopped": "WHAT STOPPED IT" }
   ```

   A *not reached* names the step it tried and what it saw instead, in plain words: a frame the walk passed
   through is never not reached.

Then it puts back whatever the route changed, so the next row opens where it expects to, and goes on. It ends
with the list of its result files. Give it nothing about what the frames should show beyond the row and the
export: it captures; the reviewer and the triage runner judge.

## Review runners

**Start one fresh reviewer per frame, as soon as that frame has a result on every device**: a pair, or *not
reached*. One reviewer sees the frame on every device at once (*The baseline and its fidelity* says why);
reviewers of separate devices would each pass their own. Run them in parallel, eight or more at a time, on the
Sonnet model, or the agent's fast tier where it cannot name a model. Each one's prompt holds exactly these things:

1. `Read FILE and do what it says.`, where FILE is the path `yok orchestrate skill ref --path qa.design-reviewer`
   prints;
2. for each device that has a pair, its name, its width in points, and the absolute path of the `pair.png` in its
   `DEVICE/FRAME/` folder, so a tablet's presentation is read as a tablet's. That is the one picture of the device:
   the reviewer is given no enlarged cut of it;
3. the frame's `Width`, as the width the design is drawn at;
4. where `design.fidelity` is `sketch`, the line `The design is a sketch.`;
5. the screen's entry in `## Screen Decisions` without its `Reused:` line and its `Source` column, under `What the
   project decided for this screen:`. Its `Regions:` line gives the names the reviewer uses. With no entry, nothing;
6. the absolute path to write its answer at: `verification/design/FRAME.review.json`.

**A group in `same` gets one reviewer**, for its first frame. The script puts frames in a group only when the design and
the build match on every device, so nobody judges by eye that two frames are alike. Give its answer to the others once it
is written; each keeps its own shot, its own review file and its own entries in `design-check.json`:

```bash
yok orchestrate skill run qa.round share-review design/FIRST design/OTHER...
```

A frame shot again alone leaves its group and gets a reviewer of its own.

**Give it nothing else**: not the scenario, the rest of the plan, which parts are reused, who decided what, the ticket, what you expect it to find, what you already
know differs, or which device is the main one. A reviewer told what to expect finds that. A frame no device
reached gets no reviewer. Start a reviewer only for a frame whose screenshot is new or changed on at least
one device (`later-rounds.md`).

## The triage runner

**Once every capture has a result and every frame with a new pair its review, start one triage runner** for the
round, a subagent given this section, *Needs a rule* and *Dropping a bug*, plan.md's
`## Screen Decisions`, `## Screen Reuse` and `## Design Clashes`, the frame rows, the devices, every
`FRAME.capture.json` under each device's folder, every `FRAME.review.json`, the task text, the user's answers in this
run, the decisions file the task names where there is one, and the earlier rounds' `fixes/qa-N.json`. It does not re-judge a difference's severity. It writes
`verification/design/design-check.json`:

```json
{
  "round": 1,
  "fidelity": "approximate",
  "frames": [
    { "frame": "design/FILE", "device": "DEVICE NAME", "screen": "SCREEN", "status": "reviewed",
      "build": "design/DEVICE/FRAME.png", "pair": "design/DEVICE/FRAME/pair.png",
      "review": "design/FRAME.review.json", "carried": false, "bugs": ["D1"] },
    { "frame": "design/FILE", "device": "DEVICE NAME", "screen": "SCREEN", "status": "not reached",
      "tried": "THE STEP TRIED", "stopped": "WHAT STOPPED IT" }
  ],
  "bugs": [
    { "id": "D1", "summary": "WHAT IS WRONG AND WHY", "trigger": "THE ROUTE TO THE SCREEN THAT SHOWS IT",
      "hint": "THE RELATION THAT MUST HOLD", "frames": ["design/FILE"],
      "covers": [ { "frame": "design/FILE", "device": "DEVICE NAME", "differences": ["d1", "d4"] } ],
      "devices": { "seenOn": ["DEVICE NAME"], "mustHoldOn": ["EVERY DEVICE THE WALK CHECKED"] },
      "file": "PATH/FROM/THE/REPO/ROOT/TO/THE/FILE", "cites": ["S2", "design/FILE"] }
  ],
  "differs": [ { "screen": "SCREEN", "items": ["WHAT DIFFERS FROM THE DESIGN, IN ONE PLAIN SENTENCE"] } ],
  "approved": [ { "text": "WHAT DIFFERS", "approvedBy": "THE QUOTED DECISION",
      "covers": [ { "frame": "design/FILE", "device": "DEVICE NAME", "differences": ["d2"] } ] } ],
  "dropped": [ { "id": "D2", "summary": "THE BUG'S SUMMARY", "reason": "WHY IT WAS WITHDRAWN",
      "covers": [ { "frame": "design/FILE", "device": "DEVICE NAME", "differences": ["d3"] } ] } ],
  "needsRule": [ { "id": "Q1", "screen": "SCREEN", "region": "REGION", "question": "WHAT A PERSON MUST DECIDE",
      "saw": "WHAT THE BUILD DOES, PER DEVICE", "checked": ["S1", "S2"],
      "covers": [ { "frame": "design/FILE", "device": "DEVICE NAME", "differences": ["d5"] } ] } ]
}
```

The file holds these keys and no others; a remark that fits none of them goes in the runner's reply.

- **Every built frame row has one entry per device, and only one.** A capture with a review is `reviewed`, its
  `review` the frame's one review file, shared by every device's entry; a capture with no screenshot is `not
  reached` with its `tried` and `stopped` copied over, and `bugs` where a bug is what stopped it: each id is a bug of this file or of the round's `bugs[]`.
- **A device whose `sameState` is `false` in the review is a recapture request for that device only**: the runner
  lists the frame, the device and the reviewer's `buildState` for it in its reply. You correct the flow that
  saves the frame, so it reaches the frame's state there, and shoot it again with `--frame`; with no `e2eShots`
  step, that device's capture runner gets it back, told the state to reach and the `buildState` first captured. Once the new pair lands, the frame goes to a fresh reviewer again with every device's pair, and
  triage runs again, once. A device still in another state after that is `not reached` there, `tried` the route
  and `stopped` the state the screen stayed in. A difference on a wrong-state device enters neither `bugs` nor
  `differs` for that device.
- **Triage writes no expectation of its own.** It merges, drops with a reason, and cites. What a screen should do comes
  from a decision, the app as it was or the frame, by the order in *The baseline and its fidelity*.
- **A difference in a part the task reuses is not the build's.** For each `fix` and `report` difference, find its
  part: the region on the screen's `Reused:` line, the screen's `## Screen Reuse` entry, which names what the task
  adds, removes, moves and re-labels and leaves the rest as it was, and a `## Design Clashes` entry whose call is
  `existing`, under either tag, which keeps the app's shared component where the frame draws it differently. Where
  the part is reused and the difference is in how that part looks, its size, colour, style, icon drawing or the
  placing of its own pieces, the frame does not hold there: a `fix` goes under `approved`, quoting the line of the
  plan that reuses it as `approvedBy`, and a `report` is left out. **A reused part is still the build's where the
  task's content or change reaches it**: its text cut off or wrapped by what the task put in it, something the task
  built overlapping or covering it, or its relation to a part the task built broken. That is a bug like any other,
  unless the entry's screenshot of the existing screen shows the same fault, which then was there before the task.
- **Every bug names what it breaks in `cites`**: the id of the screen decision, or the `design/` path of one of
  its frames. A `fix` that a decision says is right is no bug: list it under `approved`, quoting that line as
  `approvedBy`. A `fix` that nothing settles goes to `needsRule` (*Needs a rule*).
- **Every other `fix` becomes a bug, merged**: the same fault seen on several frames or devices (one wrong colour on
  five frames, one clipped title on the small phone and the tablet) is one bug naming all its frames. A review's
  difference names the devices it shows on, and the bug's `covers` gets one entry per frame and device in that
  list, each naming the difference's id. `id` is `D1`, `D2` and so on, stable across rounds where the fault is
  the same; `summary` says what is wrong and why in the reviewer's words; `trigger` is the route to a frame that
  shows it.
- **A bug's `file` is the one file that draws the fault**, written as its path from the root of its repo, where
  that file is plain from the code. A fault not traced to one file has no `file` key.
- **A bug's `hint` restates what it cites, for this screen, as a relation that holds on every device.** It asks for
  nothing the cited decision or frame does not. Say what is pinned, centred or
  stacked, what lines up with what, and which region gives up height when the screen is short: "the title wraps
  to as many lines as it needs, and the illustration above it gives up height first". Never a point value, an
  offset, or a fix for one device ("set the title to 64 pt on the SE"): a fixer handed that tunes one screen and
  breaks the others. The relation must hold on every device the walk checked, not only those in
  `covers`, so check it against the review's description of each. `devices.seenOn` lists the devices the
  fault shows on, and `devices.mustHoldOn` every device the walk checked, so the fixer knows where to look.
  Where the run has a `design/spec.yaml`, the `hint` also names the element's id there, `Choose.header.title`: the
  fixer corrects the code against its values. Where the environment has an `e2eShots` step, the fix stage then
  shoots the screen on every device and closes the bug only when a reviewer of its own sees the relation hold.
- **A difference somebody outside the build approved is no bug**: it is listed under `approved` with the decision
  quoted and its source named, one entry per decision covering every frame and device it allows: the ticket or
  task, the user's answer in this run, a decisions file the task names, or an entry in `plan.md`'s
  `## Design Clashes` whose call is `existing`. The quoted line names the element or the change; a general line approves nothing.
  **The build's own documents approve nothing** but for what the approved plan says of reuse and of each screen: a
  `## Screen Decisions` row, a screen's `Reused:` line, a `## Screen Reuse` entry and a design clash whose call is
  `existing`. Else `design.md`, `plan.md`, a phase file or `implementation.md` says
  what the build chose, not that anyone allowed it. A design clash whose call is `figma`
  or `shared` means the screen draws what the frame draws, so it approves nothing. A bug that undoes what an earlier round's fix put in names
  that fix in its `summary` and the source that overrides it.
- **A drop already on record stands while its review does.** Before it writes, the runner reads `dropped` in
  the file already at this path, from the last round or an earlier pass of this one. It copies an entry forward
  when every frame in its `covers` kept the review those differences are numbered in, and raises no bug for
  them. It leaves the entry out when one of those frames was reviewed again: the new review's `fix` differences are
  merged like any other. *Dropping a bug* says what a drop is.
- **Every `fix` id is answered for by name, on every device it shows on.** Each review numbers its own
  differences, so a bug's `covers` lists, per frame and device, the ids of that frame's review it answers for,
  an approval's `covers` lists the ids the decision allows the same way, and a dropped bug keeps the `covers` it
  had, and an open question lists its own. A `fix` whose id is in none of the four on one of its devices is
  rejected, even on a frame another bug names.
- **What differs is listed once per screen** in `differs`: every `report` entry of the screen's reviews that is in
  a part the task built or changed, in one plain sentence each, naming the part, what the design shows and what
  the build shows, with repeats folded. It is never a bug, never fails a frame and is never sent to fix: the
  report shows the list under the screen's pictures, and the user says which of them to fix.
- **The triage runner changes no `severity`.** A `report` it believes is broken, or a `fix` it believes is not,
  stays as the reviewer wrote it, and the runner says so in its reply.
- **`not-app` entries are left out** without a word.
- **The runner ends on a clean check of the file**, which it runs once the file is written:

  ```bash
  yok orchestrate skill run qa.round check-design
  ```

  It prints `"ok": true`, or `"ok": false` with every fault at once, each as where it sits and what is wrong
  there: a key the shape does not have, a field missing or empty, a `file` that is not a path from its repo's
  root or that names a folder, a bug that cites nothing or an id the plan does not have. It also names each `needsRule`
  item with no confirmation yet: those alone are left for the main session. The runner corrects the file and runs the check again. Its step is done, and it
  replies, only when the check prints `"ok": true` or names nothing but unconfirmed items.

A frame with a bug on any device is a failed frame. The main session carries `bugs` into the round's `bugs[]`,
each frame not reached on some device into one `gaps[]` entry with the frame as its `req` and, as its
`mechanism`, each such device with its `tried` and `stopped`, and the whole file into the report's `design` block
(`writing-the-report.md`, *The design check*).

## Needs a rule

**A `fix` that no decision and no frame settles is a question for a person**, not a bug and not a pass: how
the space is shared on a tablet the frame never drew, say. It changes no verdict and is never sent to fix. It is no way
out of a bug that is hard to word or to fix.

1. **Triage writes the item.** `checked` names every screen decision it was held against, and is empty only when the
   plan has none. `question` can be answered by someone who has not seen the run. `region` is a name from the
   screen's `Regions:` line where there is one. An item of an earlier round keeps its `id` and its words, with its `covers`
   following the new review, and is not raised twice.
2. **The main session starts one second agent** for all the items with no answer yet: fresh, on the reviewers' model, given
   only the items without their `covers`, plan.md's `## Screen Decisions` and the frames the items
   are on. It is asked whether anything there settles each item, and writes `verification/design/needs-rule.json`, keeping
   the entries already in it:

   ```json
   [ { "id": "Q1", "coveredBy": null, "why": "WHY NOTHING SETTLES IT" },
     { "id": "Q2", "coveredBy": "S4", "why": "HOW IT SETTLES IT" } ]
   ```

3. **An item with a `coveredBy` goes back to a triage runner**, which makes it a bug citing that id or frame.
4. **Each item left goes into the round's `needsRule[]`**, without its `covers`.

## Dropping a bug

**To drop a bug is to withdraw it after triage wrote it, with the reason on record.** A dropped bug is not a
bug: it is not sent to fix and does not make the round `FAIL`. The review differences it covered count as
answered for, as an approved one's do, and the report lists it beside the approved differences.

**Two may drop a bug.** The triage runner writes the `dropped` entry itself, with the reason: for a bug an
earlier pass of triage wrote and it now withdraws, for a recorded drop it copies forward, and for a `fix` difference the fix
stage's second reviewer did not see (`later-rounds.md`, *Triage*). The main session
uses this command:

```bash
yok orchestrate skill run qa.round drop-bug ID --reason "WHY THE BUG IS WITHDRAWN"
```

It takes the bug out of `bugs`, takes its id off every frame entry, and adds its `id`, its `summary`, the reason
and the `covers` it had to `dropped`. It writes the file only when the file was valid and stays valid: an id the
file does not have, an empty reason or a fault in the file changes nothing, and the command prints why.

Once it prints `"ok": true`:

1. **Take the bug out of the round's `bugs[]`.**
2. **Derive the verdict again**, as SKILL.md's Step 6 says. A round whose last bug was dropped is no longer a
   `FAIL`, so it is no longer deferred: it owes Steps 5 to 8 as any round that is not deferred does, and from round 2 on the whole closing check first
   (`later-rounds.md`).
3. **Copy the file into the report's `design` block again**, where the report is already written.

**Nobody edits `design-check.json` by hand.** A fault in the file goes back to a triage runner with the lines
the check printed; it corrects the file and ends on a clean check again.

## A screen nobody drew

A filmed scenario on a screen with no frame is read from its own frames, each once, by these questions, as checks
of the step that showed the screen. A finding is a `fail` check and a bug; a clean answer is a `pass` check naming
what was looked at.

1. No region sits empty that should hold something, and nothing is rendered twice.
2. Nothing reads `lorem`, `TODO`, `xxx`, `{{…}}`, `undefined`, `NaN`, or `[object Object]`.
3. Every piece of text reads easily against what is behind it. In a browser, body text and interactive labels
   clear 4.5:1, computed from `getComputedStyle()`. On a device, read each piece at the size a user sees it.
4. No two siblings overlap, and no text is clipped or ellipsised where the whole string is what the user needs.
   `driving-the-browser.md`'s `elementFromPoint` occlusion snippet asks this of a different element, so reuse it.
5. On a desktop scenario, `documentElement.scrollWidth - clientWidth === 0`. The phone replay already asserts
   this and files the bug, so ask it only on desktop.
6. On a phone replay and every device scenario, every control the walk drove is at least 44px on its short
   side. On a device, read the rect from `get attrs` on the control.
7. Loading, empty and error each render something deliberate. A blank region, a bare spinner where content
   belongs, or a raw stack trace on screen is a finding.

**A question the surface cannot answer is left out of the checks**, never written as clean. A finding that was
on the screen before this change, on a part the change left alone, is a note in `extra[]`.

## Spec rules

Each rule in the part of `design/spec.md` a plan step's `Spec:` line points at for a screen holds. Read that part
and check each rule from `getComputedStyle()` or a measurement during the filmed scenario on that screen, as a
check of the step that showed it with the rule as the spec writes it and the values read in its proof. A broken
rule is a `fail` check and a bug.

**Content longer than the fixture is Step 4's question**, driven as an attack, not read from a frame.

## Done when

`done` checks every built frame on every device, on every verdict.

Every built frame row of the table has its one entry per device in `design-check.json`: `reviewed`, with a
screenshot in the frame's state and a pair beside it, and the frame's one review covering that device, or `not
reached` naming the step tried and what stopped it; every `fix` difference is in a bug naming its frames, under
`approved` with the decision quoted, or in the `covers` of a dropped bug or an open question, each by its review's id on every
device it shows on; what differs is listed once per screen in `differs` and nowhere else; no frame a runner's take passed through
is not reached; and the `check-design` command prints `"ok": true` for the file.
