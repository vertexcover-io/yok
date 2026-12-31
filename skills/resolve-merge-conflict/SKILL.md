---
name: resolve-merge-conflict
description: "Resolves git merge, rebase, cherry-pick and stash-pop conflicts, stopped locally or reported on an open pull request, by recovering the intent behind each conflicting change, then finishing the merge. Use when git stops on conflicts, when a pull request says it cannot merge because of them, or when the user asks to resolve a conflict or which side to keep. Handles conflicts only: git-commit writes ordinary commits. Outside a run it pushes only to return an open PR's resolution, and asks first."
summary: |-
  Say whether the base was merged and how many files conflicted. Then say, for each clash that
  mattered, what was kept.
  For example:
    Merged main, 2 files conflicted
    Kept both: the new coupon rule and the saved cards
mode: inline
allowed-tools: [Bash, Read, Edit, Grep, Glob]
tier: deep
protocols: []
scopes: []
---

# Resolving merge conflicts

A conflict is two intents meeting, not two texts. Recover both intents before touching a hunk, or
the resolution compiles and means the wrong thing.

## In a run

The input holds `workspace` (the create-workspace stage's output) and what conflicts, in one of two
forms. BASE below is the branch to merge.

| The input has | Repos that conflict | BASE |
|---|---|---|
| `conflicts`, a list of `repo` and `base` | each entry's `repo`, by its `name` in `workspace` | that entry's `base` |
| `base` and `hasConflicts` | every repo in `workspace` when `hasConflicts` is true, else none | `base` |

`push` is `false` when a later step pushes this step's work with its own; without it, this step pushes.

1. **Finish at once when nothing conflicts.** Finish the stage with the output
   `No conflict; nothing merged.` and change nothing.
2. **Merge the base.** In each repo that conflicts, work in its `worktreeDir`: run
   `git fetch origin BASE` and `git merge origin/BASE`. Merge, never rebase: the branch belongs to
   an open pull request.
3. **Resolve.** Follow the steps below, from **See the current state** to **Finish the merge**.
   Commit without asking: nobody watches this stage. A check that failed before the
   merge too is a later stage's work: leave it.
4. **Push**, unless `push` is `false`, as the Push section of
   `yok orchestrate skill ref implement.working-instructions` says.
5. **Finish.** Finish the stage with the Reporting lines below as the output, adding, when `push` is
   `false`, that the merge is not pushed yet.

## When the conflict is on an open PR

Nothing has stopped locally yet, so bring the conflict here first, then run the steps below.

1. **Keep others' work safe.** Stop if the working tree is dirty and say so. Never stash or
   discard someone's uncommitted work.
2. **Check out the pull request.** Run `yok orchestrate pr checkout NUMBER`. It switches to the
   pull request's branch, tracking origin's, and prints the pull request: BASE is its `base`,
   the branch it merges into, and its `repo` names the repository it lives in. A pull request from
   a fork, or one whose repo is not origin's, is refused; report the message and stop, since yok
   works only on same-repo pull requests.
3. **Merge the current base.** Fetch BASE from the remote that points at `repo`: `origin` in an
   ordinary clone. Record BASE_OID, that remote's tip of BASE, then
   `git merge REMOTE/BASE`. Merge, not rebase: a rebase rewrites a branch other people may
   have pulled, and needs a force push. Rebase only when asked to.
4. **Prove the base is current.** Once **Finish the merge/rebase** below is done,
   `git merge-base --is-ancestor BASE_OID HEAD` must exit 0. Anything else means a stale copy
   was merged; fetch from the right remote and merge again.
5. **Push.** Show the resolution and ask before pushing, unless nobody is there to answer. Then
   `git push`. If a rebase was asked for, `git push --force-with-lease`, never `--force`. If the
   push is refused, stop and report it.
6. **Confirm it merges.** Run `yok orchestrate pr view NUMBER --discussion`; it is done when
   `hasConflicts` is false. True means the base moved while you worked: go back to step 3.

## Steps

1. **See the current state** of the merge/rebase. Check git history, and the conflicting files.
   Then check the incoming side is not a stale copy. Name it from the first line of MERGE_MSG
   (`Merge branch 'NAME'`; `git rev-parse --git-path MERGE_MSG` finds the file, worktrees included),
   or for a rebase from `git reflog -1` (`rebase (start): checkout NAME`). Run `git fetch`, then
   `git merge-base --is-ancestor NAME@{upstream} INCOMING`. INCOMING is `MERGE_HEAD`, or for a
   rebase the commit in `git rev-parse --git-path rebase-merge/onto`. When NAME is already a remote
   ref such as `origin/main`, compare against NAME itself. Exit 1 means the incoming copy is behind
   its remote: say so, finish this resolution, then merge or rebase onto the fresh copy and resolve
   what that brings. Never abort to restart. With no upstream to compare against, say the check
   could not run.

2. **Find the primary sources** for each conflict. Understand deeply why each change was made, and
   what the original intent was. Read the commit messages, check the PRs, check original
   issues/tickets.

3. **Resolve each hunk.** Preserve both intents where possible. Where incompatible, pick the one
   matching the merge's stated goal and note the trade-off. Do **not** invent new behaviour. Always
   resolve; never `--abort`.

4. Discover the project's **automated checks** and run them, typically typecheck, then tests, then
   format. Fix anything the merge broke. In a yok repo the commands are already named per
   package under `packages.NAME.commands` in `orchestrate.config.yaml`; read them from there
   rather than guessing.

5. **Finish the merge/rebase.** Stage everything and commit. If rebasing, continue the rebase
   process until all commits are rebased. The concluding commit is the merge's own, not a change of
   yours — but where the project asks to be consulted before committing, show the resolution and
   wait, unless this is a stage of a run or nobody is there to answer.

## Reporting

Say which side won each incompatible hunk and why, in one line each. A resolution nobody can audit
is a silent rewrite of somebody's change.

## Source

Adapted from [mattpocock/skills](https://github.com/mattpocock/skills/tree/main/skills/engineering/resolving-merge-conflicts)
(MIT).
