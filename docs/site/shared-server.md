# Set up a server

This page is for the one person who sets up yok's shared server and looks after it. Everyone else: [join your team's server](./teams.md#join-your-team-s-server).

## Set it up

You need a Linux machine, a domain that points at it with ports 80 and 443 open, and about an hour.

> [!WARNING]
> - Always set `SERVER_DOMAIN`, as below. A server without it has no login.
> - Only let in people you trust. Anyone who signs in can type to a running agent, and that agent can do whatever the server's user can.

**1. Install yok** on the machine, as the user who will own the runs. Follow [Install](./install.md), sign in to your agent, and connect your [git provider](./git-providers.md). Runs use those logins, except runs from Slack and from the **Home** page, which use the GitHub login of the person who started them. Each person connects theirs on the **Integrations** page. Anyone who signs in can type to any running agent, so a teammate can make your run push with your login. [What a run can touch](./what-a-run-can-touch.md#on-a-shared-server) has the rest.

**2. Create a GitHub OAuth app,** under **Settings → Developer settings → OAuth Apps**. Set its callback URL to `https://yok.example.com/auth/github/callback`.

**3. Write `~/.yok/.env`:**

```sh
SERVER_DOMAIN=yok.example.com
GITHUB_CLIENT_ID=…
GITHUB_CLIENT_SECRET=…
GITHUB_ORGS=acme                 # anyone in this GitHub organization may sign in
SUPER_ADMIN_LOGINS=your-login    # and these people
```

**4. Keep it running.** Write `~/.config/systemd/user/yok.service`. The `PATH` must include the folder where npm put `yok` and your agent; `which yok` prints it.

```ini
[Unit]
Description=yok server
After=network-online.target

[Service]
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-%h/.yok/secrets.env
ExecStart=/usr/bin/env yok server start --port 7777
Restart=on-failure

[Install]
WantedBy=default.target
```

Keys that runs need, such as `SLACK_BOT_TOKEN`, go in `~/.yok/secrets.env`. The `-` in front of its path means the file may be missing.

```sh
systemctl --user daemon-reload
systemctl --user enable --now yok
sudo loginctl enable-linger "$USER"    # keep going when you log out
```

**5. Put https in front.** Install [Caddy](https://caddyserver.com), and write `/etc/caddy/Caddyfile`:

```
yok.example.com {
    reverse_proxy 127.0.0.1:7777
}
```

```sh
sudo systemctl enable --now caddy
sudo systemctl reload caddy
```

Pages update over WebSockets, so the proxy must pass WebSocket upgrades. Caddy does this with no extra setting.

**6. Add your repositories,** from your laptop:

```sh
yok login --server https://yok.example.com
yok --remote project add web --git git@github.com:acme/web.git
```

**It worked when** `yok --remote server status` prints the server's version.

There is also [a script that sets up a machine and updates it on each release](https://github.com/vertexcover-io/yok/blob/main/deploy/README.md).

## Look after it

- **Someone leaves:** remove them from the GitHub organization. That stops their next sign-in, not a session they already have, so also ask them to revoke their tokens on the **Settings** page.
- **Update:** run `yok update` on the server, then `systemctl --user restart yok`. Runs keep going.
- **Every request gets a 403:** `SERVER_DOMAIN` does not match the domain in the Caddyfile.
- **Nobody can sign in:** set `GITHUB_ORGS` or `SUPER_ADMIN_LOGINS`.

## Next

- [Runs from Slack](./runs-from-slack.md)
- [Start a run from a pull request comment](./git-providers.md#start-a-run-from-a-pull-request-comment)
- [Schedules](./schedules.md)
