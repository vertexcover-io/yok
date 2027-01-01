# co-design

Works a rough idea into an approved high-level spec together with the user, before anything is built: why it is worth building, how to solve it, what the user will see, what it leaves out, and how it splits when it is large.

## When it runs

It is the first stage of the `co-design` workflow, whose later steps build the approved spec in the same run. You can also invoke it yourself when the idea is still rough, for "co-design this" or "let's design this together". When what to build is already known, `design` covers how to build it:

- Claude Code: `/yok:co-design`
- Codex: `$yok:co-design`

Standalone, it uses a short kebab-case topic name where a run would use the run name, and the conversation happens in the session.

## What it does

1. Understand why: one round of questions on who has the problem, what they do today and what success looks like.
2. Read and research: reads the code, ADRs, docs and project rules the idea touches, lists what the idea is silent on, and sends sub-agents to look at how other products and open implementations solve the same problem.
3. Write the first spec: `design.md` with `status: draft`, with each choice still to be made under `Open questions`.
4. Work it out with the user: asks the open questions in rounds, and updates the spec and its pages after each answer, comment or typed message. Before the spec is ready it covers the approaches, the screens, the gaps and the size.
5. Get it approved: when nothing is open, checks the spec's claims against the code and only then asks for approval. Typing approve works earlier too, and takes the recommended answer for anything still open.
6. Finish: replies with the task for this run and the QA answer.

It writes no code, creates no branch or worktree and commits nothing.

## The spec and its pages

- One page, rewritten in place. It uses a shared set of heading names in a usual order (`Problem`, `Research`, `Approach`, `Considered`, `Screens`, `Decisions`, `Open questions`, `Non-goals`, `Phases`, `QA`, `Done when`), only for the sections the task gives it something to say in.
- Three things are fixed: `status` in the front matter, `##` headings, and a `QA` section whose first line is Yes or No with the reason.
- A supporting page, under `artifacts/pages/`, explains what the spec cannot: a flow, a running diagram, options to try, an interactive widget. The spec links each with a line on what it is for.
- For how a screen looks, it runs the `mockup` skill and links that page.
- When the solution is too large for one build, `Phases` says what each phase delivers and gives each later one a prompt to start a run with. This run builds the first.

## Inputs and outputs

- Reads: `request`, the idea in the user's words.
- Produces: the `design` artifact at `.yok/RUN_NAME/artifacts/design.md` with `status: approved`; supporting pages under `artifacts/pages/`; and, when a mockup was made, the page under `artifacts/design/` with the `design-refs` artifact at `artifacts/design/INDEX.md`.
- Replies with a `co-design.output.v1` object: `task`, what this run builds as finally agreed, in one or two sentences, ending with the request's `Pull request:` and `Asked in` lines when it has them; and `qa`, true when the spec's QA line says Yes.
- `done` runs the `approved-page` verifier, which refuses a spec that is not `status: approved`, one that still has an `Open questions` section, a `qa` that disagrees with the spec's QA line, and a mockup whose index was not passed.

## Files

- `SKILL.md`: the stage contract, the five rules, the spec and its pages, and the six steps.
- `scripts/output.ts`: the output schema and the `approved-page` verifier.
- `scripts/output.test.ts`: their tests.
- `evals/evals.json`: eval cases for the skill.
- `tsconfig.json`: typechecks `scripts/`.
