---
name: setup
description: >
  Set a project up for yok: detect its packages and commands, write its orchestrate config, run
  every command once to prove it, ask how the team works, loop on yok doctor until the task
  workflow is ready, offer test frameworks where no tests run, then commit. Runs as the first stage
  of the setup workflow (or setup-codex, on Codex), which yok init starts, before agents-md writes
  AGENTS.md; also use it for "set up yok here" or "fix my yok config".
summary: |-
  Say how many packages were set up, then give a line for each with the commands that work. End
  with what the user still has to do, when there is anything. When the run's `interaction`
  policy is off and you took a default for a question, give a line for each one before that.
  For example:
    Set up 2 packages
    web: typecheck, lint and unit tests work
    api: every command works
    To do: add a Stripe key, so web's end-to-end tests can run
mode: inline
allowed-tools: [Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion, Skill]
tier: deep
protocols: []
scopes: []
---

# Setup

Take the project in this checkout to one `yok run task` starts on.

- **Two files.** Setup edits CONFIG and `.gitignore` and commits those two; keys go into ENV by
  the user's hand. The files of a test framework the user approves come from the `test-setup`
  skill and go in a commit of their own.
- **Resume-safe.** Read what is already there before acting, and do what is missing.
- **Repo facts, user choices.** Read commands from the files the repo builds and tests itself
  with. Ask the user for the choices those files leave open.
- **Unattended.** When the run's `interaction` policy is off, take the default each question
  names and list it in the stage's summary. A fix that needs the user ends the stage with
  `--error -` naming that fix.

## Step 1 — Read the project

1. **CONFIG** is the one file of `orchestrate.config.yaml`, `orchestrate.config.yml` and
   `orchestrate.config.json` at the repository root. Read and write CONFIG in its own format,
   and keep each value it holds until a later step proves that value wrong.
2. **Record the user's own edits** once per run, in `.yok/RUN/setup-user-edits.md`, RUN being the
   run's name; when that file exists, read it instead. Yok init's changes are CONFIG, written new
   or whole, and the `.yok/` and `.worktrees/` lines in `.gitignore`. Every other line of CONFIG or `.gitignore`
   that is new since the last commit is the user's own, and in a repository with no commit every
   such line is. Write each one down, or write "none". Outside a run, keep the record in the
   conversation.
3. **Packages:** one per folder the root manifest's workspace globs name in a monorepo, else one
   at `.`.
4. **Commands:** for each package, find its language, its package manager and the commands it
   declares to install dependencies, typecheck, lint, run the whole test suite and run one test
   file.

**Done when:** every package has a name, a path, and for each of bootstrap, typecheck, lint,
testAll and testFile either a command or the reason it has none.

## Step 2 — Write the config

Write into CONFIG what step 1 found:

- `workspace.setup`: the command that installs dependencies in a fresh checkout.
- `packages.NAME` for each package: `path`, a one-line `description`, `runner` when one tool
  runs all its commands, and `commands` with `bootstrap`, `typecheck`, `lint`, `testAll` and
  `testFile`. `testFile` holds `{FILE}` where the test file's path goes. A command the package
  lacks is `null`.
- `baseline`: the repo's one command that runs typecheck, lint and tests together, when it has
  one.

Run `yok doctor --json` and fix what its `orchestrate-config` row names.

**Done when:** the `orchestrate-config` row passes.

## Step 3 — Prove every command

Run each command once from the repository root, `workspace.setup` first. **Run to exit:** wait
for each command to finish, however long it takes. For `testFile`, put one real test file of
that package in place of `{FILE}`.

- **Proven:** the command ran its tool over the project's code. Failing tests and lint errors
  count as proven; keep them for the final message.
- **Wrong:** the command stopped before its tool reached the code. Correct it in CONFIG and run
  it again.

After 3 tries on one command, ask the user, showing the command and the last lines of its
output. The answers: type the right command, set it to `null` (the default), or stop setup.

**Done when:** every command in CONFIG is proven or `null`.

## Step 4 — Ask how the team works

**ENV** is the `.env` runs read: the repository root's when it exists; else, in a linked
worktree, the main checkout's (the folder holding
`git rev-parse --path-format=absolute --git-common-dir`) when git ignores it there; else the
repository root's. DIR is the folder that holds ENV.

Ask these four together, each with its choices and its **current** answer as the default:

- **Ticket tracker:** none, Linear or Asana. Current: the tracker whose key ENV sets, else none.
- **Slack notifications:** no or yes. Current: yes when CONFIG's `notifier` block is present and
  enabled, else no.
- **Git host:** GitHub or Bitbucket. Current: the host `gitHost` names, else the host
  `git remote get-url origin` names, else GitHub.
- **How the app runs for QA:** nothing to run, a web app, an iOS app or an Android app.
  Current: the entry `environments.default` names, else nothing to run.

**Match every answer.** Bring CONFIG and ENV in line with each answer, the defaults included:

- **Ticket tracker:** the tracker's key, `LINEAR_API_KEY` or `ASANA_API_KEY`.
- **Slack:** for yes, `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`, then `notifier: { type: slack }`
  once both are set. For no, remove the `notifier` block.
- **Git host:** for Bitbucket, `gitHost: bitbucket`; for GitHub, remove `gitHost`.
- **The app:** keep the entry `environments.default` names when it runs the chosen kind of app.
  Otherwise ask the commands that start and stop it, plus its platform and app for a device;
  write one entry under `environments.entries` with `environments.default` naming it. For an iOS
  or Android entry, choose its devices first, as the next item says. Then prove `stackUp` and
  `stackDown` as step 3 proves a command, on each listed device when the command holds `{DEVICE}`.
