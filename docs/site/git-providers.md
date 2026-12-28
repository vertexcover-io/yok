# Git providers

yok works with GitHub and Bitbucket. It needs access for one thing: pull requests. It opens them, reads their checks and comments, and replies. Connect the one you use. You do not need the other.

## GitHub

yok works with pull requests through GitHub's own command, `gh`, so it uses your login and never sees your password.

```sh
brew install gh      # Linux: https://github.com/cli/cli/blob/trunk/docs/install_linux.md
gh auth login
```

GitHub is the default, so there is nothing to add to the config.

## Bitbucket

You do not need `gh`. yok talks to Bitbucket Cloud directly, with a token.

**1.** Create a Bitbucket API token that can read and write repositories and pull requests.

**2.** Put it in `~/.yok/.env`, or in the project's `.env`:

```sh
BITBUCKET_EMAIL=you@example.com
BITBUCKET_API_TOKEN=…
```

**3.** Tell yok, in `orchestrate.config.yaml`:

```yaml
gitHost: bitbucket
```

## Check it

```sh
yok doctor --workflow quick
```

**It worked when** the `git-host` row says `OK`. Your branch is pushed with plain `git push`, so that must work from your terminal too.

## What works where

| | GitHub | Bitbucket |
|---|---|---|
| open a pull request | yes | yes |
| fix a pull request with `pr-fix` | yes | yes |
| [stay on the pull request until the merge](./life-of-a-run.md#while-it-waits-for-the-merge) | yes | no; the run ends at the pull request |
| the PR tab on a run's page | yes | no |
| [start a run from a comment](#start-a-run-from-a-pull-request-comment) | yes | no |

## If you use neither

Workflows with no pull request step need no git host. [Write your own](./create-a-workflow.md), and leave out `visual-pr`.

## Start a run from a pull request comment

On GitHub, a comment can start a run:

```
/yok fix the review comments
```

It works on that pull request's own branch, then replies with what it did. It needs a [shared server](./shared-server.md), because GitHub must be able to reach yok.

**1.** Add the repository to the server, from your laptop:

```sh
yok --remote project add web --git git@github.com:acme/web.git
```

**2.** Copy [yok.yml](https://github.com/vertexcover-io/yok/blob/main/.github/workflows/yok.yml) to `.github/workflows/yok.yml` on the repository's default branch.

   Copied it before yok runs stayed on their pull requests? Copy it again. The old file reports an error when a run already has the pull request, though that run did get the work.

**3.** In the repository, under **Settings → Secrets and variables → Actions**, add:

| Kind | Name | Value |
|---|---|---|
| variable | `YOK_SERVER_URL` | your server's address |
| variable | `YOK_PROJECT` | `web`, the name from step 1 |
| secret | `YOK_TOKEN` | a token you create on your server's `/settings` page. It is shown once. Its owner needs write access to the repository, or a run someone else started refuses the work. |

**4.** Comment `/yok fix the typo` on a pull request. A reply links to the run.

- In a review thread, `/yok fix this` means that thread.
- When a run already has the pull request, such as a `task` run that waits for its merge, no second run starts. That run takes the work next, and the reply says so.
- `/yok --workflow quick …` uses another workflow, and always starts a run.
- Only people who can write to the repository can start runs.
