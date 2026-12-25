# Finish and clean up

## 1. Merge

Merge the pull request on GitHub or Bitbucket, or from the **PR** tab of the run's page (GitHub only). No workflow yok ships merges for you.

## 2. Remove the copy of the code

Each run leaves its checkout in `.worktrees/`. yok does not delete it, and they add up. List them:

```sh
git worktree list
```

Once the work is merged, remove the folder and its branch:

```sh
git worktree remove .worktrees/BRANCH
git branch -d BRANCH
```

Git refuses if the folder has changes you have not committed. After a squash merge, git does not see the branch as merged; check that it is, then use `git branch -D BRANCH`.

## 3. Delete the run, if you want

```sh
yok rm RUN_NAME
```

This deletes the run's record and its `.yok/RUN_NAME` folder, with the design, plan and proof. It cannot be undone. It leaves the code and the pull request alone.

Keeping a run costs only disk space, and you can still ask it questions later.

## Share a run first

```sh
yok pack RUN_NAME
```

This zips its `.yok` folder into `.yok/RUN_NAME.zip`. The zip holds your prompt, documents and code excerpts, so look through it before you send it outside your team.
