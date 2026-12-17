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

    def test_caddy_serves_the_domain_with_https_by_default(self) -> None:
        data = self.host()
        self.assertIsNone(data["caddy_http_port"])
        self.assertTrue(data["firewall"])

    def test_caddy_http_port_serves_plain_http_behind_an_edge_without_a_firewall(self) -> None:
        data = self.host(CADDY_HTTP_PORT="8080")
        self.assertEqual(data["caddy_http_port"], 8080)
        self.assertFalse(data["firewall"])

    def test_caddy_http_port_must_be_a_port_number(self) -> None:
        self.assertIn("CADDY_HTTP_PORT", self.exit_message({**self.base, "CADDY_HTTP_PORT": "web"}))
        self.assertIn("CADDY_HTTP_PORT", self.exit_message({**self.base, "CADDY_HTTP_PORT": "70000"}))

    def test_home_env_holds_the_domain_and_only_the_sign_in_keys_given(self) -> None:
        data = self.host(GITHUB_CLIENT_ID="Iv1.abc", GITHUB_ORGS="acme", SLACK_BOT_TOKEN="xoxb")
        self.assertEqual(
            data["home_env"],
            {"SERVER_DOMAIN": "yok.example.org", "GITHUB_CLIENT_ID": "Iv1.abc", "GITHUB_ORGS": "acme"},
        )

    def test_a_value_on_two_lines_exits(self) -> None:
        self.assertIn("GITHUB_ORGS", self.exit_message({**self.base, "GITHUB_ORGS": "a\nb"}))

    def test_pubkey_must_be_a_file(self) -> None:
        message = self.exit_message({**self.base, "DEPLOY_PUBKEY": "/nope/deploy.pub"})
        self.assertIn("DEPLOY_PUBKEY", message)

    def test_pubkey_text_is_read_and_stripped(self) -> None:
        self.assertEqual(self.host()["deploy_pubkey"], PUBKEY.strip())

    def test_root_admin_needs_no_sudo(self) -> None:
        data = self.host()
        self.assertEqual(data["ssh_user"], "root")
        self.assertFalse(data["_sudo"])

    def test_other_admin_uses_sudo(self) -> None:
        data = self.host(ADMIN_USER="exedev")
        self.assertEqual(data["ssh_user"], "exedev")
        self.assertTrue(data["_sudo"])

    def test_app_user_defaults_to_yok(self) -> None:
        self.assertEqual(self.host()["app_user"], "yok")
        self.assertEqual(self.host(APP_USER="exedev")["app_user"], "exedev")


class MergeEnv(unittest.TestCase):
    def test_keys_the_server_wrote_survive(self) -> None:
        current = ["SERVER_DOMAIN=old.example.org", "YOK_SESSION_SECRET=abc", "SLACK_BOT_TOKEN=xoxb"]
        merged = merge_env(current, {"SERVER_DOMAIN": "yok.example.org"})
        self.assertEqual(
            merged, "SERVER_DOMAIN=yok.example.org\nYOK_SESSION_SECRET=abc\nSLACK_BOT_TOKEN=xoxb\n"
        )

    def test_a_new_key_is_added_at_the_end(self) -> None:
        merged = merge_env(["# note", "A=1"], {"GITHUB_ORGS": "acme"})
        self.assertEqual(merged, "# note\nA=1\nGITHUB_ORGS=acme\n")

    def test_an_empty_file_gets_every_key(self) -> None:
        self.assertEqual(merge_env([], {"SERVER_DOMAIN": "d", "GITHUB_ORGS": "o"}), "SERVER_DOMAIN=d\nGITHUB_ORGS=o\n")

    def test_an_unchanged_file_comes_back_the_same(self) -> None:
        current = ["SERVER_DOMAIN=d", "X=1"]
        self.assertEqual(merge_env(current, {"SERVER_DOMAIN": "d"}), "SERVER_DOMAIN=d\nX=1\n")


if __name__ == "__main__":
    unittest.main()
