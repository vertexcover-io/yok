# Code map

Yok is one program, four packages, a folder of skills, and a few files on disk. This page names each piece, says what it owns, and shows the lines between them. Read it with the repo open.

## The packages

```mermaid
flowchart TD
    cli["@yok/cli<br/>packages/cli · ~900 lines<br/>commands people type"]
    server["@yok/server<br/>packages/server · ~1,400 lines<br/>HTTP on loopback behind a Host/Origin guard, projects, viewer, comment delivery"]
    core["@yok/core<br/>packages/core · ~9,500 lines<br/>workflow engine, orchestrate commands, agents, hooks"]
    sdk["@yok/sdk<br/>packages/sdk · ~4,000 lines<br/>schemas, events, state, registry, config, subscribers"]
    skills["skills/<br/>one folder per skill<br/>what the agent reads"]
    workflows["workflows/<br/>task.yaml"]

    cli --> server
    cli --> core
    server --> core
    core --> sdk
    server --> sdk
    cli --> sdk
    core -.reads.-> skills
    core -.reads.-> workflows
```

Arrows point from the package that imports to the package it imports. The direction never reverses: `sdk` imports nothing of ours, `core` never imports `server`, and `server` never imports `cli`.

### `@yok/sdk`: the vocabulary

Everything two other parts must agree on lives here. The Zod schemas for config, workflow runs, events, state, and stage outputs. The storage: one SQLite database, `yok.db` in the yok home, behind `IStorage`, holding runs, events, state, comments, users, projects, and triggers. The subscriber runner. Small helpers for git, processes, files, env, and logging. It depends on `zod`, `yaml`, and `drizzle-orm`.

It has two entry points, by design. `@yok/sdk` is a short curated list for people writing verifiers, subscribers, and schema files in their own projects. `@yok/sdk/internal` is everything the engine needs and extension authors should not touch. A test, `boundaries.test.ts`, keeps the public list honest.

| Where | What |
|---|---|
| `contracts.ts` | the State, NodeRun, Event, and Stage port schemas |
| `events.ts` | every event type, and the built-in handler that folds each one into state |
| `state.ts` | `appendRunEvent`, the fold, the retry when another process stored an event first |
| `registry.ts` | `yokHome`, the run record |
| `db.ts` | opens `yok.db`: the SQLite version check, the connection settings, the migrations |
| `schema.ts` | the Drizzle tables |
| `repositories.ts` | `IStorage` and the repository interfaces, types only |
| `storage.ts` | `openStorage`, which builds `IStorage` from the repositories in `storage/` |
| `storage/` | one file of SQLite code per repository: `runs.ts`, `users.ts`, `projects.ts`, `comments.ts`, `triggers.ts`, and `common.ts` for what they share; with `db.ts`, `schema.ts` and `storage.ts`, the only files that touch SQL |
| `comments.ts` | the review comment schema, and the text and events made from comments |
| `config.ts` | `orchestrate.config.yaml`, tiers, extensions, subscribers |
| `subscribers.ts` | calls a subscriber, blocking or detached, and records the call |
| `verifier.ts` | what a verifier receives and must return |

### `@yok/core`: the engine

The biggest package, and the one you will edit most.

| Where | What |
|---|---|
| `workflow/compile.ts` | YAML to plan: resolves stages, checks ids and dependencies, loads output schemas |
| `workflow/next.ts` | `decideNext`: walks the plan against state and starts every ready leaf, writing start and skip events |
| `workflow/done.ts` | the gates a `done` must pass: output schema, artifacts, consumed artifacts |
| `workflow/verifiers.ts` | runs a stage's verifiers, as a function or a script |
| `workflow/evaluate.ts` | the <code v-pre>{{ … }}</code> expression language |
| `workflow/exec.ts` | runs an exec node's script or function |
| `runs.ts` | init, next, exec, done as operations on a run folder; the StepReply the agent sees |
| `orchestrate.ts` | the `yok orchestrate …` command tree: every action a skill may take |
| `stage.ts` | finds skills, parses `SKILL.md` frontmatter, applies a project's extensions |
| `agents/` | Claude and Codex providers, the tmux host, and the hook settings each agent needs |
| `hooks/` | the handlers behind each agent hook: link-session, continue-workflow, record-guard, and friends |
| `context-step.ts` | new-session and compact steps, and the model switch |
| `trigger-wait.ts` | a `wait` on the run's pull request: starting it, and ending it with what is new |
| `auto-resume.ts` | pausing a run until a usage limit resets, or retrying after an API error that may pass |
| `doctor.ts` | the machine, repo, and config checks |
| `notifier.ts` | the built-in Slack subscriber |

### `@yok/server`: the one long-lived process

