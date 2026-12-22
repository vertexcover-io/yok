# constraints

Writes the layout rules of every screen a plan builds as `constraints.yaml`, which implement builds from and [assert](../assert/README.md) checks the running app against.

## When it runs

Once in the `task` workflow, after the plan is approved and before `implement`. A task with no design frames gets no file, and `assert` then has nothing to check.

## What it does

1. Opens every frame the plan's `## Design Frames` table builds, with the export's layout data and the project's own layout rules.
2. Writes one entry per screen: its states (empty, filled, a tall picture, a wide one, long text), its elements with what each is attached to and what gives way, and its rules, each one comparison of edges such as `logo.width = mockup.width`.
3. Checks the file with `scripts/constraints.ts`, which also prints its hash. `assert` refuses a file whose hash has changed, so no later stage can loosen a rule to pass.

## Inputs and outputs

- Reads: the `plan` artifact, the design export, and the project's `AGENTS.md`.
- Produces: the `constraints` artifact and the output `{ path, sha256, screens }`, with nulls and an empty list when there is no design.

## Files

- `SKILL.md`: the stage contract and the file's format.
- `scripts/constraints.ts`: the file's schema and rule parser, and the check. Run it as `yok orchestrate skill run constraints.script --run RUN`.
- `scripts/constraints.test.ts`: its unit tests.
