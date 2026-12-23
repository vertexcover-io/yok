# Visual Verification

**Read this whole file when:** the flows are filmed and the devices or browser sessions are free (Step 2b), and
again when a frame's result lands. It is the design check: every frame the plan builds is captured in the state
it draws, compared with the screen as built by a reviewer who has seen nothing else, and the reviewer's defects
are merged into bugs. You orchestrate it; runners do the work.

**A drawn screen passes on a list of what differs, never on a look.** A runner shoots the screen in the state the
frame draws, a script puts the two side by side at one scale, a fresh reviewer lists every difference and names
each defect, polish or not-app, and a triage runner turns the defects into bugs. You wrote the scenarios and know
what to expect, which is why your reading is not what the check rests on, and why you grade nothing yourself.

**Contents:**

- The baseline and its fidelity
- The frame list and its routes
- Files
- Shots from the layout tests
- Capture runners
- Review runners
- The triage runner
- Later rounds
- A screen nobody drew
- Spec rules
- Done when

## The baseline and its fidelity

Where `plan.md`'s `## Design Frames` names a frame, **that frame is the baseline** for the state it draws, named
by the plan's own `design/FILE` path, in `.yok/RUN/artifacts/design/`.

**The project says how exactly a design is to be followed**, in its `AGENTS.md` or `CLAUDE.md`, under a design
fidelity heading. Copy that whole passage into every reviewer's prompt: where the project says what is a defect
and what is polish, that replaces the reviewer's own rows. Where the project states nothing, the plan's
`Fidelity:` line holds, and a plan with no line means `exact`:

- **`exact`**: the frame was drawn for this surface at this size, and the build is meant to look like it.
- **`approximate`**: the frame fixes what is on the screen and how it reads; small measurements were nobody's
  decision, so a drift seen only when told where to look is polish.
- **`sketch`**: the frame fixes what is on the screen, in what order, with which controls and what words. How it
  looks is the product's own style, so only a thing missing, added, reordered, swapped or saying something else
  is a defect.

Record the value as `design.fidelity`. The fidelity sets how closely frames are followed and decides nothing about
one element: it approves nothing.

**A baseline is a frame file from the table, and nothing else.** A screen no frame draws has no baseline and is
read as *A screen nobody drew* says. A desktop frame is no baseline for a phone layout, which is supposed to
differ from it.

**On a device walk, every frame is checked on every device** the entry's `devices` lists, or on the one booted
device where it lists none. A frame is one example of the layout at one size, and no device needs the frame's
exact size: a small phone, a large phone and a tablet are each put beside the same frame, and one reviewer judges
the three together, so a layout that works on one size and breaks on another is caught. A wider or taller screen
showing the same design with more room is not a difference while its order, alignment and look hold; a layout
defect is a defect on any device. A browser walk has one surface, captured at the width the plan gives each frame.

## The frame list and its routes

**The `## Design Frames` table is the one frame list**: one row per frame, with its `Screen`, `File`, `Width` and
`Route`. Every row whose `File` is not `— not built: REASON` is captured, and nothing else is. A run with no plan
takes its frames from `design/INDEX.md`, with no index from the `frames:` lists of the export's `spec.yaml`, and
with neither from the `screens` of its `manifest.json`; there the route is what the planning row would have said, worked out from the screen's name.

**`Route` says how to reach the state the frame draws, in words**: the launch options the project documents for
opening a screen or state directly, the state (what is selected, typed, open, which kind of user), and the few
user steps after launch. A runner follows it the first time and saves what worked as a script, so the second
time nobody drives.

**The design export beside the frames** is a plugin export's `manifest.json` and `nodes/`, or a `spec.yaml`.

**The project's launch options and test modes live in its `AGENTS.md` and `.yok/extensions`**, never in this
skill. A route that names a test mode for a slow or paid backend call is run in that mode.

## Files

