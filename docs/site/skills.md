# Skills

A skill is a set of written instructions for the agent. Workflows use them as steps, and most also work on their own, in any session with yok's plugin.

- **Claude Code:** type `/yok:NAME`, such as `/yok:code-review`.
- **Codex:** type `$NAME`, such as `$code-review`.

Each name links to its full page.

## The ones you will work with

Most skills run without you. In the `task` workflow, these three make something for you to look at.

### design

Asks you about the choices that shape the build, then writes one page on what will be built and how. **It waits for your approval.** Check that it solves the right problem: no code exists yet, so changing your mind costs nothing.

![A design, with its problem and approach](./public/screenshots/design.png)

### planning

Splits the design into phases, with the changes and tests in each. **It waits for your approval.** Check that nothing is missing, and nothing extra crept in.

![A plan, split into phases](./public/screenshots/plan.png)

### qa

Uses your app like a person would, films it, and writes a proof report. There is nothing to approve. Look first at anything marked `NOT VERIFIED`: yok could not check it, so you should. More in [Verification](./verification.md).

![A proof report, with a list of scenarios and their results](./public/screenshots/proof.png)

How to comment on them: [Comment and approve](./comment-and-approve.md).

Later, when someone comments on the pull request or starts the changes asked for on the run's page, [pr-update-triage](https://github.com/vertexcover-io/yok/blob/main/skills/pr-update-triage/README.md) shows you a draft of its changes and answers. **It waits for your approval.**

## Decide and plan

