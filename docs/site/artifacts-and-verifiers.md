# Artifacts and verifiers

How steps hand work to each other, and how yok knows the work is good.

## Two ways to pass something on

| | For | Example |
|---|---|---|
| **Output** | a small value the next step needs | the branch name, or "3 bugs found" |
| **Artifact** | a document for a person or a later step | `design.md`, `plan.md`, `proof-report.html` |

Artifacts live in `.yok/RUN_NAME/artifacts/`, and you read them on the run's page.

A step says which artifacts it makes and needs:

```yaml
# in the step's SKILL.md
produces:
  - artifact: plan
consumes:
  - artifact: design
```

yok will not start this step until a `design` exists, and will not accept it as done without a `plan`.

## Checks before a step counts as done

"I'm finished" is not enough. When the agent hands in a step, yok checks:

1. **The output** has the right shape.
2. **The artifacts** it promised are there.
3. **Its verifiers** pass.

If anything is wrong, the agent is told what, and tries again. After three refusals the step fails.

## Verifiers

A verifier is a small script that checks something the agent might get wrong or make up. For example, yok's own `qa` step has one that refuses a report which skips a screen from the design.

Add one to [your own step](./create-a-workflow.md#add-your-own-step), in its `SKILL.md`:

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

Use a verifier for facts a script can check: a file exists, a list is complete, a number is under a limit. Leave taste to the review step, and to you.
