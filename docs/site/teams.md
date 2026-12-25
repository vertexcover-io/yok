# yok for teams

On your laptop, yok helps you. On a shared server, it becomes how your team works: everyone uses the same workflows, sees the same runs, and starts work from wherever they are.

![The yok dashboard, with runs started by several people](./public/screenshots/dashboard.png)

## Why run one server

- **Runs keep going** when laptops close.
- **Everyone sees every run,** who started it, and what is waiting for a person.
- **One setup.** The tools, keys and agent login are in one place, not on every laptop.
- **Schedules work,** because the server is always on.
- **It stays yours.** Your machine, your agent account, and your workflows in your repositories.

## Ways to start a run

| From | Do this | Set up once |
|---|---|---|
| your terminal | `yok --remote run quick --project web --prompt "…"` | [`yok login`](./shared-server.md#use-a-server-someone-set-up) |
| Slack | `@yok run quick --project web --prompt "…"` | [Runs from Slack](./runs-from-slack.md) |
| a GitHub pull request | comment `/yok fix the review comments` | [the GitHub Action](./git-providers.md#start-a-run-from-a-pull-request-comment) |
| a schedule | nothing: it starts by itself | [a trigger](./schedules.md) |

## Share the work, not only the server

These live in your repository, so the whole team gets them with `git pull`:

- [workflows](./create-a-workflow.md), so everyone's work goes through the same steps;
- [learnings](./project-rules.md#learnings), so a mistake one person corrects is corrected for all;
- [extensions](./extend.md), such as your own review rules.

**Next:** [set up a shared server](./shared-server.md).
