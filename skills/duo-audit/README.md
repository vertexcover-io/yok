# duo-audit

Finds what breaks in an iOS app on iPhone Duo, Apple's foldable iPhone, picks the fix for each issue, and gets your approval. It changes no app code.

## When it runs

It is the `duo-audit` node of the `duo-ready` and `duo-screens` workflows. Standalone, invoke it with `/yok:duo-audit` in Claude Code or `$duo-audit` in Codex, with the screens to port or none.

- **Ready mode** checks the whole app: does it build with the iOS 27.1 SDK, have a scene lifecycle, and have a launch screen?
- **Screens mode** finds what breaks in the screens the ticket names or links Figma frames for. It stops when the app is not ready.

## What it does

- Scans the app's files. Each line holding a specific API is a hit that needs an answer; common words are clues about what to read.
- In screens mode, reads every file of each screen, and answers every category in the catalog: an issue, clean, or not checked with the reason.
- Picks each fix from the code's own evidence, using the decision rules in `duo-fix`'s references. It asks you only what the repo cannot answer.
- Plans two versions of a shared helper when screens outside the run use it, so those screens stay as they are.
- Checks the Figma frames, when the ticket has any, against the code and the Duo's poses.
- Renders the report from `duo-issues.json` and waits for your approval. You answer questions and reject issues by commenting in the run's page.

## Inputs and outputs

Reads `mode`, `task`, `workspace` and `environment`. Produces three artifacts in `.yok/RUN_NAME/artifacts/`: `duo-audit.md` (the report you read), `duo-issues.json` (what `duo-fix` reads) and `duo-scan.json` (the scan). The output is `{ approved, rejected }`.

`done` refuses the stage while a hit, a category or a design frame has no answer, an issue's code is not in its file, an issue changes a screen outside the run, or an approved question has no answer.

## Files

- `SKILL.md`: the stage contract and its steps.
- `references/`: one file per mode, the issue catalog, how to choose a fix, the design audit, and the JSON format.
- `scripts/audit.ts`: the `ready`, `scan` and `report` commands, the schemas and the verifier.
- `scripts/patterns.ts`: the categories and every search string. The references never repeat them.
- `evals/evals.json`: an eval suite.
