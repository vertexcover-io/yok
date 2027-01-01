---
name: visual-pr
description: >
  Create or update a pull request with a clear title, visual change outline, and validation
  evidence. Runs as the pipeline's pr stage, after commit, where it also pushes the branch; also
  use it when asked to raise a PR or improve a PR description.
summary: |-
  Name each pull request opened or updated on its own line, by repo, number and what it changes
  for the user. Add what is still open, when anything is.
  For example:
    Opened 1 pull request
    checkout-web #204: customers can pay with a saved card
    Still open: 1 review finding
mode: inline
allowed-tools: [Bash, Read, Write, Grep, Glob]
tier: deep
consumes:
  - artifact: plan
    optional: true
  - artifact: proof-report
    optional: true
produces:
  - artifact: pr-description
    path: pr-description.md
    optional: true
    internal: true
protocols: []
scopes: []
references:
  description-template:
    path: references/pr-description-template.md
    description: The sections a PR body carries and what each one holds.
  visual-guide:
    path: references/pr-visual-guide.md
    description: How to draw the change outline's diff blocks, trees and diagrams.
---

# Visual PR

Publish a reviewer-focused PR title and description for the current task. Outside a run, commits
and pushes belong to the caller; this skill works with a branch that is already pushed.

## In a run

RUN below is the run's spec name. The input holds `workspace`, the create-workspace stage's
output, and `task`, the request or ticket text. It may also hold `qa`, the QA stage's output:
its verdict in `status`, its `reason`, its `report` path and one `gaps[]` entry per requirement
it could not verify, each with `req` and `mechanism` (what blocked it). `qa` is null when QA
did not run in this run: say so in the body's QA section, or in the reply, and claim no
verification. Do every step once per repo in the workspace,
inside its `worktreeDir`, and skip a repo whose branch has no commit past its base. Print each
repo's base branch with `yok orchestrate get workspace.repositories.NAME.git.baseBranch --run RUN`.

**A run on a pull request's branch.** When the branch tracks a branch other than its own
(`git rev-parse --abbrev-ref @{upstream}` prints `origin/NAME` and NAME is not the branch), the
run was started on that pull request and works on its branch. Do this instead of the steps below:

1. Push with `git push origin HEAD:NAME`, never with force. If it is refused, stop and finish the
   stage with `--error -` naming the commits on origin this checkout lacks.
2. Find the open pull request whose head is NAME with `yok orchestrate pr find --head NAME`. Open
   no pull request and leave its title and description as the author wrote them.
3. Reply on it with `yok orchestrate pr comment NUMBER --body -`, adding `--reply-to URL` when
   the task has an `Asked in URL` line, so a request made in a review thread is answered there.
   It prints the comment's `url`. Write the reply as plain prose: what was done and the commits
   that did it, QA's verdict from `qa` with each gap and each open question in `needsRule`, and that the pull request is ready for
   another look only when QA passed. Name people by login without `@`.
4. Finish with `PR_ACTION` `updated`, the pull request's URL and number, and the artifacts
   `{"type":"pull-request","name":"REPO","url":"PR_URL"}` and
   `{"type":"pr-comment","name":"REPO","url":"COMMENT_URL"}`, with no description file.

Otherwise, push the branch before step 1. The commit stage may have rewritten commits that were
already pushed, so the push may need force. Force only over commits this checkout is known to hold:

```bash
BRANCH=$(git branch --show-current)
git fetch origin "$BRANCH" 2>/dev/null
REMOTE=$(git rev-parse --verify --quiet "origin/$BRANCH")
```

- No `REMOTE`, or `REMOTE` is an ancestor of `HEAD`: `git push -u origin "$BRANCH"`.
- `REMOTE` is an ancestor of `refs/yok/pre-squash/$BRANCH`: the squash rewrote those commits
  and the new history holds their work. Push with a lease on that exact commit, so the push is
  refused if the remote moves after this check:

  ```bash
  git push --force-with-lease="refs/heads/$BRANCH:$REMOTE" -u origin "$BRANCH"
  ```

