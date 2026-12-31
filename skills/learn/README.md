# learn

Turns a correction from the current session, or a question QA could not settle, into a short learning in `docs/learnings/`, after you pick between different fixes. Every proposal, accepted or not, is logged so the skill itself can be measured and improved.

## When it runs

- **As the `learn` stage of the `task` workflow**, right after the plan is approved, while you are still at the terminal. It looks at what you said during design and planning (chat, plan comments, `Revise` notes) and asks about the corrections worth keeping. A failure here never stops the run.
- **As the `learn` stage after the QA loop and the pull request**, when the workflow passes it `needsRule`, the items QA could not settle. The pull request is already open and does not wait for it; the run stays open until the questions are answered. It asks each item's question once, beside the corrections since the last pass.
- **After each push once the run's PR is created**: yok's Stop hook (`offer-learn` in `packages/core/src/hooks/stop.ts`) checks that the run's `pr` stage has completed (retro may still be running), that the agent ran `git push` in its reply, and that you typed something since the last learning session. Then it has the agent ask whether to start a learning session; on yes it runs learn. The agent asks only if what you typed corrected it.
- **By hand** with `/yok:learn` in Claude Code or `$yok:learn` in Codex, for example after the PR. In a yok run it looks only at what was said since the last pass; in any other session, at the whole session. With a rule (`/yok:learn use pnpm here`) it turns that rule into a learning.

Outside a yok run, learn reads only the current session and keeps no mark of the last pass, so a second `/yok:learn` reads the session again; what the first one logged is not asked about twice. One-off steering and PR review comments are not learnings.

The agent needs Sonnet or Opus: on Haiku the learning files and events were not reliable (see `evals/baseline.md`).

## What it does

- Lists what you said since the last pass (`scripts/candidates.ts`), then finds the corrections worth keeping: ones that would recur, would have prevented the mistake, and say what to do. Most sessions have none.
- Checks `docs/learnings/index.md`. The same lesson gets an occurrence line; a contradicting one is replaced, and the old file deleted.
- Offers a lint rule, type or test instead of prose when one could catch the mistake.
- Otherwise asks you to pick one of up to three different fixes, write your own, or reject it with a reason.
- Writes `docs/learnings/<title>.md` (a short body, then `Occurrences` and `Stale when`) and its index line. It goes in with your current changes.
- For each item from QA (`references/qa-items.md`):
  - An answer that holds on every screen becomes a learning. When a learning from an earlier run already answers the question, it asks nothing and adds the occurrence to that learning.
  - An answer about one screen is written nowhere and goes in the reply.
  - An answer the build does not follow is listed in the reply as a follow-up, with a ready `yok run quick --prompt "…"` line. It never changes code or starts a run.
  - With the pull request open, it commits the files it wrote to the run's branch in one `docs:` commit and pushes it.
  - With the run's `interaction` policy off it asks and writes nothing, and lists the open questions in the reply.
- Logs one event per candidate to `.yok/learning-events/<session id>.jsonl`, with the yok version and the ids of the transcript messages the learning came from. An item from QA has no such messages, so its event holds the item itself (`qaItem`) and the logger refuses a quote on it. Samskara's watcher uploads these from enabled folders.

## Files

- `SKILL.md`: the steps and the event fields for each outcome.
- `references/learning-format.md`: the learning file and index line format.
- `references/qa-items.md`: the steps for QA's items, read only when the stage gets `needsRule`.
- `scripts/log-learning-event.mjs`: validates an event, looks up the message ids in the session transcript, and appends it.
- `scripts/candidates.ts`: prints what the user said since the last pass, or outside a run in the current session, each with the agent's reply before it. Reads transcripts with `@yok/sdk`'s readers. A pass in a run ends with a `learning.reviewed` event in the run's log, which is where the next one starts.
- `scripts/transcript.mjs`: parses a session transcript, for `log-learning-event.mjs`.
- `scripts/plugin.mjs`: the plugin's name and version from its manifest (events folder, `skillVersion`).
- `scripts/*.test.mjs`, `scripts/*.test.ts`: unit tests.
- `evals/evals.json`: evals for the pass with QA's items, written and not run yet.
- `evals/sim/`: simulated multi-turn sessions against a dummy repo, end to end to Samskara (costs model calls; run by hand). `evals/baseline.md` has what they measured.
