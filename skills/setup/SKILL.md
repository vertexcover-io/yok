---
name: setup
description: >
  Set a project up for yok: detect its packages and commands, write its orchestrate config, run
  every command once to prove it, ask how the team works, and loop on yok doctor until the task
  workflow is ready, then commit the config. Runs as the only stage of the setup workflow, which
  yok init starts; also use it for "set up yok here" or "fix my yok config".
mode: inline
allowed-tools: [Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion]
tier: deep
protocols: []
scopes: []
---

# Setup

Take the project in this checkout from a starter config to one `yok run task` starts on. The
run works in the user's own checkout, commits on the branch they are on (through a pull request
when yok cloned the checkout), and changes only the config and `.gitignore`; keys go into
`.env` by the user's hand.

**Resume-safe.** Every step first reads what is already there and does only what is missing, so
a resumed run carries on where the last one stopped.

**Facts from the repo, choices from the user.** Read commands from the repo's own files: package
manifests, lockfiles, CI workflows, Makefiles and READMEs. Ask the user only what the repo
cannot tell you.

**When the run's `interaction` policy is off,** no one will answer. Take the default each
question names and list it in the stage's summary; a failure only the user can fix finishes the
stage with `--error -` naming it.

## Step 1 — Read the project

1. Find the config: the one file of `orchestrate.config.yaml`, `orchestrate.config.yml` and
   `orchestrate.config.json` at the repository root. CONFIG below names it; every step reads and
   writes that file, in its own format, and never adds a second one. Keep every value it
   already holds unless a later step proves it wrong.
2. **Record the user's own edits once,** before changing either file, in
   `.yok/RUN/setup-user-edits.md`, RUN being the run's name; when that file exists, read it
   instead. Yok init makes two changes: a CONFIG that is new or replaced whole, and a `.yok/`
   line in `.gitignore`. Every other uncommitted line in CONFIG or `.gitignore`, tracked or not,
   is the user's own, which step 6 keeps out of the commit. A repository with no commit holds
   none. Write them to the file, or that there are none.
3. Find the packages: one per folder the root manifest's workspace globs name in a monorepo,
   else one package at `.`.
4. For each package, note its language, package manager and the commands it declares to install
   dependencies, typecheck, lint, run the whole test suite and run one test file.

**Done when:** every package has a name, a path, and a command or a reason it has none for each
of bootstrap, typecheck, lint, testAll and testFile.

## Step 2 — Write the config

Write what step 1 found into CONFIG:

- `workspace.setup`: the command that installs dependencies in a fresh checkout.
- `packages.NAME` for each package: `path`, `description` in one line, `runner` when one tool
  runs all its commands, and `commands` with `bootstrap`, `typecheck`, `lint`, `testAll` and
  `testFile`. `testFile` holds `{FILE}` where the test file's path goes. A command the package
  cannot have is `null`.
- `baseline`: the repo's one command that runs typecheck, lint and tests together, when it has
  one.

Run `yok doctor --json` and read its `orchestrate-config` row. Fix what it names until the row
passes.

**Done when:** the `orchestrate-config` row passes.

## Step 3 — Prove every command

Run each command once from the repository root, `workspace.setup` first. Run each in the
background and wait for it to exit, however long it takes: a command the tool's timeout cuts
off has not failed and proves nothing either way. For `testFile`, put one real test file of
that package in place of `{FILE}`.

A command is proven when it runs the tool over the project's code: a test that fails or a lint
error the code has still proves the command, and goes in the final message. A command that
cannot run, such as a missing script, a wrong path or a tool that is not installed, is wrong:
correct it in the config and run it again. After 3 tries on one command, ask the user with
`AskUserQuestion`: show the command and the last lines of its output, and offer to type the
right command, to set it to `null`, or to stop setup. With `interaction` off, set it to `null`
and name it in the summary.

**Done when:** every command in the config is proven or set to `null` by the user.

## Step 4 — Ask how the team works

