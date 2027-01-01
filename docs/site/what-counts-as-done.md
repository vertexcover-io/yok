# What counts as done

When an agent says "I'm finished", that is a claim. In a run, a step is done only when the engine accepts what the agent handed in. This page covers what a step hands in, what the engine checks, and what happens when the checks keep failing.

## What a step hands in

| | For | Example |
|---|---|---|
| **Output** | a small value that later steps need | the branch name, or a verdict such as `APPROVED` |
| **Summary** | a headline and a few labelled facts, for people | "Chose two buttons for the header." Your team chat shows it when the step ends. |
| **Artifact** | a document, for a person or a later step | `design.md`, `plan.md`, `proof-report.html` |

Artifacts live in `.yok/RUN_NAME/artifacts/`, and you read them on the run's page, under **Artifacts**.

A step says which artifacts it makes and needs:

```yaml
# in the step's SKILL.md
produces:
  - artifact: plan
    path: plan.md
consumes:
  - artifact: design
```

yok will not start this step until an earlier step has handed in a `design`, and will not accept it as done without a `plan`. Add `optional: true` to one that may be missing.

`path` is the file's name under `artifacts/`, and is optional. With it, the run's page shows the document as soon as the step writes it, marked **Draft**, and you can comment on it there. It becomes **Final** when yok accepts the step. In a step that fails or stops, it stays a draft. When the name is only known during the run, [the step gives it then](./add-a-stage.md#show-a-file-as-it-is-written).

On the run's page, a document stands on top of the list. Add `internal: true` to one a person rarely opens, and it goes under **Internal files**. Add a `title` to choose what the page calls it; without one, the page uses the artifact's type. To show files the agent does not hand in one by one, give their `path` a `*`, which makes them a group:

```yaml
produces:
  - artifact: plan
    path: plan.md
    internal: true
  - artifact: phases
    path: phases/*
    title: Phases
    internal: true
```

`*` stands for any part of a file's name, so `verification/*.mp4` is every video in that folder. yok adds a group by itself once it holds a file, so the agent does not hand it in. The page shows only documents a step gave a `path` or handed in, and groups it named. A document waiting for your approval is always on top.

A later step reads the document, not what the agent remembers of writing it. That is why yok can [clear the agent's memory](./models-and-memory.md) between steps.

## The checks

When the agent hands in a step, the engine checks:

1. **The output** has the shape the step declares, if it declares one.
2. **The artifacts** it promised are there, each once, and each is a real file inside the run's `artifacts/` folder.
3. **The summary** is a headline with a line for each fact under it, at most 10 lines and 700 characters.
4. **Its verifiers** pass. They run only once the first three are right.

If anything is wrong, yok refuses the result and tells the agent what to fix. The step stays open, and the agent hands it in again. The third refusal fails the step.

The agent can ask first. `yok orchestrate check` takes the same result, runs all four checks at once, and names everything `done` would refuse. It hands nothing in, so it never counts as a refusal.

## Verifiers

A verifier is a small script that checks something the agent might get wrong or make up. For example, yok's own `qa` step has one that refuses a proof report if a screen from the design is missing from it.

Add one to [your own step](./add-a-stage.md), in its `SKILL.md`:

```yaml
verifiers:
  - id: under-200-words
    runtime: sh
    script: |
      file="$(jq -r '.artifacts[0].path')"
      words=$(wc -w < "$file")
      if [ "$words" -le 200 ]; then echo '{"pass": true, "findings": []}'
      else echo "{\"pass\": false, \"findings\": [{\"message\": \"$words words; the limit is 200\"}]}"; fi
```

The script gets the step's output and artifacts as JSON on its input. It prints whether they pass, and if not, what is wrong. The agent sees that message.

A verifier that crashes, prints something else, or runs longer than 60 seconds counts as a failure. A broken check never lets work through. To give one more time, set `timeoutMs`.

Use a verifier for facts a script can check: a file exists, a list is complete, a number is under a limit. Leave taste to the review step, and to you.

## When a step fails

A step fails when its result is refused three times, when the agent reports that it cannot finish, or when a script step exits with an error. What happens next is the workflow's choice:

| The workflow says | What happens |
|---|---|
| nothing | No new step starts, and the run ends `failed`. Finished steps are kept, so [`yok retry`](./get-a-run-going-again.md#it-failed) starts at the step that failed. |
| `allowFailure: true` on the step | The run goes on. |
| `always: true` on a later step | That step still runs, such as a clean-up. |

A skipped step is not a failure. A step is skipped when its `when` is false, or when you left it out with `yok run --skip`. A skip touches only that step; a `group` skips the steps inside it as one.

## When a loop runs out

Some work needs a second try by design: the review finds a problem, a fix step repairs it, and the review looks again. A workflow does this with a [loop](./workflow-file.md#loop), which repeats its steps until a condition holds, up to a number of passes.

What happens at that number is also the workflow's choice. In the `task` workflow:

| Loop | Limit | When it runs out |
|---|---|---|
| review, then fix | 2 passes | The run goes on. The findings still open stay in the review report. |
| QA, then fix | 4 rounds | The run goes on and opens the pull request, which says QA ended `FAIL`. The bugs stay in the QA report. |
| wait for the merge, then a round on the pull request | 50 rounds | The run fails. The pull request stays open. |

A round on the pull request has rules of its own. It makes one commit and one push, next to a merge of the base branch when there was a conflict, and never force-pushes. It pushes nothing when the pull request has been merged or closed meanwhile. A bot gets three rounds in a row; after that its comments are left alone until a person comments.

A loop you write fails at its limit, unless its condition says to carry on.

## What the checks do not prove

The checks prove that a step handed in what it promised, in the shape it promised, and that each verifier's fact holds. They do not prove that the work is good.

For that, a workflow has steps whose whole job is to judge: a code review, and a [QA step that uses the real app](./verification.md). The last check is yours: the pull request.

**Next:** every hand-in, accepted or refused, is written down. [The run's record](./run-record.md).
