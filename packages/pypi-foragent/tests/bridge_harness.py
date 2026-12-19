"""Run the real bridge entry (the CLI in a child process) for the bridge tests. Tests only."""

from __future__ import annotations

import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any

from bridge_fixture import BridgeFixture

TESTS = Path(__file__).resolve().parent
BRIDGE_CLI = TESTS / "bridge_cli.py"
SPY_CLI = TESTS / "spy_cli.py"
PROXY_VARS = {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}

INIT_REQUEST = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "bridge-test", "version": "1.0.0"}},
}
INITIALIZED = {"jsonrpc": "2.0", "method": "notifications/initialized"}
SAFE_TIMEOUT = "Request timed out."
UNSAFE_TIMEOUT = "Request timed out. It may have gone through, so check before you retry."
NO_ANSWER = "No answer came back. It may have gone through, so check before you retry."
SESSION_EXPIRED = "Session expired. Retry this request."


def tool_call(request_id: Any, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": request_id, "method": "tools/call", "params": {"name": name, "arguments": arguments or {}}}


def cancel(request_id: Any, reason: str | None = None) -> dict[str, Any]:
    params: dict[str, Any] = {"requestId": request_id}
    if reason:
        params["reason"] = reason
    return {"jsonrpc": "2.0", "method": "notifications/cancelled", "params": params}


def is_response(message: dict[str, Any]) -> bool:
    return "method" not in message and ("result" in message or "error" in message)


class BridgeProcess:
    def __init__(self, args: list[str], env: dict[str, str]) -> None:
        self.proc = subprocess.Popen(
            [sys.executable, *args],
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self.messages: list[dict[str, Any]] = []
        self.raw_lines: list[bytes] = []
        self.bad_lines: list[bytes] = []
        self._stderr = bytearray()
        self._cond = threading.Condition()
        self.exit_seen_at: float | None = None
        self._out = threading.Thread(target=self._read_stdout, daemon=True)
        self._err = threading.Thread(target=self._read_stderr, daemon=True)
        self._out.start()
        self._err.start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            with self._cond:
                self.raw_lines.append(line)
                try:
                    parsed = json.loads(line)
                except ValueError:
                    parsed = None
                if isinstance(parsed, dict) and parsed.get("jsonrpc") == "2.0" and line.endswith(b"\n"):
                    self.messages.append(parsed)
                else:
                    self.bad_lines.append(line)
                self._cond.notify_all()

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        while True:
            chunk = self.proc.stderr.read1(4096)
            if not chunk:
                return
            with self._cond:
                self._stderr.extend(chunk)

    @property
    def stderr(self) -> str:
        with self._cond:
            return self._stderr.decode("utf-8", errors="replace")

    @property
    def alive(self) -> bool:
        return self.proc.poll() is None

    def send(self, payload: Any) -> None:
        self.send_raw(json.dumps(payload))

    def send_raw(self, line: str) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(line.encode() + b"\n")
        self.proc.stdin.flush()

    def snapshot(self) -> list[dict[str, Any]]:
        with self._cond:
            return list(self.messages)

    def wait_for(self, predicate: Callable[[list[dict[str, Any]]], bool], timeout: float = 4.0, label: str = "condition") -> list[dict[str, Any]]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while not predicate(self.messages):
                left = deadline - time.monotonic()
                if left <= 0:
                    raise AssertionError(f"Timed out waiting for {label}. Got {self.messages}; stderr={self.stderr!r}")
                self._cond.wait(min(left, 0.05))
            return list(self.messages)

    def wait_id(self, request_id: Any, timeout: float = 4.0) -> dict[str, Any]:
        msgs = self.wait_for(lambda ms: any(m.get("id") == request_id and is_response(m) for m in ms), timeout, f"response id={request_id}")
        return next(m for m in msgs if m.get("id") == request_id and is_response(m))

    def for_id(self, request_id: Any) -> list[dict[str, Any]]:
        return [m for m in self.snapshot() if m.get("id") == request_id]

    def close_stdin(self, timeout: float) -> tuple[bool, float]:
        """Close stdin and wait up to `timeout` seconds. Returns (exited, elapsed seconds)."""
        assert self.proc.stdin is not None
        started = time.monotonic()
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=timeout)
            return True, time.monotonic() - started
        except subprocess.TimeoutExpired:
            return False, time.monotonic() - started

    def stop(self) -> None:
        if self.proc.poll() is None:
            exited, _ = self.close_stdin(1.5)
            if not exited:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self._out.join(timeout=2)
        self._err.join(timeout=2)
        for stream in (self.proc.stdout, self.proc.stderr):
            if stream is not None:
                stream.close()


class BridgeTestCase(unittest.TestCase):
    """Starts a fixture and the bridge per test, and checks output hygiene for every run."""

    clock: dict[str, Any] | None = None

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.token = f"tok-marker-{secrets.token_hex(12)}"
        self.processes: list[BridgeProcess] = []
        self.fixtures: list[BridgeFixture] = []
        self.addCleanup(self._teardown)

    def base_env(self) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("FORAGENT_") and k.lower() not in PROXY_VARS}
        env.update(
            FORAGENT_AUTH_FILE=str(self.tmp / "config" / "bridge-auth-py.json"),
            FORAGENT_NO_BROWSER="1",
            NO_PROXY="127.0.0.1,localhost",
            PYTHONDONTWRITEBYTECODE="1",
            PYTHONUNBUFFERED="1",
        )
        return env

    def fixture(self) -> BridgeFixture:
        fx = BridgeFixture()
        self.fixtures.append(fx)
        return fx

    def start(self, fx: BridgeFixture, clock: dict[str, Any] | None = None) -> BridgeProcess:
        env = self.base_env()
        env["FORAGENT_ACCESS_TOKEN"] = self.token
        chosen = clock if clock is not None else self.clock
        if chosen:
            env["FORAGENT_TEST_CLOCK"] = json.dumps(chosen)
        proc = BridgeProcess([str(BRIDGE_CLI), "--mcp", "--url", fx.mcp_url], env)
        self.processes.append(proc)
        return proc

    def setup_bridge(self, clock: dict[str, Any] | None = None) -> tuple[BridgeFixture, BridgeProcess]:
        fx = self.fixture()
        return fx, self.start(fx, clock)

    def handshake(self, bridge: BridgeProcess) -> None:
        bridge.send(INIT_REQUEST)
        res = bridge.wait_id(1)
        self.assertIsNone(res.get("error"))
        bridge.send(INITIALIZED)

    def _teardown(self) -> None:
        for proc in self.processes:
            proc.stop()
        for fx in self.fixtures:
            fx.close()
        secrets_to_hide = [self.token] + [fx.marker for fx in self.fixtures]
        private_paths = [str(Path.home()), str(self.tmp), str(TESTS)]
        for proc in self.processes:
            # L6: stdout carries JSON-RPC only, one message per line.
            self.assertEqual(proc.bad_lines, [], "stdout must carry one JSON-RPC message per line and nothing else")
            out = b"".join(proc.raw_lines).decode("utf-8", errors="replace")
            err = proc.stderr
            for secret in secrets_to_hide:
                self.assertNotIn(secret, out, "a credential or header value reached stdout")
                self.assertNotIn(secret, err, "a credential or header value reached stderr")
            for path in private_paths:
                self.assertNotIn(path, err, "a private path reached stderr")
            self.assertNotIn("Traceback", err, "stderr must not carry exception text")
            self.assertNotIn("Exception", err, "stderr must not carry exception text")


def sleep(seconds: float) -> None:
    time.sleep(seconds)