- Otherwise the remote holds commits this checkout never had. Do not push. Stop, name those
  commits, and finish the stage with `--error`.

Check ancestry with `git merge-base --is-ancestor`. A bare `--force-with-lease` is not enough
here: the fetch above moves the lease to whatever the remote now holds. If a push is refused,
stop and report it; never fall back to a plain `--force`.

Read the references with `yok orchestrate skill ref visual-pr.description-template` and
`yok orchestrate skill ref visual-pr.visual-guide`, not by path.

**Save the body** as `.yok/RUN/artifacts/pr-description.md`, or `pr-description-NAME.md` per repo
when the workspace has several. Before you write one of several, list it on the run's page with
`yok orchestrate artifact add NODE_RUN_ID --run RUN --type pr-description --path artifacts/pr-description-NAME.md --internal`,
where NODE_RUN_ID is the id in the stage's `done` command.

**Finish the stage** with two artifacts for each repo, with the repo's name as `name`: its
description, `--artifact '{"type":"pr-description","name":"REPO","path":"artifacts/FILE"}'`, and a
link to its PR, `--artifact '{"type":"pull-request","name":"REPO","url":"PR_URL"}'`. The run's last
Slack message lists every `pull-request` link. The stage's output is the result below for each repo.

## Steps

Every pull request action below goes through `yok orchestrate pr`, which works on the host the
project's config names. When one exits non-zero, its message names the host and the fix: stop
and report it.

1. **Name the branches.** Take the head branch and the base branch from the caller's context.
   For a new pull request without a supplied base, use the repository's default branch. When
   the caller supplies a doctor-approved skip, return the `skipped` result below and stop.
2. **Find the open pull request.** Run `yok orchestrate pr find --head BRANCH`. It prints the
   open pull request for that head, or `null` when there is none; a closed or merged one never
   comes back. When its `base` is not the base from step 1, stop and report both, since
   `pr open` refuses to update it. When the caller names a pull request, read it with `yok orchestrate pr view PR`
   and check its branch and that its `state` is `open` before changing it.
3. **Read the change.** For an existing pull request, read its diff with
   `yok orchestrate pr diff PR`; for a new one, compare the pushed head with the base. Read
   enough surrounding code to explain the final behaviour, and use the ticket, plan,
   verification reports and existing description when they exist. Local unpushed work is not
   part of the pull request. When the input holds `qa`, write the body's QA section from it.
4. **Write the title and body.** Read the references `description-template` and
   `visual-guide` first. Give a short title naming the concrete change and follow the template
   for the body. On an update, keep the human-added context that still holds, and change only
   the title or the body when the caller asks for only one.
5. **Publish.** Save the body where "In a run" says, or in a temporary Markdown file outside a
   run. Run `yok orchestrate pr open --head BRANCH --base BASE --title TITLE --body -` with the
   body in a quoted heredoc on stdin. It opens the pull request, or updates the open one for
   that head and leaves its draft state alone, and prints `action` (`created` or `updated`) and
   the pull request.
6. **Confirm and return.** Check the printed `title`, `body`, `url`, `number` and `state` match
   what was asked. Return the result below with `PR_ACTION` from `action`, plus the saved body
   path. On a failure, report the action that failed and any pull request already opened or
   changed, and never open it again blindly.

## Return values

| `PR_ACTION` | Meaning | `PR_URL` and `PR_NUMBER` |
|---|---|---|
| `created` | A new PR was created and confirmed. | The PR's URL and number. |
| `updated` | An existing open PR was updated and confirmed. | The PR's URL and number. |
| `skipped` | Setup explicitly approved skipping publication. | Both null; include the skip reason. |

This skill does not merge PRs or change labels, reviewers, or milestones.
