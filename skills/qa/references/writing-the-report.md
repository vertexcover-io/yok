# Writing the Proof Report

**Read this when:** reading or appending the ledger (Steps 0 to 6), setting a scenario's bar and writing it up
(Steps 2 to 5), completing the videos (Step 6), or writing the report (Step 7). The driving and capture craft is
in `driving-the-browser.md` and `driving-the-device.md`.

**Contents:**

- The verification folder
- The ledger line — `run-log.jsonl`
- The reader — Product and QA
- A scenario — one behaviour, written once
- Given, steps and checks
- Proofs — what a check cites
- Recordings — every video of the scenario
- The design check
- Grading — two tracks
- The report format
- Completion checklist — the report is done when all of these hold

## The verification folder

```
.yok/RUN/artifacts/verification/
├── proof-report.html                        the deliverable
├── run-log.jsonl                            the ledger (Step 0)
├── NN_SLUG.mp4                              one video per recording
├── NN_SLUG.EXT                              files the product produced: webhook bodies, downloads
├── screenshots/
│   └── NN_SLUG__SS_STEP.png                 every promoted frame, flat
└── design/                                  the design check: a screenshot, pair and capture result per
    └── design-check.json                    frame per device, a review per frame, and triage's result (Step 2b)

.yok/RUN/qa/routes/DEVICE/FRAME.json     the replayable route to each frame's state, kept across rounds
.yok/RUN/qa/saved-round.json             what the round's hand-off needs, saved before its first done (Step 9)
.yok/RUN/verify-staging/                 scratch; frames land here first, and Step 8 deletes it
```

- **Name every scenario `NN_SLUG` before capturing anything.** `NN` is its stable two-digit number in the
  order you will list them, and the scenario's `n` in the report; the slug is a phrase a QA would recognise.
  That prefix goes on every file the scenario produces.
- **Each later recording of a scenario adds a hyphen and one word naming it**, `NN_SLUG-NAME`, on its video and
  on every one of its frames.
- **A frame is `NN_SLUG__SS_STEP.png`** — prefix, double underscore, zero-padded step number from `01`, and
  what the frame shows. Step 6 groups a recording's frames on that `__`, so the slug carries single
  underscores only.
- **Report links are report-relative**: the report sits in `verification/`.

## The ledger line — `run-log.jsonl`

**A ledger line** — the shape Steps 2 to 6 append in:

```json
{"ts":"ISO8601","round":1,"commits":{"REPO_PATH":"SHA"},"requirements":["REQ_ID"],
 "scenario":{ the report's scenarios[] element verbatim },
 "gap":{ the report's gaps[] element, present only when verdict is NOT VERIFIED }}
```

- `scenario` is the finished write-up as it stands when the line is appended, the same object Step 7 drops
  into the report, written by the round that drove it.
- `verdict` is one of `SUCCESS`, `FAILURE`, `NOT VERIFIED` or `INVALID`.
- Each entry of `recordings` names the files that exist as the line is appended: its promoted frames, and its
  `video` from the moment there is one.
- A scenario gains a line each time it gains a recording, carrying the whole scenario again with that
  recording added and each check's result updated for it.

### Reading the ledger on a later round

1. **`round` is the input's `round`**, else one above the highest the file carries.
2. **Every scenario in the file keeps its `NN_SLUG`, requirement mapping and last verdict** from its last line.
3. **The docs still define the full requirement set**; *Scope* finds the ids no line claims.

**Once the re-drive set is derived, clear the old evidence of every scenario in it**: delete
`verification/screenshots/NN_*` and `verification/NN_*` for its number, so every frame, video and produced file
under that prefix is this round's.

## The reader — Product and QA

**The report is read by Product and QA people who have never seen the code.** They open it to learn what the
feature does for its user and whether that held. Every sentence the report shows them — a title, a `given` line,
a step, a check, a `reason`, a proof's `claim` and `found`, a bug's title and body — is written in **plain
language**:

