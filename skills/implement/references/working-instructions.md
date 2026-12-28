# Working instructions

Shared by the implement and fix stages. RUN is the run's name.

## Commands

Read the project's orchestrate config (`orchestrate.config.yaml` or `orchestrate.config.json`
at the repo root). Each package's `commands` holds its `testAll`, `testFile`, `typecheck` and
`lint`; use the packages that own the files you change. A missing config or a declared command
that cannot run is a blocker. An omitted command is `NOT_APPLICABLE`, with a reason. The run's
baseline, when there is one, is `.yok/RUN/artifacts/baseline.json`; use it to tell an existing
failure from a regression.

Load `code-quality` before edits and `tdd` before changing code.

## Running checks

A run that can say nothing new is not made:

- **Smallest run that answers the question.** One test while writing it, its file once it
  passes, the failed tests while fixing a failure. `testAll` runs where the stage's skill says,
  and nowhere else.
- **Once the failing tests are known, only those run** until none of them fails. Then the full unit and
  integration suite runs once, as the sanity check.
- **Never a simulator to check a small thing.** E2e tests run where the stage's skill says, and nowhere
  else. The code-review stage never runs them. The fix stage never runs them between fixes: where its skill
  says to run them at all, they run once, at its end, after the last fix. Everywhere else, `testAll` that also
  runs e2e tests is replaced by the unit and integration test files.
- **Never the same run twice.** A command that passed on this `HEAD`, with no file changed since,
  is not run again: reuse its result, this stage's or an earlier stage's when its artifact names
  the same `HEAD`.
- **Build once.** Where the runner can test an existing build, build once and run each later test
  command against that build until a source file changes.

## Push

In a run, push each repo's branch to its remote branch: the branch's upstream when it has one
(`git rev-parse --abbrev-ref @{upstream}` prints `origin/NAME`; push with
`git push origin HEAD:NAME`), else `origin/BRANCH`, with `git push -u origin HEAD:BRANCH`. The stage is done only when every repo has
no dirty tracked file and `HEAD` equals that remote branch. Outside a run, never push: say what
is ready to push and let the user do it. Never force-push; when the remote holds commits this
checkout lacks, finish the stage with `--error -` naming them.
