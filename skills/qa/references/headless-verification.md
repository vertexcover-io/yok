# Headless Verification

**Read this when:** the feature has no UI, or a behaviour within it has no screen to drive. Step 2's browser craft
does not apply; the evidentiary bar does.

## The shape of a headless walk

A walk is a sequence of real calls against the running service, not a single request. Four parts, every one of them
captured:

1. **Preconditions** — the records the walk needs, built the Step 1 way. Record what you created and its ids; they
   belong in a proof's `raw`, so a reader can tell your data from the database's, and `given` names them by
   their kind.
2. **The trigger** — the real entry point a user or an integration would hit. `curl -w '\n%{http_code}'`, the exact
   command, status and body.
3. **The read-back** — fetch what should have changed and quote the fields; where the stack's datastore is directly
   reachable, quote the stored row too. A 200 is not evidence that anything was written.
4. **The side effects** — the webhook body, the delivered file, the second document the first one spawned. A walk
   that stops at the primary write leaves the interesting half unproven.

## Prove the code under test ran

The failure mode unique to headless work is a walk that passes without ever reaching the change. Guard against it
with at least one of these per scenario, and say in the report which one you used:

- **A discriminating value.** Seed the precondition so the expected output cannot be produced any other way — a
  value nothing else in the system would write. Then finding it proves the path.
- **A negative control.** Run the same walk with the precondition removed and show the outcome differs. Same value
  both ways means your walk proves nothing about the feature.
- **A branch trace**, where the stack's logs are reachable — quote the debug line naming the function under test.
  The absence of that line is a failing scenario, not a quiet pass.

**A read-back that would have passed before the change is not evidence.** Ask that question of every assertion you
write.

## Traps

- **A 200 that did nothing.** Fire-and-forget handlers, swallowed errors, and after-hooks that catch and continue
  all return success. Read the log and the datastore, never the status alone.
- **Reads that lie.** A service may recompute, cache, or normalise on read — the row you fetch through the API can
  differ from the row on disk, in both directions. When the two disagree, capture both and say which one the
  feature is about.
- **Gates before the code under test.** Entitlements, feature flags, allow-lists, and status preconditions sit in
  front of most interesting paths. When a walk produces nothing, read the gate before concluding the feature is
  unreachable — that reading is what separates a real gap from an early stop (Step 5).
- **Shared datastores.** Where a scenario asserts an absence, count the pre-existing rows before and after — a row
  another run left behind reads exactly like one your walk wrote.

## The order of a headless scenario

This is SKILL.md's Step 3, in the order things happen in.

**Before the first request**

- **Plan, name and set the bar of each scenario as Step 2's *Before the first walk* does** — the fewest
  complete walks that reach every behaviour.
- **Know where each effect lands before a walk fires it**, from Step 1's second answer.

**Each scenario, in this order**

1. **Fire the trigger and keep what the checks rest on.** The request path is the scenario's `url`. Each check
   the reply settles gets a reading of its own, holding the request line, the status and the values that check
   rests on.
2. **Read the written state back** through the product's own API, quoting the fields, and where the datastore
   is directly reachable, the stored row too. That read-back is the reading behind the check on what was saved.
3. **Show the guard.** Give the guard *Prove the code under test ran* asks for a reading of its own, cited by
   the check it guards, whose `found` says in plain words why it shows the code under test ran.
4. **Prove every effect the walk fired at its sink, polling to a hard deadline:**
   - **Email** — open the mail viewer and shoot the received message, as frames.
   - **A job queue** — read the job out of the queue's own storage into a proof naming the queue, the job id
     and its state, dated by the worker's log line. Establish that the queue exists before believing a count.
   - **Webhooks and delivered files** — keep the file as `verification/NN_SLUG.EXT`, listed in `artifacts[]`.

   Where the project says the effect is neutralized in this stack, prove the enqueue and say so. Where the
   stack has no sink for it, the scenario is `NOT VERIFIED` naming that sink.
5. **Give every check its result** by exact-matching what came back against the check's text.
6. **Write it up from the exchange, and append its ledger line**, whatever the verdict. Each step says in
   plain words what was asked of the system and on whose behalf, in the order it was asked.

## Evidence in the report

Frames and videos do not exist here, so the exchange is the whole evidence. Each step says, in one plain
sentence, what was asked of the system and on whose behalf, in the order it was asked. Under it sit the checks
it brings about: accepted or refused, and what was returned or saved. The request line, the status and the values a check rests on go into the `raw` of the proof that check cites,
one proof per check. How such an entry is written, and everything
about grading, coverage, gaps and the derived verdict, is in `writing-the-report.md`.
