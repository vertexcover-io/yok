# co-design

Works a rough idea into an approved design together with the user, as a conversation on one page, before anything is built. It reads the code, drafts `design.md` with a few open questions and a recommended answer for each, then answers comments and revises the page until the user approves.

## When it runs

It is the first stage of the `co-design` workflow, whose later steps build the approved design in the same run. You can also invoke it yourself for "co-design this" or "let's design this together":

- Claude Code: `/yok:co-design`
- Codex: `$yok:co-design`

Standalone, it uses a short kebab-case topic name where a run would use the run name, and the conversation happens in the session.

## What it does

1. Draft the page: reads the code, ADRs and docs the idea touches and writes a first `design.md` with `status: draft`, in the `design` skill's design-doc format. A vague idea still gets a whole draft: the stage takes its best reading and turns each guess that changes the shape into an open question.
2. Talk it through: runs `yok orchestrate await-approval` once and ends the turn. The user comments on the run's page or types in the session. Each turn the stage answers every comment where it was asked, puts what lasts on the page, says what changed, and ends the turn again. There is no limit on rounds.
3. Approve: an approve comment or a typed approve ends the conversation; "looks good" on one part does not. Changes in the same message are made first, questions still open take their recommended answer as agent decisions, and every claim about the code is checked against the code. A wrong claim that changes the approach goes back to the user.
4. Finish: sets `status: approved` and replies with the task and the QA answer.

It writes no code, creates no branch or worktree and commits nothing. It never opens a question menu, because the user's comments cannot reach the agent behind one.

## How the page differs from design's

- As many mermaid diagrams as the idea needs.
- An `Open questions` block, at most three at a time, each with a recommended answer. An answered question becomes a `Decisions` line. Questions that wait for a place are kept in `.yok/RUN_NAME/questions.md`, which the page never shows.
- A `QA` block: Yes or No with the reason. Yes when a user would see or do something new.
- No cap on `Decisions`, and no detail left to a plan, since the build works from this page.

## Inputs and outputs

- Reads: `request`, the idea in the user's words.
- Produces: the `design` artifact at `.yok/RUN_NAME/artifacts/design.md` with `status: approved`.
- Replies with a `co-design.output.v1` object: `task`, what to build as finally agreed, in one or two sentences, ending with the request's `Pull request:` and `Asked in` lines when it has them; and `qa`, true when the page's QA line says Yes.
- `done` runs the `approved-page` verifier, which refuses a page that is not `status: approved` and a `qa` that disagrees with the page's QA line.

## Files

- `SKILL.md`: the stage contract, the five principles and the four steps.
- `scripts/output.ts`: the output schema and the `approved-page` verifier.
- `scripts/output.test.ts`: their tests.
- `evals/evals.json`: eval cases for the skill.
- `tsconfig.json`: typechecks `scripts/`.