- **Tell it from the user's side**: who does what, what they get, what stays saved.
- **Use the product's own words** for its screens, controls and messages, the way the user sees them, and everyday
  words for everything behind the screen.
- **Name each thing by its kind**: the kind of record, the kind of user, the kind of value. The ids, names and
  amounts the round happened to use belong to the proofs. Quote the product's own wording where that wording is
  the behaviour under test. A proof's `claim` states what its source showed.
- **Describe the application only.** How a recording was driven or filmed goes in that recording's `note`.
- **Keep the technical original out of the sentences**: a request, a response, a status code, a field name, an
  identifier, a command, a computed style, a measurement. Where a check rests on one that no frame shows, it is
  that check's reading, in its proof's `raw`. The code behind a bug or a gap goes in that entry's own fields.
- **Keep each line short**: one sentence, two where the second carries a fact the first cannot.

Read each sentence back as that reader: it makes sense on its own, with no developer beside them.

## A scenario — one behaviour, written once

**A scenario is one behaviour the docs describe.** Everything that proves that behaviour belongs to it: the take,
every replay of it on another device, the automated test that covers it, and every proof. A behaviour with its
own steps is a scenario of its own.

**`title` is a question that names the action and the exact outcome expected**: what the user does, and what
they get, see or are kept from, stated concretely enough that a reader knows the pass condition from the title
alone. The checks under it answer that question yes or no.

**Split a scenario into `parts[]` where its flow runs through stretches that each need the one before**: a
stretch moves to another product or service, or picks up after the product has worked in the background. Each
part is `{title, steps[], recordings[]}`: a title naming that stretch in a few words, the steps it covers, and
its own video. A scenario with parts carries its steps and recordings in them alone. **Flows that do not depend
on each other are separate scenarios.**

**Another device is a recording, never a part.** A replay on another device joins the part whose screens it
replays, labelled by the device, and its checks sit under that part's steps. A replay that crosses several parts
is filmed as one recording per part.

**`group` is the heading the report lists the scenario under** — `journey` for a primary journey, else the
broad heading for the kind of check it is — set when it is planned: sort the scenarios by the
kind of check each one is into a few broad sets, and name each set in a few plain words that could head a section
of any feature's report. A scenario the ledger carries keeps its `group`, and a new one joins a heading already
in use where its kind matches.

**`phone` is the phone replay a browser scenario owes**, set when it is planned: `replay` is `required` or
`not needed`, and `why` is the one line that settled it.

**`thirdParty` names the service whose own screen the scenario's checks are read on**, in plain words, on the
scenarios Step 2 gave one.

## Given, steps and checks

A scenario reads top to bottom: where it starts, then each thing the user does with what should be true once
they have. Its parts are written at two moments, in this order:

1. **Before driving, from the docs: `title`, `given`, and the text of every check.** The checks are the bar the
   run is graded against, set while the result is still unknown, listed in the order they will be proven.
2. **After the run that is the evidence: `steps`, and each check's `result`.** Place every check under the step
   that brings it about, in the order the run reached them, and every step in the part it belongs to.

**`given` is the setup, one fact a line**: who the user is, what data exists and what makes it matter, the
settings and permissions in force. Each line states something true before the user acts.

**A step is one thing the user does, and it exists because something is checked once it is done.** Write `when`
as one short sentence in the present tense, naming the control by its label on screen. Actions that lead up to the
checked moment fold into that step's sentence, so the steps summarise the journey the recording shows. A check
on the same screen on another device sits under the step that reached that screen. A check made on another
surface or on a file the product produced — a downloaded document, a stored record, the service the effect
landed on — gets a step of its own, saying what was opened or read.

**A check is one plain sentence saying what should be true**, with:

- **`req`** — the requirement ids this check proves, set with its text before driving. A spec check, one on a
  `design/spec.md` rule, carries the `SPEC:` row it proves, and a check on a bug no requirement names carries
  an empty list.
- **`result`** — `pass` where the run showed exactly that, `fail` where it showed something else. A check that
  held on one recording and broke on another is a `fail`.
