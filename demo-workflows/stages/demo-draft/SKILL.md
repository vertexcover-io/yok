---
name: demo-draft
description: Test stage. Writes a short draft from the brief.
mode: inline
allowed-tools: [Bash, Read, Write]
tier: fast
inputs:
  description: The draft's name and its angle.
  schema: demo-draft.input.v1
outputs:
  description: Where the draft was written.
  schema: demo-draft.output.v1
  module: ../schemas.ts
consumes:
  - artifact: brief
produces:
  - artifact: draft
protocols: []
scopes: []
references:
  draft-format:
    path: references/draft-format.md
    description: The layout every draft follows.
---

# Demo Draft

A test stage for workflow runs. The input is `{ "name": NAME, "angle": ANGLE }`. `RUN_NAME` below
is the run's name.

## Steps

1. Read `.yok/RUN_NAME/artifacts/brief.md`.
2. Run `yok orchestrate skill ref demo-workflows/stages/demo-draft draft-format` and follow the
   layout it prints.
3. List the draft on the run's page:
   `yok orchestrate artifact add NODE_RUN_ID --run RUN_NAME --type draft --path artifacts/drafts/NAME.md`,
   where NODE_RUN_ID is the id in the stage's `done` command.
4. Write the draft to `.yok/RUN_NAME/artifacts/drafts/NAME.md`.
5. Finish the node with `--artifact '{"type":"draft","name":"NAME","path":"artifacts/drafts/NAME.md"}'`, and reply with:

   ```json
   { "draft": "artifacts/drafts/NAME.md" }
   ```
