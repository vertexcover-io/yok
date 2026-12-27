"""Tests for inventory.py: python3 -B deploy/test_inventory.py"""

import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).parent))
from inventory import build_inventory, merge_env  # noqa: E402

PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake deploy@laptop\n"


class BuildInventory(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = TemporaryDirectory()
        self.pubkey = Path(self.tmp.name) / "deploy.pub"
        self.pubkey.write_text(PUBKEY)
        self.base = {
            "DEPLOY_HOST": "box.example.org",
            "SERVER_DOMAIN": "yok.example.org",
            "DEPLOY_PUBKEY": str(self.pubkey),
        }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def host(self, **overrides: str) -> dict:
        [(_, data)] = build_inventory({**self.base, **overrides})
        return data

    def exit_message(self, env_vars: dict[str, str]) -> str:
        with self.assertRaises(SystemExit) as caught:
            build_inventory(env_vars)
        return str(caught.exception)

    def test_missing_variables_are_named(self) -> None:
        message = self.exit_message({"DEPLOY_HOST": "box"})
        self.assertIn("SERVER_DOMAIN", message)
        self.assertIn("DEPLOY_PUBKEY", message)
        self.assertNotIn("DEPLOY_HOST", message)

    def test_host_is_the_deploy_host(self) -> None:
        [(host, _)] = build_inventory(self.base)
        self.assertEqual(host, "box.example.org")

    def test_https_with_a_firewall_by_default_plain_http_without_one_behind_an_edge(self) -> None:
        cases = [
            ("https by default", {}, None, True),
            ("plain http behind an edge", {"CADDY_HTTP_PORT": "8080"}, 8080, False),
        ]
        for name, overrides, port, firewall in cases:
            with self.subTest(name):
                data = self.host(**overrides)
                self.assertEqual(data["caddy_http_port"], port)
                self.assertEqual(data["firewall"], firewall)

    def test_home_env_holds_the_domain_and_only_the_sign_in_keys_given(self) -> None:
        data = self.host(GITHUB_CLIENT_ID="Iv1.abc", GITHUB_ORGS="acme", SLACK_BOT_TOKEN="xoxb")
        self.assertEqual(
            data["home_env"],
            {"SERVER_DOMAIN": "yok.example.org", "GITHUB_CLIENT_ID": "Iv1.abc", "GITHUB_ORGS": "acme"},
        )

    def test_an_invalid_value_exits_naming_its_variable(self) -> None:
        cases = [
            ("port is not a number", {"CADDY_HTTP_PORT": "web"}, "CADDY_HTTP_PORT"),
            ("port is out of range", {"CADDY_HTTP_PORT": "70000"}, "CADDY_HTTP_PORT"),
            ("value on two lines", {"GITHUB_ORGS": "a\nb"}, "GITHUB_ORGS"),
            ("pubkey is not a file", {"DEPLOY_PUBKEY": "/nope/deploy.pub"}, "DEPLOY_PUBKEY"),
        ]
        for name, overrides, variable in cases:
            with self.subTest(name):
                self.assertIn(variable, self.exit_message({**self.base, **overrides}))

    def test_pubkey_text_is_read_and_stripped(self) -> None:
        self.assertEqual(self.host()["deploy_pubkey"], PUBKEY.strip())

    def test_the_admin_user_decides_whether_sudo_is_needed(self) -> None:
        cases = [
            ("root by default needs no sudo", {}, "root", False),
            ("another admin uses sudo", {"ADMIN_USER": "exedev"}, "exedev", True),
        ]
        for name, overrides, ssh_user, sudo in cases:
            with self.subTest(name):
                data = self.host(**overrides)
                self.assertEqual(data["ssh_user"], ssh_user)
                self.assertEqual(data["_sudo"], sudo)

    def test_app_user_defaults_to_yok(self) -> None:
        self.assertEqual(self.host()["app_user"], "yok")
        self.assertEqual(self.host(APP_USER="exedev")["app_user"], "exedev")


class MergeEnv(unittest.TestCase):
    def test_merge_env_cases(self) -> None:
        cases = [
            (
                "a key is replaced in place and the server's keys survive",
                ["SERVER_DOMAIN=old.example.org", "YOK_SESSION_SECRET=abc", "SLACK_BOT_TOKEN=xoxb"],
                {"SERVER_DOMAIN": "yok.example.org"},
                "SERVER_DOMAIN=yok.example.org\nYOK_SESSION_SECRET=abc\nSLACK_BOT_TOKEN=xoxb\n",
            ),
            (
                "a new key is added at the end",
                ["# note", "A=1"],
                {"GITHUB_ORGS": "acme"},
                "# note\nA=1\nGITHUB_ORGS=acme\n",
            ),
            (
                "an empty file gets every key",
                [],
                {"SERVER_DOMAIN": "d", "GITHUB_ORGS": "o"},
                "SERVER_DOMAIN=d\nGITHUB_ORGS=o\n",
            ),
            (
                "an unchanged file comes back the same",
                ["SERVER_DOMAIN=d", "X=1"],
                {"SERVER_DOMAIN": "d"},
                "SERVER_DOMAIN=d\nX=1\n",
            ),
        ]
        for name, current, updates, expected in cases:
            with self.subTest(name):
                self.assertEqual(merge_env(current, updates), expected)


if __name__ == "__main__":
    unittest.main()