- **`saw`** — on a `fail`, what was seen instead, in one sentence, naming the recording where it differs between
  them.
- **`note`** — one line the reader needs beside the check, where there is one.
- **`proofs`** — the ids of the proofs that show this check, as *Proofs* below says.

**A walk that stopped short** gives a result to every check it reached and leaves the rest without one. **A
scenario nothing could drive** carries its `given` and its steps with their checks, none with a result.

**`reason` belongs to a scenario graded `FAILURE`, `NOT VERIFIED` or `INVALID`**, kept to what the verdict turns
on: which check failed and what that means for the user, with the two facts *Bugs* asks of a `FAILURE`; what
blocked the walk and what would close it; or why the scenario does not apply.

Anything else the walk observed goes to the field that owns it: a divergence from the design to the design
check, a mechanism to the reading of the check it explains, and a remark that fits neither — or a mechanism
behind a check a frame proves — to `extra[]`.

## Proofs — what a check cites

A proof is what the reader opens under a check to see it hold. **Add a proof only where it has a source and
gives the reader confidence the check alone does not.** Choose it as a QA or product person would check the
claim themselves: by looking at the screen where the outcome shows.

- **A source.** A proof is a **picture**, the promoted frame that shows the check, or a **reading**, values read
  from a named witness: the datastore, the product's own API, a third-party service, a log, a file, the page's
  own measurements, the test runner. Every value in a reading is copied from its witness as the run read it.
- **Picture first, and alone.** **A check shown on screen cites the frame that shows it, and that frame is its
  whole proof.** The request behind the screen, the value stored under it and a measure of what the frame already
  shows are the same fact again, and stay out. **An effect that landed on a service with its own pages** — who
  made a change there, what was posted, what it now lists — **is shown on that service's page**, opened in its
  signed-in session and filmed as a step of the take, and that frame is its proof.
- **A reading only where no frame shows the check**: a request and its reply that no screen displays, a stored
  value no page shows, a log line, a value finer than a frame can show.

**One proof backs one check, from one source.** A second check resting on the same witness gets a proof of its
own, holding the values that check rests on. Every entry has these parts:

- **`id`** — a short id unique within the scenario, which the check it backs cites.
- **`label`** — two or three words naming the source. It is the pill the reader clicks.
- **`claim`** — what the source showed, as one short plain sentence. A proof that failed reads as the failure.
- **`holds`** — `true` where the source shows what the check says, `false` where it shows otherwise. A proof
  behind a `warn` that states the finding holds.
- **`image`** — on a picture: the frame's `src` from `recordings[]`. A picture taken outside the take is saved
  as `screenshots/NN_SLUG.NAME.png`.
- **`found`** — on a reading: why it counts, in one or two plain sentences. A witness that stands in for the
  real thing is named as a stand-in here.
- **`raw`** — on a reading: the values that let the reader trust it, **laid out to be read from top to bottom**
  in at most fifteen lines:
  1. a `#` line saying in plain words what was measured or asked;
  2. where the question is short enough to read at a glance — a request line, a rule as its source writes it —
     that line, under a one-word label where that helps;
  3. each value the check rests on, one a line, under a plain name, its text kept exactly as it arrived;
  4. a `→` line with the outcome.

  Keep a value only where the check rests on it. Redact secrets as `<redacted>`.

`artifacts[]` is for files **the product produced** — a webhook body it posted, a file it delivered, a document it
generated — each as `{label, href, note}`.

## Recordings — every video of the scenario

**One flow, one video.** Each part, or a scenario with no parts, has one video that runs from its first step to
the outcome its last check reads, across every product and service the user moves through, and **ends on the
final state the user sees**: where the product works on in the background, the video picks up when the result
arrives and shows it where the user reads it. `driving-the-browser.md` says how a take is filmed so.

`recordings[]` lists the videos of a part, or of a scenario with no parts, in the order they were made: the take,
then a replay on each other device. The report shows them as tabs beside the steps, with each one's frames folded
under it. Each entry:

- **`label`** — the name on its tab: the device, or the way it was driven.
- **`kind`** — how it was driven: a walkthrough by this skill, or an automated test.
- **`device`** and **`browser`** — what it ran on, as the session reported them. An emulated device says it is
  emulated.
- **`size`** — `phone` on a phone replay.
- **`thirdParty`** — on a take filmed in a third party's session, that service, in the scenario's own words.
- **`video`** — the file. The report reads its size, shape and length from the file itself.
- **`frames[]`** — `{src, label}` for each promoted frame of that recording, in order.
- **`note`** — one line about how this recording was made, where a reader needs it.
- **`motion`** — on a device walk's recording, a pass or fail for each screen change in its video, as the
  `motion-check` reference writes it: `{transitions[]}`, each `{at, from, to, result, saw}`, or `{skipped}`
  with the reason a recording made through screenshots or built from frames holds no motion. A failed
  transition is also a failed check under the step that led to it, so the reader meets it with the scenario.

Every video comes from one of three places:

- **Recorded.** A browser recording is its take, filmed by the round that drove it as `driving-the-browser.md`
  says, and a device recording is its walk, filmed as `driving-the-device.md` says. Step 6 checks that it plays, compresses it in place, and cuts any stretch where the picture stays still
  for over three seconds down to two. A take that followed the user across tabs or sessions was recorded in
  numbered files, which Step 6 joins into the one video, with a card saying the recording paused before each
  file recorded after a wait.
- **Recorded by the e2e runner.** A browser or device test's video is the one Step 5 saved beside the report.
  Step 6 checks and compresses it like a take.
- **Assembled.** A CLI test's terminal recording, and a browser or device recording whose recorder
  failed, gets its video built by ffmpeg from its promoted frames in `screenshots/`, grouped by the prefix before
  the `__`.

`SKILL.md`'s Step 6 carries the command, which reports one line per recording. **A `FAILED` line fails the
step**: a recording that does not play, a build ffmpeg could not finish, or a **stretched** frame, which the
script catches itself by comparing each source frame's aspect ratio with the crop window cropdetect found in the
video it built. The settings and the reasons for them live in the script.

### Completing the videos

The `report-media` script waits for any video still shrinking in the background, checks and compresses each
recorded video that was not shrunk yet, joins a take recorded in numbered files, with a card where the
recording paused through a wait, and builds a video from the frames of every recording that has none. Then:

1. **Read every line it prints.** Each recording gets `ok NN_SLUG.mp4 recorded`, `ok NN_SLUG.mp4 crop=…` for
   one it built, or `FAILED NN_SLUG — REASON`. A recording that does not play is filmed again, or its file is
   deleted so the script builds it from its frames. A recording with no `ok` line keeps `video` unset.
2. **Check the `crop` of every portrait recording the script built**: it reads as a portrait picture inside
   the bars. The canvas width on a portrait frame is a stretched frame and a failure.
3. **Append a ledger line per scenario the script built a video for**: the `.mp4` in that recording's `video`,
   every other field as the line it supersedes had it, `round` and `commits` copied across.

**Keep the frames** — they are the only machine-readable evidence, and a re-grade or second look needs the PNGs.
A recording whose video cannot be had keeps its frames and leaves `video` unset.

### A replay's recording

Update the scenario and append its ledger line: the replay joins the `recordings[]` of the part whose screens
it replays, a check that broke on it becomes a `fail` whose `saw` names that device, and a check only that
device can show sits under the step of that part that reached its screen. A flow whose steps differ on the
other device is a scenario of its own, with that one recording.

### An automated test's recording

**Step 5 runs the tests once with every recording on**: its JSON report written under
`.yok/RUN/verify-staging/`, the browser runner's video on, and `E2E_TERMINAL_DIR` set to
`.yok/RUN/verify-staging/terminal/`. The `tdd` skill's `hermetic-e2e` reference says how each one records.

