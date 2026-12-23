# Audits in yok

## What is yok

yok is not a software factory. It is a **builder of software factories**: the tools and system a
company uses to design its own.

Every company runs many kinds of factories (workflows), each for a different job. For example:

- **Debug / fix loop:** find a bug in Sentry, reproduce it, fix it.
- **DevOps:** deploy, update or debug new infrastructure.
- **Library upgrades:** upgrade libraries every few weeks.
- **Tech-debt refactoring.**
- **Their own tasks,** with workflows customised to how they work.

So yok does two things:

1. **Workflows:** build a factory from stages, ours or your own.
2. **Audits:** measure how well each stage, and the whole factory, does its job, and give the
   tools to make it better.

### What an audit improves

Every audit improves one of four things. In order of importance:

1. **Quality** of the work.
2. **Human intervention:** how often a person had to step in, and whether they needed to.
3. **Cost.**
4. **Time** to finish.

Each company weighs these differently, and each can be measured for one stage or for the whole
workflow.

## The flow

The screenshots below come from a clickable mockup: [audits-mockup.html](audits-mockup.html). GitHub shows its code, not the page, so download it and open it in a browser.

### 1. Home

Three choices: start a new run, see the runs, or see the audits.

![Home](images/audits/1-home.png)

### 2. Workflow: choose one or build one

- **Choose an existing workflow** (`task`, `quick`, `pr-fix`, `regression`). All its stages appear
  on the canvas, already connected.
- **Build a new one:** add stages from the left, drag them, and connect them. yok says when two
  stages can't connect, and why (for example, `qa` has nothing to test without `implement` before
  it).
- **Mix:** add a whole existing workflow and then add, remove or reconnect stages. Changing an
  existing workflow saves it as a new one.
- **Your own node:** build a stage from an existing skill (with your own changes on top), from a
  whole existing workflow, or as a new skill.

![Workflow canvas](images/audits/2-workflow.png)

![New node](images/audits/2b-new-node.png)

### 3. Evaluation: say how the work is checked

**When the workflow is audited.** There are two kinds of audit:

| | Per-run audit | Weekly combined audit |
|---|---|---|
| When | When a run finishes, or each night with `trigger: { cron }` (yok's `review` audit) | Every Saturday, over all the week's runs |
| Answers | What went wrong in this run | What keeps going wrong, and how to stop it |
| Fixes | — | Fix it now, and stop it happening again |

Some problems only show up across many runs. One slow test run is not worth fixing; slow runs every
week are. That is why fixes come from the weekly audit.

For an existing workflow, you can turn the audit off for your own runs; other people's runs are
still audited.

![Evaluation: whole workflow](images/audits/3-evaluation-workflow.png)

**Checks for each stage.** Click a stage to see its checks. yok's own stages come with checks
already; you can switch them on or off and add your own. A node you built has none until you add
them.

Each check is a metric with its own code: a script or command that measures it. For example,
test coverage, or "the Jira ticket is 'In review' and links the PR". A check where an AI reads the
stage's work and decides, such as "which of the outside reviewer's findings did our review miss",
is a stage: set the metric's `implementation` to the stage's folder (a bare name for one of yok's
own, such as `review-misses`). yok runs that stage as the metric's step, tells it the row format
and checks its answer, so you never write the format.

A code metric runs as one step of the audit, through yok's `measure-metric` stage: its agent runs the metric's code as it is, in
whatever language it was written, and hands yok its rows. You never write yok's row format, and
yok writes no code around yours.

![Evaluation: a yok stage](images/audits/3b-evaluation-stage.png)

![Evaluation: your own node](images/audits/3c-evaluation-own-node.png)

**Goals for the whole workflow.** You write what must be true when the workflow is done. The run's
objective is complete only when every goal passes.

**Always counted.** Some problems nobody writes a check for: a stage errored, QA found a bug after
review approved, a fix loop used all its rounds, a person edited the PR before merging. yok counts
these for every workflow.

**What every audit defines**

| Part | Example: duplicate tests |
|---|---|
| What it improves | Quality |
| Metric | Number of duplicate tests added this week |
| Better when | Lower |
| Limit | 0 |
| How it is measured | Its code (a script compares the tests), run by the audit's measure-metric step |
| Fix it now | Delete the duplicate tests (a PR) |
| Stop it happening again | Change the skill, AGENTS.md or the workflow (for example, add a stage) |

**Save and start.** You say what the run should do. yok names the run from that, so every name is
unique.

![Save and start](images/audits/4-start.png)

### 4. Runs

Running runs at the top, finished runs below. The **audit** column shows whether each run met its
objective, and how many stages passed their checks.

![Runs](images/audits/5-runs.png)

### 5. A run's audit

Open a run and click the **Audit** tab:

- **Objective:** complete or failed, with each goal.
- **Stages that passed their checks**, and **stages that ran without failures**. These differ
  because some problems were never checked for.
- **Each stage:** what happened, each check's result, and the problems, with the stage where the
  problem first went wrong.

![Run audit](images/audits/6-run-audit.png)

### 6. The weekly audit

All the week's runs together:

- **Problems by stage:** how often each stage passed its checks, how many problems it had, and its
  most common problem.
- Click a stage to see its problems grouped: "7 of 34 runs", the runs, where it first went wrong,
  and the proposed fix.

![Weekly audit](images/audits/7-weekly.png)

![A stage's problems](images/audits/7b-weekly-stage.png)

- **Results:** one fix per repeated problem, in three columns, the same as the test audit today:
  - **Auto-fixed:** yok opened a PR. A person still reviews and merges it.
  - **Needs your approval:** the fix is known; accept it and yok opens a PR.
  - **Needs more work:** no safe fix yet; a person has to look at it.

![Results](images/audits/7c-weekly-results.png)