```
.yok/RUN/artifacts/verification/design/
├── DEVICE/
│   ├── FRAME.png                  the screen as built on that device, in the state the frame draws
│   ├── FRAME/pair.png, band-K.png the pair, from the design-pair script
│   └── FRAME.capture.json         the capture runner's result for the frame on that device
├── FRAME.review.json              the reviewer's answer for the frame, on every device at once
└── design-check.json              the triage runner's result for the round: frames, bugs, polish, approvals

.yok/RUN/qa/routes/DEVICE/FRAME.json  the replayable route on that device, kept across rounds
```

`FRAME` is the frame file's name without its folder and extension. `DEVICE` is the device's name in kebab-case,
as the `stack-up` reference names its session (`iphone-se-3rd-generation`), and `browser` on a browser walk; it
is also each file's `device`, written as `agent-device devices` prints the name, or `browser`. Inside these files,
`frame` is the plan's own `design/FILE` path, which only the report page prefixes with `../`; `build`, `pair`
and `review` are report-relative, `design/DEVICE/FRAME.png`, `design/DEVICE/FRAME/pair.png` and
`design/FRAME.review.json`. The captures are per device; the review is per frame, since one reviewer judges the
frame on every device together.

## Shots from the layout tests

The run's layout tests already open each screen in each state its frames draw, on every device, and save a
screenshot there, so no agent drives to those frames. Run, in the background, since it may build the app and run
its tests:

```bash
yok orchestrate skill run qa.layout-shots --run RUN --round ROUND --environment ENVIRONMENT
```

It keeps what it prints in `artifacts/layout/qa-ROUND/shots.json`. From round 2 on, add the flags *Later rounds*
gives.

It takes the shots assert made while the app's commit is still the one assert measured, and otherwise runs the
tests again on the devices, so nothing else may use them meanwhile. It writes each shot, its pair and its
`FRAME.capture.json` as *Files* draws them, and prints:

- `shots`: the frames done, one entry per device. `changed` is false when the screenshot is the one the last round
  had.
- `left`: the frames it could not shoot, one entry per device, with why: no test state draws the frame, the test
  never reached the state, or an earlier round had to drive there. **These, and only these, are the capture
  runners' rows.**
- `broken`: each layout rule the app breaks now. The triage runner copies the list into `design-check.json` as
  `layout`, and each entry is a bug in the round's `bugs[]`, by its `id`. A rule that a reviewer's difference also
  shows is still its own bug.
- `status` `SKIPPED`: the run has no layout tests. Every row goes to the capture runners.

**A test's shot is judged like any other.** Where the review says a device shows another state than the frame
draws, that device's capture runner drives there and saves its route, and from then on the script leaves that frame
on that device to the route.

## Capture runners

**The rows are the ones the layout tests left.** **On a device walk, start one capture runner per device that has
any, all at once**, as background subagents, each with that device's
rows: every frame is captured and paired on every device, and each frame's pairs are reviewed together.
Three devices and six frames are eighteen captures and six reviews, whoever takes the shots. **On a browser walk,
start one capture runner per free browser session**, each with its share of the rows, so that frames of one screen
go to one runner where you can, since a route often continues the row above it. Give each runner the same brief:
this section, the rows it owns with every cell, the width the plan gives each frame, its device's name and session,
or the browser session it may use (one of its own, opened and signed in as `driving-the-browser.md` says, since a
session takes one command at a time), the project's fidelity passage, the path of the design export, and the
project's `AGENTS.md`.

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
   width in points on a device. The script prints `ok` for `pair.png` and each `band-K.png`; a `FAILED` line
   means that picture does not exist, so fix its input and run it again.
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
Sonnet model, or the agent's fast tier where it cannot name a model. Each one's prompt holds exactly five things:

1. `Read FILE and do what it says.`, where FILE is the path `yok orchestrate skill ref --path qa.design-reviewer`
   prints;
2. for each device that has a pair, its name, its width in points, and the absolute path of `pair.png` and of
   every `band-K.png` in its `DEVICE/FRAME/` folder, so a tablet's presentation is read as a tablet's;
