# Run policies

A policy is a rule that applies to the whole run. The `next` reply lists them under `policies`.

Each heading below is one policy and one value, written `## NAME: VALUE`; `MINUTES` stands for any
number above 0. Follow every heading that matches a policy in the reply. If a policy has no matching heading, it is the default and
there is nothing to do. Some stage skills also say what a policy means for their own work; follow
both.

## interaction: false

Stages decide for themselves and ask the person only what they truly cannot decide. The run
waits for that answer, or for as long as `questionTimeout` says.

- Sort each open question:
  - An assumption has a sensible answer from the task or the code. Use it, and write it down
    where the stage's document lists assumptions. A stage with no document says it in its
    `--summary`, on a line that starts "Assumed:".
  - A question needs a call only a person can make, such as a security trade-off or a product
    call. In the code-review, qa and fix stages, ask it as the next item says. In any other
    stage, such as design or planning, it is a blocker. It is a blocker in every stage on
    Codex, and in a run a trigger started, where `allow-question` refuses.
  - A blocker stops the node outright. Finish the node with `done NODE_RUN_ID --error -` and
    list the questions a person must answer, in under 500 characters. This fails the run.
- **Open the question before asking.** Run
  `yok orchestrate allow-question --run NAME --reason TEXT`, the reason naming what cannot be
  decided, then ask in one question call of up to 4 questions. That call's answer, or the
  node's end, closes the question; to ask more, run `allow-question` again. Ending the turn to
  ask in plain text is still refused.
- **Relay a sub-agent's question the same way.** A sub-agent cannot open a question itself, so
  when one sends you a question, run `allow-question` with a reason naming its node and what it
  asks, then ask it and send back the answer.
- After the `pr` stage completes, a person is reviewing. The learn offer that follows a push may
  ask its one question with the question tool without `allow-question`, in the turn the offer
  is made; the offer closes when that turn ends. The learn session it starts asks in plain text
  and waits for the answer.
- Both learn stages, after planning and after qa, finish without writing, logging or marking
  anything. The corrections wait for a learn session after the PR, and the second stage lists
  qa's open questions in its output.
- When `await-approval` prints `autoApproved: true`, the file is approved. Go on with what the
  stage does after an approval, in the same turn; do not end the turn to wait.

## learning: false

The run keeps no learnings.

- The learn stage finishes at once with an empty output: it lists no candidates, asks nothing,
  and writes, logs and marks nothing.

## questionTimeout: MINUTES

A question waits this many minutes for a person. Then yok answers it, and the answer you get opens
`No one answered in MINUTES minutes`. This holds in every step on Claude Code. An approval
requested with `await-approval` still waits for a person.

1. **Treat every question of that call as open.** Nobody chose, agreed to or allowed anything.
2. **Pick what to do.** Take the option you recommended when it is safe and can be undone.
   Otherwise take the safest option there is, which is often to leave the thing as it is, and
   leave undone whatever needs a person's permission.
3. **Record an assumption,** where the stage's document lists assumptions. A stage with no document
   says it in its `--summary`, on a line that starts "Assumed:". Wherever a skill records an
   answer or a decision as the person's, record this as assumed instead.
4. **Never assume an approval.** Nobody approved. Do what the skill says for an unattended run.
   When it says nothing, leave the thing as it is and name it in the reply. Never write a file
   that records an approval.
5. **Go on with the work.** Do not ask the same question again.

When the question came from a sub-agent, send it the reply word for word, and it does the same.
