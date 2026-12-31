# The Return

**Read this when:** you write the round's return, at the end of every round (SKILL.md's *The Return*), and when
Step 1 or a later step ends the round `BLOCKED`.

## The prose

**The prose** holds what the report leaves out, as durable facts a later run can act on:

- the derived verdict, the verdict per scenario, and whether the feature works. A `PASS` with open questions reads
  "passed with N open questions", here and in the stage's summary, followed by each question;
- every bug, and which need a decision rather than a fix;
- the `verification/` path and its videos — or that this round is deferred;
- the stack you drove: how it was brought up, its base URL or its app and devices, and at which commit;
- the closing sentence of Step 4;
- the environment findings: every config value that was wrong, service that would not boot, fixture you had to
  build, command that was documented and gone;
- what Step 8 left running and which fixtures it kept.

## The JSON block

```json
{
  "status": "PASS | PARTIAL | FAIL | BLOCKED",
  "reason": "one line, required unless PASS — what failed, or what stopped the round",
  "report": "verification/proof-report.html, or null on a deferred or BLOCKED round",
  "gaps": [{ "scenario": "NN", "req": "REQ_ID", "mechanism": "what blocked it" }],
  "bugs": [{ "id": "NN", "file": "PATH/FROM/THE/REPO/ROOT", "summary": "what is wrong and why", "trigger": "the steps that make it fire", "hint": "the change that fixes it", "askUser": false }],
  "needsRule": [{ "id": "Q1", "screen": "SCREEN", "region": "REGION", "question": "what a person must decide", "saw": "what the build does", "checked": ["R1"] }]
}
```

- **`status` is one of those four bare words** and repeats the derived verdict.
- **`BLOCKED` means you could not drive the feature at all.** Its `reason` opens with the token for what was
  missing — `no-infra:`, `no-agent-browser:`, `no-agent-device:`, `no-ffmpeg:` or `no-bun:` — then names it
  and what you tried. A missing tool names its install: `npm i -g agent-browser && agent-browser install`,
  `npm i -g agent-device@latest`, `npm i -g bun`. Put no password, token or key in it, since the reason goes
  into the pull request: write `***` where one stood in a command or an error, and keep the rest as it was.
  `report` is `null`, and on a missing tool `gaps[]` lists
  every scenario you could not prove against the requirement it carried.
- **`gaps[]` carries one entry per requirement `coverage[]` marks `NOT VERIFIED`**, each with those three
  fields and its own `req`: a scenario that left two requirements unproven gives two entries. A frame not
  reached is one more entry, `scenario` `design`, `req` the frame's `design/` path, `mechanism` the step tried
  and what stopped it.
- **`bugs[]` carries one entry per bug, on a `FAIL` only**, and every `FAILURE` scenario has at least one. Each
  is a fix request the `fix` stage receives on its own, written in your own words: `id` is the scenario
  number, with `.2`, `.3` for a second and third bug in one scenario; `summary` says what is wrong and why;
  `trigger` gives the steps that make it fire; `hint` is the change you would make; `file` and `line` point at
  the cause where you traced it in the code.
- **A bug's `file` is one file, as its path from the root of its repo.** A cause you did not trace to one file
  has no `file` key: an empty `file`, an absolute path and a folder are each refused.
- **A design bug keeps its `D1`, `D2` id, its `summary`, `hint` and `file` from `design-check.json`**: its
  `trigger` names every frame and device that shows it, its `hint` ends with `Breaks:` and its `cites`, then
  `Must hold on:` and its `devices.mustHoldOn`, and `askUser` is set like any other bug's; no other key. The report's `bugs[]` is the
  richer entry for the same bug.
- **`askUser` is yours to set.** `true` where the fix is a product call — two requirements that contradict, a
  fix that would change behaviour somebody intended — and the fix stage puts it to the user. `false` where you
  can name a cause and a fix. With the run's `interaction` policy off, make the call yourself, write it into
  the bug's `hint` unless it is a design bug, whose hint only restates what it cites, and set `false`; set `true` only when you truly cannot decide, such as a security trade-off
  or a product call.
- **`needsRule[]` is `design-check.json`'s list, each item without its `covers`**, on any verdict. It is left out when
  there are none. In the `task` workflow the learn stage after the
  pull request asks a person each question once; in `pr-fix` the reply on the pull request lists them.
