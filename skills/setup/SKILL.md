---
name: setup
description: >
  Set a project up for yok: detect its packages and commands, write its orchestrate config, run
  every command once to prove it, ask how the team works, and loop on yok doctor until the task
  workflow is ready, then commit the config. Runs as the only stage of the setup workflow (or
  setup-codex, on Codex), which yok init starts; also use it for "set up yok here" or "fix my yok
  config".
mode: inline
allowed-tools: [Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion]
tier: deep
protocols: []
scopes: []
---

# Setup

Take the project in this checkout from a starter config to one `yok run task` starts on. Setup
changes two files, the config and `.gitignore`, and commits them on the branch the checkout is
on, through a pull request when yok cloned the checkout.

Three rules hold in every step:

- **Resume-safe.** Read what is already there before acting, and do only what is missing.
- **Repo facts, user choices.** Read commands from the files the repo builds and tests itself
  with. Ask the user only what those files cannot answer.
- **Unattended.** When the run's `interaction` policy is off, take the default each question
  names and list it in the stage's summary. Finish the stage with `--error -` when a fix needs
  the user, naming the fix.

## Step 1 — Read the project

1. **CONFIG** is the one file of `orchestrate.config.yaml`, `orchestrate.config.yml` and
   `orchestrate.config.json` at the repository root. Read and write CONFIG in its own format,
   and keep every value it holds until a later step proves that value wrong.
2. **Record the user's own edits**, once per run, in `.yok/RUN/setup-user-edits.md`, RUN being
   the run's name; when that file exists, read it instead. Yok init makes two changes: CONFIG
   written new or whole, and a `.yok/` line in `.gitignore`. Every other line of CONFIG or
   `.gitignore` that the last commit does not hold is the user's own; in a repository with no
   commit, that is every such line. Write each down, or write that there are none. Outside a
   run, keep that record in the conversation.
3. **Find the packages**: one per folder the root manifest's workspace globs name in a
   monorepo, else one package at `.`.
4. **For each package**, find its language, its package manager and the commands it declares
   to install dependencies, typecheck, lint, run the whole test suite and run one test file.

**Done when:** every package has a name, a path, and for each of bootstrap, typecheck, lint,
testAll and testFile either a command or the reason it has none.

## Step 2 — Write the config

Write into CONFIG what step 1 found:

- `workspace.setup`: the command that installs dependencies in a fresh checkout.
- `packages.NAME` for each package: `path`, a one-line `description`, `runner` when one tool
  runs all its commands, and `commands` with `bootstrap`, `typecheck`, `lint`, `testAll` and
  `testFile`. `testFile` holds `{FILE}` where the test file's path goes. A command the package
  cannot have is `null`.
- `baseline`: the repo's one command that runs typecheck, lint and tests together, when it has
  one.

Run `yok doctor --json` and fix what its `orchestrate-config` row names.

**Done when:** the `orchestrate-config` row passes.

## Step 3 — Prove every command

Run each command once from the repository root, `workspace.setup` first, each to its exit
however long it takes; a command cut off by a timeout proves nothing. For `testFile`, put one
real test file of that package in place of `{FILE}`.

- **Proven:** the command ran its tool over the project's code. Failing tests and lint errors
  still prove it; note them for the final message.
- **Wrong:** the command stopped before its tool reached the code. Correct it in CONFIG and run
  it again.

After 3 tries on one command, ask the user: show the command and the last lines of its output,
and offer three answers: type the right command, set it to `null` (the default), or stop setup.

**Done when:** every command in CONFIG is proven or `null`.

## Step 4 — Ask how the team works

**ENV** is the `.env` runs read: the repository root's when it exists; in a linked worktree
without one, the main checkout's (the folder holding
`git rev-parse --path-format=absolute --git-common-dir`) when git ignores it there; else the
repository root's. DIR is the folder that holds ENV.

Ask these four together, each with its choices and the project's current answer as the default:

- **Ticket tracker:** none, Linear or Asana. Current: the tracker whose key ENV sets, else none.
- **Slack notifications:** no or yes. Current: yes when CONFIG's `notifier` block is on, that
  is present without `enabled: false`; else no.
