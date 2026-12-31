---
name: test-setup
description: >
  Set up unit and end-to-end test frameworks in a project that has none, or whose tests do not run:
  recommend one for each from written guides, and once the user approves, install it and prove its
  command with one sample test. Sets up the framework, not test coverage, and never commits. Setup
  offers it for a package with no working tests; also use it for "we have no tests", "which test
  framework should we use", "add Playwright" or "our test target is broken".
---

# Test setup

Leave each package with a unit test command and an e2e command that work, in the framework the user
picked, so the next change can be built test-first.

- **The guide decides what to recommend.** The choices and their reasons are written in
  `references/`. Recommend what the guide says for the project, and give its reason.
- **The user decides what is installed.** Nothing changes until they approve step 3's plan.
- **Framework, not coverage.** Write one sample test for each kind of test. Writing the suite is
  later work: name the first things worth testing in the hand-back.
- **Keep what works.** A framework that already runs stays, whatever the guide prefers. Set up only
  the kind of test that is missing.
- **Product code stays as it is.** When a test cannot reach the code without changing it, pick a
  different sample, and report the obstacle. The one exception is a switch that keeps tests off live
  services, which the user asks for in step 3.
- **Files only.** Hand back the paths changed; the caller commits.

## Input

| Input | Required | What it is |
|---|---|---|
| Packages | no | each package's name and path, as setup found them; else find them in step 1 |
| App type | no | what `environments.default` runs: none, web, iOS or Android |
| RUN | no | the run's name, when inside a yok run |

**CONFIG** is the repository's `orchestrate.config.yaml`, `.yml` or `.json`, when it has one.

**Unattended:** when the run's `interaction` policy is off, or a question of step 3 timed out, nobody
can pick a framework.

1. Do steps 1 and 2, or keep them when they are done.
2. Write step 3's plan to `.yok/RUN/test-setup-proposal.md`, with each answer a person gave.
3. Change nothing else, install nothing, and return the proposal's path.

**Resume:** inside a run, when `.yok/RUN/test-setup-approved.md` exists, the user approved that plan:
go to step 4 and do the parts of it that are missing. The file also holds step 1's record, which
steps 5 and 6 compare with.

## Step 1: Read the project

Record the files that already have uncommitted changes (`git status --porcelain`), for step 6. Then
for each package find:

1. **Stack:** language, package manager, frameworks and their versions, from its manifest, lock file
   or project file.
2. **Surface:** what a user or caller drives: web pages, an iOS or Android app, an HTTP API, a
   command line, or none (a library).
3. **Tests today**, for unit and e2e apart:
   - **working**: its command runs at least one test. Run it to find out, even when it starts the
     app: the project already sends that traffic.
   - **broken**: a test target, config, dependency or script is declared, but it does not run or
     finds no tests. Note the cause, such as sources that are missing.
   - **none**: nothing is declared.
4. **Live services:** what the app contacts when it starts (analytics, crash reports, payments,
   push, remote config, production APIs), and the switch that turns each off: an environment
   variable, a launch argument, a test mode. Find these by reading the startup code and what each
   switch guards. Note whether a command the project already has starts the app against them.
   A launch this setup adds sends that traffic too, so it waits for the user's answer in step 3.
5. **Saved state:** what the first screen depends on (a finished onboarding, a signed-in account), and
   the switch that resets it.
6. **What runs it:** the CI workflow, and the scripts that build and start the app.
7. **Where the checks stand:** run the project's build, typecheck and lint, and keep each result to
   compare with in step 5.

When both kinds work in every package, say so with their commands, do step 6 for CONFIG only, and
stop.

**Done when:** every package has a stack, a surface, a state for unit and for e2e with the command
output or the missing file that shows it, a list of live services or "none", and its results for
build, typecheck and lint.

## Step 2: Pick from the guide

Read the guide for each package's stack, and only that one:

| Stack | Guide |
|---|---|
| iOS app in Swift or Objective-C | [references/ios.md](references/ios.md) |
| JavaScript or TypeScript: web app, API, command line, library | [references/web-node.md](references/web-node.md) |
| Python | [references/python.md](references/python.md) |

Each guide has a table for unit tests and one for e2e tests. Take the first row that fits the
package as the recommendation. A **broken** framework the table also recommends is repaired, not
replaced. A package whose surface is "none" gets no e2e framework.

**No guide for the stack:** find the framework the language or its main framework documents as its
default, and check its current version and setup steps in its own documentation. Mark the choice
**unguided** wherever you show it.

**Versions:** install the current release the project's runtime supports. Read the runtime's version
from the project (`.nvmrc`, `engines`, `requires-python`, the Xcode in use), and check it against
the package's own requirement before step 3.

**Done when:** every missing or broken kind has one recommendation, its reason, at least one
alternative with when it would be the better pick, and the guide row or the documentation it came
from.

## Step 3: Agree the plan with the user

First show, per package, in plain words:

- what the project is, and the state of its unit and e2e tests with the evidence;
- the recommended framework for each, why, and what it costs: dependencies, downloads, run time;
- every file to be created or changed, and every command that installs something. Include each
  document that says the project has no tests, such as `AGENTS.md` or the README, with its new wording;
