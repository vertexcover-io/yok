"""
Inventory for provision.py. One box, described by environment variables.

Required:
  DEPLOY_HOST     ip or hostname of the box
  SERVER_DOMAIN   public domain yok is served on; without CADDY_HTTP_PORT, DNS must already point
                  at the box
  DEPLOY_PUBKEY   path to the public key the Deploy workflow logs in with (on exe.dev the ssh proxy
                  checks the account's keys instead, so also `ssh exe.dev ssh-key add` it)

Optional:
  GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, GITHUB_ORGS, SUPER_ADMIN_LOGINS
                  yok's own GitHub sign-in, written to ~/.yok/.env. Unset ones are left as the
                  box has them
  CADDY_HTTP_PORT on a box behind an edge that already terminates TLS (exe.dev): Caddy serves plain
                  http on this port and the firewall is skipped. Unset: Caddy serves
                  SERVER_DOMAIN with https on 80 and 443
  APP_USER        user that owns ~/.yok, runs the server and the runs, and that the Deploy
                  workflow logs in as (default: yok, created). exedev on exe.dev
  ADMIN_USER      user with sudo that provisioning logs in as (default: root)
"""

import os
import sys
from pathlib import Path
from typing import Mapping

_REQUIRED = ("DEPLOY_HOST", "SERVER_DOMAIN", "DEPLOY_PUBKEY")
# The server reads these from ~/.yok/.env and nowhere else.
_SIGN_IN_KEYS = ("GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_ORGS", "SUPER_ADMIN_LOGINS")


def _caddy_http_port(env: Mapping[str, str]) -> int | None:
    raw = env.get("CADDY_HTTP_PORT", "").strip()
    if not raw:
        return None
    if not raw.isdigit() or not 1 <= int(raw) <= 65535:
        sys.exit(f"inventory.py: CADDY_HTTP_PORT must be a port number, not {raw!r}")
    return int(raw)


def _home_env(env: Mapping[str, str]) -> dict[str, str]:
    given = {key: env[key] for key in _SIGN_IN_KEYS if env.get(key)}
    home_env = {"SERVER_DOMAIN": env["SERVER_DOMAIN"], **given}
    broken = [key for key, value in home_env.items() if "\n" in value]
    if broken:
        sys.exit(f"inventory.py: {', '.join(broken)} must be one line")
    return home_env


def _pubkey(env: Mapping[str, str]) -> str:
    path = Path(env["DEPLOY_PUBKEY"]).expanduser()
    if not path.is_file():
        sys.exit(f"inventory.py: DEPLOY_PUBKEY is not a file: {path}")
    return path.read_text().strip()


def _key_of(line: str) -> str | None:
    return line.split("=", 1)[0].strip() if "=" in line else None


def merge_env(current: list[str], updates: Mapping[str, str]) -> str:
    """~/.yok/.env with each update's line replaced or added, and every other line kept: the
    server writes YOK_SESSION_SECRET there itself, and a person may have added more."""
    kept = [f"{_key_of(line)}={updates[_key_of(line)]}" if _key_of(line) in updates else line for line in current]
    present = {_key_of(line) for line in current}
    added = [f"{key}={value}" for key, value in updates.items() if key not in present]
    return "".join(f"{line}\n" for line in kept + added)


def build_inventory(env: Mapping[str, str]) -> list[tuple[str, dict]]:
    missing = [key for key in _REQUIRED if not env.get(key)]
    if missing:
        sys.exit(f"inventory.py: missing environment variables: {', '.join(missing)}")
    admin_user = env.get("ADMIN_USER") or "root"
    caddy_http_port = _caddy_http_port(env)
    return [
        (
            env["DEPLOY_HOST"],
            {
                "ssh_user": admin_user,
                "_sudo": admin_user != "root",
                "caddy_http_port": caddy_http_port,
                # Only a box whose own interface is public needs one; behind an edge there is none.
                "firewall": caddy_http_port is None,
                "domain": env["SERVER_DOMAIN"],
                "home_env": _home_env(env),
                "app_user": env.get("APP_USER") or "yok",
                "deploy_pubkey": _pubkey(env),
            },
        )
    ]


# pyinfra imports this file for the `box` list; a test imports build_inventory alone.
if "pyinfra" in sys.modules:
    box = build_inventory(os.environ)