**On a device, record its screen for the length of the run**, one recorder per device: on an iOS simulator
`xcrun simctl io DEVICE_UDID recordVideo --codec=h264 FILE`, started just before the run and ended with an
interrupt signal; on Android, `adb -s SERIAL shell screenrecord`, which stops after three minutes and is started again
until the run ends. Note the time each recorder starts. Then cut one video per test with ffmpeg, from the start
and end times the runner's report gives.

An e2e test joins the scenario whose behaviour it covers, by what it drives:

- **A browser test adds its video** as one more recording, saved beside the report as an `.mp4`.
- **A device test adds its cut** from each device's recording, one recording per device, saved the same way.
- **For either, take a frame out of the video** with ffmpeg at each moment a check rests on, read it, and promote it
  under the usual name into the recording's `frames[]`.
- **A CLI test adds its terminal recording**: its promoted frames, one per command in its transcript, `device`
  naming the terminal, `browser` unset, and a `note` saying the frames are drawn from the transcript the test's
  run wrote. Step 6 builds its video from them.
- **A test that drives neither, or a CLI test that wrote no transcript, adds its results alone.**

Its results grade the checks it asserts:

- **Grade each check the test asserts from the runner's report.** Where the test's recording shows the check,
  its frame is the proof; elsewhere the proof is a reading whose `raw` is the runner's own result line for the
  tests behind that check.
- **A failed test fails the checks it asserts**, with what the runner reported in `saw`.

Where no driven scenario covers the plan rows a test proves, the test is the one source of the scenario planned
for it: `title` from the rows' `Scenario` cells, `given` from their `Given`, the steps from the test's code in
the order it runs them, the checks from their `Expected`, and each `result` from the runner's report.

## The design check

**The design check is the report's own page, from the top-level `design` block**, and it is `design-check.json`
as the triage runner wrote it (`visual-verification.md`, *The triage runner*), copied whole: `round`, `fidelity`,
`frames[]`, `bugs[]`, `differs[]`, `approved[]`, `dropped[]` and `needsRule[]`, with one `frames[]` entry per frame per device.
The page shows one block per screen: each frame beside the screen as built on each device, at one scale,
labelled by its device and marked by its status, then what differs from the design on that screen with nothing broken, open: none of it was fixed, and the user says which of it to fix. Under the screens it lists
the differences somebody approved and the bugs that were dropped, each with its reason, folded. A frame's
`frame` is the plan's `design/` path, which the page shows from `../`; its `build` and `pair` are report-relative, under the device's folder, and
its `review` is the frame's one review, `design/FRAME.review.json`, shared by every device's entry. No scenario
carries a design check of its own: a screen no frame draws is read by the questions in `visual-verification.md`'s
*A screen nobody drew*, and a `design/spec.md` rule by its *Spec rules*, each as a check of the step that showed
the screen, in the shape *Given, steps and checks* gives.

**A frame passes on a review, never on a look.** A frame with no entry on a device the check covers, a reviewed
frame whose review is not beside the report, leaves out the device or shows another state on it, a `fix` difference whose id
no bug, no approval, no dropped bug and no open question covers on a device it shows on, or a frame not reached without the step
tried and what stopped it: the `design-coverage` verifier rejects the round, on every verdict, naming every such
fault in one pass.

## Grading — two tracks

Grade each scenario on two tracks; they answer different questions and flow to different places.

The **documented check** answers the question you were given: does the run show the behaviour the docs describe?
It is answered one check at a time, each `result` resting on what the run captured: an assert that settled
it, a frame, a reading. **The scenario's `verdict` follows from its checks**: `SUCCESS`
where every check passed, `FAILURE` where any failed.

The **open visual review** asks what's wrong regardless of what was asked for: alignment, contrast, clipping,
overlap, a broken empty state, copy issues. Run it on every scenario, including the ones that passed cleanly.
Treat `truncate` and `line-clamp` on a primary headline as a bug to justify. Anything real you find here is a
bug, and Step 4 owns it. Against the design, the design check (Step 2b) is the one pass; against the screen's
own coherence, `visual-verification.md`'s *A screen nobody drew*.

## The report format

