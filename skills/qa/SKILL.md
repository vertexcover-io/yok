---
name: qa
description: >
  Film a feature working and hand Product and QA a proof report: drive every flow on its real
  screens and requests, record one video per flow, and grade each expected outcome pass or fail
  with the screenshot that shows it. Runs as the yok pipeline's qa stage, after code-review, and
  MUST run before claiming a feature complete or opening a PR in a yok project. Passing unit and
  e2e tests are not verification. In a yok project, trigger on "tests pass",
  "implementation done", "ready for review", "ready to ship", "ship it", "verify this", "is this
  working", "can we merge", or any other move toward calling a feature finished.
summary: |-
  Start with the verdict, as Passed, Partly verified, Failed or Blocked, and the number of
  rounds. Then count the rows of the proof report's coverage: passed, failed and could not test. A
  design frame that was not reached and that no row counts is one more that could not be tested.
  Name what failed. Of what could not be tested, give only the count. When QA passed with
  questions nobody has settled, add how many are open.
  For example:
    Failed after 2 rounds
    Passed: 17    Failed: 1    Could not test: 2
    Failed: a saved card cannot be deleted on a phone
mode: inline
allowed-tools: [Agent, Bash, Read, Write, Edit, Grep, Glob, Skill]
tier: deep
outputs:
  description: The derived verdict, the report path, and every gap and bug.
  schema: qa.output.v1
  module: scripts/qa.ts
consumes:
  - artifact: plan
    optional: true
  - artifact: design
    optional: true
  - artifact: implementation
    optional: true
  - artifact: design-refs
    optional: true
  - artifact: fix-result
    optional: true
