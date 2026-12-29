# How yok works

Two words explain most of yok.

- A **workflow** is a list of steps for one kind of work, such as "build a feature" or "fix a pull request".
- A **run** is one go through that list, for one task.

```
 workflow: quick
 ┌───────────┐   ┌────────┐   ┌────────┐   ┌──────────────┐   ┌────────────────────┐
 │ get ready │ ► │ build  │ ► │ review │ ► │ pull request │ ► │ wait for the merge │
 └───────────┘   └────────┘   └────────┘   └──────────────┘   └────────────────────┘

 run 1: "Rename the Save button"
 run 2: "Fix the typo in the footer"
```

In every run, **the agent does each step, and yok decides what comes next**. yok also checks each result. Work that fails a check goes back to the agent, so it cannot skip the review.

## How you get something done

1. **Pick a workflow.** yok ships several, and you can write your own.
2. **Start a run** with your task in plain words: `yok run quick --prompt "…"`, or on **Home** in your browser.
3. **Step in when asked.** Bigger workflows ask questions, and show you a design and a plan to approve.
4. **Leave it alone.** The agent keeps working after you close the window.
5. **Review the result.** For coding work, that is a pull request. The run [stays on it](./life-of-a-run.md#while-it-waits-for-the-merge), fixing failed checks and answering comments, until you merge it. For [other work](./any-repeatable-work.md), it is whatever your workflow makes.

## What a run gives you

| | |
|---|---|
| **Its own copy of your code** | on a new branch, so your open files stay as they are |
| **A page in your browser** | to follow it, watch the code change, comment, approve and merge |
| **A terminal** | where you can talk to the agent |
| **Documents** | the design, the plan and the proof, in `.yok/RUN_NAME/` |

## Other words you will meet

| Word | What it means |
|---|---|
| **Skill** | written instructions that teach the agent one job |
| **Stage** | a skill used as a step in a workflow, such as `design` or `qa` |
| **Artifact** | a document a step writes, such as `plan.md` |
| **Tier** | a nickname for a model: `fast` is cheaper, `deep` thinks harder |
| **Policy** | a rule for a whole run, such as "do not ask me questions" |

**Next:** [Install yok](./install.md).

yok can run on your laptop, or on [a server your whole team shares](./teams.md).

Want more detail later? See [Life of a run](./life-of-a-run.md).