- **Git host:** GitHub or Bitbucket. Current: the host `gitHost` names, else the host
  `git remote get-url origin` names, else GitHub.
- **How the app runs for QA:** nothing to run, a web app, an iOS app or an Android app.
  Current: the entry `environments.default` names, else nothing to run.

Then make CONFIG and ENV match each answer, asking only for the keys ENV does not set yet:

- **Ticket tracker:** its key, `LINEAR_API_KEY` or `ASANA_API_KEY`; CONFIG needs no block.
- **Slack:** for yes, `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`, and a `notifier` block of
  `{ type: slack }` once both are set. For no, no `notifier` block.
- **Git host:** `gitHost: bitbucket` for Bitbucket; no `gitHost` for GitHub.
- **The app:** keep the entry `environments.default` names when it runs this kind of app.
  Otherwise ask the commands that start and stop it, plus its platform and app for a device,
  write one entry under `environments.entries` with `environments.default` naming it, and prove
  `stackUp` and `stackDown` as step 3 proves a command.

**Keys are the user's to write.** Setup checks only that a key's name is set in ENV:

1. When `git -C DIR ls-files --error-unmatch .env` succeeds, ENV is tracked: leave every tool
   that needs a key off, and say why in the final message.
2. Otherwise make sure `git -C DIR check-ignore -q .env` passes, adding `.env` to DIR's
   `.gitignore` when it fails.
3. Ask for each key on its own: name the key and ENV's full path, with added and skip (the
   default) as the answers.
4. On added, check `grep -qE '^(export )?NAME=' ENV`, and ask again until it passes.
5. On any other typed answer, treat the text as a **secret**: discard it, tell the user to
   rotate it if it was a real key, and ask the same question again.

A skipped key leaves its tool off.

**Done when:** every answer is in CONFIG or ENV, and the `orchestrate-config` row of
`yok doctor --json` passes.

## Step 5 — Run the doctor until the project is ready

Run `yok doctor --workflow task --json`. A row is **open** while it fails, and the `git-host` row
is open while it warns too, since the task workflow opens its pull request through that login.
For each open row:

- **A fix in this checkout** (CONFIG, `.gitignore`, a command that needs none of the user's
  accounts): apply it.
- **A fix only the user can make:** ask the user, naming the row, its detail and its fix, and
  wait until they say it is done.

Run the doctor again after each fix.

**Done when:** no row is open, so the doctor's verdict is `READY` or `DEGRADED`.

## Step 6 — Commit the config

FILES names those of CONFIG and `.gitignore` that exist. The commit holds FILES alone.

1. When none of FILES changed since the last commit, skip to step 7.
2. When the record from step 1 lists the user's own edits in FILES, ask the user whether the
   commit takes them too. The default, no, leaves FILES uncommitted for the user; name them in
   the final message and skip to step 7.
3. **Clone:** the checkout is one yok cloned when its entry in `yok project list --json`, the
   one whose `path` is the repository root, holds a `git` URL.
4. In a checkout yok did not clone, commit on the current branch:

   ```
   git add FILES
   git commit -m "chore: set up yok" -- FILES
   ```

5. In a clone, the server pulls the branch before every run, so the commit reaches it through
   a pull request. Note the current branch as BASE, run `git fetch --prune origin`, then
   `git switch -C yok/setup`, commit as in item 4, and push with
   `git push --force-with-lease -u origin yok/setup`. Open the pull request with
   `yok orchestrate pr open --head yok/setup --base BASE --title "chore: set up yok" --body -`,
   the body one paragraph on what the config sets up, in a quoted heredoc on stdin. Then
   `git switch BASE`. A failed push or pull request goes in the final message, its error
   quoted, and setup carries on.

**Done when:** `git status --short -- FILES` prints nothing, or the final message names FILES as
left for the user; in a clone, the checkout is back on BASE.

## Step 7 — Finish

Write the final message: the project is ready, the first run's command
(`yok run task --prompt "..."`), each proven command that reported failing tests or lint
errors, and every default taken or tool left off. In a clone, add the pull request's link, or
its error, and say runs read the new config once the pull request is merged.

Finish the stage with that message as its plain-text output.
