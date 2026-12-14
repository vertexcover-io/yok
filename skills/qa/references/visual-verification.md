# Visual Verification

**Read this whole file when:** a scenario's frames are shot and their asserts have passed, before you write the
scenario up (Step 2). You are mid-walk with the session still open, which is what makes this cheap.

**A drawn screen passes on a list of what differs, never on a look.** You shoot the screen in the state its
design draws, a script puts the two side by side at one scale, a reviewer who has seen nothing of this run
lists every difference, and you account for each one. You wrote this scenario's checks and drove its screens,
so you see what you expect to see. The reviewer does not, which is why its list and not your reading is what
the check rests on. A screen nobody drew is read by the questions in *A screen nobody drew*.

It produces the scenario's `visualMatch`: the design, the screen as built, the reviewer's list with every
difference graded, and the checks a Product or QA reader follows (shape in `writing-the-report.md`). Anything
graded a defect is a bug that routes through Step 5.

**Contents:**

- The baseline and its fidelity
- Shoot the screen in the state the design draws
- Pair the pictures
- Hand each pair to a reviewer
- Grade every difference
- A screen nobody drew
- Spec rules
- What it produces

## The baseline and its fidelity

Where `plan.md`'s `## Design Frames` names an image for the screen, **that image is the baseline**, named
report-relative, as `../design/FILE` for a frame in `.yok/RUN/artifacts/design/`. A scenario that reaches
several frames is compared with each of them, one review a frame.

**The plan says how exactly a design is to be followed**, on the `Fidelity:` line of `## Design Frames`:

- **`exact`**: the frame was drawn for this surface at this size, and the build is meant to look like it. Size,
  spacing, colour, shape and effects are all the design's to decide.
- **`approximate`**: the frame fixes what is on the screen and how it reads; nobody decided its small
  measurements.
- **`sketch`**: the frame fixes what is on the screen, in what order, with which controls and what words. How
  it looks is the product's own style to decide.

**A plan with no `Fidelity:` line means `exact`.** Record the value as `visualMatch.fidelity`.

**The project's own fidelity wins.** Where the project's `AGENTS.md` or `CLAUDE.md` names a design
fidelity, grade by that value, whatever the plan says; where the plan's line is looser, say so in the
report's gaps. The `Fidelity:` line only sets how closely the frames are followed: it decides nothing
about any one element, so it is never an `approvedBy`.

**Where no image defines the screen, there is no baseline.** Write `baseline` as `null` and read the screen as
*A screen nobody drew* says. **Do not build a baseline out of anything that is not an image**: not the PRD's
prose, not the plan's acceptance criteria, not a ticket's description.

**A phone replay or a device scenario has a baseline only where a frame was drawn for that surface.** A desktop
mockup is no baseline for a phone layout, which is supposed to differ from it.

## Shoot the screen in the state the design draws

**The build picture shows the same state as the frame**: the same thing open, selected, typed, expanded,
scrolled, loading or covered, with the keyboard, sheet or dialog up where the frame has one. A frame of the
take that already shows that state serves. Otherwise, after the take and with the recorder off, bring the
screen to that state in the session already open and take one `screenshot` to
`screenshots/NN_SLUG.design.png`, or `NN_SLUG.design-NAME.png` for each further frame the scenario is compared
with; the scenario's video leaves those names out. A state the take passed through is reached again by
replaying the steps as far as that state. Then put back whatever the replay changed, so the next scenario opens
where it expects to.

**In a browser, shoot at the width the plan gives the frame** (`build to design/FILE at WIDTHpx`): set the
viewport to that width for the shot, restore it after, and record it as `visualMatch.width`. A device has one
width, its own.

**A state you cannot reach leaves its frame uncompared.** The scenario is `NOT VERIFIED`, and its `gaps[]`
entry names the frame and what stopped you. A picture of another state is never compared in its place.

## Pair the pictures

Run the `design-pair` script once for each frame, into a folder of its own under the staging dir:

