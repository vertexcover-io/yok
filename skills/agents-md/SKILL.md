---
name: agents-md
description: >
  Write the project's AGENTS.md from the conventions its code already follows: read the
  instructions it has, mine the code for rules with evidence, settle every gap and conflict with
  the user, then write a short AGENTS.md, the detail it points to under docs/, and CLAUDE.md as a
  symbolic link to it. Runs as the agents-md stage of the setup workflow, after setup; also use it
  for "write an AGENTS.md", "refresh our conventions" or "our CLAUDE.md is stale".
summary: |-
  Say how many conventions AGENTS.md holds, then name each conflict the user settled and how.
  For example:
    AGENTS.md written with 14 conventions
    Settled: new tests use Vitest, not Jest
mode: inline
allowed-tools: [Bash, Read, Write, Edit, Glob, Grep, AskUserQuestion]
tier: deep
protocols: []
scopes: []
---

# AGENTS.md

Leave the project with one set of agent instructions that matches its code and its team: a short
`AGENTS.md`, which Codex reads; `CLAUDE.md` as a symbolic link to it, so Claude reads the same
file; and the detail it points to under `docs/`, which an agent reads only when its task needs it.

- **Agreed before written.** No instruction file changes until the user has settled every
  question in step 3 and approved the pages in step 4.
- **Evidence or a document.** A rule found in the code carries its count and an example path. A rule
  no file states and no code shows stays out.
- **Edit, do not rewrite.** A file the project already has keeps its order, headings and wording.
  Only what an answer changed, a correction or an addition differs from it.
- **Nothing lost in silence.** Every line of an old instruction file lands in a draft or on the
  removed list the user approves in step 4.
- **Short root.** Every line of `AGENTS.md` loads into every agent turn, so it holds only what
  every task needs and points to the rest. Leave out what a linter, formatter or type checker
  already enforces, and what one file read shows.
- **Inside the checkout.** Read only files under the repository root, and never a `.env` file, a
  key or a credential file, even when an instruction file imports or links to one.
- **Files only, unless setup runs it.** Outside the setup workflow, write the files and hand their
  paths back for the user to commit. Never read a value from `.env`.

## Input

| Input | Required | What it is |
|---|---|---|
| `setup` | no | setup's summary, when the setup workflow runs this stage; then step 6 commits what is written |

RUN below is the run's name, when inside a yok run. **CONFIG** is the project's orchestrate config
(`orchestrate.config.yaml`, `.yml` or `.json`). The **packages** are its `packages` entries with
their paths, else one package at `.`. The **app kind** is what the entry `environments.default`
names runs: none, web, iOS or Android; none when CONFIG has no such entry.

**Unattended:** when the run's `interaction` policy is off, or a question of step 3 or 4 timed out,
nobody can agree the rules.

1. Do steps 1 and 2 without asking, or keep them when they are done.
2. Write `.yok/RUN/agents-md-proposal.md`: the current commit, every rule with its class, count and
   example path, every step 3 question with the person's answer or else its default, and the pages
   and removed list step 4 would show.
3. Change no instruction file, and reply with the proposal's path.

**Resume:** inside a run, pick up from the first of these that exists:

1. `.yok/RUN/agents-md-approved.md`: the user approved these pages. Go to step 5.
2. `.yok/RUN/agents-md-answers.md`: ask no question it answers. Record each answer there as it
   comes; outside a run, keep the record in the conversation.

**Proposal:** when no approved pages exist and someone can answer, look for the newest
`.yok/*/agents-md-proposal.md`. When there is one, tell the user it is the starting point, do
step 1 again, and in step 2 keep its counts only when HEAD is the commit it names and
`git status --porcelain` prints nothing; otherwise count every rule again. Ask its questions in
step 3.

## Step 1 — Read what the project already says

For the root and each package path, read the instruction files present: `AGENTS.md`,
`CLAUDE.md`, `.claude/CLAUDE.md` and every file those import with `@`, `CONTRIBUTING.md`,
`STYLE_GUIDE.md`, `CODING_STANDARDS.md`, `.claude/rules/*`, `.cursor/rules/*`,
`.github/copilot-instructions.md`. Read `.yok/extensions/*` for launch options and test modes only:
its other rules belong to yok's stages and stay there. Note `docs/learnings/index.md` and
`docs/adr/` when they exist; link them, never copy them.

**Outside the checkout:** resolve every import and link with `realpath` before reading it. When it
lands outside the repository root, or on a `.env` file, a key or a credential file, read nothing
there: keep its import line as it is and list it for step 4 as not read.

