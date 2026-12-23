# Categories

Give each outside comment one of these, written as shown. For a defect, add its sub-type after a
colon, such as `Defects: concurrency`.

| Category | Use it when the comment is about |
|---|---|
| Defects: general | wrong behaviour that fits no sub-type below |
| Defects: concurrency | two actors, ticks or processes acting at once: races, lost updates, double starts |
| Defects: partial-failure | a step that half-completes and leaves state wrong: a crash between two writes, a retry that repeats work |
| Defects: error-handling | an error swallowed, misreported, or turned into the wrong result |
| Defects: upgrade | data or callers from before the change: migrations, old config, stored rows |
| Defects: scope | the change reaches code, data or projects it should not, or misses ones it should |
| Security | a trust boundary: injection, secrets, auth, unsandboxed content |
| Performance | cost that grows wrong: repeated work, unbounded reads, slow paths |
| Spec | the code does something other than what the task, design or plan asked |
| Testing | a missing, weak or wrong test |
| Skill/prompt | a skill's or prompt's text that leads an agent wrong |
| Gate/verifier | a check, verifier or gate that passes what it should refuse, or the reverse |
| Docs/contract drift | docs, comments, schemas or help text that no longer match the code |
| Setup/environment | install, PATH, tooling, platform or configuration |
| UI state | what a screen shows: stale, wrong or missing state |