```bash
bun "$(yok orchestrate skill ref --path qa.design-pair)" DESIGN BUILD \
  .yok/RUN/verify-staging/pairs/NN_SLUG-NAME --design-width POINTS --build-width POINTS
```

`--design-width` is the width the plan gives the frame. `--build-width` is the viewport's width in a browser
and the device's width in points on a device. Both pictures come out at one scale, so an element of the same
size looks the same size on both sides. The script prints `ok` for `pair.png` and for each `band-K.png`; a
`FAILED` line means that picture does not exist, so fix its input and run it again.

## Hand each pair to a reviewer

**Start one agent for each pair, with nothing in its context but the pair.** Dispatch a scenario's reviewers
together and write the scenario up while they read. Each one's prompt holds exactly four things:

1. `Read FILE and do what it says.`, where FILE is the path `yok orchestrate skill ref --path
   qa.design-reviewer` prints;
2. the absolute path of `pair.png` and of every `band-K.png` in that pair's folder;
3. the names of the two pictures as the report will write them, the design's and the build's;
4. the absolute path to write its answer at: `verification/NN_SLUG.review.json`, or
   `NN_SLUG.review-NAME.json` for each further frame.

**Give it nothing else**: not the scenario, the plan, the ticket, your checks, what you expect it to find or
what you already know differs. A reviewer told what to expect finds that.

**Read every review file when it lands.** `sameState` `false` means the build picture shows another state than
the frame: shoot it again in the right state, pair it and have it reviewed again, or leave the frame uncompared
as the section above says. A review of another state is not graded and is not attached: what it lists goes in
the gap as things to look at once the state is reached. A review you could not get is no review: the frame is
uncompared.

## Grade every difference

**Every difference a review lists gets one entry in `visualMatch.differences`**, naming its review file and its
`id` there, saying in one plain sentence what differs, and carrying one of three grades. You explain each
difference or it is a defect; there is no grade for a difference you judge small or harmless.

- **`defect`**: the build differs from the design and nothing below accounts for it. It becomes a `fail` check
  and a bug.
- **`approved`**: somebody outside the build decided it should differ here. `approvedBy` quotes that decision
  from one of three sources, and names it: the ticket or task, the user's answer in this run, or a decisions
  file the task names. It becomes a `warn` check carrying that `approvedBy`. The quoted line must name the
  element or the change the difference is about; a general line, such as the `Fidelity:` line or a screen's
  reuse decision, approves nothing on its own. **The build's own documents approve nothing**: a line of
  `design.md`, `plan.md`, a phase file or `implementation.md` says what the build chose, not that anyone
  allowed it. Such a line counts only where it quotes one of the three sources, and then `approvedBy` quotes
  that source. A difference whose only backing is the plan's own choice, with whatever reason it gives (a tool
  that cannot draw it, a size kept from an older screen), is a `defect`. **An approval covers what was decided
  and nothing past it**: a thing approved to be on the screen with no frame drawing it is approved to be there,
  and how it looks was approved by nobody, so the reviewer's other entries on it are graded on their own.
- **`expected`**: the difference is not the build's doing, for the `reason` you give:
  - **`system`**: the device or browser draws it: the status bar, the system keyboard, a system dialog.
  - **`sample-content`**: the design filled in a name, date, price, count or picture to show its layout, and
    the build shows real data in the same place, at the same size, in the same style.
  - **`screen-size`**: the build's screen is wider or taller than the frame, and the element stretched or moved
    with the screen while keeping its distance from its neighbours, and either kept its own size or grew in
    step with the screen the way this product's other screens do. Extra room that all lands in one place, or
    a gap that shrank, is not this.
  - **`within-fidelity`**: the plan's fidelity leaves it open, as the next list says. Never under `exact`.
  - **`misread`**: the reviewer was mistaken. `note` says what a second look at the band, or a measurement,
    showed.

**The reviewer's `kind` limits the reason, and the stage's check enforces it.** Each entry of a review names
its `kind`. The reviewer gave it without knowing the plan, and you do not edit a review file:

| Reason | Holds only when | And carries |
|---|---|---|
| `sample-content` | the reviewer's `kind` is `content` | |
| `system` | the `kind` is `system` | |
| `screen-size` | the `kind` is `size` or `position` | `measured`: `{ design, build, frame, screen, from, reading }` |
| `misread` | any `kind` | `note`, and `proof`: a picture beside the report showing the spot up close |

`measured` holds the element's value in the design and in the build, and the two lengths the element is laid
out against: the frame's and the build screen's width, height or safe-area inset. The design's two come from
the export. **The build's two are read, never assumed**: not from a device's published size, not from what
another screen measured, not from what the plan says. `from` says where they were read and `reading` quotes
it:

- **`device`**: `get attrs` on the element, and for the screen's length on the window or on the element pinned
  to that edge (the top of the safe area is the top of the first element laid out against it). Quote the
  frames printed.
- **`browser`**: `getComputedStyle()` or a bounding rect, and `innerWidth`/`innerHeight` for the screen.
- **`picture`**: counted off the build picture, at one pixel a point. Only where the surface gives no
  measurement; a device or browser walk always gives one. Name the file and the pixels counted.

The check passes it when the build's value is the design's (it kept its size), the design's times
`screen / frame` (it grew in step), or the design's plus `screen - frame` (it kept its distance from the
edges), within a point or 2% for a `device` or `browser` reading and two points or 3% for a `picture`,
whichever is larger. Numbers that do not add up are a `defect`.

A reason its `kind` does not allow leaves two grades: `defect`, or `approved` with the decision quoted. A
review whose entry carries two kinds in one, or none, is reviewed again, never regraded around.

**The fidelity sets what a difference in looks can be graded:**

- **`exact`**: every difference is a `defect` unless it is `approved`, or `expected` for one of the other four
  reasons, whatever kind of difference it is.
- **`approximate`**: a difference in size, spacing or position that shows in a band and cannot be seen in
  `pair.png`, at the size a user sees the screen, is `within-fidelity`. Everything a user would see is graded
  as under `exact`.
- **`sketch`**: a difference in how a thing looks is `within-fidelity`. A thing missing, added, reordered,
  swapped for another kind of control, or saying something else is graded as under `exact`.

**Settle a disputed size by measuring** where the surface gives a measurement: `getComputedStyle()` or a
bounding rect in a browser, `get attrs` on a device. A size, gap or inset you did not read is not known: never
fill one in from a device's published size or a typical value.

**Measure every piece of text the frame draws.** A reviewer reading pictures misses a font a few points off, so
text size is checked by numbers, not by eye, on every scenario with a baseline:

1. **The design's size.** Read each text layer's font family, weight and size from the design export: the
   `segments` of its node in a Figma plugin export (`nodes/ID.json`), or the text style the element names in a
   `spec.yaml`. Read the frame's width `W` from the same export.
2. **The size the build should have.** Where the project's `AGENTS.md` or `CLAUDE.md` says how a frame value
   becomes a size on a wider screen, apply its rule at the build screen's width; otherwise the design's size is
   the build's size.
3. **The size the build has.** In a browser, `getComputedStyle()` on the element. On a device nothing in the app
   can be asked, so read the font the code sets on that label, and work out what it gives at the build screen's
   width; then check it against the screen with `get attrs` on the label: a single-line label's height is its
   line height, which tracks the font size.
4. **Compare.** The family, the weight and the size each match; a size within half a point after scaling
   matches. Every other result is a `fail` check and a bug, whatever the reviewer said. A text the frame draws
   that you could not measure is named in the report's gaps.

Write one check per screen listing each text, its design size, the size it should have and the size the build
has, and cite the readings as its proof.

**Then ask the plan's own guesses of the screen.** Each entry under `## Guesses` in `implementation.md`, and
each line of `design.md`'s `Unsure` and `plan.md`'s `## Assumptions` that this screen shows, names a value
nobody had a source for. Find it in the bands and say in a check whether it holds against the design.

## A screen nobody drew

A scenario with no baseline is read from its own frames, each frame once, by these questions. A finding is a
`fail` check and a bug; a clean answer is a `pass` check naming what was looked at.