Sort everything the `AGENTS.md` and `CLAUDE.md` files hold into five kinds:

- **Rule:** one line each: the rule, its file and its line. List the rules the other files state
  the same way.
- **Claude-only:** a line naming Claude skills, hooks, slash commands or tools.
- **Import:** an `@` line naming any file but `AGENTS.md`.
- **Self-import:** an `@AGENTS.md` or `@../AGENTS.md` line. The link to `AGENTS.md` replaces it,
  so it moves into no draft and goes on the removed list with that reason.
- **Kept content:** everything else, such as architecture notes, setup steps and background.

**References:** check every file, line number and symbol the `AGENTS.md` and `CLAUDE.md` files name.
List each one that moved or is gone, with what is true now, as a correction.

**Links:** check each `AGENTS.md` and `CLAUDE.md` with `test -L`, and read where each link points
with `readlink`. Read a link and its target as one file. Note for step 4 every link other than a
`CLAUDE.md` pointing to the `AGENTS.md` beside it.

**Already set up:** when the setup workflow runs this stage, and the root has an `AGENTS.md` and a
`CLAUDE.md` that links to it or starts by importing it, ask whether to keep the instructions as
they are (the default) or refresh them. On keep, write nothing and say they were kept.

**Done when:** every line of the `AGENTS.md` and `CLAUDE.md` files has a kind and every rule has its
source, or the user kept the files as they are.

## Step 2 — Mine the code

**Find candidates by reading.** For each package, read up to 30 source files and 15 test files: half
the most recently changed, half spread over its main feature folders. When one commit brought most
of the files, take the newest by the dates in their headers, or by the newest features. Look for
rules in these areas, each where the package has it:

- **Files:** where source, tests, fixtures and generated code live; how test files are named.
- **Types and data:** strictness settings; where outside data is validated and with what.
- **Errors:** thrown, returned as a result type, or logged; what a caller is handed.
- **Naming and modules:** file, type and function naming; import style, aliases, barrel files.
- **Testing:** the framework, what is mocked and what never is, how e2e tests reach the app.
- **App code:** component, state and styling patterns; for an app, how a screen or state is opened
  directly (launch arguments, deep links, test modes, debug menus, `.yok/extensions`); for an app,
  how screens position their views, by relations or by constants scaled from the screen's width.
- **Shared look:** for an app, the colours, fonts, gradients and spacing its screens repeat, the
  helpers that apply them, and how a main control looks enabled, disabled and selected.
- **Build registration:** a file or list that each new source file, route or asset must be added to.
- **Git:** commit message and branch style, from `git log -200 --format=%s` and `git branch -r`.

**Find how recurring work is done.** Pick up to 6 tasks the project does again and again, such as
adding a feature of its main kind, calling the API, saving a result, showing a dialog, checking an
entitlement or logging an event. For each, follow 2 or 3 recent examples from start to finish,
through every file they touch, and write the steps they share, in order, with the functions and files
by name. A step only one example takes stays out.

**Count over the code, not over the files read.** For each rule from step 1 and each candidate,
search every file in its scope:

- **Scope:** the part of the project the rule names, such as one feature folder; else the package.
- **Which files count:** those that do the thing at all, one way or another. A file that does it
  both ways counts for the way it uses more.
- **Differences between parts:** when neither way reaches 80% in the package, count again in each
  main feature folder. Where a part with 5 or more such files has its own clear way, that is a rule
  for that part, and its wording names the part.

Give every rule and candidate the first class that fits:

| Class | When |
|---|---|
| conflict | two documents state different rules for the same thing |
| enforced | a linter, formatter or type checker enforces it, or a one-file read shows it |
| process | a document states it and no file count can show it, such as "ask before committing" |
| agreed | a document states it, and half or more of the files follow it, in its scope or in one part; or fewer than 5 files do the thing, too few to judge |
| stale | a document states it and fewer than half of the files follow it, in its scope and in every part |
| missing | no document states it and at least 80% of 5 or more files follow it, in the package or in one part |
| task | a recurring task no document describes in full; asked about with the missing rules |
| split | no document states it, 5 or more files do the thing, and no way reaches 80% in the package or any part |

Leave out a candidate that fits no class, and an enforced one no document states. How screens
position their views takes no class: a document's rule on it and the habit the code shows both go
to step 3's Layout question.

**Done when:** every rule and candidate kept has a class, and each one but the process rules has a
count, its scope and one example path. A recurring task has the examples it was read from. For an
app, how its screens position their views has a count and one example path for each method.

## Step 3 — Settle the open rules with the user