**The scenarios come from `verification/run-log.jsonl`, last line per scenario, as the ledger holds them, listed
with the journeys first and then set by set, each set in number order.** On a
feature that has been through a fix round, most scenarios were driven by an earlier round's agent, and that line
is all there is of them. The line's `scenario` object is the `scenarios[]` element itself, so a carried-over
scenario is transcribed into the report, and the `requirements` beside it are what `coverage[]` maps to that
scenario. A carried-over `NOT VERIFIED` scenario's `gaps[]` entry comes from the line's `gap` object the same
way.

**Fill the JSON island of the copy Step 7 made — the `<script type="application/json" id="report-data">`
block — and leave the rest of the file as it is.** Its header comment is the field-by-field guide.

```json
{
  "title": "FEATURE",
  "scenarios": [
    {
      "n": "NN",
      "slug": "NN_SLUG",
      "short": "RAIL LABEL",
      "group": "journey",
      "title": "WHEN THE USER DOES THIS, DO THEY GET THIS EXACT OUTCOME?",
      "verdict": "SUCCESS",
      "url": "PATH?QUERY",
      "phone": { "replay": "required", "why": "THE ONE LINE THAT SETTLED IT" },
      "given": ["ONE FACT THE SCENARIO STARTS FROM"],
      "steps": [
        {
          "when": "WHAT THE USER DOES",
          "checks": [{ "text": "WHAT SHOULD BE TRUE", "req": ["REQ ID"], "result": "pass", "proofs": ["PROOF ID"] }]
        }
      ],
      "recordings": [
        {
          "label": "NAME ON THE CARD",
          "kind": "HOW IT WAS DRIVEN",
          "device": "WHAT IT RAN ON",
          "browser": "BROWSER",
          "video": "NN_SLUG.mp4",
          "frames": [{ "src": "screenshots/NN_SLUG__SS_STEP.png", "label": "WHAT THE FRAME SHOWS" }]
        }
      ],
      "proofs": [
        {
          "id": "PROOF ID",
          "label": "THE SCREEN IT SHOWS",
          "claim": "WHAT THE FRAME SHOWS",
          "holds": true,
          "image": "screenshots/NN_SLUG.NAME.png"
        },
        {
          "id": "ANOTHER PROOF ID",
          "label": "WHERE IT COMES FROM",
          "claim": "WHAT THE WITNESS SHOWED",
          "found": "WHY IT COUNTS",
          "holds": true,
          "raw": "THE VALUES THE CHECK RESTS ON, LAID OUT TO BE READ"
        }
      ]
    }
  ]
}
```

A scenario told in parts carries `"parts": [{ "title", "steps", "recordings" }]` in place of its `steps` and
`recordings`; the template's scaffold holds one.

**`url` is the path the scenario opened on** — the path with its query string and no host; the host goes in
the return. One path per scenario. **Redact what the query carries**: keep the parameters that select what was under test, write the
value of any auth or identity parameter as `<redacted>`, and record the path alone for a scenario reached
through a callback or a pre-signed URL. **On a device walk, `url` is the deep link the scenario opened, else the
screen path it reached** — the screen names from the app's root to the one under test, joined with `/` —
redacted the same way. A headless scenario's `url` is the request path it drove. A path a later step moved to
shows in the frame of that step; on a check with no frame, it sits in the `raw` of its reading.

When something fits none of the sections, put it in `extra[]` — `{heading, body, capture}`, all optional.

### Coverage and the derived verdict

`coverage[]` at the top level is the scope ledger: **one entry per requirement id the feature's docs list**,
reached or not, each `{req, scenario, verdict}`. The page does not show it: the verdict is read off it, and a
`NOT VERIFIED` row reaches the reader through its `gaps[]` entry. **A requirement whose only outcome is how a
screen looks** is graded by the design check: its `scenario` is `design`, and its verdict is `FAILURE` when a
frame of that screen has a bug, `NOT VERIFIED` when one was not reached, else `SUCCESS`.

