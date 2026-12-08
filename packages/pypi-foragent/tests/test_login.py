"""`foragent login` against a local fake server, with a spy on the sign-in redirect handler.

Run from packages/pypi-foragent with:
    uv run --locked --python 3.12 python -m unittest discover -s tests -v
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

from fake_foragent import FakeForAgent

SPY_CLI = Path(__file__).resolve().parent / "spy_cli.py"

SIGNED_IN = "Signed in to ForAgent. The bridge can now start without a browser."
TOKEN_FROM_ENV = "FORAGENT_ACCESS_TOKEN is set, so no sign-in is needed."
FAILED = "[foragent] Sign-in did not finish. Run foragent login to try again."
HELP_LINE = "  foragent login [--url URL]   Sign in now so the bridge starts without a browser"
PROMPT = re.compile(r"^\[foragent\] Sign in to ForAgent in your browser: http://127\.0\.0\.1:\d+/sign-in$")
UNSET = {"http_proxy", "https_proxy", "all_proxy"}


def store_key(mcp_url: str) -> str:
    return hashlib.sha256(mcp_url.encode()).hexdigest()


def closed_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class LoginTests(unittest.TestCase):
    def setUp(self) -> None:
        self.fake = FakeForAgent()
        self.addCleanup(self.fake.close)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Path(tmp.name) / "config" / "bridge-auth-py.json"
        self.redirect_log = Path(tmp.name) / "redirects.log"
        env = {k: v for k, v in os.environ.items() if not k.startswith("FORAGENT_") and k.lower() not in UNSET}
        env.update(
            FORAGENT_AUTH_FILE=str(self.store),
            FORAGENT_NO_BROWSER="1",
            FORAGENT_TEST_REDIRECT_LOG=str(self.redirect_log),
            PYTHONDONTWRITEBYTECODE="1",
        )
        self.env = env

    def cli(self, *args: str, **extra_env: str) -> subprocess.CompletedProcess[str]:
        # stdin is a pipe, never a terminal.
        return subprocess.run(
            [sys.executable, str(SPY_CLI), *args],
            env={**self.env, **extra_env},
            stdin=subprocess.PIPE,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def login(self, **extra_env: str) -> subprocess.CompletedProcess[str]:
        return self.cli("login", "--url", self.fake.mcp_url, **extra_env)

    def redirects(self) -> int:
        if not self.redirect_log.exists():
            return 0
        return len(self.redirect_log.read_text(encoding="utf-8").split())

    def saved_entry(self) -> dict[str, Any]:
        return json.loads(self.store.read_text(encoding="utf-8"))[store_key(self.fake.mcp_url)]

    def bridge_initialize(self) -> tuple[dict[str, Any] | None, str, int]:
        proc = subprocess.Popen(
            [sys.executable, str(SPY_CLI), "--url", self.fake.mcp_url],
            env=self.env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        watchdog = threading.Timer(60, proc.kill)
        watchdog.start()
        try:
            assert proc.stdin is not None and proc.stdout is not None
            request = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": {"name": "login-test", "version": "1.0.0"},
                },
            }
            proc.stdin.write(json.dumps(request) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            _, stderr = proc.communicate(timeout=60)
        finally:
            watchdog.cancel()
        return (json.loads(line) if line.strip() else None), stderr, proc.returncode

    def assert_no_secrets(self, *outputs: str) -> None:
        for secret in self.fake.all_secrets():
            for output in outputs:
                self.assertFalse(secret in output, "output must not contain a token, code, state or challenge")

    def test_login_signs_in_once_saves_where_the_bridge_looks_and_prints_one_line(self) -> None:
        result = self.login()
        self.assert_no_secrets(result.stdout, result.stderr)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, f"{SIGNED_IN}\n")
        error_lines = result.stderr.splitlines()
        self.assertEqual(len(error_lines), 1)
        self.assertRegex(error_lines[0], PROMPT)
        self.assertEqual(self.redirects(), 1)
        self.assertEqual(self.fake.counts["register"], 1)
        self.assertEqual(self.fake.counts["code_exchange"], 1)

        entry = self.saved_entry()
        self.assertTrue(entry["client_info"]["client_id"] in self.fake.clients, "saved client was registered")
        self.assertTrue(entry["tokens"]["access_token"] in self.fake.access_tokens, "saved token was issued")
        self.assertTrue(entry["tokens"]["refresh_token"] in self.fake.refresh_tokens, "saved refresh token was issued")
        if os.name == "posix":
            self.assertEqual(self.store.stat().st_mode & 0o777, 0o600)

    def test_login_failure_prints_one_line_on_stderr_and_exits_non_zero(self) -> None:
        result = self.cli("login", "--url", f"http://127.0.0.1:{closed_port()}/mcp")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, f"{FAILED}\n")
        self.assertFalse(self.store.exists())
        self.assertEqual(self.redirects(), 0)

    def test_declined_sign_in_ends_with_the_same_single_failure_line(self) -> None:
        self.fake.decline = True
        result = self.login()
        self.assert_no_secrets(result.stdout, result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        error_lines = result.stderr.splitlines()
        self.assertEqual(len(error_lines), 2)
        self.assertRegex(error_lines[0], PROMPT)
        self.assertEqual(error_lines[1], FAILED)
        self.assertEqual(self.redirects(), 1)
        self.assertFalse(self.store.exists() and "tokens" in self.saved_entry(), "no token is saved")

    def test_control_without_a_saved_sign_in_the_bridge_calls_the_redirect_handler(self) -> None:
        response, _, code = self.bridge_initialize()
        self.assertEqual(code, 0)
        self.assertEqual((response or {}).get("result", {}).get("serverInfo", {}).get("name"), "io.foragent/foragent")
        self.assertEqual(self.redirects(), 1)

    def test_after_login_the_bridge_answers_initialize_with_0_redirect_handler_calls(self) -> None:
        self.assertEqual(self.login().returncode, 0)
        self.assertEqual(self.redirects(), 1)

        response, stderr, code = self.bridge_initialize()
        self.assert_no_secrets(stderr)
        self.assertEqual(code, 0)
        self.assertEqual((response or {}).get("result", {}).get("serverInfo", {}).get("name"), "io.foragent/foragent")
        self.assertEqual(self.redirects(), 1, "the bridge must not call the redirect handler after login")
        self.assertNotIn("Sign in to ForAgent", stderr)
        self.assertEqual(self.fake.counts["authorize"], 1)
        self.assertEqual(self.fake.counts["register"], 1)

    def test_login_with_a_valid_saved_sign_in_calls_no_redirect_and_prints_the_success_line(self) -> None:
        self.assertEqual(self.login().returncode, 0)
        saved = self.store.read_bytes()

        again = self.login()
        self.assertEqual(again.returncode, 0)
        self.assertEqual(again.stdout, f"{SIGNED_IN}\n")
        self.assertEqual(again.stderr, "")
        self.assertEqual(self.redirects(), 1)
        self.assertEqual(self.fake.counts["authorize"], 1)
        self.assertEqual(self.fake.counts["register"], 1)
        self.assertTrue(self.store.read_bytes() == saved, "saved sign-in is unchanged")

    def test_with_access_token_env_login_prints_one_line_and_leaves_the_store_alone(self) -> None:
        env_token = {"FORAGENT_ACCESS_TOKEN": "env-token-for-tests"}
        first = self.login(**env_token)
        self.assertEqual(first.returncode, 0)
        self.assertEqual(first.stdout, f"{TOKEN_FROM_ENV}\n")
        self.assertEqual(first.stderr, "")
        self.assertFalse(self.store.exists())
        self.assertEqual(self.fake.counts["requests"], 0)

        self.assertEqual(self.login().returncode, 0)
        saved = self.store.read_bytes()
        second = self.login(**env_token)
        self.assertEqual(second.returncode, 0)
        self.assertEqual(second.stdout, f"{TOKEN_FROM_ENV}\n")
        self.assertTrue(self.store.read_bytes() == saved, "saved sign-in is unchanged")
        printed = first.stdout + first.stderr + second.stdout + second.stderr
        self.assertFalse(env_token["FORAGENT_ACCESS_TOKEN"] in printed, "the token from the environment is never printed")
        self.assertEqual(self.redirects(), 1)

    def test_logout_then_login_signs_in_again(self) -> None:
        self.assertEqual(self.login().returncode, 0)
        self.assertEqual(self.cli("logout").returncode, 0)
        self.assertFalse(self.store.exists())

        result = self.login()
        self.assert_no_secrets(result.stdout, result.stderr)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, f"{SIGNED_IN}\n")
        self.assertEqual(self.redirects(), 2)
        self.assertEqual(self.fake.counts["register"], 2)
        self.assertTrue(self.saved_entry()["tokens"]["access_token"] in self.fake.access_tokens, "a new sign-in is saved")

    def test_help_lists_the_login_command(self) -> None:
        result = self.cli("--help")
        self.assertEqual(result.returncode, 0)
        self.assertIn(HELP_LINE, result.stdout.splitlines())

    @unittest.skipIf(
        os.name != "posix" or signal.getsignal(signal.SIGINT) == signal.SIG_IGN,
        "sends SIGINT the way a terminal does on Ctrl+C",
    )
    def test_ctrl_c_while_waiting_for_the_browser_stops_login_at_once(self) -> None:
        # The real CLI with no browser: nobody follows the sign-in link, so login waits until Ctrl+C.
        proc = subprocess.Popen(
            [sys.executable, "-m", "foragent_mcp.cli", "login", "--url", self.fake.mcp_url],
            env=self.env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        watchdog = threading.Timer(60, proc.kill)
        watchdog.start()
        try:
            assert proc.stderr is not None
            prompt = proc.stderr.readline()
            proc.send_signal(signal.SIGINT)
            try:
                stdout, stderr = proc.communicate(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate()
                self.fail("Ctrl+C must stop login without waiting for the sign-in timeout")
        finally:
            watchdog.cancel()
        self.assertRegex(prompt.rstrip("\n"), PROMPT)
        self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(stdout, "")
        self.assertEqual(stderr, "", "Ctrl+C prints no traceback")
        self.assertFalse(self.store.exists() and "tokens" in self.saved_entry(), "no token is saved")


if __name__ == "__main__":
    unittest.main()
