# Set up a dev build

This page gets Yok running from source on your laptop and takes you through your first run. Budget thirty minutes. Every command is exact. "You know it worked when" lines tell you what to expect.

You are setting up the **dev build**, `yok-dev`, which runs the TypeScript in this checkout directly. It lives beside the release `yok` and never replaces it. Edits show on the next run with no build step, and each `yok-dev run` or `yok-dev view` restarts the server so it runs them too.

## 1. Install the tools

macOS or Linux. Install what is missing:

| Tool | Version | Install | Why |
|---|---|---|---|
| Bun | 1.5.0 or newer | `curl -fsSL https://bun.sh/install \| bash` | runs the source and the tests |
| Node | 22.12 or newer | `brew install node` | a few repo scripts use `node --test` |
| tmux | 3.3 or newer | `brew install tmux` | every agent session lives in a tmux window |
| git | any recent | `brew install git` | |
| jq, curl | any | `brew install jq curl` | skills use them in shell steps |
| Claude Code | current | see claude.com/claude-code | the agent |
| GitHub CLI | any, logged in | `brew install gh && gh auth login` | the pr stage |
| ffmpeg, agent-browser | any | `brew install ffmpeg`, `npm i -g agent-browser && agent-browser install` | the qa stage films proof |
| agent-device | any, optional | `npm i -g agent-device@latest && agent-device doctor` | the qa stage drives iOS and Android apps |

Codex works too. Install it with `npm i -g @openai/codex`. The rest of this page says Claude.

## 2. Get the code

```bash
git clone https://github.com/vertexcover-io/yok.git
cd yok
bun install
```

Development happens on `main`.

You know it worked when `bun install` ends without errors and `ls node_modules/@yok` lists `cli core sdk server` among others.

## 3. Put `yok-dev` on your PATH

```bash
cd packages/cli && bun link && cd ../..
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc
exec zsh
yok-dev --version
```

You know it worked when `yok-dev --version` prints a version and `which yok-dev` points into `~/.bun/bin`.

## 4. Check the machine

Run the doctor inside this repo:

```bash
yok-dev doctor
```

It prints one row per check marked `OK`, `WARN`, or `FAIL`, with the first fix step beside each, and a verdict line at the end. Fix every `FAIL`. The common ones:

- **tmux older than 3.3.** `brew upgrade tmux`.
- **git-host.** The row checks the pull request host the project's config names, and only for a workflow with a pull request step (`visual-pr`, `pr-triage`, `pr-update-triage` or `pr-reply`); any other workflow, such as `skill`, passes it without a call, and `yok doctor` with no workflow only warns. On GitHub it needs `gh` installed (for a workflow with a pull request step, a missing `gh` blocks a run) and logged in (`gh auth login`). On Bitbucket it never looks at `gh`; it warns when `BITBUCKET_EMAIL` and `BITBUCKET_API_TOKEN` are missing from `~/.yok/.env` or Bitbucket rejects the token. `yok run` prints the same warnings on stderr as the run starts.

You know it worked when the verdict line is `READY`, or `DEGRADED` with only warnings you understand. `BLOCKED` means a run would refuse to start.

## 5. Run the checks

```bash
bun run check
```

This runs typecheck, lint, and the whole test suite and prints one JSON summary. It takes a couple of minutes.

You know it worked when the JSON shows `"errors": 0` for typecheck and lint and `"failed": 0` for tests.

## 6. Your first run: a workflow with no agent work

Start with `step-demo`. It has only exec, wait, parallel and group nodes, so the agent only drives the loop and nothing needs a ticket, a Slack token, or a worktree. It finishes in under a minute.

One more check runs at `yok run` time that the doctor alone does not: the notifier. The server runs it, with the rest of the doctor, when the run starts. This repo's config turns the Slack notifier on, so a run blocks unless `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` are in a `.env` file at the repo root. If you do not have them, make a local config that turns it off. This file is yours and is not committed:

```bash
cat > /tmp/yok-local.yaml <<'EOF'
version: 2
notifier: { enabled: false }
EOF
```

Then:

```bash
yok-dev run demo-workflows/step-demo.yaml --prompt "hello" --config /tmp/yok-local.yaml
```

Drop `--config …` if you have the Slack variables in `.env`.

What you will see, in order:

1. The CLI starts the server and adds this checkout as a project, named after its folder. The server compiles the workflow and runs the doctor. The first time, that takes a few seconds.
2. It prints a run id like `r-1a2b3c4d`, an attach command, and a `view:` URL, and opens the URL in your browser.
3. Your terminal becomes the agent's tmux window. `yok run` attaches by default; `--no-attach` skips it. You watch Claude read the orchestrate skill, run `yok orchestrate init`, then `next`, `exec`, `next`, `exec`, and so on.
4. Claude says the run finished with `completed`.

Detach with ``Ctrl-\``. The session keeps running without you. Reattach any time:

```bash
yok-dev attach --run-id r-1a2b3c4d
```

A reboot or an agent crash ends the session but not the run. Bring it back where it stopped,
on the model and in the conversation it had:

```bash
yok-dev resume step-demo
```

A run that failed, on a test that would not pass or a stage that gave up, can pick up at the step
that failed instead of starting over. Every step that finished stays finished; the failed one runs
again in the same conversation, which can read the run's artifacts in `.yok/step-demo/artifacts`:

```bash
yok-dev retry step-demo
```

When the step failed waiting on a person's answer (every agent step's error is recorded that way
when the run's `interaction` policy is off), deal with what it asked first, then pass `--answered`.