**A row is graded by the checks that carry its id in `req`**, wherever they sit, and `scenario` names every
scenario holding one of them. The row is `FAILURE` when any of those checks failed, `NOT VERIFIED` when any
has no result or none exists, and `SUCCESS` when all of them passed. A check that failed fails only the ids it
carries, so the other ids in its scenario keep the verdict their own checks give. Every id in the docs has a
row.

**Every rule in `design/spec.md` is a requirement too.** When the run has a spec, read it top to bottom, whether
or not a plan step points at the part a rule sits in, and give each rule it states its own row, `req` set to
`SPEC:` followed by the rule in a few words. Its verdict comes from the spec check that covers it: `SUCCESS`
when that check passed, `FAILURE` when it failed. A rule no scenario reached is `NOT VERIFIED` with a `gaps[]`
entry, and a rule that does not apply to this build is `INVALID` with why. The spec has no fixed format, so read
rules as the spec writes them: a sentence, a bullet or a table row each count.

**`verdict` is derived from `coverage[]` and `design`:** any scenario `FAILURE` or any design bug → `FAIL`;
else any requirement `NOT VERIFIED` or any frame not reached → `PARTIAL`; an all-covered, all-`SUCCESS` round
with every frame matching is `PASS`. **An item of `design.needsRule` changes no verdict**: the page lists them under
*Open questions* and writes the count beside the verdict. Compute it once every id has its row and write what it says.

### Bugs

`bugs[]` at the top level is **bugs in the application** — defects that will bite a user or a developer. Each
entry is `{severity, origin, reachedBy, scenario, title, body}`:

- **`scenario`** is the `n` of the scenario that reproduces it — the Step 4 walk you filmed for this bug. It
  carries the reader to the failed check, what was seen and the recording, so the entry leaves those to it.
- **`reachedBy`** is one sentence: the actor who reached it and the surface they used. An entry with no actor to
  name goes to `extra[]` as a note on what the feature trusts.
- **`origin`** is `introduced here`, `pre-existing` or `pre-existing, worsened here`, as `git blame` or the diff
  settled it; `body` says which commit or hunk settled it.
- **`severity`** is `blocker`, `major` or `minor`, and `body` says why that rung and not the one above.
- **`body`** is a report a maintainer could act on without asking a question: what it is, and the repro.

`bugs[]` carries what is still broken as the report is written, most consequential first; a bug a fix round
closed leaves a passing scenario and no entry. A `FAILURE` scenario states `reachedBy` and `origin` in its
`reason`, one sentence each. **A design bug** is an entry like any other, with no `scenario`: its `title` is
the bug's `summary` from `design`, its `body` names the frames and the route that shows them, and `reachedBy`
is the user on that screen. With no bugs, `bugs` is empty.

What this run could not reach goes in `gaps[]` — one entry per `NOT VERIFIED` scenario, every field filled:
`{scenario, req, mechanism, attempted, wouldClose}`. `mechanism` is the cause Step 4 made you read the blocking
path for: the line, condition, credential or absent datum. `attempted` lists the distinct approaches you ran.
`wouldClose` is the concrete thing a human or a later run can supply. **A frame not reached** is a gap whose
`scenario` is `design`, whose `req` is the frame's `design/` path and whose `mechanism` is the step tried and
what stopped it. Each requirement, and each frame, appears in one gap: a scenario that left two requirements
unproven gives two entries, and two causes behind one requirement share its one `mechanism`. The stage's
output repeats each gap with those three fields, and each bug once by its `id`.

Your infrastructure adventures, the data you could not find, and the workaround that got the stack up go in
the return.

## Completion checklist — the report is done when all of these hold

**Inlining the media**: the `report-media` script with `--inline` writes every video, frame, design pair and file
the report names into the report itself, screens as smaller copies while the files on disk keep their size.

- The JSON island parses, and the file opens in a browser showing every scenario — open it and look.
- `coverage[]` has a row for every requirement id the docs list, each graded by the checks that carry its id,
  and `verdict` is what the derivation rule computes from it. Grep the docs for their id pattern and diff that
  set against `coverage[]`.
