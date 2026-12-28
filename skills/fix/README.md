# fix

Fixes a list of things another stage found, test-first, pushes the fixes as one commit, and records what happened to each.

## When it runs

It is the `fix` node in `task`'s qa loop and in both workflows' review loop: each later pass of a loop runs it on the previous pass's list, then the reviewing stage runs again. In a merge loop it is the step that fixes a waiting pull request's failed checks and does the round's only push.

Standalone, invoke it with `/yok:fix` in Claude Code or `$yok:fix` in Codex, on a fix list or the path of a JSON file holding one.

## What it does

- Loads the working instructions it shares with implement (`implement.working-instructions`): each package's test, typecheck and lint commands, the run's baseline, and the push rule.
- Fixes each item in order. An `askUser` item goes to the user first, and their answer is the item's `decision`; with the run's `interaction` policy off, every `askUser` item waits until the other items are done, then they go to the user together, up to 4 questions to a call, each call opened with `yok orchestrate allow-question`. Every other item gets a failing test that reproduces its `trigger`, then the fix, then a commit naming its `id`. An item it cannot reproduce, or whose fix grows past its `size`, is left with the reason, and its failing test is discarded.
- Closes a `qa` item about how a screen looks from the code: it finds the element in the run's `design/spec.yaml` and corrects every value the code has wrong, so the relation holds on every device. qa looks at the screen again next round.
- Never starts a simulator, an emulator or a browser, and never runs an e2e test: those are qa's. Only where no qa stage follows, as in a merge loop, the `quick` workflow or standalone, does its one full run include them.
- Runs the full unit and integration tests, typecheck and lint once every item is closed or left; before that, only each item's own tests. Failures are worked as a batch while rerunning only the failed tests, and the full checks run again only when none of them fails. A failing test that was checking the bug an item fixed is updated; any other new failure reverts that item's commits and leaves it. 
- In a run, makes one commit of the round's fixes, its body naming each closed item, and pushes once. A merge commit made before it stays as it is. It never force-pushes, and pushes nothing to a repo whose pull request is already merged or closed; the other repos' fixes still go out. In a merge loop, when someone else pushed meanwhile, it merges their commits, checks again and pushes once more.
- Writes the result file; `done` checks it with the stage's verifier in `scripts/fixes.ts`, and refuses a node given `source` and `round` that does not pass `fixes/SOURCE-ROUND.json`, or whose file does not answer each requested item once, in order, with a `decision` on every `askUser` item. Only a merge loop's round may leave one without: when nobody can be asked, with the reason `nobody to ask`.

## Inputs and outputs

Reads `workspace` (where to work), `fixes` (the list of fix requests, or a path to one), and `source` and `round` (who sent the list and which pass of its loop this is). Consumes the `plan` artifact as context when there is one.

With `source` and `round`, produces the `fix-result` artifact, `.yok/RUN_NAME/artifacts/fixes/SOURCE-ROUND.json`: one entry per item, `closed` with its commit or `left` with its reason, each with the user's `decision` when they gave one. The stage output is one line: how many items were closed and left, and the pushed head.

## Files

- `SKILL.md`: the stage contract and the four steps.
- `scripts/fixes.ts`: the stage's verifier. `done` runs it on the `fix-result` file and refuses a malformed one.
- `evals/evals.json`: an eval suite.
