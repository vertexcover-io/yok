# Contributing to Yok

This file is for people who change yok. If you only want to use it, the [README](./README.md) is enough.

Yok is built with yok. The normal way to make a change here is to start a run on this repo and let the pipeline take it to a PR. You review the design, the plan and the PR along the way.

## Read the guide first

The **Contribute** pages of the docs are the onboarding path for this repo. This file is the short version, and links into them for everything else. Read the pages in this order the first time:

| Page | Read it to learn |
|---|---|
| [How yok works](./docs/site/how-yok-works.md) | the few words everything else uses |
| [Core principles](./docs/site/contribute/principles.md) | the rules every change is checked against |
| [Architecture](./docs/site/contribute/code-map.md) | the packages, processes and files, and where each kind of change goes |
| [One task, end to end](./docs/site/contribute/one-task.md) | one real run followed hop by hop, with the code behind each hop |
| [Internals](./docs/site/contribute/internals.md) | stage, artifact, event, hook, tier and the rest, in detail |
| [Setup and first run](./docs/site/contribute/dev-setup.md) | the full dev setup, with checks after each step |
| [How to change it](./docs/site/contribute/change-yok.md) | one recipe per kind of change |

Two more references sit beside the guide. [GLOSSARY.md](./GLOSSARY.md) has the project's words and the words to avoid. [docs/adr/INDEX.md](./docs/adr/INDEX.md) lists every architecture decision, and those decisions bind future changes.

Before writing code, read [AGENTS.md](./AGENTS.md). It has the style rules every person and agent follows here, including test-first development.

## Set up a dev build

You need Bun 1.5.0+, Node 22.12+, tmux 3.3+, git, jq, curl, the GitHub CLI logged in, and Claude Code or Codex. The README's requirements table has install commands for macOS and Linux.

```bash
git clone https://github.com/vertexcover-io/yok.git
cd yok
bun install
bunx playwright install chromium
cd packages/cli && bun link && cd ../..
```

Then put Bun's bin folder on your `PATH`. Use `~/.zshrc` for zsh or `~/.bashrc` for bash:

```bash
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
exec $SHELL
yok-dev --version
yok-dev doctor
```

`yok-dev` runs the TypeScript in this checkout directly, so an edit shows on the next run with no build. Every `yok-dev run` or `yok-dev view` restarts a server that started before it, so the server runs your latest code too. It sits beside the release `yok` and never replaces it. The agent sessions it starts call `yok-dev` back whenever a skill says `yok`, and Claude loads this checkout's skills as its plugin, through links in `~/.yok-dev/plugin/`.

`yok-dev` keeps its runs, server and logs in `~/.yok-dev`, apart from the release's `~/.yok`. A run started by one does not show in the other. [Setup and first run](./docs/site/contribute/dev-setup.md) walks through the setup, the first demo runs, and what to do when something breaks.

## Make a change with yok

Use `yok-dev` on this repo to build changes to yok. Run it from the root of your checkout:

```bash
yok-dev run task --prompt "Describe the change, or paste a Linear ticket URL"
```

- **`task`** runs the full pipeline: mockup when a screen changes, design, plan, implement, review, QA with proof, commit and PR. Use it for features and anything that needs thought first.
- **`quick`** skips baseline, design and planning, mocks up a changed screen unless you pass `--input mockup=false`, and runs QA only with `--input qa=true`. Use it for small, well-understood changes such as a bug fix with a clear cause or a docs edit.
- **`co-design`** talks a rough idea into a spec you approve, with a mockup when a screen changes, then builds it with `quick`, with QA when the design asks for it.
- **`regression`** writes regression tests for a flow that already works: you pick the factors, approve the scenarios, and get a PR with the tests.

```bash
yok-dev run quick --prompt "Fix the typo in the doctor's tmux message"
```

What to know before your first run on this repo:

- **The config is already here.** [orchestrate.config.yaml](./orchestrate.config.yaml) sets the baseline, the worktree path under `.worktrees/`, and each package's commands.
- **The Slack notifier is on.** Put `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` in `.env` at the repo root, or pass a local config with the notifier off. [Setup and first run](./docs/site/contribute/dev-setup.md) shows how.
- **Tickets need a key.** A Linear URL needs `LINEAR_API_KEY` in `.env`. A plain prompt needs nothing.
- **Commit and PR happen without asking.** In a `yok run`, the `git-commit` and `visual-pr` stages commit, push and open the PR on their own.
- **Read the retro.** The last stage of `task` audits the run for yok defects. A finding there is often your next change.

You can also make a change by hand. Use the skills directly in a Claude Code session, such as `/yok:implement` and `/yok:code-review`, and the same checks below apply.

## Find the recipe for your change

[How to change it](./docs/site/contribute/change-yok.md) has a recipe for each common change. Each one says where the code goes, what else must move with it, and how to prove it works.

