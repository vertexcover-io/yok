---
name: constraints
description: >
  Write the layout rules of every screen a plan builds as one file a script can check: what each
  element is attached to, what gives way, which states it has, and how its pictures fit. Runs once
  as the pipeline's constraints stage, after the plan is approved and before implement.
summary: Say how many screens and rules the file holds, or that the task has no design frames.
mode: subagent
allowed-tools: [Bash, Read, Write, Edit, Grep, Glob]
tier: deep
outputs:
  description: The file's path and hash and the screens it covers; nulls when the task has no design.
  schema: constraints.output.v1
  module: scripts/constraints.ts
consumes:
  - artifact: plan
    optional: true
produces:
  - artifact: constraints
    optional: true
protocols: []
scopes: []
references:
  script:
    path: scripts/constraints.ts
    description: Checks constraints.yaml and prints the stage's output.
---

# Constraints

Turn the approved plan's design frames into `.yok/RUN/artifacts/constraints.yaml`. RUN is the run's
name. implement builds the layout from this file and assert measures the running app against it, so
a rule you get wrong is built wrong and then passes. Nobody edits the file after this stage.

This runs unattended: ask nothing, and change no code.

## 1. Find the frames

Read the `## Design Frames` table of `.yok/RUN/artifacts/plan.md`. With no plan, no table, or no
row the task builds (a `File` cell reading `— not built: REASON` is not built), finish with
`{"path":null,"sha256":null,"screens":[]}` as the output and no artifact.

Open every built row's frame, and read the export's data for it: `spec.yaml`, or a plugin export's
`constraints`, `layoutMode` and `layoutSizing*`. Read the project's layout rules in `AGENTS.md` or
`CLAUDE.md` and every file they send you to.

## 2. Write each screen's entry

One entry per screen, however many frames show it:

```yaml
screens:
  - screen: ChooseMockup            # letters, digits, - and _
    states:
      empty: { shows: "no mockup chosen", frame: design/screens/061.png }
      filled: { shows: "Sweatshirt chosen", frame: design/screens/065.png }
      filled-tall: { shows: "a tall, narrow picture chosen", frame: null }
      filled-wide: { shows: "a wide, short picture chosen", frame: null }
    elements:
      choose_mockup_logo_slot:
        layout: "left of the plus, level with the mockup slot; keeps its size"
        steady: true
      choose_mockup_plus:
        layout: "midway between the two slots"
      choose_mockup_mockup_slot:
        layout: "right of the plus, the logo slot's size; the picture gives way, never the slot"
        picture: fits
        steady: true
    rules:
      - id: slots-same-size
        says: "The two slots are the same size"
        rule: "choose_mockup_mockup_slot.width = choose_mockup_logo_slot.width"
        within: 1
      - id: plus-midway
        says: "The plus is midway between the slots"
        rule: "choose_mockup_plus.left - choose_mockup_logo_slot.right = choose_mockup_mockup_slot.left - choose_mockup_plus.right"
```

- **States.** List each state a frame draws, with `frame` exactly as the plan's `File` cell names it
  (`design/…`): qa takes that frame's screenshot from the state's test. For an element filled at
  runtime (a picture, a name, a list), also list it empty, with a tall picture and with a wide one,
  or with long text, whichever can happen. `frame` is `null` where no frame draws the state.
- **Elements.** The key is the name a test finds the element by: the accessibility identifier or
  test id the plan gives it, else one you choose in the project's style, which implement then uses.
  `layout` says in words what it is attached to and what gives way when there is less room or more.
  - `steady: true`: its size is the same in every state. Set it on every slot, card or button
    whose content changes at runtime, unless the design shows it growing.
  - `picture: fits` where the whole picture must be seen (a product, a logo), `crops` where it may
    fill its frame (a photo behind text).
  - `scrolls: true`: it may reach past the screen's left and right edges. assert checks every other
    element against them without a rule.
- **Rules.** One comparison (`=`, `<=` or `>=`) of `left`, `right`, `top`, `bottom`, `width`,
  `height`, `centerX` and `centerY`, with `+`, `-` and `NUMBER * ELEMENT.EDGE`, spaces around each
  sign. `screen` is the whole screen. `within` is the tolerance in points, 1.5 without it. `states`
  limits a rule to the states where it applies, such as those that show the element.

**Write relations, never coordinates.** The rule must hold on every device in the project's config,
so a frame's `x`, `y` or width in points is not a rule. A number is right only for a gap, a padding,
or a size the design fixes on every device. The plan's `Layout` cell for the frame is the approved
summary: expand it, and never contradict it.

**Cover what a user would notice**: what is centred, which edges line up, which gaps match, what is
the same size, what follows what without overlapping, and what is pinned to the top or bottom.

Where the frame does not settle a relation, take the likeliest and open the element's `layout` with
`Guess:`.

## 3. Check the file and finish

Run the `script` reference (`yok orchestrate skill run constraints.script --run RUN`). It names every
fault in the file at once; fix them and run it again. Then look at each frame once more and check
that every rule is true in it.

Finish with the JSON the script printed as the output and
`--artifact '{"type":"constraints","name":"constraints","path":"artifacts/constraints.yaml"}'`.
