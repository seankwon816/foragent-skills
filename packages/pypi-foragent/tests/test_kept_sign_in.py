"""The bridge keeps its saved sign-in and never repeats a cancelled listen. Rows P1 to P15.

A saved access token that ended is renewed with the saved key, without a browser. A renewal that
only failed for a moment keeps the key. A batch whose foragent_listen or
foragent_wait_for_next_message was cancelled is never posted again.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest import mock

from bridge_harness import (
    BRIDGE_CLI,
    INIT_REQUEST,
    INITIALIZED,
    NO_ANSWER,
    SESSION_EXPIRED,
    BridgeProcess,
    BridgeTestCase,
    cancel,
    is_response,
    tool_call,
)
from fake_foragent import FakeForAgent
from foragent_mcp import auth, bridge
from mcp.shared.auth import OAuthToken

SIGN_IN_FAILED = "Sign-in did not finish. Run foragent login to try again."
SIGNED_IN = "Signed in to ForAgent. The bridge can now start without a browser."
LIMIT_CLOCK = {"scale": 0.1, "random": 0}  # the 15 s limit is 1.5 s here, the 180 s wait 18 s
SEND_ONCE = ("foragent_listen", "foragent_wait_for_next_message")
LISTEN, DOCTOR = 101, 102
TOKEN_ENDED = {"code": -32001, "message": "Token ended"}
SLOW_DOWN = {"code": -32029, "message": "Slow down"}
NOT_FOUND = {"code": -32001, "message": "Session not found"}


def tools_list(request_id: int) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "method": "tools/list"}


def batch_of(tool: str) -> list[dict[str, Any]]:
    return [tool_call(LISTEN, tool), tool_call(DOCTOR, "foragent_doctor")]


def shared_error(error: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": None, "error": error}


def refuse(handler: Any) -> bool:
    handler._send(401, shared_error(TOKEN_ENDED), {"WWW-Authenticate": 'Bearer error="invalid_token"'})
    return True


def answer_items(handler: Any, message: list[dict[str, Any]]) -> bool:
    handler._send(200, [{"jsonrpc": "2.0", "id": item["id"], "result": {"content": []}} for item in message])
    return True


def answer_initialize(handler: Any, message: dict[str, Any], session: str) -> bool:
    result = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}, "serverInfo": {"name": "fake", "version": "1"}}
    handler._send(200, {"jsonrpc": "2.0", "id": message["id"], "result": result}, {"Mcp-Session-Id": session})
    return True


def close_connection(handler: Any) -> bool:
    handler.close_connection = True
    handler.connection.close()
    return True


def start_body(handler: Any, status: int, body: bytes, length: int) -> None:
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(length))
    handler.end_headers()
    handler.wfile.write(body)
    handler.wfile.flush()


def break_body(handler: Any) -> bool:
    start_body(handler, 400, b'{"error": "invalid_grant"', 200)
    handler.close_connection = True
    return True


def drip_body(handler: Any, stop: threading.Event) -> bool:
    """A body that never ends but is never silent for long: only a bound on the whole read ends it."""
    start_body(handler, 200, b"{", 100_000)
    end = time.monotonic() + 30
    while time.monotonic() < end and not stop.wait(0.2):
        try:
            handler.wfile.write(b" ")
            handler.wfile.flush()
        except OSError:
            break
    handler.close_connection = True
    return True


class Scene:
    """One fake server, one token file, and the processes that use both."""

    def __init__(self, test: KeptSignInCase) -> None:
        self.test = test
        self.fake = FakeForAgent()
        test.addCleanup(self.fake.close)
        self.stop = threading.Event()  # ends every wait of a hook at the end of the test
        self.dir = Path(tempfile.mkdtemp(dir=test.tmp))
        self.store = self.dir / "config" / "bridge-auth-py.json"
        self.log = self.dir / "redirects.log"
        self.bridges: list[BridgeProcess] = []
        self.opened = 0  # browser openings before the case begins
        test.scenes.append(self)

    def env(self, clock: dict[str, Any] | None, follow: bool = True) -> dict[str, str]:
        env = self.test.base_env()
        env["FORAGENT_AUTH_FILE"] = str(self.store)
        env["FORAGENT_TEST_CLOCK"] = json.dumps(clock or {"random": 0})
        if follow:
            env["FORAGENT_TEST_REDIRECT_LOG"] = str(self.log)
        return env

    def save(self, *, ended: bool = True, key: bool = True, issuer: str | None = None) -> None:
        """A pair as mcp 2.3 saves it, or with the marks of mcp 2.4 when `issuer` is given."""
        entry = self.fake.issue_saved_sign_in()
        if issuer:
            entry["tokens"].update(bound_issuer=issuer, bound_client_id=entry["client_info"]["client_id"])
        if not key:
            del entry["tokens"]["refresh_token"]
        self.store.parent.mkdir(parents=True, exist_ok=True)
        self.store.write_text(json.dumps({self.store_key: entry}), encoding="utf-8")
        self.store.chmod(0o600)
        if ended:
            self.fake.revoke_access_tokens()

    @property
    def store_key(self) -> str:
        return hashlib.sha256(self.fake.mcp_url.encode()).hexdigest()

    def tokens(self) -> dict[str, Any]:
        return json.loads(self.store.read_text(encoding="utf-8"))[self.store_key]["tokens"]

    def cli(self, *args: str, clock: dict[str, Any] | None = None, limit: float = 30.0) -> tuple[subprocess.CompletedProcess[str], float]:
        started = time.monotonic()
        try:
            done = subprocess.run(
                [sys.executable, str(BRIDGE_CLI), *args],
                env=self.env(clock),
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=limit,
            )
        except subprocess.TimeoutExpired:
            raise AssertionError(f"foragent {args[0]} did not end within {limit} s") from None
        return done, time.monotonic() - started

    def login(self, **kwargs: Any) -> tuple[subprocess.CompletedProcess[str], float]:
        return self.cli("login", "--url", self.fake.mcp_url, **kwargs)

    def bridge(self, clock: dict[str, Any] | None = None, follow: bool = True) -> BridgeProcess:
        proc = BridgeProcess([str(BRIDGE_CLI), "--mcp", "--url", self.fake.mcp_url], self.env(clock, follow))
        self.test.processes.append(proc)
        self.bridges.append(proc)
        return proc

    def running(self, clock: dict[str, Any] | None = None) -> BridgeProcess:
        """A bridge with a good saved sign-in and a session."""
        self.save(ended=False)
        proc = self.bridge(clock)
        self.handshake(proc)
        return proc

    def running_past_the_end(self) -> BridgeProcess:
        """A running bridge that knows when its token ended, and that it has: the next answer is a refusal."""
        self.fake.enforce_expiry = True
        self.fake.expires_in = 3
        self.save()
        proc = self.bridge()
        self.handshake(proc)  # this first renewal tells the bridge the end of the new token
        self.fake.expires_in = 3600
        time.sleep(3.1)
        self.opened = self.redirects()
        self.fake.refresh_keys.clear()
        return proc

    def handshake(self, proc: BridgeProcess) -> None:
        proc.send(INIT_REQUEST)
        self.test.assertIn("result", proc.wait_id(1, 15))
        self.post_and_wait(proc, INITIALIZED)

    def post_and_wait(self, proc: BridgeProcess, line: dict[str, Any]) -> None:
        seen = sum(1 for m, _ in list(self.fake.mcp_posts) if m == line)
        proc.send(line)
        self.wait(lambda: sum(1 for m, _ in list(self.fake.mcp_posts) if m == line) > seen, f"the post of {line['method']}")

    def wait(self, predicate: Callable[[], bool], label: str, timeout: float = 15.0) -> None:
        end = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > end:
                raise AssertionError(f"Timed out waiting for {label}")
            time.sleep(0.02)

    def cancel(self, proc: BridgeProcess, request_id: int) -> None:
        """Cancel, and wait until the bridge has taken it in: it marks the ID before it posts the line."""
        self.post_and_wait(proc, cancel(request_id))

    def redirects(self) -> int:
        return len(self.log.read_text(encoding="utf-8").split()) if self.log.exists() else 0

    def batch_posts(self) -> int:
        return sum(1 for m, _ in list(self.fake.mcp_posts) if isinstance(m, list))

    def posts_of(self, request_id: int) -> list[str]:
        return [bearer for m, bearer in list(self.fake.mcp_posts) if isinstance(m, dict) and m.get("id") == request_id]


class KeptSignInCase(BridgeTestCase):
    def setUp(self) -> None:
        self.scenes: list[Scene] = []
        super().setUp()

    def _teardown(self) -> None:
        for scene in self.scenes:
            scene.stop.set()
        super()._teardown()
        for scene in self.scenes:
            for proc in scene.bridges:
                out = b"".join(proc.raw_lines).decode("utf-8", errors="replace") + proc.stderr
                for secret in scene.fake.all_secrets():
                    self.assertFalse(secret in out, "a token, key, code or state reached the output")

    def scene(self) -> Scene:
        return Scene(self)

    def answers(self, proc: BridgeProcess, request_id: int) -> list[dict[str, Any]]:
        return [m for m in proc.snapshot() if m.get("id") == request_id and is_response(m)]

    def assert_sign_in_failed(self, proc: BridgeProcess, request_id: int, timeout: float = 15.0) -> None:
        answer = proc.wait_id(request_id, timeout)
        self.assertEqual(answer.get("error"), {"code": -32000, "message": SIGN_IN_FAILED})

    def assert_keys(self, scene: Scene, keys: list[str], label: str) -> None:
        # Never assertEqual here: a failure would print the keys.
        self.assertEqual(len(scene.fake.refresh_keys), len(keys), label)
        self.assertTrue(scene.fake.refresh_keys == keys, label)

    def assert_no_browser(self, scene: Scene) -> None:
        self.assertEqual(scene.redirects(), 0, "no browser opens")
        self.assertEqual(scene.fake.counts["authorize"], 0)
        self.assertEqual(scene.fake.counts["register"], 0, "no registration")


class RenewalTests(KeptSignInCase):
    # P1 and P2
    def test_p1_p2_a_token_that_ended_or_is_refused_early_is_renewed_without_a_browser(self) -> None:
        scene = self.scene()
        fake = scene.fake
        fake.enforce_expiry = True
        fake.expires_in = 3
        done, _ = scene.login()
        self.assertEqual(done.returncode, 0)
        self.assertEqual(scene.redirects(), 1, "the login itself")
        first = scene.tokens()
        time.sleep(3.2)  # the token ends while no bridge runs
        fake.expires_in = 3600

        proc = scene.bridge()
        proc.send(INIT_REQUEST)
        self.assertIn("result", proc.wait_id(1, 15))
        self.assert_keys(scene, [first["refresh_token"]], "one renewal with the saved key")
        self.assertEqual(scene.redirects(), 1, "no browser")
        second = scene.tokens()
        self.assertTrue(second["access_token"] in fake.access_tokens, "the new pair is saved")
        self.assertTrue(second["refresh_token"] in fake.refresh_tokens, "the new pair is saved")

        fake.revoke_access_tokens()  # refused before its known end
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601, "the request reached the server")
        self.assert_keys(scene, [first["refresh_token"], second["refresh_token"]], "each with the saved key")
        self.assertEqual(scene.redirects(), 1, "no browser")
        self.assertTrue(scene.tokens()["access_token"] in fake.access_tokens, "the new token is saved")
        self.assertEqual(fake.counts["register"], 1)

    def test_p1_a_renewed_token_is_used_when_the_sdk_takes_it_for_ended_already(self) -> None:
        # A bridge that stood still longer than the token lives (here 0 s) sees the new token as ended.
        # The SDK then renews again (mcp 2.4) or opens the browser (mcp 2.3): one renewal is enough.
        scene = self.scene()
        scene.save()
        scene.fake.expires_in = 0
        key = scene.tokens()["refresh_token"]
        proc = scene.bridge()
        proc.send(INIT_REQUEST)
        self.assertIn("result", proc.wait_id(1, 15))
        self.assert_keys(scene, [key], "one renewal with the saved key")
        self.assert_no_browser(scene)
        self.assertTrue(scene.tokens()["access_token"] in scene.fake.access_tokens, "the new pair is saved")

    def test_p1_requests_that_meet_the_refusal_together_share_one_renewal(self) -> None:
        scene = self.scene()
        proc = scene.running()
        scene.fake.revoke_access_tokens()
        for request_id in range(10, 15):
            proc.send(tools_list(request_id))
        for request_id in range(10, 15):
            self.assertEqual(proc.wait_id(request_id, 15)["error"]["code"], -32601)
        self.assertEqual(scene.fake.counts["refresh_attempt"], 1)
        self.assert_no_browser(scene)

    # P3
    REFUSALS: tuple[tuple[str, int, Any], ...] = (
        ("400 invalid_grant", 400, {"error": "invalid_grant"}),
        ("401 invalid_client", 401, {"error": "invalid_client"}),
        ("400 without an error name", 400, ["no"]),
    )

    def _refused(self, status: int, body: Any, decline: bool) -> tuple[Scene, BridgeProcess]:
        scene = self.scene()
        scene.save()
        scene.fake.decline = decline
        scene.fake.refresh_hook = lambda handler, form: handler._send(status, body) or True
        proc = scene.bridge()
        proc.send(INIT_REQUEST)
        return scene, proc

    def test_p3_a_refused_renewal_opens_the_browser_once(self) -> None:
        for name, status, body in self.REFUSALS:
            with self.subTest(name):
                scene, proc = self._refused(status, body, decline=False)
                self.assertIn("result", proc.wait_id(1, 15))
                self.assertEqual(scene.redirects(), 1)
                self.assertTrue(scene.tokens()["access_token"] in scene.fake.access_tokens, "the new token is saved")

    def test_p3_a_declined_sign_in_after_a_refused_renewal_is_one_error(self) -> None:
        for name, status, body in self.REFUSALS:
            with self.subTest(name):
                scene, proc = self._refused(status, body, decline=True)
                self.assert_sign_in_failed(proc, 1)
                time.sleep(0.3)
                self.assertEqual(scene.redirects(), 1)
                self.assertEqual(len(self.answers(proc, 1)), 1)
                self.assertTrue(proc.alive)

    def test_p3_the_saved_key_is_tried_once_before_the_browser(self) -> None:
        scene, proc = self._refused(400, {"error": "invalid_grant"}, decline=False)
        key = scene.tokens()["refresh_token"]
        self.assertIn("result", proc.wait_id(1, 15))
        self.assert_keys(scene, [key], "the saved key")

    # P4
    def test_p4_a_passing_failure_keeps_the_key_and_opens_no_browser(self) -> None:
        def status(code: int, error: str = "slow") -> Callable[[Any, Any], bool]:
            return lambda handler, form: handler._send(code, {"error": error}) or True

        modes: dict[str, Callable[[Any, Any], bool]] = {
            "429": status(429),
            "500": status(500),
            "503": status(503),
            "403": status(403),
            "400 temporarily_unavailable": status(400, "temporarily_unavailable"),
            "401 server_error": status(401, "server_error"),
            "closed without an answer": lambda handler, form: close_connection(handler),
            "400 body breaks off": lambda handler, form: break_body(handler),
            "200 without a token": lambda handler, form: handler._send(200, {"ok": True}) or True,
            "200 with an empty token": lambda handler, form: handler._send(200, {"access_token": "", "token_type": "Bearer"}) or True,
        }
        for name, hook in modes.items():
            with self.subTest(name):
                scene = self.scene()
                scene.save()
                saved, key = scene.store.read_bytes(), scene.tokens()["refresh_token"]
                scene.fake.refresh_hook = hook
                proc = scene.bridge()
                proc.send(INIT_REQUEST)
                self.assert_sign_in_failed(proc, 1)
                time.sleep(0.2)
                self.assertEqual(len(self.answers(proc, 1)), 1)
                self.assert_keys(scene, [key], "one attempt")
                self.assertEqual(len(scene.posts_of(1)), 1)
                self.assert_no_browser(scene)
                self.assertTrue(scene.store.read_bytes() == saved, "the token file is unchanged")

                scene.fake.refresh_hook = None
                proc.send({**INIT_REQUEST, "id": 2})
                self.assertIn("result", proc.wait_id(2, 15))
                self.assert_keys(scene, [key, key], "the next request renews with the same key")
                self.assert_no_browser(scene)

    # P5
    def _limited(self, scene: Scene) -> None:
        proc = scene.bridge(LIMIT_CLOCK)
        started = time.monotonic()
        proc.send(INIT_REQUEST)
        self.assert_sign_in_failed(proc, 1, 9.0)
        self.assertGreater(time.monotonic() - started, 1.2, "the limit is not shorter than 15 s")
        self.assertEqual(len(self.answers(proc, 1)), 1)
        self.assert_no_browser(scene)

    def test_p5_a_silent_or_stalled_token_endpoint_ends_within_the_limit(self) -> None:
        def silent(scene: Scene) -> bool:
            scene.stop.wait(30)
            return True

        def stalled(scene: Scene, handler: Any) -> bool:
            start_body(handler, 200, b'{"access_token"', 200)
            return silent(scene)

        modes: dict[str, Callable[[Scene, Any], bool]] = {
            "silent": lambda scene, handler: silent(scene),
            "headers, then nothing": stalled,
            "headers, then a drip": lambda scene, handler: drip_body(handler, scene.stop),
        }
        for name, mode in modes.items():
            with self.subTest(name):
                scene = self.scene()
                scene.save()
                saved, key = scene.store.read_bytes(), scene.tokens()["refresh_token"]
                scene.fake.refresh_hook = lambda handler, form, scene=scene, mode=mode: mode(scene, handler)
                self._limited(scene)
                self.assert_keys(scene, [key], "one attempt")
                self.assertTrue(scene.store.read_bytes() == saved, "the token file is unchanged")

    def test_p5_silent_metadata_after_a_refused_key_ends_within_the_limit(self) -> None:
        scene = self.scene()
        scene.save()
        scene.fake.refuse_refresh = True
        scene.fake.discovery_gate = scene.stop
        self._limited(scene)

    def test_p5_control_the_wait_for_the_person_keeps_its_own_180_seconds(self) -> None:
        scene = self.scene()  # nothing saved, and nobody follows the sign-in link
        proc = scene.bridge({"scale": 0.04, "random": 0}, follow=False)  # 15 s is 0.6 s here, 180 s is 7.2 s
        started = time.monotonic()
        proc.send(INIT_REQUEST)
        self.assert_sign_in_failed(proc, 1, 20)
        self.assertGreater(time.monotonic() - started, 6.5)
        self.assertEqual(proc.stderr.count("Sign in to ForAgent in your browser"), 1)

    # P7
    def test_p7_two_bridges_on_one_file_use_what_the_file_holds(self) -> None:
        scene = self.scene()
        fake = scene.fake
        one = scene.running()
        two = scene.bridge()
        scene.handshake(two)

        def ask(proc: BridgeProcess, request_id: int) -> list[str]:
            proc.send(tools_list(request_id))
            self.assertEqual(proc.wait_id(request_id, 15)["error"]["code"], -32601)
            return scene.posts_of(request_id)

        fake.revoke_access_tokens()
        ask(one, 10)
        self.assertEqual(fake.counts["refresh"], 1)
        # (a) the first renewed: the second takes the token in the file.
        self.assertTrue(ask(two, 11)[-1] == scene.tokens()["access_token"])
        self.assertEqual(fake.counts["refresh_attempt"], 1, "no second renewal")
        # (b) both past the end: the second renews with the key in the file.
        fake.revoke_access_tokens()
        ask(two, 12)
        self.assertEqual(fake.counts["refresh_attempt"], 2)
        # The token in the file ended too: it is tried once, then the key in the file renews.
        fake.revoke_access_tokens()
        ask(two, 13)
        fake.revoke_access_tokens()
        self.assertEqual(len(ask(one, 14)), 3, "its own token, the file's token, the renewed one")
        self.assertEqual(fake.counts["refresh_attempt"], 4)
        self.assertEqual(fake.counts["refresh"], 4, "every key the server saw was the current one")
        self.assertEqual(len(set(fake.refresh_keys)), 4, "no key is sent twice")
        self.assert_no_browser(scene)

    # P8
    def test_p8_after_logout_the_key_in_memory_is_never_sent(self) -> None:
        for name, lifetime in (("before the known end", 3600), ("past the known end", 1)):
            with self.subTest(name):
                scene = self.scene()
                fake = scene.fake
                fake.enforce_expiry = True
                proc = scene.running()
                fake.expires_in = lifetime
                fake.revoke_access_tokens()
                proc.send(tools_list(2))
                proc.wait_id(2, 15)
                before = (scene.redirects(), list(fake.refresh_keys))
                done, _ = scene.cli("logout")
                self.assertEqual(done.returncode, 0)
                self.assertFalse(scene.store.exists())
                if lifetime == 1:
                    time.sleep(1.2)
                fake.expires_in = 3600
                fake.revoke_access_tokens()
                proc.send(tools_list(3))
                self.assertEqual(proc.wait_id(3, 15)["error"]["code"], -32601)
                self.assert_keys(scene, before[1], "the key in memory is not sent")
                self.assertEqual(scene.redirects(), before[0] + 1, "one browser sign-in")

    # P7 and P8 at the two moments of a renewal: while the refusal arrives, and while the key is on its way
    def test_p7_a_pair_another_bridge_saves_while_the_refusal_arrives_is_used(self) -> None:
        scene = self.scene()
        proc = scene.running()
        scene.fake.revoke_access_tokens()

        def posts(handler: Any, message: Any) -> bool:
            scene.fake.post_hook = None
            body = json.dumps(shared_error(TOKEN_ENDED)).encode()
            start_body(handler, 401, body[:5], len(body))
            time.sleep(0.3)  # the bridge has the refusal and waits for the rest of its body
            scene.save(ended=False)
            handler.wfile.write(body[5:])
            return True

        scene.fake.post_hook = posts
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601)
        self.assert_keys(scene, [], "the key that was replaced is not sent")
        self.assertTrue(scene.posts_of(2)[-1] == scene.tokens()["access_token"], "the pair in the file is used")
        self.assert_no_browser(scene)

    def test_p7_a_pair_another_bridge_saves_during_the_renewal_stays(self) -> None:
        scene = self.scene()
        proc = scene.running()
        scene.fake.revoke_access_tokens()
        saved: list[bytes] = []

        def renewal(handler: Any, form: Any) -> bool:
            scene.save(ended=False)
            saved.append(scene.store.read_bytes())
            return False

        scene.fake.refresh_hook = renewal
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601)
        self.assertEqual(len(saved), 1, "one renewal")
        self.assertTrue(scene.store.read_bytes() == saved[0], "the other bridge's pair is not written over")
        proc.send(tools_list(3))
        self.assertEqual(proc.wait_id(3, 15)["error"]["code"], -32601)
        self.assertTrue(scene.posts_of(3) == [scene.tokens()["access_token"]], "the next request uses it")
        self.assert_no_browser(scene)

    def test_p8_a_logout_during_the_renewal_stays(self) -> None:
        scene = self.scene()
        proc = scene.running()
        scene.fake.revoke_access_tokens()

        def renewal(handler: Any, form: Any) -> bool:
            scene.store.unlink()
            return False

        scene.fake.refresh_hook = renewal
        key = scene.tokens()["refresh_token"]
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601)
        self.assertFalse(scene.store.exists(), "the logout stays")
        proc.send(tools_list(3))
        self.assertEqual(proc.wait_id(3, 15)["error"]["code"], -32601)
        self.assert_keys(scene, [key], "no key is sent after the logout")
        self.assertEqual(scene.redirects(), 1, "one browser sign-in")
        self.assertTrue(scene.tokens()["access_token"] in scene.fake.access_tokens, "which is saved")

    def test_p8_a_sign_in_by_a_person_after_a_logout_is_saved(self) -> None:
        scene = self.scene()
        proc = scene.running()
        scene.fake.revoke_access_tokens()

        def renewal(handler: Any, form: Any) -> bool:
            scene.store.unlink()
            handler._send(400, {"error": "invalid_grant"})
            return True

        scene.fake.refresh_hook = renewal
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601)
        self.assertEqual(scene.redirects(), 1, "one browser sign-in")
        self.assertTrue(scene.tokens()["access_token"] in scene.fake.access_tokens, "which is saved")

    def test_p5_a_refusal_whose_body_stalls_ends_within_the_limit(self) -> None:
        scene = self.scene()
        proc = scene.running(LIMIT_CLOCK)
        saved = scene.store.read_bytes()

        def posts(handler: Any, message: Any) -> bool:
            start_body(handler, 401, b"{", 200)
            scene.stop.wait(30)
            handler.close_connection = True
            return True

        scene.fake.post_hook = posts
        started = time.monotonic()
        proc.send(tools_list(2))
        self.assert_sign_in_failed(proc, 2)
        self.assertLess(time.monotonic() - started, 8, "15 s here are 1.5 s, the 180 s wait is 18 s")
        self.assertTrue(scene.store.read_bytes() == saved, "the token file is unchanged")
        self.assert_keys(scene, [], "no renewal")
        self.assert_no_browser(scene)

    def test_p5_a_refusal_whose_body_stalls_on_a_send_once_request_ends_within_the_limit(self) -> None:
        for name, cancel_listen in (("foragent_listen alone", False), ("cancelled batch", True)):
            with self.subTest(name):
                scene = self.scene()
                proc = scene.running(LIMIT_CLOCK)
                saved = scene.store.read_bytes()
                in_refusal = threading.Event()

                def posts(handler: Any, message: Any) -> bool:
                    if isinstance(message, dict) and message.get("method") == "notifications/cancelled":
                        handler._send(202)
                        return True
                    if (isinstance(message, dict) and message.get("id") == LISTEN) or isinstance(message, list):
                        start_body(handler, 401, b"{", 200)
                        in_refusal.set()
                        scene.stop.wait(30)
                        handler.close_connection = True
                        return True
                    return False

                scene.fake.post_hook = posts
                started = time.monotonic()
                if cancel_listen:
                    proc.send(batch_of(SEND_ONCE[0]))
                    self.assertTrue(in_refusal.wait(5))
                    scene.cancel(proc, LISTEN)
                    answer = proc.wait_id(DOCTOR, 8)
                    self.assertEqual(answer.get("error"), {"code": -32000, "message": "Remote MCP HTTP 401"})
                    self.assertEqual(self.answers(proc, LISTEN), [])
                else:
                    proc.send(tool_call(LISTEN, SEND_ONCE[0]))
                    self.assert_sign_in_failed(proc, LISTEN, 8)
                self.assertLess(time.monotonic() - started, 8, "15 s here are 1.5 s, 105 s are 10.5 s")
                self.assertTrue(scene.store.read_bytes() == saved, "the token file is unchanged")
                self.assert_keys(scene, [], "no renewal")
                self.assert_no_browser(scene)

    # What the file can hold (states a, b and c)
    def test_state_a_pair_saved_with_either_sdk_is_renewed_and_kept(self) -> None:
        for name, path in (("mcp 2.3", None), ("mcp 2.4 after a sign-in", "/"), ("mcp 2.4 after a renewal", "/token")):
            with self.subTest(name):
                scene = self.scene()
                scene.save(issuer=path and f"{scene.fake.origin}{path}")
                saved, key = scene.store.read_bytes(), scene.tokens()["refresh_token"]
                scene.fake.refresh_hook = lambda handler, form: handler._send(503, {"error": "slow"}) or True
                proc = scene.bridge()
                proc.send(INIT_REQUEST)
                self.assert_sign_in_failed(proc, 1)
                self.assert_keys(scene, [key], "one attempt")
                self.assertTrue(scene.store.read_bytes() == saved, "the token file is unchanged")
                scene.fake.refresh_hook = None
                proc.send({**INIT_REQUEST, "id": 2})
                self.assertIn("result", proc.wait_id(2, 15))
                self.assert_keys(scene, [key, key], "the same key renews")
                # The metadata is known after a sign-in in the browser: the next renewal still needs none.
                scene.fake.refuse_refresh = True
                scene.fake.revoke_access_tokens()
                proc.send(tools_list(3))
                self.assertEqual(proc.wait_id(3, 15)["error"]["code"], -32601)
                self.assertEqual(scene.redirects(), 1)
                scene.fake.refuse_refresh = False
                scene.fake.revoke_access_tokens()
                proc.send(tools_list(4))
                self.assertEqual(proc.wait_id(4, 15)["error"]["code"], -32601)
                self.assertEqual(scene.redirects(), 1, "no second browser")

    def test_state_no_key_or_an_unreadable_file_leads_to_one_sign_in(self) -> None:
        for name in ("no file", "no renewal key", "unreadable", "another shape"):
            with self.subTest(name):
                scene = self.scene()
                if name == "no renewal key":
                    scene.save(key=False)
                elif name == "unreadable":
                    scene.store.parent.mkdir(parents=True)
                    scene.store.write_text("{not json", encoding="utf-8")
                elif name == "another shape":
                    scene.store.parent.mkdir(parents=True)
                    scene.store.write_text(json.dumps({scene.store_key: {"tokens": {"access_token": 1}}}), encoding="utf-8")
                proc = scene.bridge()
                proc.send(INIT_REQUEST)
                self.assertIn("result", proc.wait_id(1, 15))
                self.assertEqual(scene.redirects(), 1)
                self.assert_keys(scene, [], "no renewal")
                self.assertTrue("refresh_token" in scene.tokens())

    def test_control_a_missing_scope_is_asked_for_in_the_browser_and_never_renewed(self) -> None:
        scene = self.scene()
        proc = scene.running()
        wide = {"seen": False}

        def hook(handler: Any, message: Any) -> bool:
            if isinstance(message, dict) and message.get("id") == 2 and not wide["seen"]:
                wide["seen"] = True
                challenge = 'Bearer error="insufficient_scope", scope="foragent:call"'
                handler._send(403, {"error": "insufficient_scope"}, {"WWW-Authenticate": challenge})
                return True
            return False

        scene.fake.post_hook = hook
        proc.send(tools_list(2))
        self.assertEqual(proc.wait_id(2, 15)["error"]["code"], -32601)
        self.assertEqual(scene.redirects(), 1)
        self.assert_keys(scene, [], "no renewal")


class LoginKeepsTests(KeptSignInCase):
    # P6
    def test_p6_login_renews_with_a_good_key(self) -> None:
        scene = self.scene()
        scene.save()
        key = scene.tokens()["refresh_token"]
        done, _ = scene.login()
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, f"{SIGNED_IN}\n", ""))
        self.assert_keys(scene, [key], "the saved key")
        self.assertTrue(scene.tokens()["access_token"] in scene.fake.access_tokens, "the new token is saved")
        self.assert_no_browser(scene)

    def _failed_login(self, scene: Scene) -> None:
        saved = scene.store.read_bytes() if scene.store.exists() else None
        done, elapsed = scene.login(clock=LIMIT_CLOCK, limit=14)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (1, "", f"[foragent] {SIGN_IN_FAILED}\n"))
        self.assertLess(elapsed, 12)
        self.assert_no_browser(scene)
        self.assertTrue((scene.store.read_bytes() if scene.store.exists() else None) == saved, "the token file is unchanged")

    def test_p6_login_keeps_the_key_after_a_passing_failure(self) -> None:
        scene = self.scene()
        scene.save()
        scene.fake.refresh_hook = lambda handler, form: handler._send(503, {"error": "slow"}) or True
        self._failed_login(scene)
        self.assertEqual(len(scene.fake.refresh_keys), 1, "one attempt")

    def test_p6_login_ends_when_the_token_endpoint_is_silent(self) -> None:
        scene = self.scene()
        scene.save()
        scene.fake.refresh_hook = lambda handler, form: scene.stop.wait(30) or True
        self._failed_login(scene)
        self.assertEqual(len(scene.fake.refresh_keys), 1)

    def test_p6_login_ends_when_the_metadata_is_silent(self) -> None:
        scene = self.scene()
        scene.fake.discovery_gate = scene.stop
        self._failed_login(scene)


class CancelledBatchTests(KeptSignInCase):
    """P9 to P13. `cancelled` is the listen in the rows and the doctor in the controls."""

    def _settle(self, scene: Scene, proc: BridgeProcess, cancelled: int, posts: int, error: dict[str, Any]) -> None:
        """The outcome: a cancelled listen ends the batch, a cancelled doctor changes nothing."""
        if cancelled == LISTEN:
            self.assertEqual(proc.wait_id(DOCTOR, 15).get("error"), error)
        else:
            self.assertIn("result", proc.wait_id(LISTEN, 15))
            posts += 1
        proc.send(tools_list(900))  # the bridge is well, and nothing more of the batch arrives
        self.assertEqual(proc.wait_id(900, 15)["error"]["code"], -32601)
        time.sleep(0.2)
        self.assertEqual(scene.batch_posts(), posts)
        self.assertEqual(self.answers(proc, cancelled), [], "nothing for the cancelled ID")
        self.assertEqual(len(self.answers(proc, LISTEN + DOCTOR - cancelled)), 1)
        self.assertEqual(scene.redirects(), scene.opened, "no browser opens")

    # P9
    def _rate_limited(self, tool: str, cancelled: int) -> None:
        scene = self.scene()
        proc = scene.running()

        def hook(handler: Any, message: Any) -> bool:
            if not isinstance(message, list):
                return False
            if scene.batch_posts() > 1:
                return answer_items(handler, message)
            handler._send(429, shared_error(SLOW_DOWN), {"Retry-After": "2"})
            return True

        scene.fake.post_hook = hook
        proc.send(batch_of(tool))
        scene.wait(lambda: scene.batch_posts() == 1, "the batch")
        time.sleep(0.3)  # the 429 has arrived, the wait runs
        scene.cancel(proc, cancelled)
        self._settle(scene, proc, cancelled, 1, SLOW_DOWN)

    def test_p9_cancelled_during_the_rate_limit_wait(self) -> None:
        for tool in SEND_ONCE:
            with self.subTest(tool):
                self._rate_limited(tool, LISTEN)

    def test_p13_control_doctor_cancelled_during_the_rate_limit_wait(self) -> None:
        self._rate_limited(SEND_ONCE[0], DOCTOR)

    def test_p9_cancelled_while_the_resend_waits_for_another_requests_session_reset(self) -> None:
        scene = self.scene()
        proc = scene.running()
        reset_in, reset_go = threading.Event(), threading.Event()

        def hook(handler: Any, message: Any) -> bool:
            if isinstance(message, list):
                if scene.batch_posts() > 1:
                    return answer_items(handler, message)
                handler._send(429, shared_error(SLOW_DOWN), {"Retry-After": "1"})
                return True
            if message.get("id") == 50 and handler.headers.get("Mcp-Session-Id") == "fake-session":
                handler._send(404, shared_error(NOT_FOUND))
                return True
            if message.get("method") == "initialize":
                reset_in.set()
                reset_go.wait(20)
                return answer_initialize(handler, message, "second-session")
            return False

        scene.fake.post_hook = hook
        proc.send(batch_of(SEND_ONCE[0]))
        scene.wait(lambda: scene.batch_posts() == 1, "the batch")
        proc.send(tools_list(50))
        self.assertTrue(reset_in.wait(10))
        time.sleep(1.4)  # the 1 s wait is over: the resend waits for the reset
        scene.cancel(proc, LISTEN)
        reset_go.set()
        self._settle(scene, proc, LISTEN, 1, SLOW_DOWN)

    def test_p9_cancelled_while_the_resend_after_a_reset_waits_for_the_next_reset(self) -> None:
        scene = self.scene()
        proc = scene.running()
        batch_go, reset_in, reset_go = threading.Event(), threading.Event(), threading.Event()
        inits = {"n": 0}

        def hook(handler: Any, message: Any) -> bool:
            session = handler.headers.get("Mcp-Session-Id")
            if isinstance(message, list):
                if scene.batch_posts() > 1:
                    return answer_items(handler, message)
                batch_go.wait(20)
                handler._send(404, shared_error(NOT_FOUND))
                return True
            if (message.get("id"), session) in ((50, "fake-session"), (51, "session-1")):
                handler._send(404, shared_error(NOT_FOUND))
                return True
            if message.get("method") == "initialize":
                inits["n"] += 1
                if inits["n"] == 2:
                    reset_in.set()
                    reset_go.wait(20)
                return answer_initialize(handler, message, f"session-{inits['n']}")
            return False

        scene.fake.post_hook = hook
        proc.send(batch_of(SEND_ONCE[0]))
        scene.wait(lambda: scene.batch_posts() == 1, "the batch")
        proc.send(tools_list(50))
        proc.wait_id(50, 15)  # the first session was reset
        proc.send(tools_list(51))
        self.assertTrue(reset_in.wait(10))  # the next session is being reset
        batch_go.set()
        time.sleep(0.4)
        scene.cancel(proc, LISTEN)
        reset_go.set()
        self._settle(scene, proc, LISTEN, 1, {"code": -32000, "message": SESSION_EXPIRED})

    # P10
    def _refused_batch(self, tool: str, cancelled: int, moment: str, end: str = "renewed") -> None:
        scene = self.scene()
        proc = scene.running_past_the_end()
        key = scene.tokens()["refresh_token"]
        answer_in, answer_go = threading.Event(), threading.Event()
        renewal_in, renewal_go = threading.Event(), threading.Event()
        if moment != "before":
            answer_go.set()

        def posts(handler: Any, message: Any) -> bool:
            if isinstance(message, dict) and message.get("method") == "notifications/cancelled":
                handler._send(202)
                return True
            if not isinstance(message, list):
                return False
            if scene.batch_posts() > 1:
                return answer_items(handler, message)
            answer_in.set()
            answer_go.wait(20)
            return refuse(handler)

        def renewal(handler: Any, form: Any) -> bool:
            if renewal_go.is_set():
                return False
            renewal_in.set()
            renewal_go.wait(20)
            if end == "503":
                handler._send(503, shared_error({"code": -32000, "message": "token endpoint"}))
                return True
            return close_connection(handler) if end == "closed" else False

        scene.fake.post_hook = posts
        scene.fake.refresh_hook = renewal
        proc.send(batch_of(tool))
        self.assertTrue((answer_in if moment == "before" else renewal_in).wait(10))
        scene.cancel(proc, cancelled)
        if moment == "before":
            renewal_go.set()
            answer_go.set()
            self.assertEqual(proc.wait_id(DOCTOR, 15).get("error"), TOKEN_ENDED)
            self.assert_keys(scene, [], "no renewal")
        else:
            renewal_go.set()
        self._settle(scene, proc, cancelled, 1, TOKEN_ENDED)
        if moment == "before":
            return
        if end == "renewed":
            self.assert_keys(scene, [key], "the renewal is finished and saved")
            self.assertTrue(scene.posts_of(900) == [scene.tokens()["access_token"]], "the next request uses it")
        else:
            self.assert_keys(scene, [key, key], "the key is kept for the next request")

    def test_p10a_cancelled_before_the_401_arrives(self) -> None:
        for tool in SEND_ONCE:
            with self.subTest(tool):
                self._refused_batch(tool, LISTEN, "before")

    def test_p10b_cancelled_during_the_renewal(self) -> None:
        for tool in SEND_ONCE:
            with self.subTest(tool):
                self._refused_batch(tool, LISTEN, "during")

    def test_p10c_cancelled_during_a_renewal_that_fails(self) -> None:
        for tool in SEND_ONCE:
            for end in ("503", "closed"):
                with self.subTest(tool, end=end):
                    self._refused_batch(tool, LISTEN, "during", end)

    def test_p13_control_doctor_cancelled_during_the_renewal(self) -> None:
        self._refused_batch(SEND_ONCE[0], DOCTOR, "during")

    # P11
    def _behind_another_renewal(self, tool: str, moment: str, end: str = "renewed") -> None:
        scene = self.scene()
        proc = scene.running_past_the_end()
        batch_in, batch_go = threading.Event(), threading.Event()
        renewal_in, renewal_go = threading.Event(), threading.Event()
        old = scene.tokens()["access_token"]

        def posts(handler: Any, message: Any) -> bool:
            if isinstance(message, dict) and message.get("method") == "notifications/cancelled":
                handler._send(202)
                return True
            if not isinstance(message, list):
                return False
            if scene.batch_posts() > 1:
                return answer_items(handler, message)
            batch_in.set()
            batch_go.wait(20)
            return refuse(handler)

        def renewal(handler: Any, form: Any) -> bool:
            if renewal_go.is_set():
                return False
            renewal_in.set()
            renewal_go.wait(20)
            if end == "503":
                handler._send(503, {"error": "slow"})
                return True
            return False

        scene.fake.post_hook = posts
        scene.fake.refresh_hook = renewal
        proc.send(batch_of(tool))
        self.assertTrue(batch_in.wait(10))
        proc.send(tools_list(50))
        self.assertTrue(renewal_in.wait(10), "the other request renews")
        if moment == "lock":
            batch_go.set()
            time.sleep(0.4)  # the 401 has arrived: the batch waits for the lock
            scene.cancel(proc, LISTEN)
            renewal_go.set()
        else:
            renewal_go.set()
            self.assertEqual(proc.wait_id(50, 15)["error"]["code"], -32601)
            self.assertTrue(scene.tokens()["access_token"] != old, "a new token could be taken over")
            scene.cancel(proc, LISTEN)
            batch_go.set()
        self.assertEqual(proc.wait_id(DOCTOR, 15).get("error"), TOKEN_ENDED)
        self.assertEqual(len(scene.fake.refresh_keys), 1, "no renewal of its own")
        self._settle(scene, proc, LISTEN, 1, TOKEN_ENDED)

    def test_p11_cancelled_while_it_waits_for_the_lock(self) -> None:
        for tool in SEND_ONCE:
            for end in ("renewed", "503"):
                with self.subTest(tool, end=end):
                    self._behind_another_renewal(tool, "lock", end)

    def test_p11_cancelled_when_the_new_token_could_be_taken_over(self) -> None:
        for tool in SEND_ONCE:
            with self.subTest(tool):
                self._behind_another_renewal(tool, "take-over")

    def test_control_a_refusal_whose_body_breaks_off_ends_as_in_0_2_1(self) -> None:
        for name, message in (("renewal", SIGN_IN_FAILED), ("take-over", NO_ANSWER)):
            with self.subTest(name):
                scene = self.scene()
                proc = scene.running_past_the_end()
                batch_in, batch_go = threading.Event(), threading.Event()

                def posts(handler: Any, message: Any) -> bool:
                    if not isinstance(message, list):
                        return False
                    batch_in.set()
                    batch_go.wait(20)
                    start_body(handler, 401, b'{"error"', 200)
                    handler.close_connection = True
                    return True

                scene.fake.post_hook = posts
                proc.send(batch_of(SEND_ONCE[0]))
                self.assertTrue(batch_in.wait(10))
                if name == "take-over":
                    proc.send(tools_list(50))
                    proc.wait_id(50, 15)
                batch_go.set()
                for request_id in (LISTEN, DOCTOR):
                    self.assertEqual(proc.wait_id(request_id, 15).get("error"), {"code": -32000, "message": message})
                self.assertEqual(scene.batch_posts(), 1)

    # P12
    def _refused_after_reset(self, tool: str, cancelled: int) -> None:
        scene = self.scene()
        proc = scene.running_past_the_end()
        renewal_in, renewal_go = threading.Event(), threading.Event()

        def posts(handler: Any, message: Any) -> bool:
            if isinstance(message, dict) and message.get("method") == "notifications/cancelled":
                handler._send(202)
                return True
            if isinstance(message, dict) and message.get("method") == "initialize":
                return answer_initialize(handler, message, "second-session")
            if message == INITIALIZED:
                handler._send(202)  # the reset itself needs no renewal: the batch's resend does
                return True
            if not isinstance(message, list):
                return False
            if scene.batch_posts() == 1:
                handler._send(404, shared_error(NOT_FOUND))
                return True
            if scene.batch_posts() == 2:
                return refuse(handler)
            return answer_items(handler, message)

        def renewal(handler: Any, form: Any) -> bool:
            renewal_in.set()
            renewal_go.wait(20)
            return False

        scene.fake.post_hook = posts
        scene.fake.refresh_hook = renewal
        proc.send(batch_of(tool))
        self.assertTrue(renewal_in.wait(10))
        scene.cancel(proc, cancelled)
        renewal_go.set()
        self._settle(scene, proc, cancelled, 2, TOKEN_ENDED)

    def test_p12_cancelled_during_the_renewal_after_a_session_reset(self) -> None:
        for tool in SEND_ONCE:
            with self.subTest(tool):
                self._refused_after_reset(tool, LISTEN)

    def test_p13_control_doctor_cancelled_during_the_renewal_after_a_session_reset(self) -> None:
        self._refused_after_reset(SEND_ONCE[0], DOCTOR)


class TokenFileTests(unittest.TestCase):
    # P14
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "config" / "bridge-auth-py.json"
        self.storage = auth.FileTokenStorage("http://127.0.0.1:1/mcp", self.path)

    def _save(self, name: str) -> None:
        asyncio.run(self.storage.set_tokens(OAuthToken(access_token=name, refresh_token=f"key-{name}")))
        saved = asyncio.run(self.storage.get_tokens())
        self.assertEqual(saved.access_token if saved else None, name)
        self.assertEqual([p.name for p in self.path.parent.iterdir()], [self.path.name], "no temporary file is left")

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_p14_a_save_gives_mode_0600_with_umask_000_and_over_a_wider_file(self) -> None:
        self.addCleanup(os.umask, os.umask(0))
        self._save("one")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.path.chmod(0o644)
        self._save("two")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes")
    def test_p14_the_mode_does_not_depend_on_how_the_temporary_file_is_made(self) -> None:
        make = tempfile.NamedTemporaryFile

        def wide(*args: Any, **kwargs: Any) -> Any:
            stream = make(*args, **kwargs)
            Path(stream.name).chmod(0o644)
            return stream

        with mock.patch.object(auth.tempfile, "NamedTemporaryFile", wide):
            self._save("one")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_p14_a_refused_chmod_loses_nothing(self) -> None:
        with mock.patch("os.chmod", side_effect=PermissionError("refused")):
            self._save("one")
            self._save("two")


class WordsTests(unittest.TestCase):
    # P15
    def test_p15_the_sentences_are_those_of_0_2_1(self) -> None:
        unsafe = "It may have gone through, so check before you retry."
        self.assertEqual(
            {name: value for name, value in vars(bridge).items() if name.endswith(("_MESSAGE", "_LOG"))},
            {
                "SAFE_TIMEOUT_MESSAGE": "Request timed out.",
                "UNSAFE_TIMEOUT_MESSAGE": f"Request timed out. {unsafe}",
                "NO_ANSWER_MESSAGE": f"No answer came back. {unsafe}",
                "SESSION_EXPIRED_MESSAGE": "Session expired. Retry this request.",
                "CONNECTION_FAILED_MESSAGE": "Remote MCP connection failed.",
                "INVALID_RESPONSE_MESSAGE": "Remote MCP response was not valid JSON.",
                "SIGN_IN_FAILED_MESSAGE": SIGN_IN_FAILED,
                "GENERIC_FAILURE_MESSAGE": "ForAgent bridge request failed",
                "SESSION_RESET_FAILED_LOG": "Session reset failed.",
            },
        )


if __name__ == "__main__":
    unittest.main()
