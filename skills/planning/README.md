# planning

Turns an approved design into a plan a coder can build from without opening the codebase: phases cut as vertical slices, every change written as a diff, and the test scenarios that prove each phase. It is the second approval gate in the `task` workflow.

## When it runs

The `task` workflow runs it as the `planning` stage, after design and before implement. `quick` has no planning stage.

Standalone, invoke it with `/yok:planning` in Claude Code or `$yok:planning` in Codex, or ask "plan this" or "how should we implement" once a design is approved. Without an approved `design.md` it runs the `design` skill first.

## What it does

- Reads `design.md` in full and stops if its status is not `approved`. In a run that skipped the design stage, plans from the task instead, after setting aside any draft that stage left, correcting the list of design frames and choosing how exactly they are followed. Dispatches sub-agents to locate code and binding ADRs and docs, and reads the design frames ticket-fetcher collected, then reads every file a step will edit.
- For every screen the task builds or changes, dispatches a screen search agent, decides reuse, extend or new, screenshots the existing screen from the running app when the project's planning extension says how, and writes plan.md's `## Screen Reuse` section: the frame and the screenshot side by side, with the list of adjustments. The reviewer audits each choice on the plan page.
- For a task with design frames, reads the layout guide the project's `AGENTS.md` names, where it names one, and writes plan.md's `## Screen Decisions` section: each screen's regions named once, the regions the task reuses and so leaves as the app has them, then what absorbs height, what the keyboard does, how a picture of unknown shape is fitted, and one `frames differ` row for every frame that disagrees with the guide or with another frame of its screen. Each answer comes from the guide, the app's existing screen or the frames, in that order. A project with no layout guide is planned without one.
- Cuts the phases. Each is a vertical slice that can be tested end to end on its own; phase 1 is the thinnest slice that proves the wiring. 
- Writes each phase's steps, then lists every outcome the feature needs, has a second sub-agent list them independently, and gives each outcome one home: a scenario, an existing test, a deploy check or a question for the user. Then writes `plan.md`.
- Tries every account, key and device the scenarios need by using it, and writes what happened in plan.md's `## QA Access` section. No secret's value is written anywhere.
- Asks the user once, in one round before the plan is shown for approval, about everything a person must decide or supply: a screen decision the layout guide, the app and the frames leave open, frames that differ, access that failed, an outcome that needs a product call, and a contradiction between the design and the code, each with what was found and a recommended answer. The answers are written down in the plan, and only the user's answer changes `design.md`. With the run's `interaction` policy off there is no round: screen questions take the recommended answer with the source `assumed: REASON`, and access that fails stops the run only when no scenario could be verified without it.
- Reviews its own work with lookup checks, then sends a fresh sub-agent to confirm every diff's context lines exist in the files. Sends each decision to the `adr` skill.
- Shows the user the phases, the matrix counts and the file links, and asks for approval. A revision is applied and asked again.

## Inputs and outputs

Reads `task` (the task text) and optional `workspace` (the worktrees to read code in). Consumes the `design` artifact, `.yok/RUN_NAME/artifacts/design.md`, when there is one.

Produces the `plan` artifact: `.yok/RUN_NAME/artifacts/plan.md` plus `artifacts/phases/phase-N.md`, one per phase. The stage has no other output.

## Files

- `SKILL.md`: the stage contract and the seven steps.
- `references/plan-sections.md`: the `plan.md` and `phase-N.md` contract.
- `references/step-card.md`: the parts of an implementation step and how a change is shown as a diff.
- `references/test-scenarios.md`: how to derive scenarios and pick each one's test level.
- `references/docs-scout.md`: the brief for the sub-agent that finds binding docs.
- `references/screen-search.md`: what each screen search agent follows to find the existing screens that could show one design, by layout and job.
- `references/screen-reuse.md`: how the plan decides reuse, extend or new per screen, and the `## Screen Reuse` section's shape.
- `references/design-clashes.md`: how the plan lists each place a frame differs from an existing shared component or style, and the `## Design Clashes` section's shape.
- `references/decisions-and-access.md`: what settles how a screen behaves, the `## Screen Decisions` and `## QA Access` sections' shapes, how frames are tested against each other and the layout guide, and how each account, key and device is tried.
- `references/icon-reuse.md` and `scripts/icon-reuse.ts`: the script shortlists the app's image sets for each exported icon, ranking once with gradients painted black and once in true colour, each by 0.5 × glyph score (how close the glyphs' thinned centrelines lie) + 0.5 × shape score (outline and edge overlap), and writes each candidate's file facts (type, tintable, plate) and one contact sheet per icon. A Sonnet sub-agent runs it in the background while the plan is written, reads the sheets, calls each icon reuse, reuse-with-change (with the developer's How line) or new, and writes `icon-reuse.md`, which the plan copies in; steps name icons by file, so nothing waits for it. The reference holds its brief, the changes a developer may make without editing the file, and the `## Icon Reuse` section's shape.
- `scripts/plan.ts`: the `design-coverage` verifier, which rejects a plan that leaves a frame of the design, from `design/INDEX.md` or the export's own list, unclaimed. The `outcome-homes` verifier rejects a plan whose Test Matrix leaves an outcome without one home or its type, holds an unanswered `ask:`, is not numbered in order, or disagrees with the outcome ids on the scenario rows. The `icon-coverage` verifier rejects a plan whose `## Icon Reuse` table has no row for an icon in the export's icons folder, a call other than reuse, reuse-with-change or new, a reuse row naming no image set, or a reuse-with-change row with no How. The `spec-coverage` verifier rejects a plan that leaves an element of `design/spec.yaml`, on a screen it builds, without a UI mapping row. The `screen-decisions` verifier rejects a plan whose `## Screen Decisions` section misses a screen that has a built frame, an entry's `Regions:` or `Reused:` line or its `absorbs height` or `keyboard up` row, holds an empty cell or a repeated id, names a source outside the five forms, or uses an `assumed` source in a run whose `interaction` policy is on; a plan with no built frame owes no entry. The `qa-access` verifier rejects a plan with no `## QA Access` section, a row with nothing in `Tried`, or, with `interaction` on, a row that fails and that no `## Decisions` entry names. Both read the policy from the run's stored state and name every fault in one pass. Tests beside it.
- `evals/evals.json`: an eval suite.