- **Devices, for an iOS or Android entry:** when the entry has no `devices` list, propose three, so
  qa checks each screen on more than one size: a typical phone first, since the first is qa's main
  walk, then a small phone and a tablet. Pick them from what is installed
  (`xcrun simctl list devices available --json`, or `emulator -list-avds`), all on one runtime:
  the one that already holds the most of the three sizes, the newer on a tie. For a size with
  nothing installed, propose creating a device on that runtime (`xcrun simctl create`, or
  `avdmanager create avd` on Android). On iOS, qa opens a device by name, and a name found on two
  runtimes can open the other runtime's copy, so propose a uniquely named device for such a name
  too, such as `xcrun simctl create "iPhone SE 26.5" "iPhone SE (3rd generation)" RUNTIME`.
  Ask the user to accept the three (the default) or name others, create the devices accepted, and
  write them as the entry's `devices`. For an entry kept as it was, prove its `stackUp` and
  `stackDown` on each of them as the item above says.

**Keys are the user's to write**, and setup checks each key's name in ENV:

1. **Tracked ENV:** when `git -C DIR ls-files --error-unmatch .env` succeeds, leave each tool
   that needs a key off, and give the reason in the final message.
2. **Ignored ENV:** otherwise make `git -C DIR check-ignore -q .env` pass, adding `.env` to
   DIR's `.gitignore` when it fails.
3. Ask for each key ENV is missing, one question per key: name the key and ENV's full path,
   with added and skip (the default) as the answers.
4. On added, check `grep -qE '^(export )?NAME=' ENV`, and ask again until it passes.
5. On any other typed answer, treat the text as a **secret**: discard it, tell the user to rotate
   it if it was a real key, and ask the same question again.

A skipped key leaves its tool off.

**Done when:** CONFIG and ENV match every answer, an iOS or Android entry lists devices that are
all installed, and the `orchestrate-config` row of `yok doctor --json` passes.

## Step 5 — Run the doctor until the project is ready

Run `yok doctor --workflow task --json`. A row is **open** while it fails, and the `git-host` row
is also open while it warns. For each open row:

- **Checkout fix:** a change to CONFIG or `.gitignore`. Apply it.
- **Missing tool:** install it, following the row's fix with the package manager this machine
  has, and check the tool answers on the PATH runs use.
- **User fix:** a sign-in, a password or admin rights. Ask the user, naming the row, its detail
  and its fix, and wait until they say it is done. An install that asks for a password or admin
  rights is a user fix.

Run the doctor again after each fix.

**Done when:** every row is closed, so the doctor's verdict is `READY` or `DEGRADED`.

## Step 6 — Offer a test framework

A package has **no working tests** when its `testAll` is `null`, or when step 3's run of it found no
tests. When every package has working tests, go to step 7.

Ask the user, naming those packages: set up test frameworks now (the default), or skip. On skip,
keep that for step 8. Otherwise load the `test-setup` skill and follow it, passing those packages,
the kind of app `environments.default` runs and RUN. It agrees the frameworks with the user, sets
them up, proves their commands, writes the commands into CONFIG, and never commits. When it set a
framework up, keep the paths it hands back, less CONFIG and `.gitignore`, as TESTFILES, and the rest
of its report for step 8. When the `interaction` policy is off, load it without asking: it writes a
proposal and hands back that path alone. Keep the path for step 8; there are then no TESTFILES. On a
resumed run load it again, since it does the parts of an approved plan that are missing.

**Done when:** `test-setup` handed back its paths, a proposal, or that the user skipped every kind;
or every package had working tests; or the user skipped.

## Step 7 — Commit

FILES names those of CONFIG and `.gitignore` that exist.

1. **Unchanged:** when FILES match the last commit and there are no TESTFILES, go to step 8.
2. **User's edits:** when the step 1 record lists edits in FILES, ask the user whether the
   commit takes them. The default, no, leaves FILES for the user to commit: name them in the final
   message, and commit TESTFILES alone in items 3 to 5. With no TESTFILES either, go to step 8.
3. **Clone check:** the checkout is a **clone** when its entry in `yok project list --json`, the
   one whose `path` is the repository root, holds a `git` URL; else it is **local**.
4. **Local:** commit TESTFILES first, when there are any, alone and by name, with the message
   `test: set up NAMES`, NAMES being the frameworks. Leave out each path `test-setup` said already
   had the user's own changes, and name those in the final message. Then, unless item 2 left FILES
   for the user, stage FILES by name and commit them alone on the current branch, with the message
   `chore: set up yok` and FILES as the commit's pathspec.
5. **Clone:** note the current branch as BASE, run `git fetch --prune origin` and
   `git switch -C yok/setup`, commit as item 4 does, and push with
   `git push --force-with-lease -u origin yok/setup`. Open the pull request with
   `yok orchestrate pr open --head yok/setup --base BASE --title "chore: set up yok" --body -`,
   the body one paragraph on what the config sets up, passed in a quoted heredoc. Then
   `git switch BASE`. Quote a failed push or pull request in the final message and carry on.

**Done when:** `git status --short -- FILES TESTFILES` prints nothing but the paths left out, or the
final message names the files as left for the user; in a clone, the checkout is on BASE.

## Step 8 — Finish

Write the final message: the project is ready, the first run's command
(`yok run task --prompt "..."`), each proven command that reported failing tests or lint errors,
each default taken or tool left off, and the test frameworks: their commands and the first places
worth testing, or that they were skipped, or the proposal's path to settle with `/yok:test-setup`.
In a clone, add the pull request's link, or its error,
and say runs read the new config once the pull request is merged.

Finish the stage with that message as its plain-text output.