- Every check names in `req` the requirement ids it proves, proves behaviour this change touches or a
  requirement names, and is the only check in the report that proves it.
- When the run has `design/spec.md`, `coverage[]` has a `SPEC:` row for every rule it states.
- Every scenario has a stable `n`, its `group`, a `title` that asks whether the user's action gets the exact
  outcome expected, a `given` list, and steps that each carry a `when` and at least one check.
- Every scenario with `parts[]` splits only where a stretch needs the one before it, each part titled, holding
  its steps and its own video; flows with no dependency between them are scenarios of their own.
- Every check of a driven scenario has a `result`, every failed check a `saw`, and each scenario's `verdict`
  is what its checks give: `SUCCESS` with every check passed, `FAILURE` with any failed.
- Every scenario graded other than `SUCCESS` has a `reason`. One you could not verify is `NOT VERIFIED` with
  what would close it; one that turned out not to apply is `INVALID` with why. Each keeps its place in the
  report.
- Every sentence the report shows reads to a Product or QA person with no developer beside them: told from the
  user's side, in the product's own words, naming things by their kind, with no technical original in it.
- `title`, `given`, every `when` and every check describe the application and the user alone.
- Every recording is in the `recordings[]` of its part, or of its scenario, with its `label`, `kind`, `device`
  and, on a browser, `browser`; every replay on another device sits in the part whose screens it replays, and
  every automated test with the scenario whose behaviour it shows.
- Every video runs from its first step to the final state the user sees, the result of background work
  included.
- Every executed e2e test the plan names is covered by a scenario of the report.
- Every scenario with a browser recording carries its `phone`, and each `required` one that was driven has a
  recording whose `size` is `phone`.
- Every scenario with a `thirdParty` that was driven has a take filmed on that service's own screen, whose
  `thirdParty` names it; one that is `NOT VERIFIED` leaves every check without a result.
- The steps a recording shows read as a summary of it: play the video with those steps beside it.
- Every frame a recording lists is a moment of its video.
- Every check shown on screen cites the frame that shows it and no reading, and every effect on a service with
  its own pages cites a frame of that page.
- Every proof is a picture or a reading from a named source, gives the reader confidence its check alone does
  not, and is cited by the one check it backs.
- Every reading's `raw` holds only the values its check rests on, in fifteen lines or fewer.
- Every side-effect scenario carries the receipt Step 3 names for its sink, or is `NOT VERIFIED` with that sink
  named.
- Every device walk recording with a recorded video carries its `motion`, each transition `pass` or `fail`, or
  `skipped` with its reason, and every failed transition is a `fail` check citing its contact sheet.
- `design` is `design-check.json` copied whole: every frame the plan builds has its entry on every device,
  reviewed with its pair and review beside the report or not reached with the step tried and what stopped it; every design bug
  is in `bugs[]` and in the stage's output; what differs is listed once per screen in `differs` and nowhere else; and every
  spec rule a step cites, and every screen no frame draws, is covered by a check of the step that showed it.
- Every scenario that drove a page or a request carries its `url` as *The report format* shapes it.
- Every `url` shows `<redacted>` for the value of an auth or identity parameter, and a path reached through a
  callback or a pre-signed URL carries no query.
- Every `NOT VERIFIED` scenario has a `gaps[]` entry whose `mechanism` names a line, condition, credential or
  absent datum, with `attempted` listing distinct approaches and `wouldClose` naming the concrete unblock.
- Every `bugs[]` entry carries a `reachedBy` naming a real actor and the surface they used and an `origin`
  settled by `git blame` or the diff; one from a scenario carries the `n` of a scenario that exists and
  carries the failed check the entry leans on, and a design bug carries the frames that show it instead.
- Every path is report-relative, and every file named in `artifacts[]` exists beside the report under its
  scenario's prefix.
- The `report-media` script with `--inline` ran after the last edit to the report and printed `ok` for every
  file it names.
- Things this skill genuinely cannot reach are scenarios too, marked `NOT VERIFIED`.
- The plain sequential `n` values are the only identifiers a reader meets, and each thing is said once.