3. the frame's `Width`, as the width the design is drawn at;
4. the project's fidelity passage, copied as *The baseline and its fidelity* says, under the words
   `The project's rule for defect and polish:`; with no passage, nothing, and the brief's defaults hold;
5. the absolute path to write its answer at: `verification/design/FRAME.review.json`.

**Give it nothing else**: not the scenario, the plan, the ticket, what you expect it to find, what you already
know differs, or which device is the main one. A reviewer told what to expect finds that. A frame no device
reached gets no reviewer. Start a reviewer only for a frame whose screenshot is new or changed on at least
one device (*Later rounds*).

## The triage runner

**Once every capture has a result and every frame with a new pair its review, start one triage runner** for the
round, a subagent given this section, the frame rows, the devices, the project's fidelity passage, every
`FRAME.capture.json` under each device's folder, every `FRAME.review.json`, the task text, the user's answers in this
run, the layout tests' `broken` list, the decisions file the task names where there is one, the entries of
`plan.md`'s `## Design Clashes` tagged
*(user)*, and the earlier rounds' `fixes/qa-N.json`. It does not re-judge a difference's severity. It writes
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
      "file": "PATH WHERE TRACED" }
  ],
  "layout": [ { "id": "layout-SCREEN.RULE", "summary": "…", "trigger": "…", "hint": "…" } ],
  "polish": [ { "screen": "SCREEN", "items": ["WHAT DRIFTS, IN ONE PLAIN SENTENCE"] } ],
  "approved": [ { "text": "WHAT DIFFERS", "approvedBy": "THE QUOTED DECISION",
      "covers": [ { "frame": "design/FILE", "device": "DEVICE NAME", "differences": ["d2"] } ] } ]
}
```

- **Every built frame row has one entry per device, and only one.** A capture with a review is `reviewed`, its
  `review` the frame's one review file, shared by every device's entry; a capture with no screenshot is `not
  reached` with its `tried` and `stopped` copied over.
- **A device whose `sameState` is `false` in the review is a recapture request for that device only**: the runner
  lists the frame, the device and the reviewer's `buildState` for it in its reply, and you hand that frame back to
  that device's capture runner, told the frame's state to reach and the reviewer's `buildState` as what the first
  capture showed. Once the new pair lands, the frame goes to a fresh reviewer again with every device's pair, and
  triage runs again, once. A device still in another state after that is `not reached` there, `tried` the route
  and `stopped` the state the screen stayed in. A difference on a wrong-state device enters neither `bugs` nor
  `polish` for that device.
- **Every `defect` becomes a bug, merged**: the same fault seen on several frames or devices (one wrong colour on
  five frames, one clipped title on the small phone and the tablet) is one bug naming all its frames. A review's
  difference names the devices it shows on, and the bug's `covers` gets one entry per frame and device in that
  list, each naming the difference's id. `id` is `D1`, `D2` and so on, stable across rounds where the fault is
  the same; `summary` says what is wrong and why in the reviewer's words; `trigger` is the route to a frame that
  shows it; `file` where the code that draws it is plain.
- **A bug's `hint` names the relation to fix, and it holds on every device.** Say what is pinned, centred or
  stacked, what lines up with what, and which region gives up height when the screen is short: "the title wraps
  to as many lines as it needs, and the illustration above it gives up height first". Never a point value, an
  offset, or a fix for one device ("set the title to 64 pt on the SE"): a fixer handed that tunes one screen and
  breaks the others. The relation must hold on every device the walk checked, not only those in
  `covers`, so check it against the review's description of each. `devices.seenOn` lists the devices the
  defect shows on, and `devices.mustHoldOn` every device the walk checked, so the fixer knows where to look.
- **Every `defect` id is answered for by name, on every device it shows on.** Each review numbers its own
  differences, so a bug's `covers` lists, per frame and device, the ids of that frame's review it answers for, and
  an approval's `covers` lists the ids the decision allows the same way. A defect whose id is in neither on one of
  its devices is rejected, even on a frame another bug names.
- **A difference somebody outside the build approved is dropped**, listed under `approved` with the decision quoted
  and its source named, one entry per decision covering every frame and device it allows: the ticket or task, the
  user's answer in this run, a decisions file the task names, or a *(user)* entry in `plan.md`'s
  `## Design Clashes`. The quoted line names the element or the change; a general line approves nothing.
  **The build's own documents approve nothing**: `design.md`, `plan.md`, a phase file or `implementation.md` says
  what the build chose, not that anyone allowed it. The one exception is a design-clash entry tagged *(user)*: a
  reviewer set its call with a comment on the plan page. Its call `existing` keeps the app's shared component
  where the frame draws it differently, so that difference is an approved deviation, not a bug. A call of `figma`
  or `shared` means the screen draws what the frame draws, so it approves nothing, and neither does an entry
  still tagged *(agent)*, the planner's own default. A bug that undoes what an earlier round's fix put in names
  that fix in its `summary` and the source that overrides it.