When the setup workflow runs this stage, first say how many questions are open and ask whether to
go through them now (the default) or skip the conventions. The user can also stop at any later question. On
skip or stop, write nothing.

Ask in rounds of at most four questions, in this order: conflict, stale, split, missing, enforced.
Each question names the rule, its count, one path that follows it and one that does not, and the
recommended answer, its default, as the first choice:

- **Conflict:** which document's rule holds, or a new wording. Recommend the one more files follow;
  when no count can tell, the one in the file changed last.
- **Stale:** keep the rule because the code is to be fixed, update it to what the code does, or drop
  it. Recommend the update when at least 80% of 10 or more files follow one other way, else keeping
  it. Ask each one recommended for an update on its own; put the rest in one question that lists
  them with their counts, where the user names any to change.
- **Split:** which pattern new code follows, or no rule. Name the pattern with more files first.
- **Missing:** one question per area that lists its rules, and one that lists the recurring tasks
  with their steps; the user picks the ones to adopt.
- **Enforced:** one question listing each such rule beside the setting or file that shows it: remove
  them all (the default), or name the ones to keep.

Agreed and process rules are kept without a question; list them once before the first round,
with the count beside each agreed rule under 80%, so the user can object to one. When the app kind
is web, iOS or Android, also ask:

- **Design fidelity:** how exactly design frames are followed: `exact`, `approximate` or
  `sketch`. The default: the current value in `AGENTS.md` or `CLAUDE.md`, else `exact`. Drop any
  point, percent or font-size limit the current section states, and put it on the removed list:
  qa compares a screen with its frame by how they look side by side, not by measuring.
- **Layout:** how new screens place their views: by relations (pins to edges and safe areas,
  centring, stacks, proportional sizes), or the method the project's screens use now. The
  default: the current `## Layout` section, else by relations. When step 2 found screens that
  position views another way, such as with constants scaled by the screen's width, show each such
  habit in this question as a finding, with its count and one example path. It never becomes a
  rule on its own count.
- **Launch options and test modes:** confirm each one step 2 found, and ask for any the user knows
  that the code does not show.

**Done when:** every conflict, stale, split, missing and enforced rule has an answer, and so does
every app question; or the user skipped or stopped.

## Step 4 — Show the pages and get them approved

**A project with instructions:** start from its current `AGENTS.md`, or its `CLAUDE.md` when that is
the only one, and edit it in place. A rule that was agreed, kept or a process rule stays word for
word. Change the rules whose answer changed them, make the corrections from step 1, and put each
addition where the order below places it. Then move in the rules and kept content of the other
`CLAUDE.md` files, word for word.

**A project with none:** draft each file from the answers, as below.

- **Root `AGENTS.md`**, in this order, leaving out a section with nothing in it:
  1. `# AGENTS.md` and one line on what the project is and who it is for.
  2. `## Commands`: each package's install, typecheck, lint and test commands, from CONFIG when it
     has them, then every other command the old files list.
  3. `## Rules`: the process rules, then the few rules an agent breaks on any task anywhere in the
     project, one line each as an instruction, with the reason when the rule alone does not show it.
  4. `## Docs`: one line per file under `docs/` this skill writes: its path and when to read it,
     such as "read the area you change in `docs/conventions.md` before changing code there".
  5. `## Design fidelity`: the value and its reason. It stays here: qa and fix read it from
     `AGENTS.md`.
  6. `## Layout`: from the Layout answer, for new screens. By relations: position views only by
     relations, in the files the project lays screens out in; name the one region per screen that
     absorbs extra height, such as a scroll view or a spacer; let text size itself; keep numbers
     for gaps, paddings, radii, icons and fonts; change a position in code only for state, such as
     the keyboard. When step 3 showed screens placed another way, add that a screen being
     extended keeps the method it uses, naming that method with step 3's example path. For the
     existing method: one line naming it, with its example path.
  7. `## Launch options and test modes`: how to open each screen or state directly.
  8. `## Learnings and decisions`: one pointer line each to `docs/learnings/index.md`, `docs/adr/`
     and every file a `CLAUDE.md` imports.
- **`docs/conventions.md`**: one sentence on what it holds, then every other rule, one line each as
  an instruction with its reason when needed, under one `##` heading per step 2 area.
- **`docs/common-tasks.md`**: one sentence on what it holds, then one `##` heading per recurring
  task, with its steps in order.
- **A package's `AGENTS.md`**, only where that package has rules or kept content the root does not
  hold: those alone, the rules under `## Rules`.
