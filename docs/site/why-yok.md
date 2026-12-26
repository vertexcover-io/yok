# Why yok

yok is an AI workflow builder. You write down how a kind of work gets done, as a line of steps, and yok runs coding agents through it the same way every time.

## The problem

Ask a coding agent for a feature, and the result depends on the day. It may skip the plan, forget the tests, or say "done" with no proof. So you watch every step, and everyone on the team watches in their own way.

A longer prompt does not fix this. When the agent is both the worker and the one keeping track, one skipped sentence becomes a skipped step.

## What yok does about it

yok splits the two jobs. **The agent does the work. Code decides what comes next, and checks the result.**

- **The same steps every time.** They are in a file, in your repository.
- **One bar for the whole team.** Everyone's work passes the same review and the same proof.
- **A shared place to run it.** Put yok on a server, and [the whole team](./teams.md) starts and follows runs together.
- **You choose when to step in.** Approve a design, then walk away.
- **The right model for each step.** A strong one to design, a cheaper one for simple jobs.
- **A record of everything.** When a run does something odd, you can see why.

## When to use it

| Good fit | Poor fit |
|---|---|
| work you do again and again, that should come out the same way | a one-off question; ask your agent directly |
| changes that need a design, tests and review | trying ideas out, where you change your mind each minute |
| long jobs you want to leave alone | a one-line edit you can make faster yourself |
| a team that wants one way of working | |

The work does not have to be code: see [Run any repeatable work](./any-repeatable-work.md).

## What yok is not

- **Not a coding agent.** It runs Claude Code, Codex or Pi, with your own account.
- **Not a sandbox.** The agent runs on your machine, as you, with the [permissions you give it](./coding-agents.md#permissions).
- **Not a replacement for review.** It gets a pull request ready. You decide whether to merge.

Next: [How yok works](./how-yok-works.md).