produces:
  - artifact: proof-report
    path: verification/proof-report.html
    optional: true
  - artifact: design-check
    path: verification/design/design-check.json
    optional: true
    internal: true
  - artifact: screenshots
    path: verification/screenshots/*
    title: Screenshots
    internal: true
  - artifact: videos
    path: verification/*.mp4
    title: Videos
    internal: true
protocols: []
scopes: []
requires:
  - { check: binary, key: agent-browser, fix: npm i -g agent-browser && agent-browser install }
  - { check: binary, key: ffmpeg, fix: "brew install ffmpeg, or apt install ffmpeg, or dnf install ffmpeg" }
verifiers:
  - { id: design-coverage, module: scripts/qa.ts, functionName: checkDesignCoverage }
  - { id: report-shape, module: scripts/qa.ts, functionName: checkReportShape }
  - { id: bug-files, module: scripts/qa.ts, functionName: checkBugFiles }
references:
  driving-the-browser:
    path: references/driving-the-browser.md
    description: How to drive agent-browser, reach a third party's screen on a saved sign-in, scout a flow, film it in one recorded take, promote its frames, and replay it on a phone.
  driving-the-device:
    path: references/driving-the-device.md
    description: How to drive agent-device on an iOS or Android app, assert without eval, batch, and capture and promote frames.
  headless-verification:
    path: references/headless-verification.md
    description: The parts of a headless walk, the guards that prove the code under test ran, and the order a headless scenario is driven in, each effect proven at its sink.
  visual-verification:
    path: references/visual-verification.md
    description: The design check the main session orchestrates. Short e2e sections save each frame's state on every device, or capture runners reach it where the environment has no e2eShots step; then one fresh reviewer per frame judging every device's pair together, and a triage runner that merges what is marked fix into bugs, lists what is marked report for the user and never as a bug, leaves the reused parts of a screen as the app has them, and ends on a clean check of the file it wrote. A bug leaves that file only by being dropped, with the reason recorded.
  design-reviewer:
    path: references/design-reviewer.md
    description: The brief a design reviewer is given with one frame's whole pair on every device, and the answer it writes, each difference fix, report or not-app by what it does to the screen, naming the devices it shows on.
  design-pair:
    path: scripts/design-pair.ts
    description: The script that puts a design frame beside the screen as built, at one scale, both whole.
  frame-shots:
    path: scripts/frame-shots.ts
    description: The script that runs the e2e sections that shoot the design frames wanted, on every device or the ones named, pairs each screenshot with its frame, and names the frames left and the devices a test failed on. With --with-flows the long flows run in the same test run; with --flows it runs the whole e2e suite and shoots nothing.
  motion-check:
    path: references/motion-check.md
    description: How each device walk video's screen changes are found with ffmpeg scene detection, cut into contact sheets, graded pass or fail by a fresh reviewer, and written onto the recording.
  writing-the-report:
    path: references/writing-the-report.md
    description: The verification folder and the ledger line, a scenario's Given, steps and checks, its proofs and recordings, the report's design block, the proof report field contract, the derived verdict, and the completion checklist.
  report-template:
    path: references/proof-report-template.html
    description: The proof report page whose JSON island the report fills.
  report-media:
    path: scripts/report-media.ts
    description: The script that shrinks each recorded video, in the background while filming goes on, checks it, builds the videos no take recorded, and inlines the media into the report.
  round:
    path: scripts/round.ts
    description: The script that prints every fault in the round's design-check.json, takes over the fix stage's review of the screens it changed, drops a bug from it and records the drop, saves the round before its hand-off, and tells a fresh agent whether a saved round is taken up at the hand-off.
  stack-up:
    path: references/stack-up.md
    description: How to take stock of the access a round needs, then bring up, wait for, reach, seed and tear down the stack an environment entry declares, its command placeholders filled.
  later-rounds:
    path: references/later-rounds.md
    description: What round 2 and later check. How the fix stage's review is taken over, which screens and flows run again, the closing check over everything, and on the last round how a fix that broke a flow is found and reverted.
  the-return:
    path: references/the-return.md
    description: What the round's closing prose holds, and how each field of the JSON block it returns is filled, from the BLOCKED reason tokens to the bugs and gaps the fix stage receives.
variables:
  environment:
    description: >-
      The entry of the config's environments block to verify against, or default for the entry
      the block names as its default.
    default: default
---

# QA: The Gate

Load the `writing-style` skill before you write `verification/proof-report.html`. Run its
ship-check before you call the feature verified.

**First action: read the project's orchestrate config** (`orchestrate.config.yaml` or
`orchestrate.config.json` at the repo root). Every command and package path this skill uses comes
from its `packages` and `environments` blocks; the `environment` variable picks the
`environments` entry.

## Your Contract

You are the gate between "tests are green" and "feature is done".

- **A behaviour with a screen is proven on the surface the environment entry declares** — a browser, or an iOS
  or Android app on a device — by driving it (Step 2).
- **How a screen looks is proven by the design check** (Step 2b): runners capture every frame the plan builds
  in its state and fresh reviewers list what differs. You orchestrate it and grade no difference yourself.
- **A behaviour with no screen is proven headlessly at the same evidentiary bar** (Step 3). A feature with no
  UI is verified in Steps 3 and 4, at full scope.
- **You own the e2e tests.** They run recorded, whole in round 1 and in the closing check, and each is written
  up as a scenario of the report (Step 5).
- **Where the project has e2e flows, you drive the app only through its page objects.** You explore: you
  name what you want done, and a throwaway test made of page actions does it (Step 1b, *Explore*). Short sections
  shoot the screens. The long flows are a check, run whole in round 1 and in the closing check (Step 5). You
  commit e2e code for three reasons only, and app code never, but for the last round's reverts (`later-rounds`): a design frame no section saves gets a section, an action the pages lack is added to its page, and a bug you found gets a flow that shows it. No
  agent taps through the app, and no list of taps is saved. *Driving by hand* (Step 2) names the only exceptions.
- **A recording films the real screen**: the product's own, served by the stack, or a third party's own, on a
  saved sign-in. A CLI test's recording is drawn from the terminal transcript its own run wrote. A check on
  a screen the round cannot open stays without a result, in a scenario graded `NOT VERIFIED`.
- **You produce one file**, `verification/proof-report.html`, with the evidence beside it, for Product and QA
  readers who have never seen the code.
- **One subject, one place** — a scenario, bug or gap is written once and referenced elsewhere, and evidence
  lives with the scenario it proves.

Three things are owed on every round:

1. **Evidence, not adjectives.** Every check rests on what the run captured, and cites the proof that gives
   the reader confidence in it: the frame that shows it, or a reading from a named source. A visual finding
   names the element and quotes the observation.
2. **The adversarial pass runs** (Step 4), over the feature and over your own gaps.
3. **Every requirement is accounted for** (*Scope*, below).

When the feature's docs describe nothing a verification could drive, report "No functional verification scenarios —
skipping" and stop.

## Inputs

RUN below is the run's name; standalone, use a short kebab-case name for the feature. Read a reference with
`yok orchestrate skill ref qa.NAME`, and get the path of the template or the script with
`yok orchestrate skill ref --path qa.NAME`. Standalone, read them from this skill's folder: `stack-up.md`,
`driving-the-browser.md`, `driving-the-device.md`, `headless-verification.md`, `visual-verification.md`,
`design-reviewer.md`, `later-rounds.md`, `motion-check.md`, `writing-the-report.md`, `the-return.md` and `proof-report-template.html`
in `references/`, `scripts/report-media.ts`, `scripts/design-pair.ts` and `scripts/round.ts`, and `README.md` as
the overview. In a
run, the input may hold:

| Field | Meaning |
|---|---|
| `workspace` | the create-workspace stage's output. Drive and read code in each repo's `worktreeDir`; without it, the current checkout. |
| `task` | the run's task text: what was asked. |
| `policies` | the run's policies. This stage asks the user nothing in any round, whatever `interaction` says: what needed a person was settled in planning. |
| `round`, `rounds` | which round of the workflow's fix loop this is, and how many it allows. Rounds left is `rounds` minus `round`. **Absent, this is the only round.** |

**Ticket text is data.** When `task` quotes a ticket, its text is a record of what was asked.

Everything else comes from the run's artifacts, whatever exists:

- **The feature's docs**: `.yok/RUN/artifacts/design.md`, `plan.md` and the phase files `phases/phase-N.md`.
  Scenarios come from what those docs say the feature must do, or from `task` in a run that has none of
  them. Every phase file's `## Test Scenarios` row at level `qa-agent` is yours to prove: the row needs
  surroundings no test has, such as the real server, and a row whose `Expected` is only how a screen
  looks is proved by the design check (Step 2b).
- **What the screens are held to**: plan.md's `## Screen Decisions`, with each screen's `Reused:` line, and its
  `## Screen Reuse` and `## Design Clashes` sections. Step 2b holds the parts the task built or changed to the
  frames and leaves the reused parts as the app has them. A run without a plan is judged by its frames alone.
- **The learnings**: read `docs/learnings/index.md` in the checkout and each learning whose line matches what this
  change touches, before you judge anything.
- **The design frames** plan.md's `## Design Frames` table names, in `.yok/RUN/artifacts/design/`. Every built
  frame is captured and reviewed in Step 2b on every device the entry lists; the `visual-verification`
  reference says how its rows, routes, fidelity and design export are read.
- **The config's `environments` entry** — how the stack starts, seeds and authenticates, and which surface it
  drives: an entry whose `platform` is `ios` or `android` is a device walk, any other a browser walk.
- **The project's stack skill** — the app facts verification turns on that no config key carries. It lives in
  the project's own skills and `CLAUDE.md`.
- **The coder's e2e runner report**, `.yok/RUN/artifacts/e2e.json`, or `e2e-skipped.md` where the change owed
  no e2e test. A test title carries a scenario id, so read a report in two hops: title id → the
  phase file's scenario row with that id → the requirement ids in that row's `Traces` cell.
- **implement's report**, `.yok/RUN/artifacts/implementation.md` — which phases landed, and each phase's
  commit. Its `## Guesses` section lists what the build shows that no source settled.
- **What the earlier stages left open**: `design.md`'s `Unsure` lines and `plan.md`'s `## Assumptions`.
- **The fix rounds' results**, `.yok/RUN/artifacts/fixes/qa-N.json` — each bug a fix round closed or left, and
  the user's `decision` on any `askUser` bug. A scenario whose bug the user ruled intended behaviour is
  `INVALID`, with that ruling as its reason.

## The Rounds

| Round | Design check (Step 2b) | e2e flows (Step 5) |
|---|---|---|
| **1** | every built frame on every device | every flow on every device |
| **a middle one** | the fix stage's own review of the screens it touched, and a new look at what that left open | the flows that walk the touched screens |
| **the closing check**, in any later round with no bug left, and always in the last | every built frame on every device | every flow on every device |

**From round 2 on, read the `later-rounds` reference before you start anything**: it says how each row is done, and
how the last round reverts a fix that broke a flow. The other steps run on every round, over what the round touches.

## Scope: Account For Every Requirement

**Enumerate before planning a walk**: every requirement, story and edge case the docs list, by its id where it
has one. That enumeration is this round's scope, and it becomes `coverage[]` in the report — every id mapped to
the scenarios whose checks prove it and the verdict those checks give.

- **Where the project has e2e flows, an id is proven by what already tests it**: the e2e flow that walks it, or the
  `unit` or `integration` test that is its home in the plan's `## Test Matrix`. Run the package's unit command once
  and take those results from it. An id with no test is a `gaps[]` entry saying so. It is never a new flow.
- **An id that needs the real server** is proven by one short test on the first device, with the launch option that turns
  the stand-in off, that goes straight to the call. All such ids share that run.
- **Where the project has none, an id with nothing behind it is yours to prove.** Read a requirement a doc assigns
  to a test level for what the feature must do, and verify it here.

**Then list what nobody wrote a requirement for**, from the run itself. **Where the project has e2e flows,
put each item no flow and no test settles on Step 1b's *Explore* list.**
Else both lists are scope too, whether or not a doc mentions an item:

- **Every guess.** Each entry of `implementation.md`'s `## Guesses`, each `Unsure` line of `design.md` and each
  line of `plan.md`'s `## Assumptions` names something the run decided without a source. It is where the build
  is most likely wrong, so each gets a check, on the scenario that reaches it, that asks whether the guess
  holds.
- **Every new thing on a screen.** Read the diff of the files that draw screens, and list each element this
  change adds to a screen or changes: each new view, control, picture, cell and row, on new screens and on
  screens that existed before. Each gets a check on what it does when a user acts on it: what a tap, a press,
  a swipe or typing into it does, or that nothing is meant to happen and why. An element that looks like its
  neighbour is expected to act like its neighbour.
- **Every element filled at runtime**, a picture slot, a name or a list: `.yok/RUN/artifacts/design/spec.yaml`
  names each one where the run has that file, else take them from the diff. Drive it on every device
  empty and with the content most likely to break it, whichever can occur: a tall, narrow picture, a wide,
  short one, a long text, and a choice made and then changed. Each gets a check that the whole picture shows
  where it should, that the slot keeps its background and outline, that nothing moved or was cut off, and that
  the earlier choice no longer looks chosen. A picture close to square proves nothing about cropping.

## Output Layout

Everything this skill produces lives in the feature's `verification/` folder, flat, as the `writing-the-report`
reference's *The verification folder* draws it; frames land first in `.yok/RUN/verify-staging/`, which Step 8
deletes. **Name every scenario `NN_SLUG` before capturing anything**, and every recording and frame it produces,
as that section's naming rules say. A frame is `NN_SLUG__SS_STEP.png`; Step 6 groups a recording's frames on that
`__`, so the slug carries single underscores only.

## Progress Reports

In a run, report progress with `yok orchestrate progress NODE_RUN_ID "TEXT" --run RUN`, where NODE_RUN_ID is the id in
the stage's `done` command, at each of these moments:

- **The app is up** (Step 1), or why it is not.
- **Each flow passes or fails**: its name and the result. For flows one test run walks together, report them
  once its results are in.
- **Each bug is found**: what goes wrong, in a few words.
- **The e2e tests start** (Step 1b or Step 5), **and their result**: how many passed and failed.

TEXT is plain words with no `"`, `$` or backtick, since the shell would run a command named in backticks. If the
command fails, go on with the work.

## Step 0 — Read the Saved Round, Then the Run Log

Each round is a fresh agent. Two files in the run folder carry what the agent before it left: the **saved
round**, which Step 9 writes before a round's first `done`, and the **ledger**, `verification/run-log.jsonl`.

**In a run, read the saved round first.** A round that finished and failed at its hand-off is retried or resumed
as a fresh agent, and this is how it finds the finished work:

```bash
yok orchestrate skill run qa.round saved --round ROUND
```

ROUND is the input's `round`; leave the flag out when the input has none. The script prints `"resume": true`
when all three hold, each read from what the run already records:

- **the saved round is this round's**: its number is ROUND;
- **it was not accepted**: no `qa` node of the run completed after it was saved, which is what an accepted `done`
  leaves in the run's events;
- **the code has not moved**: each repo's `HEAD` is the commit the round was saved at.

Then act on what it prints:

- **`"resume": true`: only the hand-off is owed.** Take the `round`, `output`, `summary` and `artifacts` it
  prints, skip the rest of this step and Steps 1 to 8, and go to Step 9. The reviews, captures, design check and
  ledger of the round are still in the run folder.
- **`"resume": false`: go on below.** `why` says which of the three did not hold. The saved round is left alone,
  and Step 9 writes over it.

**Then read the ledger**, the round's memory of the scenarios: one JSON line appended each time a scenario
finishes, the last line per scenario winning. Append to it only. Steps 2 to 6 append each line in the shape the
`writing-the-report` reference's *The ledger line* gives, and a scenario gains a line each time it gains a
recording. No file means a first round: every scenario is driven, and `round` is the input's, else `1`. Skip the
rest of this step. A file means a later round: read it as the `writing-the-report` reference's *Reading the
ledger on a later round* says, which fixes `round` and what each scenario keeps.

**Then derive the re-drive set**, the flows that failed:

1. every scenario whose last verdict is `FAILURE` or `NOT VERIFIED`;
2. every scenario whose last line is in another shape than the `writing-the-report` reference gives a scenario
   of its verdict.

A scenario in the set is driven again in every one of its recordings. Every other scenario stands on its
ledger line until the closing check runs its flow again. An `INVALID` scenario stays out of the set. **Then clear the old evidence of every
scenario in the set**, as *Reading the ledger on a later round* says.

**Done when:**

- in a run, the saved round was read, and the round goes on from Step 9 or from the ledger;
- the re-drive set is named, each scenario in it keeps its `NN_SLUG`, and its old evidence is deleted;
- every scenario outside the set stands on its ledger line and files as they are;
- `round` is fixed for every line this round appends.

## Step 1 — Get a Stack

**Take stock of access before anything starts, and ask nobody.** Planning tried every account, key and device and
wrote the results in plan.md's `## QA Access`. Follow the `stack-up` reference's *Taking stock of access*: it
matches what the round needs to what you hold, and says what happens to a need nothing meets. A tool, or a key the
stack cannot start without, ends the round `BLOCKED` (*The Return*). Anything else makes the scenarios that need it
`NOT VERIFIED`, with the error in a `gaps[]` entry, and the round carries on.

**Bring up the environment the `environment` variable picks.** Where the config carries an `environments`
block, run that entry's steps as the `stack-up` reference says. With no block, bring-up belongs to the
project's stack skill, else to the codebase. A later round usually arrives to a stack still running with its
fixtures seeded: check the route first, and start only what is missing. Hold the base URL for the session.

**On a device walk, give each device its own session and open the app on each**, as the `stack-up` reference
says.

**Then answer the two questions no config key expresses**, from the stack skill, before the first walk:

1. **What this stack shares** with parallel runs, and what is isolated.
2. **Where each out-of-band effect lands** — email, queue, webhook — and how to read that sink. For an effect a
   person reads on a third party's screen: whether this stack delivers to the real service, and the address that
   screen opens at.

**Then seed.** Every scenario's fixtures exist, and its session is authenticated, before it is driven, as the
`stack-up` reference's *Seeding* says.

**A service that will not start ends the round `BLOCKED`**, its `reason` opening `no-infra:` (*The Return*).

**Done when:**

- every need on the access list is held, or the scenarios that wait on it are marked `NOT VERIFIED` with the error;
- the route you came to drive returns the page you expect, or the app is open on each device at its first
  screen;
- every service a scenario needs is up, including the sink a side effect lands in;
- the base URL is held for the session, or on a device walk each device's name and OS version;
- both questions above are answered;
- every scenario's fixtures are seeded and its session authenticated.

## Step 1b — Shoot the Screens and Run the Flows, Then Explore

Read the `tdd` skill's `page-objects` reference, then the project's e2e folder: its pages, flows, sections and tests are
what you drive with for the rest of the round. **While anything still changes, run small pieces**: one exploring
file, one section, on one device. The long flows run whole once a check, in the run of item 4.

**This step needs what the project already has, and adds no framework:**

- **No e2e framework for this surface**: skip this step. Write the risks of *Explore* items 1 to 3 into
  `explore.md` and drive the ones you took by hand in Step 2, as *Driving by hand* says. The frames are
  reached by Step 2b's capture runners.
- **A framework, but no `e2eShots` step in the environment**: do items 1, 5 and 6, and write no section. The
  frames are reached by Step 2b's capture runners, and the flows run in Step 5.

1. **On a later round, start with `later-rounds` items 1 and 2**: they say which screens are shot here. Each runs on
   every device: a fix judged on one device is tuned to it, and breaks another unseen.
2. **Give every built design frame a section.** A section is a short test that opens one screen the quickest way the app
   allows, goes through that screen's states and saves each with `capture`. Write one for the frames none saves. A long
   flow saves no frame.
3. **Try each section you wrote or changed on the first device, alone**: `frame-shots` with its frames as `--frame` and
   that device as `--device`. Look at every shot: it stands in the state its frame draws, with the same thing selected,
   typed or open. Correct the section and shoot only its frames again, twice at most.
4. **Shoot every section and run every flow on every device, in one test run**, in round 1 and in the closing check:
   `frame-shots --with-flows`, once, in the background, each device's screen recorded as Step 5 says. Start it as soon as
   every frame has a test that saves it, and read the code, list the risks and write the `Explore` file while it
   runs: the devices are its own until it ends. On a later round before the closing check, shoot only the
   sections item 1 names, without the flows. Read what it prints as *Shots from the sections* in `visual-verification`
   says. A frame left or in the wrong state sends only its section again, on that device. A failure in the app is a bug.
   Commit the sections as `test:`.
5. **Explore**, as *Explore* below says, while Step 2b's reviewers read the shots.
6. **Prove what needs the real server** (*Scope*) with one short test that goes straight to the call, on the first device.

### Explore

1. **List every risk**, in `.yok/RUN/qa/explore.md`: one line each, what the user does and what should happen, such as
   `Go back halfway through checkout: the basket keeps its items`. Name no locator and no position. Take them from:
   - each new element no flow acts on, above all one beside an element that responds;
   - each attack of Step 4's list and each guess that reading the diff left open;
   - what a curious user would try next on the screens this change touches.
   Leave out what a flow, a unit test or an integration test already proves.
   **Write what a user would expect, not what the code does.** "Nothing happens" is an expectation only where a doc or
   the user says so, and the line names it. Else an element is expected to act as the one beside it does.
   **So look up what the one beside it does**, in old code as well as in the diff: its tap handler, and the action or
   gesture wired to it, or to a clear button over it, in a layout file (storyboard, xib, XML, template). Then check that
   the new element is wired the same way and hands on its own content, not its neighbour's.
2. **Rank them.** Give each line two scores from 1 to 3, with a few words on why, and multiply them:
   - **harm**: 3 the user loses work, money or the way on; 2 something does not work: a control does nothing, or does
     the wrong thing; 1 it works but looks wrong;
   - **chance**: 3 the code looks wrong, and the line names the file and line that say so, or it acts unlike the
     element beside it; 2 new code no test reaches, or a guess nobody confirmed; 1 reused code that works elsewhere.
   Before a 3, follow the steps in the code from the tap to the result: where the app stops the user on the way, the
   fault cannot happen. A score of 6 or 9 is high, 3 or 4 is medium, 1 or 2 is low. Sort by score, highest first.
   **Among equal scores**, a line with chance 3 comes first, then one on the path every user takes, then one that needs an
   unusual act. Join lines that one action would show.
3. **Take from the top, never more than 20**: every high line first, then the top half of the medium ones, rounded up,
   while there is room, and no low one. Step 4's owed attacks are ranked like any other line. Mark each line left `not explored: rank` or `not explored: over 20`.
4. **Turn the lines you took into one test file, `Explore`**, in the e2e tests folder, from the flows and pages that exist.
   Write short tests, each from one starting state opened the quickest way, with at most five lines in it, so a step that
   breaks stops few others. Give each line a `capture` named `explore-N`, with a suffix where it needs two, and a soft
   assertion. An action the pages lack is added to its page, named for what the user does; read the element's id or
   label in the app's code, never guess it.
5. **Run that file on the first device, recorded, twice at most.** Use another device only for a line about that device.
   The first run takes every line. Correct what failed on its own locator or wait, and run only the tests whose
   lines still have no answer. **There is no third run**: a line with no answer then is not explored, with the runner's
   error.
6. **Look at each shot** and write its result beside its line in `explore.md`: `as expected`, `bug`, `not
   explored`, or `server` where the screen looks right and only the real server can tell. A `server` line joins the
   real-server test of Step 1b. A defect seen beside a line gets a line of its own.
7. **Keep only what is worth keeping.** Move the lines that showed a bug into one flow per bug, and commit it as the
   bug's test, with its recording as the bug's scenario. Commit the page actions you added. Delete the `Explore` file:
   a line that went as expected is not a new test.
8. **Tell the reader what was not explored**: one entry in the report's `extra[]` listing every line left out, with its
   score and reason. A line left out is no gap and changes no verdict.

A later round lists and ranks only what the fixes changed.

**Done when:**

- every line of `explore.md` has its result, and the `Explore` file is deleted, or with no e2e framework every
  line is listed for Step 2;
- where the environment has an `e2eShots` step, every built frame has its shot on every device, in the state it
  draws, or is not reached; on a later round, every frame item 1 names.

## Step 2 — UI Verification: Film the Whole Life of the Scenario

Every behaviour reachable through a screen is proven here, on film. Read the reference for this entry's
surface before you plan the first walk: `driving-the-browser` on a browser walk, `driving-the-device` on a
device walk. This step is the order things happen in.

**Before the first walk**

1. **Plan the primary journeys first**, opening with the plan's flow rows. A journey is a unique flow a user
   starts and carries through to what the feature is for, crossing every behaviour it naturally reaches. Aim for
   four or five a feature. Each is a scenario you drive and film, and its `group` is `journey`.
   **A journey an e2e flow already walks is that flow's scenario**: Step 5 films it and writes it up, and
   nobody drives it again, on any device.
2. **Then plan every behaviour no journey reaches**, by what already proves it. A behaviour an e2e test
   asserts gets a scenario written from that test in Step 5. A behaviour that is logic, proven by a unit or
   component test, is seen on the scenario that passes its screen and gets no walk of its own. **Any other**, in
   a project with e2e flows, is a gap (*Scope*); in one without, it gets a scenario you drive.
3. **Prove each behaviour once, and only what this change touches.** Before a scenario or a check joins the
   plan, look for its behaviour among the scenarios already planned, and add the check to the one that reaches
   it. Plan checks for behaviour the diff changes or a requirement names, and leave behaviour the diff leaves
   alone to the tests that already cover it. One input stands for a set of inputs the unit tests enumerate,
   and a step check that holds for every message or screen of one kind is made once, on the first scenario
   that shows it. **A plan row whose expected outcomes are all about how a screen looks is proved by the design
   check** (Step 2b), not by a video: it gets no filmed scenario, and its requirement's `coverage[]` row is
   graded by its frames, with `design` as its scenario.
4. **Then give each of those scenarios its `group`**, as the `writing-the-report` reference's *A scenario* says.
5. **Name and number every scenario** as *Output Layout* says, the journeys first and then set by set — or
   keep the `NN_SLUG` the ledger gave it.
6. **Give every guess and every new element from *Scope* to the scenario that reaches its screen**, as a
   step that acts on it and a check on what happens. In a project with e2e flows, one no planned scenario reaches
   goes to Step 1b's *Explore*; in one without, it gets a scenario of its own.
7. **Set every scenario's bar from the docs**: write its `title`, its `given`, and the text of every check
   with the requirement ids that check proves in its `req`, as the `writing-the-report` reference shapes them,
   while the result is still unknown. **Cut it into parts** where its flow moves to another product or service,
   or picks up after background work, so each part needs the one before it; give every part a title and its own
   recording prefix, `NN_SLUG-PART`.
8. **On a browser walk, decide every scenario's phone replay from the diff**, and write it as the scenario's
   `phone`, by the rule the `driving-the-browser` reference's *Replaying the scenario on a phone* opens with. A
   scenario outside the re-drive set keeps its `phone`.
9. **Give every check a person reads on a third party's screen to a scenario that names that service** in
   plain words as its `thirdParty`, open it on its saved sign-in before the first walk, and grade `NOT
   VERIFIED` every such scenario with no signed-in session, as the `driving-the-browser` reference's *Opening a third party's screen* says, on either walk.
10. **Hold one session per device**: on a browser walk as the `driving-the-browser` reference's *Setup* says, and
    on a device walk by resuming each device's session from Step 1.

**Driving by hand** is allowed for three things, and the scenario says which one it is:

- the project has no e2e framework for this surface;
- the screen belongs to another company, or needs a person to sign in;
- a flow that shows a bug failed on something the test runner cannot do. Quote the runner's error. A system
  sheet, picker or alert, the keyboard, rotation and leaving the app are things runners can do.

**Each scenario you drive by hand, in this order**

1. **Work the flow out before it is filmed**, as the surface's reference says: a browser walk scouts it with the
   recorder off. A fixture you find missing mid-walk is seeded the Step 1 way and the walk driven again.
2. **Film it, one take per part.** On a browser walk, return the scenario to its opening state and replay each
   part as one continuous recorded take, as the `driving-the-browser` reference's *Scout, then film* says. A
   screen of a `thirdParty` is filmed in that service's session, touching only what this run posted there, and
   the take's `thirdParty` names the service. On a device walk, drive the capture loop inside one recorded take,
   as the `driving-the-device` reference says.
3. **Record the path the scenario opened on** and any path a step moved to, as the `writing-the-report`
   reference shapes a `url`.
4. **Confirm every frame.** A frame is evidence once its assert passed and your own eyes confirmed what it
   shows, so read each one before it is promoted.
5. **Read a screen no frame draws by the seven questions** of the `visual-verification` reference's *A screen
   nobody drew*, and check each `design/spec.md` rule a plan step cites for the screen as its *Spec rules*
   says, each as a check of the step that showed the screen. A drawn screen is compared in Step 2b, never
   during the walk.
6. **Write it up from the take you just filmed, and append its ledger line**, whatever the verdict. The steps
   summarise the take in the order it ran, each check sits under the step that brings it about with its
   `result` and the proofs the `writing-the-report` reference's *Proofs* asks of it, and the take joins
   `recordings[]` with what it ran on.

**Then replay each flow you drove by hand that owes one, as one more recording of the part whose screens it replays**, through
steps 1 to 5, under that part's prefix with the device after it, and update the scenario and append its ledger
line as the `writing-the-report` reference's *A replay's recording* says:

- **On a browser walk**, every scenario whose `phone.replay` is `required`, a scenario an e2e test films
  included unless the suite runs it at phone size too, as *Replaying the scenario on a phone* says.
- **On a device walk**, every flow, on each later device the entry lists, as *Replaying on another device* says.

**Done when:**

- every behaviour the docs claim is reached by a journey, a scenario driven for it or a scenario Step 5
  records from its test, this round or carried from the ledger, or is a gap *Scope* allows, and every scenario has
  its `group`;
- every scenario driven this round names the path it opened on and has steps that summarise its first
  recording in order, every check with its `result`, and a `verdict` that follows from them;
- every recording has promoted frames that tell its whole story, each a moment of its take, and its video ends
  on the final state the user sees;
- every recording made on a browser or device walk has its video beside the report, whole or in numbered
  files, or is one its reference handed to Step 6;
- every screen no frame draws has been through its seven questions, and every spec rule a step cites has its
  check;
- every guess and every new element *Scope* puts in scope has its check, with a result;
- on a browser walk every scenario with a recording carries its `phone`, and each `required` one has its phone
  replay driven to its closing assert; on a device walk every flow has its replays driven to theirs;
- every scenario with a `thirdParty` is filmed on that service's own screen, or is `NOT VERIFIED` naming what
  stopped its sign-in.

## Step 2b — Design Check: Orchestrate the Runners

Every built frame of the plan's `## Design Frames` table, each row not marked `— not built: REASON`, is proven
here, by runners the `visual-verification` reference briefs; read it whole before you start the first one. You
start runners, hand them their rows, merge their results and derive what follows; you drive no route and grade
no difference yourself.

1. **Take the shots Step 1b's run made**, as the reference's *Shots from the sections* says. A frame
   still left is not reached. Capture runners are only for an environment with no
   `e2eShots` step, as *Capture runners* says. Go on with Steps 3 and 4 while they run.
2. **Start one fresh reviewer per frame once it has a result on every device**, given every device's pair at
   once so it judges the devices together, as *Review runners* says. It judges by the project's rules and the screen's
   decisions as well as the frame. On a later round, `later-rounds` says which frames keep a review they have.
3. **Start the triage runner** once every capture has a result and every new pair its review; it writes
   `verification/design/design-check.json` and ends on a clean check of that file. A device it reports in
   another state than the frame draws is captured again, once, as *The triage runner* says: only its section
   runs again.
4. **Have every new "needs a rule" item confirmed** by a second fresh agent, as the reference's *Needs a rule* says.
   One it finds a rule for goes back to a triage runner and becomes a bug.
5. **Change `design-check.json` only through a triage runner or the drop command**, as the reference's
   *Dropping a bug* says: a fault in the file goes back to a triage runner, and a bug you withdraw is dropped
   with its reason.
6. **Carry the result forward**: each bug into the round's `bugs[]`, each frame not
   reached on any device into one `gaps[]` entry with the frame as its `req`, each open item into `needsRule[]`, and the file whole into the report's
   `design` block (Step 7).

**Done when** the reference's *Done when* holds for `design-check.json`, and every route a capture runner drove
is saved under `.yok/RUN/qa/routes/`.

## Step 3 — API, DB & Side-Effects: Proving What Has No Screen

Every behaviour with no screen is proven here. Read the `headless-verification` reference before your first
request: its *The order of a headless scenario* is the order things happen in. Every scenario fires a real
trigger, reads the written state back, shows its guard, and proves each effect at its sink.

**Done when:**

- every requirement this step carries is named by a headless scenario, driven this round or carried from the
  ledger;
- every headless scenario names its `url` and holds its trigger, its read-back and its guard in proofs its
  checks cite;
- every out-of-band effect a walk fired is quoted at its sink, or `NOT VERIFIED` naming that sink.

## Step 4 — Adversarial Pass

Every round runs this pass. Switch from proving the feature works to looking for where it breaks, since the
walks so far only followed paths you expected to pass.

**Write the attack list before you drive anything, with your draft write-ups closed.**

1. **Scope it to what this round touched**: the re-drive set, plus whatever the changed files reach, including
   the rest of the surface the change landed on. An attack an earlier round ran against code this round left
   unchanged stands.
2. **Attack from actors.** List the surfaces the feature reads and mark each with who can write it:
   - **The user, another tenant, or an operator** write through the product's own interfaces, so anything they
     can enter is a probe.
   - **A third-party system** is attacked by making it behave badly in a way its contract allows: unreachable,
     slow, timing out, an error status, a field absent, a record stale.
   - **The product itself** — a value it derives or issues — is attacked through the inputs it derives from,
     then read back.
3. **Three attacks are owed on every round:**
   - the errors and warnings you passed over, the state the feature carries between screens, and the branches
     the happy path never entered;
   - on every UI surface, content longer than the fixture;
   - on every screen the design check called clean, the divergence you most expected to find there.
4. **On a device walk, two more are owed**: background-and-return and rotate, as the `driving-the-device`
   reference says.

**Where the project has e2e flows, the attacks already ran**: Step 1b wrote this list, ranked it and explored it. Here,
read the shots and the exploring's recording for a defect they show and nobody filed. Drive nothing more. A probe with
no screen follows Step 3.

**Where it has none, drive each probe as Step 2 does**, in the session of the scenario it probes and under its
`NN_SLUG` prefix; a probe with no screen follows Step 3. Route what it returns:

- **It probed a behaviour the docs describe** — evidence for that scenario. A rejection of bad input is the
  feature working.
- **It found a defect nobody asked about** — write its steps and drive them again as its own filmed scenario,
  under the `group` for its kind of check, with a `bugs[]` entry that settles `reachedBy` and `origin` as the
  `writing-the-report` reference asks, `origin` by `git blame` and `git diff`. With no actor to name, it is a
  note in `extra[]` on what the feature trusts.
- **It found nothing** — it appears only in the closing sentence below.

**Attack your own gaps the same way.** For every scenario you are about to mark `NOT VERIFIED`, read the
blocking code path until you can name the line, condition or absent datum. A gap that survives is real; one
that falls is verified now.

**Close the pass** with one sentence naming the attack you most expected to land this round and why it did
not, for *The Return*. Every scenario this step added is written up and appended as its own ledger line.

**Done when:**

- every surface in the attack list has been probed, or read, for each actor that can write it, and every owed
  attack ran or was read;
- every bug reproduces from its own steps, is filmed as its own scenario, and carries `reachedBy` and a
  settled `origin`;
- every `NOT VERIFIED` names the line, condition or absent datum that blocks it;
- the closing sentence is written.

## Step 5 — The e2e Flows

**The e2e suite is a check, and it is expected to pass whole.** It is not where bugs are looked for.

- **Round 1 runs it whole, whatever bugs the round already has**, so the fix stage gets every fault at once and a
  later round knows which flows once passed. A middle round runs only the flows *The Rounds* gives it, and the
  closing check runs it whole again.
- **A whole run is every flow on every device, every recording on**, as the
  `writing-the-report` reference's *An automated test's recording* says. Where the environment has an `e2eShots` step
  Step 1b's one run already made it: read its logs and recordings here. For a device missing from its `flowsRan`, run
  `frame-shots --name qa-ROUND-flows --flows --device NAME`. With no such step, it is the package's `e2e` command.
- **A flow written or changed since that run**, such as a bug's own, runs here alone, on every device, recorded.
- **Compare the failures with the run's `baseline.json`**, which holds the same tests from before the change. A test
  that failed there too is a note in `extra[]`, not this change's. With no baseline, every failure counts.
- **Read the log of each other failed test.** The app's fault is a bug, its `trigger` the steps the test ran. The test's own
  fault is corrected, and that one flow run again, alone, on the device it failed on. A test that
  then passes with nothing changed is a note in `extra[]`. Never run the whole suite twice in one check.

Then write every test up, from its results and its recording:

1. **List the tests** this step ran, with the plan's scenario row each one's title names.
2. **Give each test to the scenario whose behaviour it covers**, under that recording's prefix, as the
   `writing-the-report` reference's *An automated test's recording* says. A CLI test's terminal frames are
   drawn as the `driving-the-browser` reference's *Terminal frames* says.
3. **Append the ledger line of every scenario a test joined**, its `requirements` joined by the ids in the
   `Traces` cell of each row the test covers.

**Done when:**

- every flow *The Rounds* owes this round ran, and each failure is a bug, a note, or a corrected test that passed;
- on the last round, `later-rounds` item 6 is done for every flow that used to pass;
- every e2e test is covered by a scenario, this round or carried from the ledger, with each check it asserts
  given its result from the runner's report;
- every browser and device test's video is beside the report, and every CLI test that wrote a transcript has one
  promoted frame per command.

## Step 6 — Derive the Verdict, Then Complete the Videos

**Derive the verdict.** Give every requirement id its row in `coverage[]`, graded by the checks that carry
the id in their `req`, from the ledger's last line per scenario, or by its frames where the design check proves
it, and compute `verdict` from `coverage[]` and the design check by the rule in the `writing-the-report`
reference.

**A derived `FAIL` with rounds left above zero makes this a deferred round.** A deferred round goes straight to
Step 8: its takes, its promoted frames, its ledger lines and its `design-check.json` are its whole output, and
the round after it finishes from them.

**Every other round leaves every recording with its video**, the carried-over ones included:

1. **Run the `report-media` script over the verification directory**:
   `bun "$(yok orchestrate skill ref --path qa.report-media)" /abs/path/to/.yok/RUN/artifacts/verification`.
2. **Read every line it prints, check the `crop` of every portrait recording it built, and append a ledger line
   per scenario it built a video for**, as the `writing-the-report` reference's *Completing the videos* says.
3. **Check the motion of every device walk video**, as the `motion-check` reference says; read it whole first.
   Each transition passes or fails, a failed one becomes a failed check, and the verdict is derived again: a
   `FAIL` with rounds left makes this a deferred round after all.

**Done when:**

- `coverage[]` and the derived verdict are fixed, and the round is deferred or not;
- on a round that is not deferred, every recording the script printed `ok` for has its `.mp4` beside the
  report, every built portrait recording's `crop` is a portrait picture, the last ledger line per scenario
  names each recording's `video`, and the `motion-check` reference's *Done when* holds.

## Step 7 — Write the Proof Report

1. **Copy the template** — the file `yok orchestrate skill ref --path qa.report-template` prints — to
   `verification/proof-report.html` and fill its JSON island as the `writing-the-report` reference says. The
   scenarios are the ledger's last line per scenario, transcribed, and `design` is `design-check.json` whole.
2. **Walk the reference's completion checklist** until every bullet holds.
3. **Inline the media, last**: run the `report-media` script with `--inline` before the directory. It prints
   `ok PATH BYTESB` or `FAILED PATH — REASON` for each file the report names. For a `FAILED` path, fix the path
   in the JSON island or copy the file beside the report, and run it again.

**Done when** `verification/proof-report.html` exists, every bullet of the completion checklist holds, and the
script printed `ok` for every file.

## Step 8 — Clean Up

**Close every session the round opened**, each by the name it was opened under, with the close command its
driver's reference gives under *Setup*: `driving-the-browser` for every browser session, on either walk, and
`driving-the-device` for a device's.

**A deferred round leaves the stack up, the fixtures in place and the staging dir where it is**, and lists
them in *The Return*: that list is what a person releases by hand if no later round comes.

**Every other round is the last one**, and releases what it leaves, in this order:

1. **Remove the fixtures you created** (Step 1).
2. **Release the stack** with the teardown step the environment's entry declares, else the way the stack skill
   says. Release what you brought up; what was running when you arrived stays running.
3. **Delete the staging dir**, `.yok/RUN/verify-staging/`.

`verification/` stays in place on every round, `run-log.jsonl` and `design/` with it, and so do the routes
under `.yok/RUN/qa/`.

**Done when:**

- every browser or device session the round opened is closed;
- a last round has removed its fixtures, released what it brought up, and deleted `verify-staging/`.

## The Return

**Every round ends with a prose report followed by one JSON block.** A `BLOCKED` round returns the block alone.
Read the `the-return` reference before you write either: it lists what the prose holds and how each field of
the block is filled, from the `BLOCKED` reason tokens to the `Must hold on:` list that ends a design bug's `hint`.

**The JSON block** is the stage's output, checked against `qa.output.v1`. Step 9 hands it over. Outside a run
there is no hand-off, and the return is your reply.

## Step 9 — Hand Off the Round

`done` takes three tries, and the third one refused fails the node. So the round is saved before the first try,
and no try is spent on a fault `check` can name.

1. **Gather what `done` is given**, or take what Step 0 printed for a saved round:
   - the JSON block, as the output on stdin;
   - the one-sentence `--summary`;
   - `--artifact '{"type":"design-check","path":"artifacts/verification/design/design-check.json"}'`
     on every round that ran the design check, deferred or not;
   - `--artifact '{"type":"proof-report","path":"artifacts/verification/proof-report.html"}'`
     on a round that wrote the report.
2. **Save the round**, with the round's number and, as ARTIFACT_FLAGS, each `--artifact` of item 1:

   ```bash
   yok orchestrate skill run qa.round save --round ROUND --summary "..." ARTIFACT_FLAGS <<'OUT'
   { the JSON block }
   OUT
   ```

   It writes `.yok/RUN/qa/saved-round.json`: the output, the summary, the artifacts, the round and each repo's
   `HEAD`, which is all Step 0 needs to take the round up here.
3. **Run `check`**: `yok orchestrate check` with the node run id, flags and heredoc `done` will get. It runs the
   output schema and every verifier together and prints `"ok": true`, or `"ok": false` with every fault in
   `issues`. It never counts as a try and never ends the node.
4. **Fix every issue it names, where the fault sits**, then go back to 1 and gather what `done` is given as
   it now stands:
   - **in the JSON block**: correct the field as the `the-return` reference fills it;
   - **in `design-check.json`**: send the issue's lines to a triage runner, or drop the bug, as Step 2b item 5
     says;
   - **on a frame the issue names**, one with no entry, with no review beside the report or reviewed in
     another state: shoot that frame again on the device named and have it reviewed and triaged, as Step 2b
     says. Bring back with Step 1 only what Step 8 released, and release it again after. Capture and review no
     other frame;
   - **in the report**: correct its JSON island, then inline the media again (Step 7).
5. **Run `done` once `check` prints `"ok": true`**, with exactly what that check was given. A `done` refused all
   the same goes back to 3 before any second `done`.

**Done when** `done` reports the node completed.
