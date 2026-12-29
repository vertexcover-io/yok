# yok for teams

On your laptop, yok helps you. On a shared server, it becomes how your team works: everyone uses the same workflows, sees the same runs, and starts work from wherever they are.

![yok's Home page: a box to start a run, the runs that need you, and the runs that are working](./public/screenshots/dashboard.png)

## Why run one server

- **Runs keep going** when laptops close.
- **Everyone sees every run,** who started it, and what is waiting for a person.
- **One setup.** The tools, keys and agent login are in one place, not on every laptop.
- **Schedules work,** because the server is always on.
- **It stays yours.** Your machine, your agent account, and your workflows in your repositories.

## Join your team's server

Someone has [set up a server](./shared-server.md)? Sign in to it once:

```sh
yok login --server https://yok.example.com
```

Your browser opens. Sign in with GitHub, check the code and press **Approve**. Then add `--remote` to run there instead of on your laptop:

```sh
yok --remote project list
yok --remote run quick --project web --prompt "Fix the typo in the footer"
yok --remote ls
```

These runs [ask no questions](./unattended-runs.md), unless you add `--interaction true`.

You can do the same in your browser, at the server's address. **Home** starts a run and shows which of your own runs need you. **Runs** has everyone's.

`yok attach` works only on the machine the run is on. Use the **Terminal** tab on the run's page.

## Ways to start a run

| From | Do this | Set up once |
|---|---|---|
| your terminal | `yok --remote run quick --project web --prompt "…"` | [`yok login`](#join-your-team-s-server) |
| your browser | type the task on **Home** and press **Start run** | sign in with GitHub, and [connect it](./runs-from-slack.md#your-first-time) |
| Slack | `@yok run quick --project web --prompt "…"` | [Runs from Slack](./runs-from-slack.md) |
| a GitHub pull request | comment `/yok fix the review comments` | [the GitHub Action](./git-providers.md#start-a-run-from-a-pull-request-comment) |
| a schedule | nothing: it starts by itself | [a trigger](./schedules.md) |

Asking for `pr-fix` on a pull request that a run still has starts no second run. That run [takes the work next](./ask-for-changes.md#on-the-pull-request), and the reply links to it.

## Share the work, not only the server

These live in your repository, so the whole team gets them with `git pull`:

- [workflows](./create-a-workflow.md), so everyone's work goes through the same steps;
- [learnings](./project-rules.md#learnings), so a mistake one person corrects is corrected for all;
- [extensions](./extend.md), such as your own review rules.

**No server yet?** [Set one up](./shared-server.md).