- each live service a test run would reach, and whether the setup keeps tests off it;
- each reset switch a sample uses, what it erases, and on which device or database;
- the sample test each kind gets, by name.

Then ask, in one round:

- **Unit tests** and **E2e tests**, for each kind to set up: the recommendation first, then the
  alternatives, then "skip".
- **Each further choice the guide says to show the user**, with the guide's recommendation first.
- **Live services with no switch**, when there are any. Offer three answers: accept the traffic, add
  a switch, or skip the kind of test that causes it. The default is to accept when the project already
  starts the app against those services, as its `e2e` or QA command does, and to skip otherwise. A
  switch changes product code, so show its files and ask again before adding it.
- **The file changes and installs:** approve them as shown, or say what to change.

When an answer changes the plan, show the changed part and ask for approval again. When every kind is
skipped, change nothing, return no paths, and say so.

Inside a run, save the plan as approved to `.yok/RUN/test-setup-approved.md`, with step 1's list of
files that had uncommitted changes and its results for build, typecheck and lint.

**Done when:** every question asked has an answer, and the user approved the file list as last
shown, or skipped every kind.

## Step 4: Set it up

Follow the guide's setup section for the choice. In every stack:

- Install with the project's own package manager, as development dependencies, so its lock file
  changes with them.
- Put unit and e2e tests where one command runs each kind alone. The unit command never starts the
  app's servers, a browser, a simulator or emulator, or a UI test.
- An e2e command starts what it needs, on a free port where it uses one, waits with a deadline that
  fails with a clear message, and stops what it started.
- Both commands exit with an error when they ran no tests.
- Write one sample test per kind:
  - Unit: a small pure function the product uses, checked through its result. Where the setup
    includes a component library, one component instead, so the sample proves the whole setup.
  - E2e: built as the `tdd` skill's `page-objects` reference lays the folder out, with a page, a flow and
    `support/capture`. The sample does the first thing a user sees or does, with no account and no purchase, started from the
    saved state step 1 found a reset for.
- Cover the new tests and config files with the project's typecheck, where it has one.
- Ignore the reports and caches the tools write, in `.gitignore`.
- Add the two commands where the project keeps its commands: package scripts, a Makefile, its build
  script.

A step that needs the user, such as a password or a license prompt, is theirs: show the exact
command and wait until they say it is done.

**Done when:** every file in the approved plan exists, and no file outside it changed.

## Step 5: Prove it

Run one command at a time: two test runs that share a device, a port or a build folder break each
other. For each kind that was set up, in this order:

1. **Green:** run its command. It passes, and the output shows the sample test ran. Search this
   run's output for the live services from step 1: tell the user about any the plan said were off.
2. **One file:** add a second test file for this check, run the command for the sample's file, and see
   that only the sample ran. Run it for a file that does not exist, and see it fail. Delete the second
   file.
3. **Red:** break the product code the unit sample checks, in a file step 1 found no uncommitted
   changes in, run it, and see it fail on the assertion. For e2e, make the sample expect something
   the screen does not show. Put each back by reversing that one edit.
4. **Again:** run the command a second time. It passes with no cleaning up in between.
5. **Nothing left behind:** no process the run started is alive, and `git status` shows only the
   plan's files.

Then run the project's build, typecheck and lint. Each ends as it did in step 1.

When a check fails, fix the setup and start that kind again. After 3 tries, show the user the
command and the last lines of its output, and ask whether to keep trying, leave that kind out and
undo its files, or stop.

**Done when:** every kind passes all five checks or the user left it out, and build, typecheck and
lint each end as they did in step 1.

## Step 6: Record the commands and hand back

When CONFIG exists, set for each package, keeping its other values. Under the package's `commands`:

- `testAll`: the unit command.
- `testFile`: the one-file command, with `{FILE}` where the path goes. It takes a unit test file;
  where one command can tell the kinds apart by the file's folder, it takes an e2e file too.
- `e2e`: the e2e command. `null` where the package has no e2e tests.
- In the entry of `environments` that starts the app, when it has one: `e2eShots`, the command that runs every
  e2e test on `{DEVICE}`, and `e2eBuild`, which builds them once first, so qa runs the devices together.
- `bootstrap`: one command; extend it with each download a fresh checkout needs, such as
  Playwright's browser.

On the package itself:

- `timeoutSeconds`, 300 when unset: raise it when a command took more than half of it in step 5,
  and keep it above any deadline a command sets for itself, so the command's own deadline ends it.
- `testTypes`, only for a package that already runs both kinds from one `testAll`: its `e2e` entry
  lists the globs that mark the e2e files.

Remove a comment there that says the project has no tests. Run `yok doctor --json` and fix what its
`orchestrate-config` row names; its other rows are not this skill's to fix.

Hand back:

- each framework with its version, and its commands with how long each took;
- the paths created and changed, and which of them had the user's own uncommitted changes in step 1;
- anything skipped, unguided or left to the user, and each obstacle to testing you met;
- that the project's `baseline` command does not run the new tests, when that is so;
- three to five places worth testing first, each with the reason.

Outside setup, also say the files are left for the user to commit.

**Done when:** `yok doctor --json` shows the `orchestrate-config` row as ok, or there is no CONFIG,
and the hand-back holds all five items.
