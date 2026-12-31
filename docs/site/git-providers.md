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

The **Integrations** page in your browser says which of the two is connected. For Bitbucket, it says only whether the keys are set, and never shows them.

## What works where

| | GitHub | Bitbucket |
|---|---|---|
| open a pull request | yes | yes |
| fix a pull request with `pr-fix` | yes | yes |
| [stay on the pull request until the merge](./life-of-a-run.md#while-it-waits-for-the-merge) | yes | no; the run ends at the pull request |
| read, comment on and merge a pull request on [the run's page](./follow-your-runs.md#watch-the-code) | yes | no, only a link to it |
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

**2.** Copy [yok.yml](https://github.com/vertexcover-io/yok/blob/main/.github/workflows/yok.yml) to `.github/workflows/yok.yml` on the repository's default branch. If you copied it before the **Runs** page had a **Source** column, copy it again: runs from an older copy show no source.

**3.** In the repository, under **Settings → Secrets and variables → Actions**, add:

| Kind | Name | Value |
|---|---|---|
| variable | `YOK_SERVER_URL` | your server's address |
| variable | `YOK_PROJECT` | `web`, the name from step 1 |
| secret | `YOK_TOKEN` | a token you create on your server's **Settings** page. It is shown once. |

**4.** Comment `/yok fix the typo` on a pull request. A reply links to the run.

- In a review thread, `/yok fix this` means that thread.
- `/yok --workflow quick …` uses another workflow.
- Every `/yok` starts a run. Yok does not check whether another run is working on the pull request.
- Only people who can write to the repository can start runs.
