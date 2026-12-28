# To do

## Don't lose a step's reply when its log event fails

When `next`, `exec` or `done` works but storing its `orchestrate.*` event fails, the call exits 1
and the skill never sees the reply, though the step itself was recorded. Print the reply anyway
and warn that the log failed. See `logCall` in `packages/core/src/runs.ts`.