A Hono app on one HTTP port on loopback, at the port in `server.port`: the API under `/api`, the web pages on every other path, a Host/Origin guard on every request that also accepts `SERVER_DOMAIN` from the home's `.env`, and, when `SERVER_DOMAIN` is set, a caller check after it that every route but a few open ones must pass (a signed-in cookie or a CLI token; [ADR 0014](https://github.com/vertexcover-io/yok/blob/main/docs/adr/0014-yok-checks-the-caller-on-every-route-of-a-gated-server.md)). Without `SERVER_DOMAIN` the server is local and open. The routes that matter are `GET /api/health`, `POST /api/runs`, `/api/projects` and `POST /api/doctor`: a run starts from a project's name, which every request must give, and the server pulls a checkout it cloned with `git pull --ff-only`, then compiles the workflow, loads the env and runs the doctor on that project's checkout. `POST /api/doctor` returns the doctor's report on a project and stores nothing. It also serves the web pages: Home at `/`, the list of every run at `/runs` (what `yok view` opens when no run is named), a run's page at `/runs/RUN_ID`, `/automations`, `/integrations` and `/settings`. It keeps each open page live over one websocket, `/stream` for Home, Runs and Automations and `/runs/RUN_ID/stream` for a run's page (`live-stream.ts`), stores comments, and types them into the run's tmux session when the agent's input box is free. It is the only process that launches agent sessions. Every 15 seconds its trigger loop starts the due schedules (`trigger.ts`), then looks at the pull requests of the runs that wait for a merge and opens a session again when there is work (`pr-watch.ts`), and takes up the questions left open on a run that has ended or waits (`delivery.ts`). It is started on demand by the CLI and stays up until stopped. A run's page opens on an Overview tab. Its Activity tab tells what happened in each step, worked out from the run's events (`activity.ts`), and it has an Artifacts tab and a Sessions tab. While the agent is live, a Terminal tab attaches to the run's tmux session over the `/api/runs/RUN_ID/terminal` websocket (`terminal.ts`), which runs `tmux attach-session` in a Bun PTY. A run with a worktree has a Code tab: `worktree-changes.ts` reads each worktree against its base branch, on a copy of its git index so that the agent's own git commands are not disturbed. `GET /runs/RUN_ID/changes` lists the repositories with a version each, and `GET /runs/RUN_ID/code/REPO/changes` gives the changes of one, which the page asks for only when its version is another. The code shows as soon as it is read. `pull-request-routes.ts` serves a repository's pull request once it has one, and what GitHub says of it joins the code when it comes. `repo-code.ts` lists and searches that code. Its `GET /runs/RUN_ID/code/REPO/file` sends any file as it is (`file-reply.ts`), from the commit that `at` names or, with `at=worktree`, from the disk; the page decides how to show it.

### `@yok/cli`: commands for people

`run`, `project add|list|remove`, `doctor`, `attach`, `view`, `verify`, `types`, `plugin install`, `update`, `uninstall`, `server start|stop|status`, `claude`, `codex`. Each one parses flags, maybe calls `ensureServer()`, calls one route or one core function, and prints. The `orchestrate` subtree is mounted here too, but it is core's code. The whole binary is built from `packages/cli/src/index.ts`.

### `skills/`: what the agent reads

One folder per skill, each with a `SKILL.md`. A skill whose frontmatter carries a stage contract can run as a workflow node. The rest are helpers that the stages load, or that people call directly, and `orchestrate` is the one that drives a run.

A skill's scripts live beside it, declared as references, and run through `yok orchestrate skill run STAGE.REF`. That indirection is what lets a project replace a script without touching the skill.

### `workflows/`: the shipped graphs

`task.yaml` is the full pipeline; `quick.yaml`, `co-design.yaml`, `regression.yaml`, `create-skill.yaml` and `pr-fix.yaml` are the others: `co-design.yaml` agrees a design with the user, then includes `quick` to build it, and `pr-fix.yaml` works on an open pull request's own branch. `demo-workflows/` holds smaller ones used by tests and for trying things: `step-demo` runs exec and wait nodes in a parallel and a group, `kitchen-sink` uses every node type, `context-demo` exercises session resets, `merge-loop` opens a pull request and stays on it until it is merged.

## The processes at run time

```mermaid
flowchart LR
    subgraph laptop
        CLI[yok run<br/>seconds]
        SRV[yok server<br/>hours or days]
        subgraph tmux["tmux session"]
            CC[claude<br/>the agent]
            HK[yok orchestrate hook …<br/>per hook call, under a second]
            OR[yok orchestrate next / done<br/>per step, under a second]
        end
        HLP[helpers<br/>yok orchestrate context / model / auto-resume<br/>detached, minutes]
    end
    CLI -->|POST /runs| SRV
    SRV -->|tmux new-session| CC
    CC -->|Claude hooks| HK
    CC -->|Bash| OR
    HK -.spawns.-> HLP
    HLP -->|claude --resume| CC
```

Every box is the same binary. Only the CLI and the hooks are short-lived. The server is one per yok home. The agent is one per run, in its own tmux session, and it outlives the server if the server is stopped. A run that waits for its merge has no session.

## The files on disk