- **`CLAUDE.md`** beside each `AGENTS.md`: a symbolic link to it, `ln -s AGENTS.md CLAUDE.md`.
- **`.claude/rules/claude.md`**, only when step 1 found Claude-only or import lines: those lines,
  word for word, under one heading per folder they came from. Claude Code loads it beside
  `CLAUDE.md`; Codex never reads it.
- **`.claude/CLAUDE.md`**, when one exists: its lines go where their kind sends them, and the file
  goes on the removed list.

When the project already keeps a file for conventions or recurring tasks, edit that file in place
and point to it, instead of writing a new one.

**Length:** a new root file takes at most 100 lines, a package's at most 40 and each `docs/` file at
most 200, each line at most 120 characters. Choose by what an agent would get wrong without the
line. A file the project already had is never cut to fit: when it is longer, say so and name the
sections that would move to `docs/`, so the user can ask for the move as a revision.

Show every draft whole, each beside the change from its current file, with:

- **The removed list:** every line of the old files that no draft carries, and why.
- **Corrections:** each reference that moved or is gone, and what the draft says now.
- **Not read:** each import or link step 1 left unread, and where it points.
- **Links:** each link step 1 noted, where it points, and what approval does: every `CLAUDE.md`
  becomes a link to its `AGENTS.md`, and every other link is replaced by a regular file holding its
  page. An `AGENTS.md` that links to its `CLAUDE.md` is written as a regular file first.
- **Uncommitted lines:** each line of a current file that is not committed yet, since the commit of
  the approved page takes it along.

Ask: approve, revise (the user says what), or stop. Apply a revision and show the page again. On
stop, write nothing.

On approval inside a run, save to `.yok/RUN/agents-md-approved.md` before step 5: every page with
its path, its whole text (or the link it becomes) and `git hash-object PATH` of the file as it was
when approved (`absent` when there was none), every file to remove, and the counts of rules
adopted, changed and dropped.

**Done when:** the user approved every page and the removed list, or stopped.

## Step 5 — Write

On a resume, first compare each page's path with what `agents-md-approved.md` saved. A path that
already holds its approved page is done: skip it. A path whose hash no longer matches the saved
one was changed after approval: show the change and ask again, approve or stop, before writing it.

Write every page that is not a `CLAUDE.md` first. When its path is a symbolic link, remove the link
itself with `rm PATH`: a write through it would overwrite the file it points to. Then write the page
as a regular file. Next, in each folder with a `CLAUDE.md` page, run
`rm -f CLAUDE.md && ln -s AGENTS.md CLAUDE.md`. Then remove each file on the approved removed list.

Check that every `AGENTS.md` written is a regular file, that every `CLAUDE.md` is a link whose
`readlink` prints `AGENTS.md`, and that every file a `## Docs` line names exists. Then delete the
proposal the pages came from, when there was one.

**Done when:** every check passes.

## Step 6 — Commit, when setup runs it

Skip this step outside the setup workflow: the files are left for the user to commit.

FILES names every path step 5 wrote, linked or removed, less any path `git check-ignore -q` matches;
name those in the reply as ignored by git. With no FILES, skip to the reply.

1. **Clone check:** the checkout is a **clone** when its entry in `yok project list --json`, the
   one whose `path` is the repository root, holds a `git` URL; else it is **local**.
2. **Local:** stage FILES by name with `git add -A -- FILES` and commit them alone on the current
   branch, with the message `docs: add agent instructions` and FILES as the commit's pathspec.
3. **Clone:** note the current branch as BASE. When setup's summary names its pull request, run
   `git switch yok/setup`, commit as item 2 does, and push with `git push -u origin yok/setup`.
   Otherwise run `git fetch --prune origin` and `git switch -C yok/setup`, commit, push with
   `git push --force-with-lease -u origin yok/setup`, and open the pull request with
   `yok orchestrate pr open --head yok/setup --base BASE --title "docs: add agent instructions" --body -`,
   the body one paragraph on the files it adds, passed in a quoted heredoc. Then `git switch BASE`.
   Quote a failed push or pull request in the reply and carry on.

**Done when:** `git status --short -- FILES` prints nothing; in a clone, the checkout is on BASE.

## Reply

One plain-text message: the paths written, the counts of rules adopted, changed and dropped, and
each default taken; or that the user kept the files, skipped or stopped; or the proposal's path, to
settle with `/yok:agents-md`. After a resume, name every path in `agents-md-approved.md`, those an
earlier session wrote included. Outside the setup workflow, say the files are left for the user to
commit; inside it, name the commit, or the pull request's link or error in a clone.