| You want to | Recipe |
|---|---|
| Add a stage | [Add a stage](./docs/site/contribute/change-yok.md#add-a-stage) |
| Change a stage for one project only | [Change a shipped stage for one project only](./docs/site/contribute/change-yok.md#change-a-shipped-stage-for-one-project-only) |
| Add something a skill does to a run | [Add an action a skill can take on a run](./docs/site/contribute/change-yok.md#add-an-action-a-skill-can-take-on-a-run) |
| Add a `yok` command | [Add a command a person types](./docs/site/contribute/change-yok.md#add-a-command-a-person-types) |
| Add an event type | [Add a fact to the record](./docs/site/contribute/change-yok.md#add-a-fact-to-the-record) |
| Change which node runs next | [Change how the next node is chosen](./docs/site/contribute/change-yok.md#change-how-the-next-node-is-chosen) |
| Add a node type | [Add a node type](./docs/site/contribute/change-yok.md#add-a-node-type) |
| Add or change an agent hook | [Add or change an agent hook handler](./docs/site/contribute/change-yok.md#add-or-change-an-agent-hook-handler) |
| Record a decision | [Record a decision](./docs/site/contribute/change-yok.md#record-a-decision) |

The first question for any change comes from [Core principles](./docs/site/contribute/principles.md). Is it a decision, a performance, or a record? Decisions go in the engine, performances go in skills, and records go through events.

Each skill folder has a README.md that says what the skill does and which files it holds. Start there before you open its SKILL.md.

## Repo layout

```
packages/cli          the yok command people type
packages/core         config, workflows, run events and state, the orchestrate commands skills call
packages/server       the local server and the run viewer
packages/sdk          shared primitives and the public @yok/sdk
skills/               one folder per stage or slash command, each with a README.md and SKILL.md
workflows/            shipped workflows: task.yaml, quick.yaml, co-design.yaml, regression.yaml, create-skill.yaml, and pr-fix.yaml
demo-workflows/       small workflows that exercise each node type
scripts/              repo scripts: the check summary, SDK types, release versioning and smoke tests
.claude-plugin/       Claude Code plugin manifest
.codex-plugin/        Codex plugin manifest
.agents/plugins/      Codex marketplace catalog
docs/site/            the public docs site, one Markdown file per page
docs/adr/             architecture decisions
```

[Architecture](./docs/site/contribute/code-map.md) explains each package and which one a change belongs in.

## Before you open a PR

```bash
bun run check        # typecheck, lint and all tests, one JSON summary
```

The bar is zero typecheck errors, zero lint errors, and zero failed tests. While you work, run one piece at a time:

```bash
bun run typecheck
bun run lint
bun test packages/core
bun test packages/core/src/workflow/next.test.ts
```

Tests sit beside the code they test. `*.test.ts` files are unit tests. `*.e2e.test.ts` files drive the real commands against a temporary repo and home, and take longer. Tests that drive a browser use Playwright, which needs the Chromium it installed during setup. The testing standard is [skills/tdd/references/testing.md](./skills/tdd/references/testing.md), with [anti-patterns.md](./skills/tdd/references/anti-patterns.md) beside it. It applies to this repo too.

`bun run test` runs the test files in parallel, slowest first, in the order `scripts/test-timings.json` records. One file that runs far longer than the rest sets the whole suite's wall time, so split a long e2e file by `describe` rather than let it grow. After you add, split or speed up a slow test file, refresh the order with `bun run test --update-timings` and commit the file.

Inside a `.worktrees/` checkout, `bun run lint` finds no files because `biome.json` excludes that path. Lint from the main checkout, or use a temporary Biome config without the exclusion.

Then follow the normal flow. Make a branch, write conventional commits, and open a PR with a change outline. The `/yok:git-commit` and `/yok:visual-pr` skills do both.

If your change picks one way over another and later code must follow it, record an ADR with `/yok:adr`. The planning stage reads the ADR index, so a recorded decision is one the agent will respect. When you add a word people will say out loud, add it to [GLOSSARY.md](./GLOSSARY.md).

## Docs site

The public docs at https://yok.vertexcover.io are the Markdown files in `docs/site/`, built with VitePress. Nothing else under `docs/` is published.

```bash
bun run docs:dev      # live preview at http://localhost:5173
bun run docs:build    # what CI runs; it fails on a dead link
```

To add a page, put a Markdown file in `docs/site/` and list it under `sidebar` in `docs/.vitepress/config.ts`. Write the docs in the pull request that makes the change, whose checks build them. They go live with the next stable release, so the site describes the yok people can install. For a fix that cannot wait, run Docs by hand from Actions and pick the branch to publish: everything in that branch's docs goes live, so pick one made from the last release's tag when `main` documents unreleased work. Merge the fix to `main` too, or the next release undoes it. The look is in `docs/.vitepress/theme/style.css`.

## Releases

Releases are cut from `main`. In GitHub, go to Actions, pick Release, and run the workflow. Choose the bump: `patch`, `minor`, `major`, or `none` to count up the current release candidate. Tick pre-release for an `-rc.N` version.

The workflow bumps every manifest and pins both marketplaces to the new tag. It builds the four binaries, checks the Linux one on a machine without bun, publishes the GitHub release and the npm packages made from the same binaries, and test-installs yok on Linux and macOS. A stable release also builds the docs beside the binaries and publishes them beside the npm packages; a release candidate leaves the site as it is.

You can also cut one locally and push it:

```bash
bun run release:version patch --pre-release   # 0.0.1 -> 0.0.2-rc.1
bun run release:version --pre-release         # 0.0.2-rc.1 -> 0.0.2-rc.2
bun run release:version patch                 # 0.0.2-rc.2 -> 0.0.2
git push origin main --follow-tags
```

The binary and the plugin ship at the same version, and `yok doctor` refuses to run when they differ. A release always moves both.
