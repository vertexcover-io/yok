# Deploying the yok server

One Linux box runs the yok server as a systemd user unit behind Caddy. yok signs people in itself
(GitHub, CLI tokens, linked Slack accounts), so Caddy only forwards. Two components put it there,
and they run at different times.

`provision.py` is a pyinfra script that a person runs once per machine. It installs the tools a
run needs, creates the user that owns the runs, writes the server's settings to `~/.yok/.env`,
installs the unit, and sets up Caddy.

`.github/workflows/deploy.yml` is a GitHub Actions workflow that runs on every stable release.
It logs in as that user, writes the agent and Slack tokens, installs the release from npm,
restarts the unit and checks the version, on the box and then through the proxy.

| | Runs | Does |
|---|---|---|
| `provision.py` | once per machine, by a person | tools, user, `~/.yok/.env`, unit, linger, Caddy |
| `deploy.yml` | on every stable release, by GitHub; by hand with any tag | tokens, the npm package, restart, health check |

The interface between the two is small: a user with the deploy key, `~/.yok/.env` and the unit
file. Provisioning never needs to run again unless one of those changes. The workflow never needs
sudo.

```
ONCE      laptop ── pyinfra over ssh, sudo ──► box: apt, npm, user, ~/.yok/.env, yok.service, Caddy
RELEASE   release.yml ──dispatch tag──► deploy.yml ── ssh as the user, no sudo ──► box:
             ~/.yok/secrets.env, npm install yok@TAG, systemctl --user restart yok, /api/health
             then curl https://SERVER_DOMAIN/api/health from the runner
```

## Where each setting lives

| File on the box | Written by | Holds |
|---|---|---|
| `~/.yok/.env` | provisioning (its keys only), and the server | `SERVER_DOMAIN`, the GitHub sign-in keys; the server adds `YOK_SESSION_SECRET` |
| `~/.yok/secrets.env` | every deploy, whole | `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY`, the Slack keys; the unit loads it into the server's environment |

Provisioning changes only its own lines in `~/.yok/.env` and keeps every other line. Rewriting
the file would drop `YOK_SESSION_SECRET` and sign everyone out.

## Prerequisites

1. **A machine** running Debian or Ubuntu, with your ssh public key installed for root or for a
   user with passwordless sudo. Nothing else needs to be installed on it.
2. **A domain name** with a DNS record pointing at the machine, and ports 80 and 443 open. Caddy
   gets and renews the certificate itself, and issuance fails if the domain does not resolve
   yet. On exe.dev the VM's own name is the domain.
3. **A GitHub OAuth app** for yok's sign-in, with its callback at
   `https://SERVER_DOMAIN/auth/github/callback`: its client id and secret, and the GitHub
   orgs (`GITHUB_ORGS`) or logins (`SUPER_ADMIN_LOGINS`) allowed in.
4. **An agent credential**: `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` on your laptop
   (lasts a year), or `CODEX_API_KEY`. These go to GitHub, not to provisioning.
5. **A deploy key pair**, the ssh key the workflow logs in with:
   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/yok_deploy -N ""
   ```
6. **Python 3.10 or newer** on the laptop that runs provisioning.

## Provisioning a machine

```sh
cd deploy
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt

export DEPLOY_HOST=1.2.3.4 SERVER_DOMAIN=yok.example.org \
       DEPLOY_PUBKEY=~/.ssh/yok_deploy.pub \
       GITHUB_CLIENT_ID=... GITHUB_CLIENT_SECRET=... GITHUB_ORGS=my-org

