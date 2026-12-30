# Working instructions

Shared by the stages that change code. RUN is the run's name.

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
  else. The code-review stage never runs them. The fix stage never runs them between fixes: where its input
  asks for them, they run once, at its end, after the last fix. Everywhere else, `testAll` that also
  runs e2e tests is replaced by the unit and integration test files.
- **Never the same run twice.** A command that passed on this `HEAD`, with no file changed since,
  is not run again: reuse its result, this stage's or an earlier stage's when its artifact names
  the same `HEAD`.
- **Build once.** Where the runner can test an existing build, build once and run each later test
  command against that build until a source file changes.

## Push

Outside a run, never push: say what is ready to push and let the user do it. In a run, do these in each
repo, one after the other. NAME is the remote branch: the one the checkout's branch tracks
(`git rev-parse --abbrev-ref @{upstream}` prints `origin/NAME`), or with none its own name.

1. **Look at the pull request.** When the run has one for this repo, a `pull-request` artifact in
   `yok orchestrate get nodeRuns` whose `name` is the repo's, read its `state` with
   `yok orchestrate pr view URL`, URL being the artifact's link. When it is not `open`, push nothing here,
   say in the stage's result that the pull request is merged or closed, and go on to the next repo.
2. **Push what is not pushed yet**, an earlier step's commits included: `git push origin HEAD:NAME`, with
   `-u` when the branch tracks nothing. Never force-push.
3. **When the push is refused because the remote branch has commits this checkout lacks**, take them in:
   1. Run `git fetch origin NAME` and `git merge origin/NAME`. Never rebase. When the merge conflicts, run
      `git merge --abort` and finish the stage with `--error -`, naming their commits.
   2. Run the checks this stage ran before the push again. Fix what their commits and yours break together;
      leave a failure their commits cause alone, and name it in the stage's result.
   3. Push once more. When that is refused too, finish the stage with `--error -`, naming their commits.

The push is done when every repo has no dirty tracked file and, where its pull request is open or there is
none, nothing in `HEAD` that the remote branch lacks.
