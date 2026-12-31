# fix

Fixes a list of things another stage found, test-first, pushes the fixes as one commit, and records what happened to each.

## When it runs

It is the `fix` node in `task`'s qa loop and in both workflows' review loop: each later pass of a loop runs it on the previous pass's list, then the reviewing stage runs again. In a merge loop it works on what came up on the waiting pull request, and on the changes people asked for there or on the run's page. The skill does not know which loop it is in: the workflow says what differs through `e2e` and `unanswered`.

Standalone, invoke it with `/yok:fix` in Claude Code or `$yok:fix` in Codex, on a fix list or the path of a JSON file holding one.

## What it does

- Loads the working instructions it shares with implement (`implement.working-instructions`): each package's test, typecheck and lint commands, the run's baseline, and the push rule.
- Fixes each item in order. An `askUser` item goes to the user first, and their answer is the item's `decision`; when nobody answers within the run's `questionTimeout`, the item records an `assumption` instead, or is left saying so; with the run's `interaction` policy off, every `askUser` item waits until the other items are done, then they go to the user together, up to 4 questions to a call, each call opened with `yok orchestrate allow-question`. Every other item gets a failing test that reproduces its `trigger`, then the fix, then a commit naming its `id`. An item it cannot reproduce, or whose fix grows past its `size`, is left with the reason, and its failing test is discarded.
- Fixes a `qa` item about how a screen looks from the code: it finds the element in the run's `design/spec.yaml` and corrects every value the code has wrong, so the relation holds on every device.
- Leaves the parts of a screen the plan reuses as the app has them: it fixes an item in the part the task built or changed, never by restyling a reused part or changing a shared component, and leaves an item only such a change would close, saying so. After a fix that changes a layout it runs the layout check implement uses (the project's layout guide where `AGENTS.md` names one, otherwise `implement.layout-check`), so a problem the fix causes is solved before its commit.
- Closes such a fix only after someone who was not told of it has looked at the screen. Once every item is committed, it shoots each screen the round changed on every device the environment lists, with QA's own `qa.frame-shots` script, and gives each frame to one fresh reviewer who gets QA's brief and no word of a fix. The reviewer lists what differs, then answers each bug's check per device: `holds`, `does_not_hold` or `cannot_tell`. An item whose check does not hold everywhere is reworked once and reviewed again; one that still fails is left with what the reviewer saw, and its commits are kept only where they brought the screen nearer the design.
- Finds what a fix broke. It compares each reviewer's list with QA's list from before the fix by region, property and device (`scripts/new-differences.ts`). A new defect counts only when a second fresh reviewer lists it too; it is reworked with the rest, and one that remains is reported. A frame whose code changed after its last review is listed in `stale.json`, so qa looks at it again.
- Keeps every pass in `.yok/RUN_NAME/artifacts/fixes/SOURCE-ROUND/pass-N/`: what the script printed, the shots, and each reviewer's difference list and answers. A later pass adds files and changes none.
- Closes a look fix on the code alone where no screen can be shot: an environment with no `e2eShots` step, a frame no section reaches, or a bug no design frame draws. Its reply names each such item as not looked at.
- Starts the environment's devices for the review pass and for the flows its last check runs. Which e2e tests its last check runs is the input's choice: `all`, `changed` (the flows that touch what it changed, on every device after a layout or keyboard fix) or `none`. With `qa: true`, `all` leaves them to the qa stage that follows, unless the run skips it.
- Runs the full unit and integration tests, typecheck and lint once every item is closed or left; before that, only each item's own tests. Failures are worked as a batch while rerunning only the failed tests, and the full checks run again only when none of them fails. A failing test that was checking the bug an item fixed is updated; any other new failure reverts that item's commits and leaves it.
- In a run, makes one commit of the round's fixes, its body naming each closed item, and pushes once, as the working instructions say: nothing to a merged or closed pull request, and with a teammate's newer commits merged in and checked first.
- Writes the result file; `done` checks it with the stage's verifier in `scripts/fixes.ts`, and refuses a node given `source` and `round` that does not pass `fixes/SOURCE-ROUND.json`, or whose file does not answer each requested item once, in order, with a `decision` or an `assumption` on every `askUser` item. With `unanswered: leave`, one may go without: when nobody can be asked, with the reason `nobody to ask`. It also refuses a `closed` item that names a bug of QA's `design-check.json` unless, in the last pass that shot each of its frames, the reviewer answered its check `holds` on every device shot.

## Inputs and outputs

Reads `workspace` (where to work), `fixes` (the list of fix requests, or a path to one), `source` and `round` (the list's name and which pass this is, used only to name the result file and the commit's lines), `e2e` (`all`, `changed` or `none`), `qa` (whether this run was asked for a qa stage that follows) and `unanswered` (`fail` or `leave`). Consumes the `plan` artifact as context when there is one, and QA's `design-check` to tell which items are about a drawn screen.

With `source` and `round`, produces the `fix-result` artifact, `.yok/RUN_NAME/artifacts/fixes/SOURCE-ROUND.json`: one entry per item, `closed` with its commit or `left` with its reason, each with the user's `decision` when they gave one, or the `assumption` made when nobody answered in time. The stage output is plain text: how many items were closed and left and the pushed head, then the look fixes nobody looked at, then the new differences the rework did not remove.

## Files

- `SKILL.md`: the stage contract and the five steps.
- `references/review-pass.md`: the review pass of step 3, read only when a look item was fixed.
- `references/check-reviewer.md`: the brief a reviewer reads after its difference list, to answer the checks.
- `scripts/new-differences.ts`: the comparison of a pass's reviews with the ones from before the fix.
- `scripts/fixes.ts`: the stage's verifier. `done` runs it on the `fix-result` file and refuses a malformed one, or one that closes a look item unseen.
- `evals/evals.json`: an eval suite.
