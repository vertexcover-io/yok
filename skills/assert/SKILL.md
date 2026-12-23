---
name: assert
description: >
  Measure the built screens on every device and compare them with the run's constraints.yaml. A
  script runs the project's layout tests, reads the positions they save and decides each rule; the
  agent only starts it and passes on its result. Runs as the pipeline's assert stage, in a loop with
  fix, after implement and before code-review.
summary: Say PASS, FAIL or SKIPPED, the round, and on FAIL how many rules failed.
mode: subagent
allowed-tools: [Bash]
tier: fast
outputs:
  description: Whether every layout rule holds, the report path, and each broken rule as a fix request.
  schema: assert.output.v1
  module: scripts/assert.ts
consumes:
  - artifact: constraints
    optional: true
produces:
  - artifact: layout-report
    optional: true
protocols: []
scopes: []
references:
  script:
    path: scripts/assert.ts
    description: Runs the layout tests on each device, compares positions with the rules, and prints the stage's output.
---

# Assert

The script decides. Never edit code, a test or `constraints.yaml` here, never change what the script
printed, and never judge a result yourself.

RUN below is the run's name. The input holds `constraints` (the constraints stage's output),
`environment` and `round`.

1. Run the `script` reference:
   `yok orchestrate skill run assert.script --run RUN --round ROUND --environment ENVIRONMENT --sha256 HASH`,
   where HASH is `constraints.sha256`. When that is null, leave `--sha256` out. It builds the app and
   runs it on each device, which can take many minutes: run it in the background and wait for it to
   finish. From round 2 on it runs only the screens that failed the round before, each on every
   device; never run the others yourself. Where the project's instructions say how to claim a device,
   claim each one first and release it after.
2. If it exits non-zero, finish the stage with `--error -` and the error exactly as printed. A failed
   layout test is not that: the script reports it as a finding.
3. Finish with the JSON it printed as the output. When it names a `report`, add
   `--artifact '{"type":"layout-report","name":"layout-report","path":"artifacts/layout/round-1/report.json"}'`,
   with this round's number.