ENV below is the `.env` runs read: the repository root's when it exists, else, in a linked
worktree, the main checkout's (the folder holding `git rev-parse --path-format=absolute
--git-common-dir`), else the repository root's, which a key creates.

Ask in one `AskUserQuestion` call, each question with its default first. The default is what
the project already has, read from the config and from the key names ENV sets; where it has
nothing, the default is the first choice listed.

- **Ticket tracker:** none, Linear or Asana. The project has the tracker whose key ENV sets.
- **Slack notifications:** no or yes. The project has yes when the config holds a `notifier`
  block.
- **Git host:** the host `git remote get-url origin` names, GitHub or Bitbucket. The project has
  the host `gitHost` names.
- **How the app runs for QA:** nothing to run, a web app, or an iOS or Android app. The project
  has the entry `environments.default` names.

Then change the config, and ask for keys, only where an answer differs from what the project
has; an answer that matches leaves its block and keys as they are.

The user puts each key into ENV themselves; setup never asks for, reads or prints a key's
value. Before naming a key, check ENV from DIR, the folder that holds it. When
`git -C DIR ls-files --error-unmatch .env` succeeds, ENV is tracked and a key put there would be
committed: ask for no key, leave those tools off, and say why in the final message. Otherwise
make sure `git -C DIR check-ignore -q .env` passes; add `.env` to DIR's `.gitignore` when it
does not. Ask for each key in its own question: name the key and ENV's full path, with added and
skip as the answers. On added, check the name is set with `grep -qE '^(export )?NAME=' ENV`, and
ask again while it is not. On any other typed answer, ask again, keeping that text out of every
message, command and file. A skipped key leaves its tool off.

- **Ticket tracker:** ask for `LINEAR_API_KEY` or `ASANA_API_KEY`. The config needs no
  block: the ticket-fetcher stage picks the tracker from the ticket's link.
- **Slack:** for yes, ask for `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`, and write
  `notifier: { type: slack }` once both are set; a skipped key leaves the config without it.
  For no, remove the `notifier` block.
- **Git host:** write `gitHost: bitbucket` for Bitbucket and leave `gitHost` out for GitHub.
- **The app:** ask the commands that start and stop it and its platform, and write one entry
  under `environments.entries` with `environments.default` naming it: `stackUp` and `stackDown`,
  plus `platform` and `app` for a device. Run `stackUp` and `stackDown` once, as step 3 proves a
  command.

With `interaction` off, take every default and ask for no key.

**Done when:** every answer is in the config or ENV, and the `orchestrate-config` row of
`yok doctor --json` passes.

## Step 5 — Run the doctor until the project is ready

Run `yok doctor --workflow task --json`. A row is open while it fails, and the `git-host` row
is open while it warns too: the task workflow opens its pull request through that login. While
a row is open:

- **A fix in this checkout** (the config, `.gitignore`, a command you can run without the
  user's accounts): apply it.
- **A fix only the user can make** (installing a tool, signing in to an account): ask the user
  with `AskUserQuestion`, naming the row, its detail and its fix, and wait until they say it is
  done. With `interaction` off, finish the stage with `--error -` naming the row, its detail
  and its fix.

Run the doctor again after each fix. Setup never reports the project ready while a row is
open.

**Done when:** no row is open, so the doctor's verdict is `READY` or `DEGRADED`.

## Step 6 — Commit the config

`.env` is never committed. The commit holds CONFIG and `.gitignore`, so the user's other
changes stay out of it. FILES below names those of the two that exist.

1. When none of FILES changed since the last commit, skip the commit.
2. When `.yok/RUN/setup-user-edits.md` lists the user's own changes in FILES, ask the user whether the commit takes
   them too. When they say no, or with `interaction` off, skip the commit and name FILES in the
   final message as left for the user to commit.
3. Find out whether yok cloned this checkout: its entry in `yok project list --json`, the one
   whose `path` is the repository root, holds a `git` URL. The server pulls a clone's branch
   before every run, so a commit made there must reach that branch through a pull request.
4. In a checkout yok did not clone, commit on the current branch:

   ```
   git add FILES
   git commit -m "chore: set up yok" -- FILES
   ```

5. In a clone, note the current branch as BASE, run `git fetch --prune origin`, then
   `git switch -C yok/setup`, which restarts an earlier setup's branch from here. Commit as in
   item 4 and push with `git push --force-with-lease -u origin yok/setup`. Open the pull request
   with `yok orchestrate pr open --head yok/setup --base BASE --title "chore: set up yok" --body -`,
   the body one paragraph on what the config sets up, in a quoted heredoc on stdin. Then switch
   back to BASE. When the push or the pull request fails, put its error in the final message and
   carry on: the commit stays on `yok/setup` for the user to push.

**Done when:** `git status --short -- FILES` prints nothing, or the final message names FILES
as left for the user; in a clone, the checkout is back on BASE.

## Step 7 — Finish

Tell the user the project is ready and give the first run's command, `yok run task --prompt
"..."`, with every proven command that reported failing tests or lint errors listed under it.
In a clone, give the pull request's link, or its error, and say that runs read the config once
the pull request is merged.
Finish the stage with that message as the plain-text output.