- **Polish is listed once per screen**, every `polish` entry of the screen's reviews in a few words each, with
  repeats folded. Polish is never a bug, never fails a frame, and is never sent to fix.
- **`not-app` entries are dropped** without a word.

A frame with a bug on any device is a failed frame. The main session carries `bugs` into the round's `bugs[]`,
each frame not reached on some device into one `gaps[]` entry with the frame as its `req` and, as its
`mechanism`, each such device with its `tried` and `stopped`, and the whole file into the report's `design` block
(`writing-the-report.md`, *The design check*).

## Later rounds

**Only two kinds of screen are checked again, each on every device**: the ones that failed, and the ones a fix
might have changed. Never the failed device alone: a fix judged on one device is tuned to it, and breaks another
unseen. A rule broken on any device is a bug.

- **Failed** the script finds itself: a screen that draws a frame with a bug or not reached in the last round's
  `design-check.json`, on any device, and a screen with a rule in the last round's `broken`.
- **Might have changed** you name. Read everything the last fix round changed: `git diff PARENT..HEAD`, where
  PARENT is the parent of the first commit its `fixes/qa-ROUND.json` lists, so a revert it made is in the diff
  too. Name each screen, as `constraints.yaml` or the plan's frame table names it, that shows anything the diff
  touches: its own view, a component, style, token, asset or text it uses, or the data it draws. Add one
  `--changed SCREEN` for each. Where the diff touches something every screen shares, or you cannot tell which
  screens show it, pass `--all` instead: every screen is measured. A fix round that closed nothing changed none.

**Run the layout tests first**, with `--round ROUND` and those flags. They narrow only while `design-check.json` is
still the last round's, so start them before the triage runner replaces it; after that they measure every screen.
Every frame of a screen left out is printed with `changed` false and keeps its earlier shot. Only a rule in this
round's `broken` goes into the new `layout`.
**The saved route of each frame in `left` is replayed on its device**, by the capture runners, with no driving unless
a step fails; a frame the script printed as a shot is not replayed. A
runner that finds the previous round's `DEVICE/FRAME.capture.json` compares the new screenshot's hash with its
`sha256`. **A frame keeps its earlier review only when every device's hash is the same**, and was reached on the
same devices: no reviewer is started, and the round's `design-check.json` marks the frame's entry on every device
`"carried": true` with the earlier `review`. When the screenshot changed on any one device, that device gets a
fresh pair and the frame gets a fresh reviewer with every device's pair, the unchanged ones included, since a
fix for one size can break another. A frame the previous round could not reach is driven again from its route.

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

**Content longer than the fixture is Step 5's question**, driven as an attack, not read from a frame.

## Done when

`done` checks every built frame on every device, on every verdict.

Every built frame row of the table has its one entry per device in `design-check.json`: `reviewed`, with a
screenshot in the frame's state and a pair beside it, and the frame's one review covering that device, or `not
reached` naming the step tried and what stopped it; every defect is in a bug naming its frames, or under
`approved` with the decision quoted, each defect by its review's id on every device it shows on; polish is listed once per screen and nowhere else; and no frame a runner's take passed
through is not reached.
