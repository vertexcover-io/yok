# qa

Proves a feature works by driving it: a real browser for anything with a screen, direct requests and read-backs for anything without. It drives the web through `agent-browser` and an iOS or Android app through `agent-device`, whichever surface the environment entry declares. It films the proof, writes a proof report, and returns a verdict. Passing unit and e2e tests are not verification; this is the gate between "tests are green" and "feature is done".

## When it runs

The `task` workflow runs it as the `qa` stage inside a loop after the review loop, up to four rounds: on FAIL, `fix` repairs the reported bugs and qa runs again. A BLOCKED verdict skips commit and PR. `quick` has no qa stage.

Standalone, invoke it with `/yok:qa` in Claude Code or `$qa` in Codex, or say "verify this" or "ready to ship".

## What it does

- Reads `verification/run-log.jsonl`, the ledger of past rounds, and drives again only the scenarios that failed or were not verified.
- Brings up the stack from the config's `environments` entry (the `environment` variable picks it), then seeds fixtures through the product's own API.
- Drives every UI behaviour with the entry's driver, `agent-browser` on a browser walk or `agent-device` on a device walk, confirming each frame before it counts as evidence; a browser walk scouts each flow first, then films it as one recorded take, holding on its first and last state, and replays on a phone, in a session of its own, each scenario that shows a screen the change adds or lays out anew, and a device walk records each flow as one take and replays it on each later device the entry lists; each replay is one more recording of its scenario. A check read on a third party's screen is filmed on that service's real screen once the user signs in, and is NOT VERIFIED when they do not. Proves screenless behaviour with the request, the response and a read-back of stored state.
- Runs the design check by orchestrating runners, never by driving: capture runners, one per free device or browser session, reach each frame of the plan's `## Design Frames` table by its route, save the route as a replayable script, shoot the screen in the frame's state, pair it with the frame and check the screen's text sizes; one fresh reviewer per pair, on the Sonnet model or the agent's fast tier, lists what differs as defect, polish or not-app, with the project's own tolerance as the polish limit; one triage runner merges the reviews into `verification/design/design-check.json`, a bug per defect naming its frames and polish listed once per screen, never a bug. A later round replays every route and re-reviews only a frame whose screenshot changed.
- Re-runs every e2e test the plan names once more, recorded by what it drives, and adds each to the scenario whose behaviour it covers: a browser test brings its runner's video, a CLI test a terminal video drawn from the transcript its run wrote, and any other test its results.
- Runs an adversarial pass over the feature and over its own gaps.
- Leaves every recording with its video (needs `ffmpeg` and `bun`): a browser recording's is its take, and `scripts/report-media.ts` checks those play, compresses them and builds the rest from frames. Writes `verification/proof-report.html` from the template, each scenario as a question, its Given, and its steps with the checks under them, each check marked passed or failed and citing its proofs: the question, Given and checks from the docs before driving, the steps and results from the run that was filmed. Cleans up what it started. A FAIL with rounds left defers the report and leaves the stack up for the fix round.

## Inputs and outputs

Reads `workspace`, `task`, `round` and `rounds`, and whatever artifacts exist: `design.md`, `plan.md` with its `## Design Frames` table (a route per frame), the phase files, `implementation.md` with its `## Guesses`, the project's design fidelity and tolerance from `AGENTS.md` or `CLAUDE.md`, and the coder's `phase-N-e2e.json` reports. Every requirement the docs list must appear in the report's `coverage[]` ledger; a requirement whose only outcome is how a screen looks is graded by the design check, not filmed.

Produces the `proof-report` artifact, `.yok/RUN_NAME/artifacts/verification/proof-report.html`, with videos and screenshots beside it, and the `design-check` artifact, `verification/design/design-check.json`, on every round that ran the design check. The stage output is JSON checked against `qa.output.v1` in `scripts/qa.ts`: `status` (PASS, PARTIAL, FAIL or BLOCKED), `reason`, `report`, `gaps[]` and `bugs[]`. Each bug is a fix request (`id`, `summary`, `trigger`, `hint`, and `file` when traced), and the fix round hands the list to the `fix` stage as `fixes`; `askUser: true` marks a product question for the user.

## Files

- `SKILL.md`: the stage contract, the return contract and steps 0 to 8.
- `references/stack-up.md`: bringing up and tearing down the environment entry.
- `references/driving-the-browser.md`, `driving-the-device.md`, `headless-verification.md`: how to drive each surface and prove and read the frames.
- `references/visual-verification.md`: the design check: the frame list and its routes, the capture, review and triage runners and what each writes, later rounds, and the questions for a screen nobody drew.
- `references/design-reviewer.md`: the brief for the reviewer who is given the paired pictures and the project's polish limits, and lists every difference as defect, polish or not-app. `scripts/design-pair.ts` makes those pictures: both screens at the same size a point, whole and in bands.
- `scripts/seed-defect.ts`: a check on the design check itself. It plants one random change in copies of a design frame and leaves some copies untouched, to count how many planted changes a reviewer finds and how many it invents.
- `references/writing-the-report.md` and `proof-report-template.html`: the report's field contract and the page it fills.
- `scripts/qa.ts`: the output schema, the design check's schema, and the `design-coverage` verifier, which runs on every verdict and rejects a round whose `design-check.json` lacks a frame the plan builds (from its `## Design Frames` table, else `design/INDEX.md`, else a `spec.yaml` frames list), reviews a frame without the reviewer's answer beside the report or in another state, leaves a defect with no bug and no approval, marks a frame not reached without the step tried and what stopped it, or returns a verdict its bugs and unreached frames do not derive; and the `report-shape` verifier, which rejects one whose scenario is not in the shape its verdict owes: its steps and checks, each check's result, the proofs its checks cite, each a reading or a picture backing one check, its phone decision and the phone replay that decision owes, a take behind every graded third-party screen, and plain words in everything the reader is shown. `scripts/report-media.ts`: checks and compresses the recorded videos, builds the missing ones and inlines media into the report. Both have tests beside them.