| Skill | What it does |
|---|---|
| [ticket-fetcher](https://github.com/vertexcover-io/yok/blob/main/skills/ticket-fetcher/README.md) | Fetches a Linear or Asana ticket into a bundle the other stages read |
| [mockup](https://github.com/vertexcover-io/yok/blob/main/skills/mockup/README.md) | Builds a working page of a new or changed screen on your app's own styles, holding only what you asked for, and revises it until you approve; ends at once when the task brings design frames or changes no screen |
| [design](https://github.com/vertexcover-io/yok/blob/main/skills/design/README.md) | Reads the code, asks you the questions that shape the build, writes a one-page design you approve |
| [brainstorm](https://github.com/vertexcover-io/yok/blob/main/skills/brainstorm/README.md) | Works a rough idea into a spec you approve: asks why, researches how others solve it, keeps one page current with a mockup or other supporting page where that helps, and asks in rounds; the `co-design` workflow then builds it |
| [planning](https://github.com/vertexcover-io/yok/blob/main/skills/planning/README.md) | Turns an approved design into phases, each change as a diff with its test scenarios |
| [adr](https://github.com/vertexcover-io/yok/blob/main/skills/adr/README.md) | Records one architecture decision in `docs/adr/` and adds it to the index |

## Build

| Skill | What it does |
|---|---|
| [implement](https://github.com/vertexcover-io/yok/blob/main/skills/implement/README.md) | Builds a change or a plan test-first and commits each phase |
| [tdd](https://github.com/vertexcover-io/yok/blob/main/skills/tdd/README.md) | The RED-GREEN-REFACTOR cycle `implement` follows |
| [fix](https://github.com/vertexcover-io/yok/blob/main/skills/fix/README.md) | Fixes a list another stage found, test-first, and pushes it as one commit |
| [refactor](https://github.com/vertexcover-io/yok/blob/main/skills/refactor/README.md) | Assesses code for extraction, simplification and naming, then applies the changes |
| [code-quality](https://github.com/vertexcover-io/yok/blob/main/skills/code-quality/README.md) | Strict types, immutability, pure functions, early returns; the rules every coding skill follows |
| [resolve-merge-conflict](https://github.com/vertexcover-io/yok/blob/main/skills/resolve-merge-conflict/README.md) | Resolves a stopped merge or rebase, or a conflicting PR, by recovering each side's intent; used by pr-fix, and by a run that waits for its merge |

## Check

| Skill | What it does |
|---|---|
| [baseline](https://github.com/vertexcover-io/yok/blob/main/skills/baseline/README.md) | Records the project's checks before any code changes |
| [code-review](https://github.com/vertexcover-io/yok/blob/main/skills/code-review/README.md) | Five reviewer personas read a diff; in a run a separate fix pass repairs and they re-check it |
| [explain-change](https://github.com/vertexcover-io/yok/blob/main/skills/explain-change/README.md) | Writes one page that explains a pull request, branch or diff to a reviewer at three levels of detail, and updates it after new commits |
| [qa](https://github.com/vertexcover-io/yok/blob/main/skills/qa/README.md) | Drives the feature, films the proof, writes the proof report |
| [test-audit](https://github.com/vertexcover-io/yok/blob/main/skills/test-audit/README.md) | Finds broken, flaky, slow and redundant tests, then proposes and applies a cleanup plan |
| [run-tests](https://github.com/vertexcover-io/yok/blob/main/skills/run-tests/README.md) | Runs each repo's suite three times and once with coverage |
| [test-duplicates](https://github.com/vertexcover-io/yok/blob/main/skills/test-duplicates/README.md) | Finds tests added in the audit's period that duplicate another test, each with its keeper |

## Ship

| Skill | What it does |
|---|---|
| [create-workspace](https://github.com/vertexcover-io/yok/blob/main/skills/create-workspace/README.md) | Creates the run's branch and worktree |
| [git-commit](https://github.com/vertexcover-io/yok/blob/main/skills/git-commit/README.md) | Groups a dirty tree into conventional commits with hunk-level staging |
| [visual-pr](https://github.com/vertexcover-io/yok/blob/main/skills/visual-pr/README.md) | Creates or updates a PR with a visual change outline and validation evidence |
| [pr-triage](https://github.com/vertexcover-io/yok/blob/main/skills/pr-triage/README.md) | Reads an open pull request and turns the prompt into the work list pr-fix builds from |
| [pr-update-triage](https://github.com/vertexcover-io/yok/blob/main/skills/pr-update-triage/README.md) | Decides what to do about each failed check, conflict and comment on the pull request a run waits on, and each change asked for on the run's page, and waits for your approval of the answers to people |
| [pr-reply](https://github.com/vertexcover-io/yok/blob/main/skills/pr-reply/README.md) | Answers each pull request comment the run worked on in its own thread, each change asked for on the run's page there, and posts one summary of the rest |

## Learn

| Skill | What it does |
|---|---|
| [learn](https://github.com/vertexcover-io/yok/blob/main/skills/learn/README.md) | Turns a correction into a short learning in `docs/learnings/` after you pick between fixes, and logs every proposal |
| [retro](https://github.com/vertexcover-io/yok/blob/main/skills/retro/README.md) | Audits a finished run's transcripts and writes a ranked report of yok defects |

## Set up and run

| Skill | What it does |
|---|---|
| [setup](https://github.com/vertexcover-io/yok/blob/main/skills/setup/README.md) | Sets a project up for yok: writes and proves the config, asks how the team works, runs the doctor until ready |
| [test-setup](https://github.com/vertexcover-io/yok/blob/main/skills/test-setup/README.md) | Recommends unit and end-to-end test frameworks for a project that has none, sets up the ones you pick, and proves each with one sample test |
| [agents-md](https://github.com/vertexcover-io/yok/blob/main/skills/agents-md/README.md) | Finds the conventions your code follows, settles the open ones with you, and writes a short `AGENTS.md` with `CLAUDE.md` linked to it |
| [run](https://github.com/vertexcover-io/yok/blob/main/skills/run/README.md) | Starts a yok run from inside your session: picks the workflow, builds the inputs, launches `yok run` |
| [writing-style](https://github.com/vertexcover-io/yok/blob/main/skills/writing-style/README.md) | How every document a person reads is written: reports, PR bodies, READMEs |
| [orchestrate](https://github.com/vertexcover-io/yok/blob/main/skills/orchestrate/README.md) | Drives a run from inside the agent session. The server starts it; you never type it |

To change how one works in your project, [add an extension](./extend.md). To write your own, use `yok run create-skill`.