You know it worked when `yok-dev orchestrate get status --run step-demo` prints `"completed"` and `yok-dev orchestrate events --run step-demo` prints a few dozen events.

Read those events once, top to bottom. It is the best ten minutes you will spend on this codebase.

## 7. Second run: every node type

```bash
yok-dev run demo-workflows/kitchen-sink.yaml --prompt "pick any topic" --config /tmp/yok-local.yaml
```

This one uses agent nodes with demo stages, a loop that fails its first pass on purpose, a switch, a skipped branch, and an included workflow. The comment at the top of the YAML says what each node should do. Watch it in the viewer. When it ends, compare what `yok-dev orchestrate get nodeRuns --run NAME` prints, NAME being the name the run took, against that comment.

## 8. The real thing

```bash
yok-dev run task --prompt "Describe a small change to this repo"
```

This takes about an hour. The doctor runs first and names anything the run is missing, with its fix, such as `gh` not logged in. The design and planning stages will ask you questions in the agent's terminal and show you pages in the viewer to approve. Follow [One task, end to end](./one-task.md) while it runs.

## Useful commands

```bash
yok-dev server status           # is the server up, pid, version, port
yok-dev server stop             # stop it; tmux sessions keep running
yok-dev server restart          # stop it if running, start it in the background
yok-dev project list            # the checkouts the server runs on, and their status
yok-dev project add [NAME]      # add this checkout, or --path DIR, or --git URL to clone
yok-dev project rm NAME         # forget one; --force deletes its runs and a folder yok cloned
yok-dev login --server URL      # sign in to a shared server in the browser; saves YOK_SERVER_TOKEN
yok-dev logout                  # revoke this machine's token and remove it from the file
yok-dev --remote server status  # the server's URL, version, pid and start time
yok-dev --remote run task --prompt "…" --project NAME  # start a run there, unattended
yok-dev --remote retry NAME --project P --answered  # bring a failed run back there
yok-dev --remote project list   # the server's projects; also doctor, trigger
tail -f ~/.yok-dev/server.log   # what the server is doing
yok-dev view --run-id r-…       # reopen a run's page
yok-dev rm NAME                 # delete a finished run's record and .yok folder; frees its name
tmux ls                         # every agent session on the machine
yok-dev verify path/to.yaml     # compile a workflow, print the first error
yok-dev trigger list            # every cron trigger, its next and last fire
yok-dev trigger log NAME        # a trigger's last 20 firings, with run ids
LOG_LEVEL=debug yok-dev run …   # stacks and debug lines on stderr
```

## When it breaks

**"yok server did not start within 5s."** Read the tail it prints, or `~/.yok-dev/server.log`. A port another program took is not the cause: the server falls back to a free port and rewrites `server.port`. The usual cause is a missing tmux.

**`/login` says "No one can sign in yet".** The server has `SERVER_DOMAIN` but neither `SUPER_ADMIN_LOGINS` nor `GITHUB_ORGS`. Set one in the server's `~/.yok/.env`; no restart is needed. If it says GitHub sign-in is not set up, `GITHUB_CLIENT_ID` or `GITHUB_CLIENT_SECRET` is missing.

**A `--remote` command says "run yok login".** The server answered 401: there is no token, it was revoked, or the person's access ended. Run `yok login --server URL`.

**The doctor says `.yok/` is not gitignored.** Add `.yok/*` to `.gitignore`. This repo already has it.

**The ticket-fetcher stage stops on a missing API key.** Your prompt names a ticket and the key for its platform is not set: `LINEAR_API_KEY` for Linear, `ASANA_API_KEY` for Asana, or the key a project-added provider names. Add it to `.env`, or describe the task in a plain prompt. The stage reads the key from the project's `.env`, then the environment, so on a remote server the key belongs in the project's `.env`.

**Two servers, two databases.** `yok` (release) and `yok-dev` (source) keep separate homes, `~/.yok` and `~/.yok-dev`, each with its own `yok.db`. A run started by one is invisible to the other. Pick one for the day.

**The agent stopped and nothing happens.** Attach and read the screen. If it is asking a question, answer it. If it ended its turn, the Stop hook should have sent it back; look for `hooks.stop.called` at the end of `yok orchestrate events --run NAME` and read its `reason`.

**Runs from before an update are missing.** A yok from before `yok.db` kept its records in files: `registry.json`, `users.json`, `projects.yaml`, `triggers.json` in the home, and `state.json`, `event.jsonl`, `comments.json` in each run folder. Run `yok import-files` once, with no run going. It copies them into `yok.db`, skips a run whose folder is gone, and renames each file it read with `.imported`; `users.json.imported` keeps no GitHub token, since `yok.db` now holds them. Running it again after a failure is safe: it skips what it already stored.

**`bun run lint` finds no files inside `.worktrees/`.** `biome.json` excludes that path. Lint from the main checkout, or use a temporary Biome config without the exclusion.

**Claude says the plugin version does not match.** That is a release-build message. With `yok-dev`, the checkout is the plugin, so you should not see it. If you do, you ran `yok` instead of `yok-dev`.

## The dev loop

Edit TypeScript, run again. `yok-dev` runs the source, so there is nothing to build. The agent sessions it starts call `yok-dev` back whenever a skill says `yok`.

```bash
bun test packages/core                      # one package's tests
bun test packages/core/src/workflow/next.test.ts
bun run typecheck
bun run lint
bun run check                               # all three, before a PR
```

Tests sit beside the code they test. `*.test.ts` are unit tests. `*.e2e.test.ts` drive the real commands against a temporary repo and a temporary yok home, and take longer.

Next: [How to change it](./change-yok.md).