ssh root@1.2.3.4 true                       # once, so the host key is known
pyinfra inventory.py provision.py --dry     # show what would change
pyinfra inventory.py provision.py -y        # apply
```

The dry run reads the machine and lists every change without making any. Provisioning is safe to
repeat: a second run reports nothing to do. It leaves the unit enabled but not started; the first
Deploy run installs yok and starts the server.

## Configuration reference

Read by `inventory.py` from the environment. A missing required variable stops provisioning and
is named.

| Variable | Required | Meaning |
|---|---|---|
| `DEPLOY_HOST` | yes | ip address or hostname of the machine |
| `SERVER_DOMAIN` | yes | public domain yok is served on; yok's Host guard answers 403 to any other `Host` |
| `DEPLOY_PUBKEY` | yes | path to the public half of the deploy key |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | first run | yok's GitHub sign-in. Unset on a later run: the box keeps what it has |
| `GITHUB_ORGS`, `SUPER_ADMIN_LOGINS` | one, first run | who may sign in: GitHub org slugs, GitHub logins, comma-separated |
| `CADDY_HTTP_PORT` | no | behind an edge that already does https (exe.dev): Caddy serves plain http on this port and the firewall is skipped |
| `APP_USER` | no | the user that owns `~/.yok`, runs the server and the runs, and that the workflow logs in as. Default `yok`, created by provisioning |
| `ADMIN_USER` | no | the user provisioning logs in as. Default `root`; any other needs passwordless sudo |

## On exe.dev

exe.dev's edge terminates https and forwards `https://NAME.exe.xyz/` to one port on the VM. Its
own sign-in is all or nothing for the VM, and Slack cannot sign in, so the VM is public and yok's
sign-in guards it. Provisioning such a VM differs in three ways:

```sh
export CADDY_HTTP_PORT=8080 APP_USER=exedev ADMIN_USER=exedev \
       DEPLOY_HOST=NAME.exe.xyz SERVER_DOMAIN=NAME.exe.xyz
```

- `CADDY_HTTP_PORT` makes Caddy listen on that port without a certificate and skips the
  firewall: the VM has no public interface. After provisioning, point the edge at Caddy and open
  it:
  ```sh
  ssh exe.dev share port NAME 8080
  ssh exe.dev share set-public NAME
  ```
- `APP_USER=exedev ADMIN_USER=exedev`, because the exe.dev ssh proxy ignores the username and
  always lands on `exedev`. `DEPLOY_USER` is `exedev` too.
- The deploy key is registered with the platform account, scoped to this VM:
  ```sh
  ssh exe.dev ssh-key add --vm=NAME --ssh-user=exedev "$(cat ~/.ssh/yok_deploy.pub)"
  ```
  and `SSH_HOST_KEY` is the proxy's key, which is RSA: `ssh-keyscan -t rsa NAME.exe.xyz`.

## Connecting the workflow to the server

