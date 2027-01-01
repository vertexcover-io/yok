# mockup

Agrees what a new or changed screen looks like and how it behaves before the feature is designed. It builds one working HTML page on the app's own styles, holding only what the request names, and revises it with the user until they approve.

## When it runs

It runs before `design` in `task` and before `implement` in `quick`, and the `brainstorm` stage runs it when its conversation reaches the screens. You can also invoke it yourself for "mock this up" or "show me the screen first":

- Claude Code: `/yok:mockup`
- Codex: `$yok:mockup`

Leave it out of one run with `--skip mockup` in `quick` or `--skip prep.plan.mockup` in `task`, or turn it off in `quick` with `--input mockup=false`.

Standalone, it uses a short kebab-case topic name where a run would use the run name, and the conversation happens in the session.

## What it does

1. Decide whether to run: it finishes at once, with no mockup, when the task already brings design frames, when the request changes no screen, or when the run takes no questions.
2. Ask before drawing: one round of up to four questions about the choices that change the layout most, each with a recommended answer.
3. Build and check: one page with the app's shell around the new part, made-up data, every named state reachable by clicking, and its own switches for theme and size. It opens the page in a browser, walks every state and saves screenshots.
4. Get it approved: runs `yok orchestrate await-approval` on the page and ends the turn with every choice the request did not specify. Comments change the page, which is checked again each time.
5. Finish: writes the report and the design index, and replies with `mockup: true`.

Run by another stage, it only builds and checks the page, writes the design index and hands back the page's path and the choices it made: that stage asks the questions and owns the approval.

It changes no code and writes only in the run's folder. A change edits the same page; it never starts a second one. Anything on the page has the request, an answer or a choice named to the user behind it.

## Inputs and outputs

- Reads: `request` or `task`, the idea in the user's words.
- Produces: the page at `.yok/RUN_NAME/artifacts/design/mockup.html` with its screenshots beside it; the `design-refs` artifact at `artifacts/design/INDEX.md`, one row per screenshot, which `design`, `planning`, `implement` and `qa` read; and the `mockup-report` artifact at `artifacts/mockup-report.md`, an internal file with the request, a link to the page and the approved choices, which `design` and `implement` read. It is not written when another stage runs the skill.
- Replies with a `mockup.output.v1` object: `mockup`, true when a mockup was made and approved.
- `done` runs the `approved-mockup` verifier, which refuses a mockup whose report is missing or links no page that exists, and one whose index is missing or leaves out a screenshot.

## Files

- `SKILL.md`: the stage contract, the five rules, what changes when another stage runs it, and the five steps.
- `scripts/output.ts`: the output schema and the `approved-mockup` verifier.
- `scripts/output.test.ts`: their tests.
- `evals/evals.json`: eval cases for the skill.
- `tsconfig.json`: typechecks `scripts/`.