| Path | Owner | What |
|---|---|---|
| `~/.yok/` or `~/.yok-dev/` | server, CLI | the yok home: `yok.db` (runs, events, state, comments, users, projects, triggers), `server.port`, `server.pid`, `server.log`, `.env` (`SERVER_DOMAIN`, the domain a proxy in front of yok answers on), `shims/` |
| `REPO/.yok/RUN_NAME/` | orchestrate | `workflow.yaml`, `artifacts/`, `model.log`, and the lock files subscribers take |
| `REPO/.worktrees/RUN_NAME/` | create-workspace stage | the git worktree the code is written in |
| `REPO/orchestrate.config.yaml` | you | packages, commands, tiers, extensions, subscribers, workspace, notifier |
| `REPO/.env` | you | secrets a run's env starts with, read by the server at run start |
| `REPO/.yok/types/` | `yok types` | SDK type files for your editor |

The release binary and the dev build never share a home, so they never share a server or a database. `YOK_HOME` overrides either.

## Where to look when you want to change something

| You want to | Go to |
|---|---|
| change what a stage does | `skills/STAGE/SKILL.md` and its `references/` |
| change what a stage must return or produce | that `SKILL.md`'s frontmatter, and its `scripts/*.ts` schemas export |
| change the order of stages | `workflows/task.yaml` |
| add an action a skill can take on a run | a subcommand in `packages/core/src/orchestrate.ts`, logic in `runs.ts` |
| add a command a person types | `packages/cli/src/NAME.ts`, registered in `index.ts` |
| change how the next node is chosen | `packages/core/src/workflow/next.ts` |
| change what wakes a waiting run | `decideUpdate` in `packages/server/src/pr-watch.ts`; what it reads from GitHub is `watch` in `packages/sdk/src/pull-requests.ts` |
| change what `done` accepts | `packages/core/src/workflow/done.ts`, `verifiers.ts` |
| add a fact to the record | an event type and its handler in `packages/sdk/src/events.ts`, maybe a field in `contracts.ts` |
| change how the agent is launched or hooked | `packages/core/src/agents/claude.ts`, `claude-hooks.ts` |
| change what a hook decides | `packages/core/src/hooks/*.ts` |
| change what the doctor checks | `packages/core/src/doctor.ts` |
| change a web page | `packages/server/src/`: `home.html`, `runs.html` and `automations.html` are pages, and `viewer.html` is a run's page. `integrations.ts` and `identity.ts` draw Integrations and Settings. `viewer.ts` serves the HTML files. |
| change the colours and fonts of every page | `packages/core/src/tokens.css`, read by the web pages and plan.html; then paste it into `skills/qa/references/proof-report-template.html`, whose copy a test compares |
| change what every web page shares | `packages/server/src/page-frame.ts` (the menu), `theme.css` (type and parts), `packages/core/src/theme-script.ts` (light or dark, in the head of every page and of plan.html), `page-shared.ts` (wording, marks and requests), `live.ts` (the live connection, built by `scripts/build-bundles.ts` into `/assets/live.js`) |
| change what a run's **Overview** says | `packages/server/src/overview.ts` |
| change the form that answers the agent's question | `packages/server/src/question-form.ts` (built by `scripts/build-bundles.ts` into `/assets/question-form.js`), its styles in `viewer.html` |
| change what **Activity** says of a step | `packages/server/src/activity.ts` |
| change the **Now** line over **Activity** | `packages/server/src/now-line.ts`, which reads the agent's log and stores nothing |
| change the Code tab | `packages/server/src/pr-page.ts` and `pr-threads.ts` (built by `scripts/build-bundles.ts` into `/assets/pr-page.js`; `highlight-worker.ts` colours its code in a worker; `file-preview.ts` draws a file as it looks, with `packages/core/src/host-markdown.ts` for Markdown), its styles in `viewer.html`; `conflict-fix.ts` is the run **Resolve conflicts** starts |
| change the Code tab's list of files, its search, or how it reads code | `packages/server/src/code-files.ts` in the page; `repo-code.ts`, the routes that list, read and search a repository's files; `worktree-changes.ts`, the reading of its changes and how they differ from the pull request |
| test a web page in a browser | the `packages/server/src/journeys-*.e2e.test.ts` file for that part of the product: `pages` (Home, Runs, Settings, Automations), or a run's `comments`, `activity`, `code`, `files` (browsing, searching and previewing them on the Code tab) or the rest of its page (`run`). They share the pages in `test-pages.ts` and the server in `test-app.ts` |
| change how a comment card or the agent panel looks, on any tab | `packages/server/src/comment-card.ts` (built by `scripts/build-bundles.ts` into `/assets/comment-card.js`), its styles in `viewer.html` |
| change how mermaid diagrams are drawn on the run page | `packages/server/src/diagrams.ts` (built by `scripts/build-bundles.ts` into `/assets/diagrams.js`) |
| change how markdown renders, in the viewer and in plan.html | `packages/core/src/markdown.ts`, `doc.css`, `plan-page.ts`, `plan-page.html`; `host-markdown.ts` for a pull request's words and a repository's own Markdown files, whose HTML `drawMarkdown` in `packages/server/src/comment-card.ts` cleans with DOMPurify |

Next: [One task, end to end](./one-task.md).
