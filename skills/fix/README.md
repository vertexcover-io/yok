# fix

Fixes a list of things another stage found, test-first, one commit per item, and records what happened to each.

## When it runs

It is the `fix` node in `task`'s assert and qa loops and in both workflows' review loop: each later pass of a loop runs it on the previous pass's list, then the reviewing stage runs again.

Standalone, invoke it with `/yok:fix` in Claude Code or `$fix` in Codex, on a fix list or the path of a JSON file holding one.

## What it does

- Loads the working instructions it shares with implement (`implement.working-instructions`): each package's test, typecheck and lint commands, the run's baseline, and the push rule.
- Fixes each item in order. An `askUser` item goes to the user first, and their answer is the item's `decision`; with the run's `interaction` policy off, every `askUser` item waits until the other items are done, then they go to the user together, up to 4 questions to a call, each call opened with `yok orchestrate allow-question`. Every other item gets a failing test that reproduces its `trigger`, then the fix, then one commit naming its `id`. An item it cannot reproduce, or whose fix grows past its `size`, is left with the reason, and its failing test is discarded.
- Closes a `qa` item about how a screen looks only on the screen, on every device qa checked (the `Must hold on:` list that ends a design bug's hint): after its commit it brings the stack up again on each device, reaches each frame the item names on each (qa's saved capture script for that device, else the frame's Route in plan.md), shoots it, pairs it with the frame using qa's `design-pair` script, and hands all of the frame's pairs to one fresh reviewer sub-agent, which lists the differences from the pictures alone and names the devices each shows on. The item is closed when every device was shot in the frame's state, its difference is gone on every device and no device shows a new one, so a fix that cures the small phone and breaks the large one stays open; items on one screen share one review.
- Closes an `assert` item by changing the app until the project's layout test measures the relation the rule states on every device the environment lists; it never edits `constraints.yaml` or loosens the test.
- Once every item is closed or left, runs the full unit tests, typecheck and lint, and only the e2e tests the fixes affect when qa runs later in the run, since qa runs the full e2e suite once after the last fix. With no qa stage to follow, it runs the full tests. Before that, only each item's own tests. Failures are worked as a batch while rerunning only the failed tests, and the same checks run again only when none of them fails and code changed. A failing test that was checking the bug an item fixed is updated; any other new failure reverts that item's commits and leaves it. Then it pushes, in a run only.
- Writes the result file; `done` checks it with the stage's verifier in `scripts/fixes.ts`, and refuses a node given `source` and `round` that does not pass `fixes/SOURCE-ROUND.json`, or whose file does not answer each requested item once, in order, with a `decision` on every `askUser` item.

## Inputs and outputs

Reads `workspace` (where to work), `fixes` (the list of fix requests, or a path to one), and `source` and `round` (who sent the list and which pass of its loop this is). Consumes the `plan` artifact as context when there is one.

With `source` and `round`, produces the `fix-result` artifact, `.yok/RUN_NAME/artifacts/fixes/SOURCE-ROUND.json`: one entry per item, `closed` with its commit or `left` with its reason, each with the user's `decision` when they gave one. The stage output is one line: how many items were closed and left, and the pushed head.

## Files

- `SKILL.md`: the stage contract and the four steps.
- `scripts/fixes.ts`: the stage's verifier. `done` runs it on the `fix-result` file and refuses a malformed one.
- `evals/evals.json`: an eval suite.