Do this after provisioning, because the host key is read from the running machine. Add these to
the repository, or to an environment named `production` (a value there wins, and the environment
can require a reviewer's approval before each deploy):

| Kind | Name | Value |
|---|---|---|
| variable | `DEPLOY_HOST` | the machine's ip address or hostname |
| variable | `DEPLOY_USER` | `APP_USER` from provisioning: `yok` by default, `exedev` on exe.dev |
| variable | `SERVER_DOMAIN` | the public domain, as given to provisioning |
| secret | `SSH_PRIVATE_KEY` | contents of `~/.ssh/yok_deploy` |
| secret | `SSH_HOST_KEY` | one line from `ssh-keyscan -t ed25519 DEPLOY_HOST` |
| secret | `CLAUDE_CODE_OAUTH_TOKEN`, `CODEX_API_KEY` | at least one; the agents a run can use |
| secret | `SLACK_BOT_TOKEN`, `SLACK_CHANNEL_ID` | for Slack messages; a run whose config turns the notifier on stops without them |
| secret | `SLACK_MEMBER_ID` | the person the notifier mentions when a run needs someone |
| secret | `SLACK_SIGNING_SECRET`, `SLACK_COMMAND_CHANNEL` | for driving yok from Slack: the app's signing secret and the one channel whose mentions are answered |

From the command line, in a checkout of the repository:

```sh
gh variable set DEPLOY_HOST --body "$DEPLOY_HOST"
gh variable set DEPLOY_USER --body yok
gh variable set SERVER_DOMAIN --body "$SERVER_DOMAIN"
gh secret set SSH_PRIVATE_KEY < ~/.ssh/yok_deploy
ssh-keyscan -t ed25519 "$DEPLOY_HOST" | gh secret set SSH_HOST_KEY
gh secret set CLAUDE_CODE_OAUTH_TOKEN
```

Finally, run the workflow once by hand from **Actions, Deploy, Run workflow** with an existing
tag. From then on every stable release deploys itself; a pre-release (`vX.Y.Z-rc.N`) is deployed
by hand the same way, and the same manual run with an older tag rolls back.

## What a deploy does

`deploy.sh` runs on the server as `DEPLOY_USER`, with the tokens on its stdin, under a lock so
two deploys queue rather than race:

1. **secrets**: writes stdin to `~/.yok/secrets.env` (mode 600) whole, so a secret removed in
   GitHub is removed here. One agent credential must be present.
2. **yok**: `npm install -g @vertexcover/yok@VERSION` into the user's own npm prefix,
   `~/.local`, then `yok plugin install`. The tag's version by name, so a rollback and a
   release published mid-deploy both install exactly the tag. Then it logs Codex in when it has
   a key.
3. **service**: restarts the unit, which reads `secrets.env` on start, and drops an idle tmux
   server so the next run's session sees today's tokens. A busy one is left alone.
4. **check**: waits for `/api/health` on loopback to answer with the tag's version.

The workflow then asks `https://SERVER_DOMAIN/api/health`, the request a laptop makes, and fails
unless the version matches.

## Rotating a secret

- An agent or Slack token: change it in GitHub and run Deploy by hand with the current tag. Runs
  in progress keep their old tokens; the next run picks up the new ones.
- `SERVER_DOMAIN` or a GitHub sign-in key: export the new value and run provisioning again, then
  `systemctl --user restart yok` on the box. Update the GitHub variable to match.
- The deploy key: generate a new pair, run provisioning with the new `DEPLOY_PUBKEY` (or
  `ssh exe.dev ssh-key add` it), replace `SSH_PRIVATE_KEY`.

## When it fails

- The check steps print the version the server answered, or nothing. On the box,
  `journalctl --user -u yok -f` is the server log and `sudo journalctl -u caddy -f` is Caddy's.
- A 403 on every request through the proxy means `SERVER_DOMAIN` differs from the `Host` the
  proxy forwards: run provisioning again with the right one.
- `deploy: ~/.yok is missing; run provision.py first` means the workflow reached a box that was
  never provisioned, or as the wrong user.
- A deploy that failed before the service step left the previous version running.
- Mentions in Slack are answered but no run posts reach the thread, and the run's events show
  `subscriber.called` for `notifier` failing with `slack chat.postMessage failed:
  channel_not_found`: the server and the runs hold different Slack apps' tokens. The server
  answers a mention with `~/.yok/.env`'s `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` first,
  while a run's notifier takes its token from the run's env (the project's `.env`, the config's
  `envFile` and `env`, the workflow's `env`), else from the server's environment, which comes
  from `secrets.env`, so from GitHub. Check those run layers for a stray `SLACK_BOT_TOKEN`.
  A key in `~/.yok/.env` outlives every deploy and wins only for the server's mention replies;
  one edited by hand in `secrets.env` lasts until the next deploy rewrites it. Put the bot token
  and signing secret of the app whose Event Subscriptions URL points at this server (the one in
  `~/.yok/.env` today) in GitHub, make sure its bot is in the channel, and run Deploy. A run's
  session takes the server's environment from the yok tmux server, which Deploy restarts only
  when it has no sessions: end the open sessions, or run `tmux -L yok kill-server` once nothing
  in it matters, then start a new run. Last, drop every `SLACK_` key from `~/.yok/.env` so only
  one copy is left.