1. No region sits empty that should hold something, and nothing is rendered twice.
2. Nothing reads `lorem`, `TODO`, `xxx`, `{{…}}`, `undefined`, `NaN`, or `[object Object]`.
3. Every piece of text reads easily against what is behind it. In a browser, body text and interactive labels
   clear 4.5:1, computed from `getComputedStyle()`. On a device, read each piece at the size a user sees it:
   text you have to enlarge to make out, or cannot tell at once from what is behind it, is a finding.
4. No two siblings overlap, and no text is clipped or ellipsised where the whole string is what the user needs.
   `driving-the-browser.md`'s `elementFromPoint` occlusion snippet asks this of a different element, so reuse
   it rather than writing a second one.
5. On a desktop scenario, `documentElement.scrollWidth - clientWidth === 0`. The phone replay already asserts
   this and files the bug, so ask it only on desktop.
6. On a phone replay and every device scenario, every control the walk drove is at least 44px on its short
   side. On a device, read the rect from `get attrs` on the control.
7. Loading, empty and error each render something deliberate. A blank region, a bare spinner where content
   belongs, or a raw stack trace on screen is a finding.

**A question the surface cannot answer is left out of the checks**, never written as clean.

A finding that was on the screen before this change, on a part the change left alone, is a note in `extra[]`.

## Spec rules

Each rule in the part of `design/spec.md` a plan step's `Spec:` line points at for this screen holds. Read that
part in spec.md and check each rule from `getComputedStyle()` or a measurement. Keep, for every rule, the rule
as the spec writes it and the values you read, held or not: they go in the proof the rule's check cites. A
broken rule is a `fail` check and a bug.

**One question needs driving, and Step 5 owns it.** Content longer than the fixture — a long name, a long label,
a number with more digits — is the check most worth having, because a layout that survives seeded data and
breaks on a real customer's name breaks in production and not here. It is an attack, not a look, so it is driven
as a Step 5 probe under that step's rules, not from this file.

## What it produces

**The scenario's `visualMatch`**, in the shape `writing-the-report.md` gives:

1. **`baseline`, `build`, `width` and `fidelity`**, and in `reviews` one entry for each frame a reviewer read:
   its review file, the frame and the build picture it was compared with. `baseline` and `build` are the pair
   the report shows, and that pair's review is in the list.
2. **`differences`**: every difference of every review, graded.
3. **`checks`**, written for the report's reader, each one plain sentence about what the screen does:
   - **a `fail` for each defect**, its `saw` saying what the build shows in place of the design. Defects that
     are one fault share one check: one wrong colour on five buttons is one.
   - **a `warn` for each approved difference**, with its `approvedBy`.
   - **a `pass` for what lined up**, naming the frames the reviews compared and what they found the same. A
     `pass` names only a frame whose review is in `reviews`, and claims only what that review compared.
   - **a check for each guess**, **for each spec rule** and **for the screen's text sizes**, as the sections
     above say.
4. **Each check's proofs** as `writing-the-report.md`'s *Proofs* says: the frame that shows it, or a reading
   for a rule or a measurement the frame cannot show.

Then route what you found:

- **Every defect and every finding** is a bug. Step 5 films it from its own repro and it earns a `bugs[]` entry
  with its `reachedBy` and `origin`, like every other bug. Its scenario is a `FAILURE`.
- **Everything else** stays in the scenario's `visualMatch`.

**Done when** every frame the scenario reaches has a build picture in the state it draws, a pair, and a review
file beside the report, or is named in a gap; every difference of every review is in `differences` with its
grade and what the grade rests on; every defect has a `fail` check and a bug; every `pass` names only what a
review compared; and a screen nobody drew has been through its seven questions.

Where no driven scenario covers the plan rows a test proves, the test is the one source of the scenario planned
for it: `title` from the rows' `Scenario` cells, `given` from their `Given`, the steps from the test's code in
the order it runs them, the checks from their `Expected`, and each `result` from the runner's report.
