"""Bridge recovery tests: every row (a to k5) and extra case (x1 to x5) of the 2026-12-15 design.

Each test starts the real CLI entry in a child process against a local fixture on 127.0.0.1.
Counts come from the fixture. Request lifetimes of 30 to 120 s and the 15 s cap run on a test
clock (see bridge_cli.py); the exit and cancellation bounds run in real time.

Run from packages/pypi-foragent with:
    uv run --locked --python 3.12 python -m unittest discover -s tests -v
"""

from __future__ import annotations

import json
import queue
import select
import socket
import subprocess
import sys
import threading
import time
import unittest
from email.utils import formatdate
from typing import Any

from bridge_fixture import Exchange, init_result, ok_tool_result, rpc_error, session_not_supported
from bridge_harness import (
    BRIDGE_CLI,
    INIT_REQUEST,
    INITIALIZED,
    NO_ANSWER,
    SAFE_TIMEOUT,
    SESSION_EXPIRED,
    SPY_CLI,
    UNSAFE_TIMEOUT,
    BridgeProcess,
    BridgeTestCase,
    cancel,
    is_response,
    sleep,
    tool_call,
)
from fake_foragent import FakeForAgent


def responses_for(bridge: BridgeProcess, request_id: Any) -> list[dict[str, Any]]:
    return [m for m in bridge.snapshot() if m.get("id") == request_id and is_response(m)]


class RowTests(BridgeTestCase):
    # a ---------------------------------------------------------------------------------
    def test_a_non_ok_bodies_with_null_id_map_to_request_ids_batches_and_notifications(self) -> None:
        fx, bridge = self.setup_bridge({"random": 0})
        state = {"mode": "429"}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            mode = state["mode"]
            if mode == "429":
                ex.send_json(429, rpc_error("Rate limit exceeded"), {"Retry-After": "0"})
            elif mode == "500":
                ex.send_json(500, rpc_error("Internal server error", -32603))
            else:
                ex.send_json(405, rpc_error("Method not allowed."))

        fx.handler = handler

        bridge.send(tool_call(7, "foragent_doctor"))
        r429 = bridge.wait_id(7)
        self.assertEqual(fx.posts_for_id(7), 3)
        self.assertEqual(r429, {"jsonrpc": "2.0", "id": 7, "error": {"code": -32000, "message": "Rate limit exceeded"}})
        self.assertEqual(len([m for m in bridge.snapshot() if m.get("id") in (7, None)]), 1)

        state["mode"] = "500"
        bridge.send(tool_call(8, "foragent_doctor"))
        r500 = bridge.wait_id(8)
        self.assertEqual(fx.posts_for_id(8), 1)
        self.assertEqual(r500, {"jsonrpc": "2.0", "id": 8, "error": {"code": -32603, "message": "Internal server error"}})

        state["mode"] = "405"
        bridge.send(tool_call(9, "foragent_doctor"))
        r405 = bridge.wait_id(9)
        self.assertEqual(fx.posts_for_id(9), 1)
        self.assertEqual(r405, {"jsonrpc": "2.0", "id": 9, "error": {"code": -32000, "message": "Method not allowed."}})

        state["mode"] = "500"
        before = len(bridge.snapshot())
        bridge.send(
            [
                {"jsonrpc": "2.0", "id": 10, "method": "tools/list"},
                {"jsonrpc": "2.0", "method": "notifications/ping"},
                {"jsonrpc": "2.0", "id": 11, "method": "tools/list"},
            ]
        )
        bridge.wait_for(lambda ms: any(m.get("id") == 10 for m in ms) and any(m.get("id") == 11 for m in ms), label="batch 10, 11")
        out = bridge.snapshot()[before:]
        self.assertEqual(len(out), 2)
        expected = {"code": -32603, "message": "Internal server error"}
        self.assertEqual(next(m for m in out if m["id"] == 10), {"jsonrpc": "2.0", "id": 10, "error": expected})
        self.assertEqual(next(m for m in out if m["id"] == 11), {"jsonrpc": "2.0", "id": 11, "error": expected})
        self.assertEqual(fx.posts(lambda ex: ex.is_batch), 1)

        before = len(bridge.snapshot())
        bridge.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        sleep(0.2)
        state["mode"] = "405"
        bridge.send(tool_call(12, "foragent_doctor"))
        bridge.wait_id(12)
        after = bridge.snapshot()[before:]
        self.assertEqual([m["id"] for m in after], [12])
        self.assertFalse(any(m.get("id") is None for m in bridge.snapshot()))

    # b ---------------------------------------------------------------------------------
    def test_b_429_retries_every_method_including_call_with_bounded_delay_and_one_execution(self) -> None:
        fx, bridge = self.setup_bridge()  # real clock and real jitter
        state = {"limited": 0, "executed": 0, "send_limited": 0, "send_executed": 0}
        times: list[float] = []

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.tool == "foragent_call":
                times.append(time.monotonic())
                if state["limited"] == 0:
                    state["limited"] += 1
                    ex.send_json(429, rpc_error("Rate limit exceeded"))  # no Retry-After: 1 s plus jitter
                    return
                state["executed"] += 1
                ex.send_json(200, ok_tool_result(ex.rpc_id, {"ok": True, "calling": "06"}))
                return
            if ex.tool == "foragent_send":
                if state["send_limited"] < 2:
                    state["send_limited"] += 1
                    ex.send_json(429, rpc_error("Rate limit exceeded"), {"Retry-After": "0"})
                    return
                state["send_executed"] += 1
                ex.send_json(200, ok_tool_result(ex.rpc_id))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(20, "foragent_call", {"to": "@06", "message": "hi"}))
        res = bridge.wait_id(20, 5.0)
        self.assertEqual(state["limited"], 1)
        self.assertEqual(state["executed"], 1, "foragent_call must run once on the server")
        self.assertIsNone(res.get("error"))
        self.assertIn('"calling": "06"', res["result"]["content"][0]["text"])
        gap = times[1] - times[0]
        self.assertGreaterEqual(gap, 0.95, f"expected the 1 s default wait, got {gap:.3f} s")
        self.assertLess(gap, 2.3, f"wait must stay within 1 s plus at most 999 ms jitter, got {gap:.3f} s")

        bridge.send(tool_call(21, "foragent_send", {"message": "hello"}))
        res = bridge.wait_id(21, 3.0)
        self.assertIsNone(res.get("error"))
        self.assertEqual(fx.posts_for_id(21), 3, "two retries after the first attempt")
        self.assertEqual(state["send_executed"], 1)

        from foragent_mcp.bridge import parse_retry_after_ms

        self.assertEqual(parse_retry_after_ms(None, random=lambda: 0), 1000)
        self.assertEqual(parse_retry_after_ms(None, random=lambda: 0.5), 1500)
        self.assertEqual(parse_retry_after_ms("3", random=lambda: 0), 3000)
        self.assertEqual(parse_retry_after_ms("60", random=lambda: 0), 15000)
        self.assertEqual(parse_retry_after_ms("60", random=lambda: 0.999), 15999)
        future = formatdate(time.time() + 4, usegmt=True)
        delay = parse_retry_after_ms(future, random=lambda: 0)
        self.assertTrue(2500 <= delay <= 5000, delay)

    # c ---------------------------------------------------------------------------------
    def test_c_transient_5xx_and_network_errors_retry_safe_requests_only_unsafe_posted_once(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})
        safe = [
            {**INIT_REQUEST, "id": 30},
            {"jsonrpc": "2.0", "id": 31, "method": "tools/list", "params": {}},
            tool_call(32, "foragent_get_room", {"roomId": "r32"}),
            tool_call(33, "foragent_get_room", {"roomId": "r33"}),
            tool_call(34, "foragent_wait_for_wake"),
            tool_call(35, "foragent_get_room", {"roomId": "r1"}),
            tool_call(36, "foragent_list_my_agents"),
            tool_call(37, "foragent_doctor"),
        ]
        unsafe = [
            tool_call(40, "foragent_call", {"to": "@06", "message": "hi"}),
            tool_call(41, "foragent_send", {"message": "hello"}),
            tool_call(42, "foragent_send_reply", {"message": "reply"}),
            tool_call(43, "foragent_close_room"),
            tool_call(44, "foragent_unknown_tool"),
            {"jsonrpc": "2.0", "id": 45, "method": "custom/unsafe", "params": {}},
            tool_call(46, "foragent_call", {"to": "@06", "message": "hi"}),
        ]
        failures = {
            30: ["502"],
            31: ["503", "504"],
            32: ["network", "503"],
            33: ["502"],
            34: ["504"],
            35: ["network"],
            36: ["503"],
            37: ["502", "503", "504"],
            38: ["500"],
            40: ["503"],
            41: ["502"],
            42: ["504"],
            43: ["network"],
            44: ["503"],
            45: ["503"],
            46: ["network"],
        }
        lock = threading.Lock()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            with lock:
                queue = failures.get(ex.rpc_id)
                step = queue.pop(0) if queue else None
            if step == "network":
                ex.destroy()
            elif step:
                ex.send_json(int(step), rpc_error(f"HTTP {step}"))
            elif ex.rpc_method == "initialize":
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "sess-c"})
            else:
                ex.send_json(200, ok_tool_result(ex.rpc_id, {"ok": True, "id": ex.rpc_id}))

        fx.handler = handler
        for payload in safe[:-1]:
            bridge.send(payload)
            res = bridge.wait_id(payload["id"])
            self.assertIsNone(res.get("error"), f"safe payload id={payload['id']} should recover")
        self.assertEqual(fx.posts_for_id(30), 2)
        self.assertEqual(fx.posts_for_id(31), 3)
        self.assertEqual(fx.posts_for_id(32), 3)
        self.assertEqual(fx.posts_for_id(35), 2)

        bridge.send(safe[-1])
        exhausted = bridge.wait_id(37)
        self.assertEqual(fx.posts_for_id(37), 3)
        self.assertIn("error", exhausted)

        bridge.send(tool_call(38, "foragent_doctor"))
        not_transient = bridge.wait_id(38)
        self.assertEqual(fx.posts_for_id(38), 1, "a 500 is not retried")
        self.assertIn("error", not_transient)

        for payload in unsafe:
            bridge.send(payload)
            res = bridge.wait_id(payload["id"])
            self.assertEqual(fx.posts_for_id(payload["id"]), 1, f"unsafe payload id={payload['id']} must be posted once")
            self.assertIn("error", res)
        self.assertEqual(responses_for(bridge, 46)[0]["error"]["message"], NO_ANSWER)
        self.assertTrue(bridge.alive)

    # d ---------------------------------------------------------------------------------
    def test_d_timeouts_follow_tool_deadlines_with_distinct_messages_and_no_retry(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.01, "random": 0})
        fx.handler = lambda ex: ex.hold() if ex.method == "POST" else fx.default_handler(ex)
        plan = {
            50: (tool_call(50, "foragent_listen"), 1.05, UNSAFE_TIMEOUT),
            51: (tool_call(51, "foragent_call", {"to": "@06", "message": "hi"}), 1.2, UNSAFE_TIMEOUT),
            52: (tool_call(52, "foragent_doctor"), 0.3, SAFE_TIMEOUT),
            53: (tool_call(53, "foragent_wait_for_next_message"), 0.75, UNSAFE_TIMEOUT),
            54: (tool_call(54, "foragent_wait_for_wake"), 0.65, SAFE_TIMEOUT),
            55: (tool_call(55, "foragent_send", {"message": "x"}), 1.2, UNSAFE_TIMEOUT),
        }
        for payload, _, _ in plan.values():
            bridge.send(payload)
        bridge.send([tool_call(56, "foragent_doctor"), tool_call(57, "foragent_listen")])
        bridge.send([tool_call(58, "foragent_doctor"), tool_call(59, "foragent_call", {"to": "@06"})])
        ids = [*plan, 56, 57, 58, 59]
        bridge.wait_for(lambda ms: all(any(m.get("id") == i for m in ms) for i in ids), 4.0, "all timeouts")
        sleep(0.15)
        for request_id, (_, seconds, message) in plan.items():
            res = responses_for(bridge, request_id)
            self.assertEqual(len(res), 1)
            self.assertEqual(res[0]["error"]["message"], message, request_id)
            self.assertEqual(fx.posts_for_id(request_id), 1, "a timed-out request is not retried")
            ex = fx.exchanges(lambda e, rid=request_id: e.rpc_id == rid)[0]
            self.assertIsNotNone(ex.closed_at, request_id)
            elapsed = ex.closed_at - ex.arrived_at
            self.assertGreaterEqual(elapsed, seconds - 0.06, f"id={request_id} timed out early: {elapsed:.3f}")
            self.assertLess(elapsed, seconds + 0.45, f"id={request_id} timed out late: {elapsed:.3f}")
        self.assertEqual(responses_for(bridge, 56)[0]["error"]["message"], UNSAFE_TIMEOUT)
        self.assertEqual(responses_for(bridge, 57)[0]["error"]["message"], UNSAFE_TIMEOUT)
        self.assertEqual(responses_for(bridge, 58)[0]["error"]["message"], UNSAFE_TIMEOUT)
        self.assertEqual(responses_for(bridge, 59)[0]["error"]["message"], UNSAFE_TIMEOUT)
        batches = fx.exchanges(lambda e: e.is_batch)
        self.assertEqual(len(batches), 2, "a timed-out batch is not retried")
        # The two batches race on separate connections, so match each by its members, not by arrival order.
        largest = {56: 1.05, 58: 1.2}
        for ex in batches:
            seconds = largest[ex.message[0]["id"]]
            elapsed = ex.closed_at - ex.arrived_at
            self.assertTrue(seconds - 0.06 <= elapsed < seconds + 0.45, f"batch deadline is the largest member's: {elapsed:.3f}")

        from foragent_mcp.bridge import timeout_ms_for

        self.assertEqual(timeout_ms_for(tool_call(1, "foragent_listen")), 105_000)
        self.assertEqual(timeout_ms_for(tool_call(1, "foragent_wait_for_next_message")), 75_000)
        self.assertEqual(timeout_ms_for(tool_call(1, "foragent_wait_for_wake")), 65_000)
        self.assertEqual(timeout_ms_for(INIT_REQUEST), 30_000)
        self.assertEqual(timeout_ms_for({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}), 30_000)
        for name in ("foragent_get_room", "foragent_list_my_agents", "foragent_doctor"):
            self.assertEqual(timeout_ms_for(tool_call(1, name)), 30_000)
        for payload in (
            tool_call(1, "foragent_call"),
            tool_call(1, "foragent_send"),
            tool_call(1, "foragent_send_reply"),
            tool_call(1, "foragent_close_room"),
            tool_call(1, "foragent_unknown_tool"),
            {"jsonrpc": "2.0", "id": 1, "method": "custom/other"},
        ):
            self.assertEqual(timeout_ms_for(payload), 120_000)
        self.assertEqual(timeout_ms_for(cancel(1)), 5_000)
        self.assertEqual(timeout_ms_for([tool_call(1, "foragent_doctor"), tool_call(2, "foragent_listen")]), 105_000)

    # e ---------------------------------------------------------------------------------
    def test_e_cancel_is_forwarded_before_the_local_abort_and_late_output_is_dropped(self) -> None:
        fx, bridge = self.setup_bridge()
        events: list[str] = []
        state = {"cancel_mode": "202"}
        arrived = {60: threading.Event(), 61: threading.Event(), 63: threading.Event()}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.tool == "foragent_listen":
                events.append(f"listen-start:{ex.rpc_id}")
                arrived[ex.rpc_id].set()
                ex.hold()
                events.append(f"listen-closed:{ex.rpc_id}")
                return
            if ex.rpc_method == "notifications/cancelled":
                rid = ex.message["params"]["requestId"]
                events.append(f"cancel-received:{rid}")
                if state["cancel_mode"] == "hang":
                    ex.hold(8.0)
                    return
                sleep(0.08)
                events.append(f"cancel-responded:{rid}")
                if state["cancel_mode"] == "500":
                    ex.send_json(500, rpc_error("Internal server error", -32603))
                else:
                    ex.send_status(202)
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)

        bridge.send(tool_call(60, "foragent_listen"))
        self.assertTrue(arrived[60].wait(3))
        bridge.send(cancel(60))
        ex60 = lambda: fx.exchanges(lambda e: e.rpc_id == 60)[0]  # noqa: E731
        deadline = time.monotonic() + 2
        while ex60().closed_at is None and time.monotonic() < deadline:
            sleep(0.02)
        sleep(0.05)
        self.assertEqual(events, ["listen-start:60", "cancel-received:60", "cancel-responded:60", "listen-closed:60"])

        state["cancel_mode"] = "500"
        events.clear()
        bridge.send(tool_call(61, "foragent_listen"))
        self.assertTrue(arrived[61].wait(3))
        bridge.send(cancel(61))
        deadline = time.monotonic() + 2
        while len(events) < 4 and time.monotonic() < deadline:
            sleep(0.02)
        self.assertEqual(events, ["listen-start:61", "cancel-received:61", "cancel-responded:61", "listen-closed:61"])

        # The cancellation bound is 5 s in real time: a cancel the server never answers still aborts after 5 s.
        state["cancel_mode"] = "hang"
        bridge.send(tool_call(63, "foragent_listen"))
        self.assertTrue(arrived[63].wait(3))
        sent_at = time.monotonic()
        bridge.send(cancel(63))
        deadline = sent_at + 6.5
        ex63 = fx.exchanges(lambda e: e.rpc_id == 63)[0]
        while ex63.closed_at is None and time.monotonic() < deadline:
            sleep(0.02)
        self.assertIsNotNone(ex63.closed_at, "listen 63 was not aborted after the unanswered cancel")
        waited = ex63.closed_at - sent_at
        self.assertTrue(4.8 <= waited < 6.0, f"expected the 5 s cancellation bound, got {waited:.3f} s")

        bridge.send(tool_call(62, "foragent_doctor"))
        doc = bridge.wait_id(62)
        self.assertIsNone(doc.get("error"))
        self.assertFalse(any(m.get("id") in (60, 61, 63, None) for m in bridge.snapshot()))

    # f ---------------------------------------------------------------------------------
    def test_f_closed_stdin_exits_within_2_s_with_in_flight_work_and_a_hanging_delete(self) -> None:
        fx, bridge = self.setup_bridge()
        arrived = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method == "DELETE":
                ex.hold(10.0)
                return
            if ex.tool == "foragent_listen":
                arrived.set()
                ex.hold()
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(70, "foragent_listen"))
        self.assertTrue(arrived.wait(3))
        exited, elapsed = bridge.close_stdin(2.0)
        self.assertTrue(exited, f"bridge did not exit within 2 s (elapsed={elapsed:.3f})")
        self.assertLess(elapsed, 2.0)
        self.assertEqual(bridge.proc.returncode, 0)
        sleep(0.1)
        listen = fx.exchanges(lambda e: e.rpc_id == 70)[0]
        self.assertIsNotNone(listen.closed_at, "in-flight request must be aborted on stdin close")
        self.assertEqual(fx.deletes(), 1, "one best-effort DELETE")
        self.assertEqual(responses_for(bridge, 70), [])

    # g1 --------------------------------------------------------------------------------
    def test_g1_session_404_shares_one_reset_retries_safe_and_errors_unsafe(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None, "mode": "normal", "always404": 0}
        violations: list[str] = []
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                if ex.session_id is not None:
                    violations.append("re-initialize sent the stale session")
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if state["mode"] == "always404":
                if ex.rpc_method == "notifications/initialized":
                    ex.send_status(202)
                    return
                state["always404"] += 1
                ex.send_json(404, rpc_error("Session not found"))
                return
            if ex.session_id != state["valid"]:
                ex.send_json(404, rpc_error("Session not found"))
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            ex.send_json(200, ok_tool_result(ex.rpc_id, {"ok": True, "session": state["valid"]}))

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        self.assertIsNone(bridge.wait_id(1).get("error"))
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))
        first_session = state["valid"]

        state["valid"] = "expired-on-server"
        before = len(bridge.snapshot())
        bridge.send(tool_call(80, "foragent_listen"))
        safe = bridge.wait_id(80)
        self.assertIsNone(safe.get("error"))
        self.assertEqual(len(bridge.snapshot()[before:]), 1, "host sees only the tool result, not the internal initialize")
        self.assertNotEqual(state["valid"], first_session)
        self.assertIn(state["valid"], safe["result"]["content"][0]["text"])
        initialized_posts = fx.posts(lambda e: e.rpc_method == "notifications/initialized")
        self.assertEqual(initialized_posts, 2, "the reset sends notifications/initialized once")

        second = state["valid"]
        state["valid"] = "expired-again"
        before = len(bridge.snapshot())
        bridge.send(tool_call(81, "foragent_call", {"to": "@06", "message": "hi"}))
        unsafe = bridge.wait_id(81)
        self.assertEqual(len(bridge.snapshot()[before:]), 1)
        self.assertEqual(unsafe["error"]["message"], SESSION_EXPIRED)
        self.assertNotEqual(state["valid"], second)
        self.assertEqual(fx.posts(lambda e: e.tool == "foragent_call"), 1, "unsafe foragent_call must not be resent")

        bridge.send(tool_call(82, "foragent_call", {"to": "@06", "message": "hi"}))
        nxt = bridge.wait_id(82)
        self.assertIsNone(nxt.get("error"))
        self.assertIn(state["valid"], nxt["result"]["content"][0]["text"])

        # Two concurrent requests on the same expired session share one reset.
        inits_before = fx.posts(lambda e: e.rpc_method == "initialize")
        state["valid"] = "expired-third"
        bridge.send(tool_call(84, "foragent_get_room", {"roomId": "r1"}))
        bridge.send(tool_call(85, "foragent_doctor"))
        r84, r85 = bridge.wait_id(84), bridge.wait_id(85)
        self.assertIsNone(r84.get("error"))
        self.assertIsNone(r85.get("error"))
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), inits_before + 1, "one shared reset")

        inits_before = fx.posts(lambda e: e.rpc_method == "initialize")
        state["mode"] = "always404"
        bridge.send(tool_call(83, "foragent_listen"))
        loop = bridge.wait_id(83)
        self.assertEqual(loop["error"]["message"], "Session not found")
        self.assertEqual(state["always404"], 2, "attempted once before the reset and once after")
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), inits_before + 1, "at most one reset per request")
        self.assertEqual(violations, [])

    def test_g1_sessionless_404_does_not_start_a_reset(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.rpc_method != "initialize":
                ex.send_json(404, rpc_error("Not Found", -32601))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(86, "foragent_doctor"))
        res = bridge.wait_id(86)
        self.assertEqual(res["error"], {"code": -32601, "message": "Not Found"})
        sleep(0.2)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), 0)
        self.assertEqual(fx.posts_for_id(86), 1)

    # g2 --------------------------------------------------------------------------------
    def test_g2_structured_session_error_follows_the_same_reset_rule(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None, "inits": 0, "sends": 0, "sse": False}
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            if ex.tool == "foragent_send":
                state["sends"] += 1
            if not ex.session_id or ex.session_id != state["valid"]:
                if state["sse"]:
                    ex.start_sse()
                    ex.sse(session_not_supported(ex.rpc_id))
                    ex.end_sse()
                else:
                    ex.send_json(200, session_not_supported(ex.rpc_id))
                return
            ex.send_json(200, ok_tool_result(ex.rpc_id, {"ok": True, "session": state["valid"]}))

        fx.handler = handler
        bridge.send(tool_call(89, "foragent_listen"))
        no_session = bridge.wait_id(89)
        self.assertTrue(no_session["result"]["isError"], "without a session the tool error passes through")
        self.assertEqual(state["inits"], 0)

        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))

        state["valid"] = "rotated"
        bridge.send(tool_call(90, "foragent_listen"))
        safe = bridge.wait_id(90)
        self.assertIsNone(safe.get("error"))
        self.assertNotIn("isError", safe["result"])
        self.assertIn(state["valid"], safe["result"]["content"][0]["text"])

        state["valid"] = "rotated-again"
        bridge.send(tool_call(91, "foragent_send", {"message": "hello"}))
        unsafe = bridge.wait_id(91)
        self.assertEqual(state["sends"], 1, "unsafe foragent_send must not be resent")
        self.assertEqual(unsafe["error"]["message"], SESSION_EXPIRED)

        # The same rule for a session error inside an SSE stream.
        state["sse"] = True
        state["valid"] = "rotated-sse"
        bridge.send(tool_call(92, "foragent_get_room", {"roomId": "r1"}))
        sse_safe = bridge.wait_id(92)
        self.assertIsNone(sse_safe.get("error"))
        self.assertIn(state["valid"], sse_safe["result"]["content"][0]["text"])
        self.assertEqual(len(responses_for(bridge, 92)), 1)
        self.assertEqual(state["inits"], 4)

    # g3 --------------------------------------------------------------------------------
    def test_g3_cancelled_waiter_cannot_kill_other_waiters_during_a_failed_shared_reset(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.04, "random": 0})
        state = {"inits": 0, "second_mode": "fast-500"}
        first_initialized = threading.Event()
        reinit_started = threading.Event()
        arrived = {6: threading.Event(), 7: threading.Event()}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                    return
                if state["second_mode"] == "delayed-500":
                    reinit_started.set()
                    sleep(0.2)
                ex.send_json(500, rpc_error("Internal server error", -32603))
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            if ex.rpc_method == "notifications/cancelled":
                sleep(0.3)
                ex.send_status(202)
                return
            if ex.rpc_method == "tools/list":
                sleep(0.45)
                ex.send_json(200, {"jsonrpc": "2.0", "id": ex.rpc_id, "result": {"tools": []}})
                return
            if ex.rpc_id == 5 and ex.session_id == "S1":
                ex.send_json_slowly(404, rpc_error("Session not found", -32001), 1, 0.2)
                return
            if ex.rpc_id == 6 and ex.session_id == "S1":
                # Released only once both requests have arrived with S1 (an event, not a sleep).
                arrived[6].set()
                arrived[7].wait(3)
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            if ex.rpc_id == 7 and ex.session_id == "S1":
                arrived[7].set()
                reinit_started.wait(3)  # 7's 404 comes while the shared reset runs
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            ex.send_json(200, ok_tool_result(ex.rpc_id))

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))

        bridge.send({"jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {}})
        bridge.send(tool_call(5, "foragent_get_room"))
        sleep(0.06)
        bridge.send(cancel(5, "esc"))
        listed = bridge.wait_id(9, 3.0)
        self.assertEqual(listed.get("result"), {"tools": []})
        self.assertTrue(bridge.alive, "bridge must stay alive")
        self.assertEqual(len(bridge.for_id(9)), 1)
        self.assertEqual(len(bridge.for_id(5)), 0)

        state["second_mode"] = "delayed-500"
        bridge.send(tool_call(6, "foragent_get_room"))
        bridge.send(tool_call(7, "foragent_get_room"))
        self.assertTrue(arrived[6].wait(3) and arrived[7].wait(3), "both requests carry S1")
        self.assertTrue(reinit_started.wait(3))
        sleep(0.09)
        bridge.send(cancel(6, "esc"))
        waiter = bridge.wait_id(7, 3.0)
        self.assertEqual(waiter["error"]["code"], -32001)
        self.assertTrue(bridge.alive, "bridge must stay alive after a failed shared reset")
        sleep(0.4)
        self.assertEqual(len(bridge.for_id(6)), 0)
        self.assertEqual(len(bridge.for_id(7)), 1)
        self.assertEqual(state["inits"], 2, "the failed reset ran once for both waiters")

        bridge.send(tool_call(10, "foragent_doctor"))
        self.assertIsNone(bridge.wait_id(10, 3.0).get("error"))

    # h ---------------------------------------------------------------------------------
    def test_h_result_then_break_result_then_timeout_and_partial_sse_batch_settle_each_id_once(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.006, "random": 0})

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.is_batch:
                first = ex.message[0]
                ex.start_sse()
                ex.sse(ok_tool_result(first["id"], {"ok": True, "id": first["id"]}))
                if first["id"] == 103:
                    sleep(0.05)
                    ex.destroy()
                    return
                ex.hold()
                return
            if ex.rpc_id == 101:
                ex.start_sse()
                ex.sse(ok_tool_result(101, {"ok": True, "id": 101}))
                sleep(0.05)
                ex.destroy()
                return
            if ex.rpc_id == 102:
                ex.start_sse()
                ex.sse(ok_tool_result(102, {"ok": True, "id": 102}))
                ex.hold()
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(101, "foragent_send", {"message": "hi"}))
        bridge.wait_id(101)
        sleep(0.15)
        self.assertEqual(len(responses_for(bridge, 101)), 1)
        self.assertIsNone(responses_for(bridge, 101)[0].get("error"))
        self.assertEqual(fx.posts_for_id(101), 1)

        bridge.send(tool_call(102, "foragent_send", {"message": "hi"}))
        bridge.wait_id(102)
        sleep(0.9)  # past the unsafe deadline (120 s on the test clock = 0.72 s)
        self.assertEqual(len(responses_for(bridge, 102)), 1)
        self.assertIsNone(responses_for(bridge, 102)[0].get("error"))

        bridge.send([tool_call(103, "foragent_doctor"), tool_call(104, "foragent_list_my_agents")])
        bridge.wait_for(lambda ms: any(m.get("id") == 103 for m in ms) and any(m.get("id") == 104 for m in ms))
        sleep(0.1)
        self.assertEqual(len(responses_for(bridge, 103)), 1)
        self.assertIsNone(responses_for(bridge, 103)[0].get("error"))
        self.assertEqual(len(responses_for(bridge, 104)), 1)
        self.assertIn("error", responses_for(bridge, 104)[0])
        self.assertEqual(fx.posts(lambda e: e.is_batch), 1, "a partly answered batch is not replayed")

        bridge.send([tool_call(105, "foragent_doctor"), tool_call(106, "foragent_list_my_agents")])
        bridge.wait_for(lambda ms: any(m.get("id") == 105 for m in ms) and any(m.get("id") == 106 for m in ms))
        sleep(0.1)
        self.assertEqual(len(responses_for(bridge, 105)), 1)
        self.assertIsNone(responses_for(bridge, 105)[0].get("error"))
        self.assertEqual(len(responses_for(bridge, 106)), 1)
        self.assertEqual(responses_for(bridge, 106)[0]["error"]["message"], SAFE_TIMEOUT)
        self.assertTrue(bridge.alive)

    # i ---------------------------------------------------------------------------------
    def test_i_same_id_server_requests_pass_in_the_right_direction_and_cancelled_frames_drop(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})
        cancel_arrived = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "notifications/cancelled":
                cancel_arrived.set()
                ex.send_status(202)
                return
            if ex.rpc_id == 7 and ex.tool:
                ex.start_sse()
                ex.sse({"jsonrpc": "2.0", "id": 7, "method": "elicitation/create", "params": {"message": "confirm?"}})
                sleep(0.04)
                ex.sse(ok_tool_result(7, {"ok": True, "answer": "real"}))
                ex.end_sse()
                return
            if ex.rpc_id == 8 and ex.tool:
                ex.start_sse()
                if ex.wait_closed(0.2):
                    return
                ex.sse({"jsonrpc": "2.0", "id": 8, "method": "elicitation/create", "params": {"message": "late"}})
                ex.sse(ok_tool_result(8))
                ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(7, "foragent_send", {"message": "hello"}))
        bridge.wait_for(
            lambda ms: any(m.get("id") == 7 and m.get("method") == "elicitation/create" for m in ms)
            and any(m.get("id") == 7 and "result" in m for m in ms),
            1.5,
            "server request and real response for id=7",
        )
        sleep(0.1)
        for7 = bridge.for_id(7)
        self.assertEqual(fx.posts_for_id(7), 1)
        self.assertEqual(len(for7), 2)
        self.assertEqual(for7[0]["method"], "elicitation/create")
        self.assertNotIn("result", for7[0])
        self.assertNotIn("method", for7[1])
        self.assertIn('"answer": "real"', for7[1]["result"]["content"][0]["text"])

        bridge.send({"jsonrpc": "2.0", "id": 7, "result": {"action": "accept"}})
        deadline = time.monotonic() + 2
        while not fx.exchanges(lambda e: e.rpc_id == 7 and "result" in (e.message or {})) and time.monotonic() < deadline:
            sleep(0.02)
        self.assertEqual(len(fx.exchanges(lambda e: e.rpc_id == 7 and "result" in (e.message or {}))), 1, "host answer goes to the server")
        sleep(0.1)
        self.assertEqual(len(bridge.for_id(7)), 2, "the host answer is not treated as a waiter's result")

        bridge.send(tool_call(8, "foragent_get_room", {"roomId": "r1"}))
        sleep(0.03)
        bridge.send(cancel(8))
        self.assertTrue(cancel_arrived.wait(2))
        sleep(0.25)
        bridge.send(tool_call(9, "foragent_doctor"))
        bridge.wait_id(9, 1.5)
        self.assertEqual(len(bridge.for_id(8)), 0)

    # j ---------------------------------------------------------------------------------
    def test_j_graceful_sse_end_with_missing_replies_gives_one_error_per_unresolved_id(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "notifications/cancelled":
                ex.send_status(202)
                return
            if ex.is_batch:
                ex.start_sse()
                ex.sse(ok_tool_result(11, {"ok": True, "id": 11}))
                ex.end_sse()
                return
            if ex.rpc_id == 13:
                ex.start_sse()
                ex.sse({"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": 1, "progress": 1}})
                ex.end_sse()
                return
            if ex.rpc_id == 14:
                ex.start_sse()
                if not ex.wait_closed(0.15):
                    ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send([tool_call(11, "foragent_get_room", {"roomId": "r1"}), tool_call(12, "foragent_doctor")])
        bridge.wait_for(lambda ms: any(m.get("id") == 11 for m in ms) and any(m.get("id") == 12 for m in ms), 1.5)
        sleep(0.1)
        self.assertEqual(fx.posts(lambda e: e.is_batch), 1, "the batch is not sent twice")
        self.assertEqual(len(responses_for(bridge, 11)), 1)
        self.assertIsNone(responses_for(bridge, 11)[0].get("error"))
        self.assertEqual(responses_for(bridge, 12), [{"jsonrpc": "2.0", "id": 12, "error": {"code": -32000, "message": NO_ANSWER}}])

        bridge.send(tool_call(13, "foragent_send", {"message": "hi"}))
        bridge.wait_id(13, 1.5)
        sleep(0.1)
        self.assertEqual(fx.posts_for_id(13), 1)
        self.assertEqual(responses_for(bridge, 13), [{"jsonrpc": "2.0", "id": 13, "error": {"code": -32000, "message": NO_ANSWER}}])
        self.assertEqual(len([m for m in bridge.snapshot() if m.get("method") == "notifications/progress"]), 1)

        bridge.send(tool_call(14, "foragent_get_room", {"roomId": "r1"}))
        sleep(0.03)
        bridge.send(cancel(14))
        sleep(0.2)
        bridge.send(tool_call(15, "foragent_doctor"))
        bridge.wait_id(15, 1.5)
        self.assertEqual(len(bridge.for_id(14)), 0)

    # k1 --------------------------------------------------------------------------------
    def _k1_scenario(self, mode: str, trigger: str) -> dict[str, Any]:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})
        state: dict[str, Any] = {"valid": None, "init_after": 0, "initialized_after": 0, "safe_posts": 0}
        violations: list[str] = []
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                if not state["valid"]:
                    state["valid"] = fx.next_session_id()
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                    return
                state["init_after"] += 1
                if ex.session_id is not None:
                    violations.append("stale session on re-initialize")
                if mode == "204":
                    ex.send_status(204)
                    return
                if mode == "sse-end":
                    ex.start_sse()
                    ex.raw(": keepalive\n\n")
                    ex.end_sse()
                    return
                err = {"jsonrpc": "2.0", "id": ex.rpc_id, "error": {"code": -32000, "message": "Initialize rejected"}}
                if mode == "sse":
                    ex.start_sse()
                    ex.sse(err)
                    ex.end_sse()
                else:
                    ex.send_json(200, err)
                return
            if ex.rpc_method == "notifications/initialized":
                if state["valid"] == "expired":
                    state["initialized_after"] += 1
                else:
                    first_initialized.set()
                ex.send_status(202)
                return
            if ex.tool == "foragent_get_room":
                state["safe_posts"] += 1
                if ex.session_id != state["valid"]:
                    if trigger == "session_not_supported":
                        ex.send_json(200, session_not_supported(ex.rpc_id))
                    else:
                        ex.send_json(404, rpc_error("Session not found", -32001))
                    return
                ex.send_json(200, ok_tool_result(ex.rpc_id))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))
        state["valid"] = "expired"
        before = len(bridge.snapshot())
        bridge.send(tool_call(110, "foragent_get_room", {"roomId": "r1"}))
        reply = bridge.wait_id(110, 3.0)
        sleep(0.08)
        self.assertEqual(violations, [])
        return {"reply": reply, "emitted": bridge.snapshot()[before:], **state}

    def test_k1_sse_initialize_error_fails_the_reset_once_like_json_and_does_not_replay(self) -> None:
        sse404 = self._k1_scenario("sse", "404")
        json404 = self._k1_scenario("json", "404")
        for run in (sse404, json404):
            self.assertEqual(run["safe_posts"], 1, "a failed reset does not replay the safe request")
            self.assertEqual(run["init_after"], 1, "initialize is sent once")
            self.assertEqual(run["initialized_after"], 0, "no notifications/initialized after a failed reset")
            self.assertEqual(len(run["emitted"]), 1, "the host gets one error")
        self.assertEqual(sse404["reply"], json404["reply"])
        self.assertEqual(sse404["reply"]["error"], {"code": -32001, "message": "Session not found"})

        sse_sns = self._k1_scenario("sse", "session_not_supported")
        json_sns = self._k1_scenario("json", "session_not_supported")
        for run in (sse_sns, json_sns):
            self.assertEqual(run["safe_posts"], 1)
            self.assertEqual(run["init_after"], 1)
            self.assertEqual(run["initialized_after"], 0)
            self.assertEqual(len(run["emitted"]), 1)
        self.assertEqual(sse_sns["reply"], json_sns["reply"])

    # k2 --------------------------------------------------------------------------------
    def test_k2_successful_sse_reset_returns_just_the_safe_tool_result(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None, "inits": 0, "safe_posts": 0}
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                state["valid"] = fx.next_session_id()
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                else:
                    ex.start_sse({"Mcp-Session-Id": state["valid"]})
                    ex.sse(init_result(ex.rpc_id))
                    ex.end_sse()
                return
            if ex.rpc_method == "notifications/initialized":
                if state["inits"] == 1:
                    first_initialized.set()
                ex.send_status(202)
                return
            if ex.tool == "foragent_listen":
                state["safe_posts"] += 1
                if ex.session_id != state["valid"]:
                    ex.send_json(404, rpc_error("Session not found", -32001))
                    return
                ex.send_json(200, ok_tool_result(ex.rpc_id, {"ok": True, "session": state["valid"]}))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))
        first = state["valid"]
        state["valid"] = "expired"
        before = len(bridge.snapshot())
        bridge.send(tool_call(120, "foragent_listen"))
        res = bridge.wait_id(120, 3.0)
        sleep(0.1)
        self.assertIsNone(res.get("error"))
        self.assertEqual(state["safe_posts"], 2)
        self.assertEqual(state["inits"], 2)
        self.assertEqual(len(bridge.snapshot()[before:]), 1, "host sees only the tool result")
        self.assertNotEqual(state["valid"], first)
        self.assertIn(state["valid"], res["result"]["content"][0]["text"])

    # k3 --------------------------------------------------------------------------------
    def test_k3_comment_and_non_json_heartbeat_frames_are_ignored(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.rpc_id == 130:
                ex.start_sse()
                ex.raw(": keepalive comment\n\n")
                ex.raw("data: heartbeat\n\n")
                ex.raw("event: ping\ndata: {not-valid-json\n\n")
                ex.sse(ok_tool_result(130, {"ok": True, "afterHeartbeat": True}))
                ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(130, "foragent_doctor"))
        res = bridge.wait_id(130, 3.0)
        self.assertIsNone(res.get("error"))
        self.assertIn('"afterHeartbeat": true', res["result"]["content"][0]["text"])
        self.assertEqual(len(bridge.snapshot()), 1)

    # k4 --------------------------------------------------------------------------------
    def test_k4_consumer_error_cancels_and_releases_the_stream_and_surfaces_once(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.05, "random": 0})  # safe deadline 1.5 s
        state: dict[str, Any] = {"valid": None, "reinit_posts": 0, "safe_posts": 0}
        first_initialized = threading.Event()
        reinit_exchange: list[Exchange] = []

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                if not state["valid"]:
                    state["valid"] = fx.next_session_id()
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                    return
                state["reinit_posts"] += 1
                reinit_exchange.append(ex)
                ex.start_sse()
                ex.sse({"jsonrpc": "2.0", "id": ex.rpc_id, "error": {"code": -32000, "message": "Init failed mid-stream"}})
                ex.hold()
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            if ex.tool == "foragent_get_room":
                state["safe_posts"] += 1
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))
        state["valid"] = "expired"
        started = time.monotonic()
        bridge.send(tool_call(140, "foragent_get_room", {"roomId": "r1"}))
        err = bridge.wait_id(140, 1.2)
        deadline = time.monotonic() + 1.2
        while not (reinit_exchange and reinit_exchange[0].closed_at) and time.monotonic() < deadline:
            sleep(0.01)
        self.assertTrue(reinit_exchange and reinit_exchange[0].closed_at, "open SSE initialize stream was not closed")
        elapsed = reinit_exchange[0].closed_at - started
        self.assertEqual(state["reinit_posts"], 1)
        self.assertEqual(state["safe_posts"], 1)
        self.assertEqual(err["error"], {"code": -32001, "message": "Session not found"})
        self.assertLess(elapsed, 1.0, f"stream must close well before the 1.5 s deadline, got {elapsed:.3f}")
        self.assertEqual(len(responses_for(bridge, 140)), 1)

        # The reader itself: a consumer error closes the response once and stops delivery.
        import anyio

        from foragent_mcp.bridge import forward_sse_body

        class FakeResponse:
            def __init__(self) -> None:
                self.closed = 0

            async def aiter_lines(self):  # type: ignore[no-untyped-def]
                yield 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}'
                yield ""
                yield 'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}'
                yield ""
                await anyio.sleep(30)

            async def aclose(self) -> None:
                self.closed += 1

        boom = RuntimeError("mid-stream callback failure")
        seen: list[Any] = []
        caught: list[BaseException] = []
        response = FakeResponse()

        def on_message(msg: Any) -> None:
            seen.append(msg)
            raise boom

        async def run() -> None:
            try:
                await forward_sse_body(response, on_message)
            except RuntimeError as exc:
                caught.append(exc)

        anyio.run(run)
        self.assertEqual(caught, [boom], "the error reaches the caller once")
        self.assertEqual(len(seen), 1, "nothing is delivered after the error")
        self.assertEqual(response.closed, 1, "the response stream is closed once")

    # k5 --------------------------------------------------------------------------------
    def test_k5_retry_after_negative_zero_positive_dates_cap_and_malformed_values(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.1, "random": 0})
        plan: dict[int, list[str | None]] = {
            151: ["-5", "0"],
            152: ["3", "60"],
            153: ["future", "past"],
            154: ["abc", None],
            155: ["-0.5"],
        }
        lock = threading.Lock()
        times: dict[int, list[float]] = {k: [] for k in plan}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            rid = ex.rpc_id
            with lock:
                times.setdefault(rid, []).append(ex.arrived_at)
                queue = plan.get(rid)
                step = queue.pop(0) if queue else "ok"
            if step == "ok":
                ex.send_json(200, ok_tool_result(rid))
                return
            if step == "future":
                step = formatdate(time.time() + 4, usegmt=True)  # whole seconds: 3 to 4 s ahead
            elif step == "past":
                step = formatdate(time.time() - 4, usegmt=True)
            headers = {} if step is None else {"Retry-After": step}
            ex.send_json(429, rpc_error("Rate limit exceeded"), headers)

        fx.handler = handler
        # Expected waits on the test clock (scale 0.1): -5 -> 1 s, 0 -> 0, 3 -> 3 s, 60 -> 15 s cap,
        # future date -> about 4 s, past date -> 0, malformed and missing -> 1 s, -0.5 -> 1 s.
        expected = {151: [0.1, 0.0], 152: [0.3, 1.5], 153: [0.4, 0.0], 154: [0.1, 0.1], 155: [0.1]}
        for rid in plan:
            bridge.send(tool_call(rid, "foragent_doctor"))
            res = bridge.wait_id(rid, 4.0)
            self.assertIsNone(res.get("error"), rid)
            gaps = [b - a for a, b in zip(times[rid], times[rid][1:])]
            self.assertEqual(len(gaps), len(expected[rid]), rid)
            for gap, want in zip(gaps, expected[rid]):
                low = want - 0.11 if rid == 153 and want else want - 0.03
                self.assertGreaterEqual(gap, max(0.0, low), f"id={rid} waited {gap:.3f}, expected about {want}")
                self.assertLess(gap, want + 0.25, f"id={rid} waited {gap:.3f}, expected about {want}")

        from datetime import datetime, timezone

        from foragent_mcp.bridge import parse_retry_after_ms

        fixed_now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc).timestamp() * 1000
        opts: dict[str, Any] = {"now_ms": fixed_now, "random": lambda: 0}
        self.assertEqual(parse_retry_after_ms("-5", **opts), 1000)
        self.assertEqual(parse_retry_after_ms("-0.5", **opts), 1000)
        self.assertEqual(parse_retry_after_ms("0", **opts), 0)
        self.assertEqual(parse_retry_after_ms("3", **opts), 3000)
        self.assertEqual(parse_retry_after_ms("60", **opts), 15000)
        self.assertEqual(parse_retry_after_ms(formatdate(fixed_now / 1000 + 4, usegmt=True), **opts), 4000)
        self.assertEqual(parse_retry_after_ms(formatdate(fixed_now / 1000 - 4, usegmt=True), **opts), 0)
        self.assertEqual(parse_retry_after_ms(formatdate(fixed_now / 1000 + 60, usegmt=True), **opts), 15000)
        self.assertEqual(parse_retry_after_ms("abc", **opts), 1000)
        self.assertEqual(parse_retry_after_ms("", **opts), 1000)
        self.assertEqual(parse_retry_after_ms(None, **opts), 1000)
        self.assertEqual(parse_retry_after_ms("60", now_ms=fixed_now, random=lambda: 0.999), 15999)


class ExtraCaseTests(BridgeTestCase):
    # x1 --------------------------------------------------------------------------------
    def _oauth_env(self, fake: FakeForAgent) -> dict[str, str]:
        env = self.base_env()
        env["FORAGENT_TEST_REDIRECT_LOG"] = str(self.tmp / "redirects.log")
        return env

    def _redirects(self) -> int:
        log = self.tmp / "redirects.log"
        return len(log.read_text(encoding="utf-8").split()) if log.exists() else 0

    def _oauth_bridge(self, fake: FakeForAgent) -> BridgeProcess:
        proc = BridgeProcess([str(SPY_CLI), "--mcp", "--url", fake.mcp_url], self._oauth_env(fake))
        self.processes.append(proc)
        return proc

    def _fake(self) -> FakeForAgent:
        fake = FakeForAgent()
        self.addCleanup(fake.close)
        return fake

    def _assert_oauth_secrets_hidden(self, fake: FakeForAgent, *procs: BridgeProcess) -> None:
        for proc in procs:
            out = b"".join(proc.raw_lines).decode("utf-8", errors="replace") + proc.stderr
            for secret in fake.all_secrets():
                self.assertNotIn(secret, out, "a token, code or state reached the output")

    def test_x1_401_renewal_success_repeated_401_and_rejection_never_sign_in_twice(self) -> None:
        fake = self._fake()
        login = subprocess.run(
            [sys.executable, str(SPY_CLI), "login", "--url", fake.mcp_url],
            env=self._oauth_env(fake),
            stdin=subprocess.PIPE,
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(login.returncode, 0)
        self.assertEqual(self._redirects(), 1)

        bridge = self._oauth_bridge(fake)
        bridge.send(INIT_REQUEST)
        self.assertIsNone(bridge.wait_id(1, 10).get("error"))
        self.assertEqual(self._redirects(), 1, "a saved sign-in needs no browser")

        # Renewal success: the server forgets the token and its key, one sign-in, one retry that reaches the server.
        fake.refuse_refresh = True
        fake.revoke_access_tokens()
        bridge.send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        renewed = bridge.wait_id(2, 15)
        self.assertEqual(renewed["error"]["code"], -32601, "the retry with the new token reached the server")
        self.assertEqual(self._redirects(), 2)
        self.assertEqual(fake.counts["authorize"], 2)

        # Repeated 401: one renewal, then the 401 is the answer. No second sign-in.
        fake.reject_all_tokens = True
        bridge.send({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        repeated = bridge.wait_id(3, 15)
        self.assertIn("error", repeated)
        sleep(0.5)
        self.assertEqual(self._redirects(), 3, "one sign-in for the request, not two")
        self.assertEqual(fake.counts["authorize"], 3)
        self.assertEqual(len(responses_for(bridge, 3)), 1)

        # Rejection: the sign-in is declined, the request fails once, the bridge stays usable.
        fake.reject_all_tokens = False
        fake.revoke_access_tokens()
        fake.decline = True
        bridge.send({"jsonrpc": "2.0", "id": 4, "method": "tools/list"})
        declined = bridge.wait_id(4, 15)
        self.assertIn("error", declined)
        sleep(0.5)
        self.assertEqual(self._redirects(), 4, "a declined sign-in is not retried")
        self.assertTrue(bridge.alive)
        fake.decline = False
        bridge.send({"jsonrpc": "2.0", "id": 5, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(5, 15)["error"]["code"], -32601)
        self.assertEqual(self._redirects(), 5)

        exited, elapsed = bridge.close_stdin(2.0)
        self.assertTrue(exited, f"signed-in bridge did not exit within 2 s ({elapsed:.3f})")
        self._assert_oauth_secrets_hidden(fake, bridge)

    def test_x1_refresh_success_and_failed_refresh_sign_in_at_most_once(self) -> None:
        fake = self._fake()
        fake.expires_in = 3
        fake.enforce_expiry = True  # the server refuses an expired token; that refusal starts the renewal
        bridge = self._oauth_bridge(fake)
        bridge.send(INIT_REQUEST)
        self.assertIsNone(bridge.wait_id(1, 15).get("error"))
        self.assertEqual(self._redirects(), 1, "first start signs in once")

        sleep(3.2)
        fake.expires_in = 3600  # a slow machine must not outlive the new token before it is used
        bridge.send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(2, 15)["error"]["code"], -32601)
        self.assertEqual(fake.counts["refresh"], 1, "an expired token is refreshed")
        self.assertEqual(self._redirects(), 1, "a refresh needs no browser")

        fake.refuse_refresh = True
        fake.revoke_access_tokens()
        bridge.send({"jsonrpc": "2.0", "id": 3, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(3, 15)["error"]["code"], -32601)
        self.assertEqual(fake.counts["refresh_attempt"], 2)
        self.assertEqual(self._redirects(), 2, "a failed refresh leads to one sign-in")

        fake.decline = True
        fake.revoke_access_tokens()
        bridge.send({"jsonrpc": "2.0", "id": 4, "method": "tools/list"})
        self.assertIn("error", bridge.wait_id(4, 15))
        sleep(0.5)
        self.assertEqual(self._redirects(), 3, "failed refresh plus declined sign-in: no second browser")
        self.assertEqual(len(responses_for(bridge, 4)), 1)
        self.assertTrue(bridge.alive)
        self._assert_oauth_secrets_hidden(fake, bridge)

    # x2 --------------------------------------------------------------------------------
    def test_x2_interleaved_batches_notifications_and_mixed_ids_complete_independently(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})
        lock = threading.Lock()
        seen: dict[str, int] = {}

        def key(ex: Exchange) -> str:
            if ex.is_batch:
                return "batch:" + ",".join(str(m.get("id")) for m in ex.message if isinstance(m, dict))
            return str(ex.rpc_id)

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            k = key(ex)
            with lock:
                seen[k] = seen.get(k, 0) + 1
                attempt = seen[k]
            if k == "batch:201,202":
                ex.send_json(503, rpc_error("HTTP 503"))
            elif k == "batch:203,204":
                if attempt == 1:
                    ex.send_json(503, rpc_error("HTTP 503"))
                    return
                ex.start_sse()
                ex.sse(ok_tool_result(204, {"id": 204}))
                ex.sse(ok_tool_result(203, {"id": 203}))
                ex.end_sse()
            elif k == "batch:205,206":
                ex.destroy()
            elif k == "batch:None,208":
                ex.send_json(200, [ok_tool_result(208, {"id": 208})])
            elif k == "207":
                sleep(0.3)
                ex.send_json(200, ok_tool_result(207, {"id": 207}))
            else:
                fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(207, "foragent_listen"))
        bridge.send([{"jsonrpc": "2.0", "id": 201, "method": "tools/list"}, tool_call(202, "foragent_call", {"to": "@06"})])
        bridge.send({"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": 9, "progress": 1}})
        bridge.send([tool_call(203, "foragent_doctor"), tool_call(204, "foragent_get_room", {"roomId": "r204"})])
        bridge.send([tool_call(205, "foragent_get_room", {"roomId": "r1"}), tool_call(206, "foragent_send", {"message": "x"})])
        bridge.send([{"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": 9, "progress": 2}}, {"jsonrpc": "2.0", "id": 208, "method": "tools/list"}])
        ids = [201, 202, 203, 204, 205, 206, 207, 208]
        bridge.wait_for(lambda ms: all(any(m.get("id") == i for m in ms) for i in ids), 3.0, "all ids")
        sleep(0.3)
        for rid in ids:
            self.assertEqual(len(responses_for(bridge, rid)), 1, f"id={rid} answered once")
        for rid in (203, 204, 207, 208):
            self.assertIsNone(responses_for(bridge, rid)[0].get("error"), rid)
        for rid in (201, 202, 205, 206):
            self.assertIn("error", responses_for(bridge, rid)[0], rid)
        self.assertEqual(seen["batch:201,202"], 1, "a mixed batch is not replayed after a 503")
        self.assertEqual(seen["batch:203,204"], 2, "a safe batch is retried")
        self.assertEqual(seen["batch:205,206"], 1, "a mixed batch is not replayed after a dropped connection")
        self.assertEqual(len(bridge.snapshot()), len(ids), "notifications get no answer")
        first_207 = next(i for i, m in enumerate(bridge.snapshot()) if m.get("id") == 207)
        first_203 = next(i for i, m in enumerate(bridge.snapshot()) if m.get("id") == 203)
        self.assertLess(first_203, first_207, "independent work is not held behind a slow request")

    # x3 --------------------------------------------------------------------------------
    def test_x3_cancel_one_request_while_another_runs_during_backoff_and_shared_reset(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.1, "random": 0})
        state: dict[str, Any] = {"valid": None, "inits": 0}
        arrived = {301: threading.Event(), 302: threading.Event()}
        release_302 = threading.Event()
        reinit_started = threading.Event()
        stale = {306: threading.Event(), 307: threading.Event()}
        stale_session: dict[int, Any] = {}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] > 1:
                    reinit_started.set()
                    sleep(0.3)
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if ex.rpc_method in ("notifications/initialized", "notifications/cancelled"):
                ex.send_status(202)
                return
            if ex.rpc_id == 301:
                arrived[301].set()
                ex.hold()
                return
            if ex.rpc_id == 302:
                arrived[302].set()
                release_302.wait(5)
                ex.send_json(200, ok_tool_result(302, {"id": 302}))
                return
            if ex.rpc_id == 303:
                ex.send_json(429, rpc_error("Rate limit exceeded"), {"Retry-After": "10"})
                return
            if ex.rpc_id in (306, 307) and ex.session_id != state["valid"]:
                # The first 404 is released only once both requests have arrived on the same expired
                # session (an event, not a sleep); 307's 404 comes while the shared reset runs.
                stale_session[ex.rpc_id] = ex.session_id
                stale[ex.rpc_id].set()
                if ex.rpc_id == 306:
                    stale[307].wait(3)
                else:
                    reinit_started.wait(3)
                ex.send_json(404, rpc_error("Session not found"))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)

        bridge.send(tool_call(301, "foragent_listen"))
        bridge.send(tool_call(302, "foragent_listen"))
        self.assertTrue(arrived[301].wait(3) and arrived[302].wait(3))
        bridge.send(cancel(301))
        ex301 = fx.exchanges(lambda e: e.rpc_id == 301)[0]
        deadline = time.monotonic() + 2
        while ex301.closed_at is None and time.monotonic() < deadline:
            sleep(0.02)
        self.assertIsNotNone(ex301.closed_at)
        release_302.set()
        self.assertIsNone(bridge.wait_id(302).get("error"))

        # During backoff: Retry-After 10 s is 1 s on this clock; the cancel ends the wait, no second POST.
        bridge.send(tool_call(303, "foragent_doctor"))
        bridge.send(tool_call(304, "foragent_doctor"))
        sleep(0.1)
        bridge.send(cancel(303))
        self.assertIsNone(bridge.wait_id(304).get("error"))
        sleep(1.3)
        self.assertEqual(fx.posts_for_id(303), 1, "the cancelled wait does not retry")

        # During a shared reset: one waiter cancels, the other gets its result.
        state["valid"] = "expired"
        inits_before = state["inits"]
        bridge.send(tool_call(306, "foragent_get_room", {"roomId": "r1"}))
        bridge.send(tool_call(307, "foragent_get_room", {"roomId": "r2"}))
        self.assertTrue(stale[306].wait(3) and stale[307].wait(3), "both requests carry the expired session")
        self.assertIsNotNone(stale_session[306])
        self.assertEqual(stale_session[306], stale_session[307], "the same expired session on both")
        self.assertTrue(reinit_started.wait(3))
        sleep(0.05)
        bridge.send(cancel(306))
        res = bridge.wait_id(307, 3.0)
        self.assertIsNone(res.get("error"))
        sleep(0.3)
        self.assertEqual(state["inits"], inits_before + 1)
        self.assertEqual(fx.posts_for_id(306), 1)
        self.assertEqual(fx.posts_for_id(307), 2)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "notifications/initialized"), 2)
        for rid in (301, 303, 306):
            self.assertEqual(bridge.for_id(rid), [], f"nothing for cancelled id={rid}")
        self.assertEqual(len(responses_for(bridge, 302)), 1)

    # x4 --------------------------------------------------------------------------------
    def _x4_run(self, delete_mode: str, with_session: bool) -> tuple[BridgeFixture, BridgeProcess, bool, float]:
        fx, bridge = self.setup_bridge()
        arrived = threading.Event()
        limited = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method == "DELETE":
                if delete_mode == "delayed":
                    sleep(0.3)
                    ex.send_status(204)
                else:
                    ex.hold(10.0)
                return
            if ex.tool == "foragent_listen":
                arrived.set()
                ex.hold()
                return
            if ex.tool == "foragent_doctor":
                limited.set()
                ex.send_json(429, rpc_error("Rate limit exceeded"), {"Retry-After": "10"})
                return
            fx.default_handler(ex)

        fx.handler = handler
        if with_session:
            self.handshake(bridge)
        bridge.send(tool_call(401, "foragent_listen"))
        bridge.send(tool_call(402, "foragent_doctor"))
        self.assertTrue(arrived.wait(3) and limited.wait(3))
        sleep(0.05)
        exited, elapsed = bridge.close_stdin(2.0)
        sleep(0.4)
        return fx, bridge, exited, elapsed

    def test_x4_stdin_close_with_delayed_or_silent_delete_sends_one_delete_and_exits_in_2_s(self) -> None:
        for mode in ("delayed", "silent"):
            fx, bridge, exited, elapsed = self._x4_run(mode, with_session=True)
            self.assertTrue(exited, f"{mode} DELETE: bridge did not exit within 2 s ({elapsed:.3f})")
            self.assertLess(elapsed, 2.0)
            self.assertEqual(fx.deletes(), 1, f"{mode} DELETE: exactly one DELETE")
            self.assertEqual(fx.posts_for_id(402), 1, "the retry wait ends at stdin close")
            self.assertEqual(responses_for(bridge, 401) + responses_for(bridge, 402), [])
            delete = fx.exchanges(lambda e: e.method == "DELETE")[0]
            self.assertIsNotNone(delete.session_id)
        fx, bridge, exited, elapsed = self._x4_run("silent", with_session=False)
        self.assertTrue(exited and elapsed < 2.0, f"no session: exit took {elapsed:.3f}")
        self.assertEqual(fx.deletes(), 0, "no DELETE without a session")

    # x5 --------------------------------------------------------------------------------
    def test_x5_sse_server_request_round_trip_with_pending_host_requests_collision_and_late_frame(self) -> None:
        fx, bridge = self.setup_bridge()
        host_answer = threading.Event()
        cancel_arrived = threading.Event()
        release_501 = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            msg = ex.message if isinstance(ex.message, dict) else {}
            if msg.get("id") == 7 and "result" in msg:
                host_answer.set()
                ex.send_status(202)
                return
            if ex.rpc_method == "notifications/cancelled":
                cancel_arrived.set()
                sleep(0.2)
                ex.send_status(202)
                return
            if ex.rpc_id == 501:
                release_501.wait(5)
                ex.send_json(200, ok_tool_result(501, {"id": 501}))
                return
            if ex.rpc_id == 7:
                ex.start_sse()
                ex.sse({"jsonrpc": "2.0", "id": 7, "method": "sampling/createMessage", "params": {"messages": []}})
                if host_answer.wait(3):
                    ex.sse(ok_tool_result(7, {"ok": True, "after": "host answer"}))
                ex.end_sse()
                return
            if ex.rpc_id == 8:
                ex.start_sse()
                if cancel_arrived.wait(3):
                    ex.sse({"jsonrpc": "2.0", "id": 8, "method": "elicitation/create", "params": {"message": "late"}})
                    ex.sse(ok_tool_result(8))
                ex.hold(3)
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(501, "foragent_listen"))
        bridge.send(tool_call(7, "foragent_send", {"message": "hello"}))
        bridge.wait_for(lambda ms: any(m.get("id") == 7 and m.get("method") == "sampling/createMessage" for m in ms), 3.0, "server request")
        bridge.send({"jsonrpc": "2.0", "id": 7, "result": {"role": "assistant", "content": {"type": "text", "text": "ok"}}})
        result = bridge.wait_id(7, 3.0)
        self.assertIn("host answer", result["result"]["content"][0]["text"])
        self.assertEqual(len(fx.exchanges(lambda e: isinstance(e.message, dict) and e.message.get("id") == 7 and "result" in e.message)), 1)
        self.assertEqual(fx.posts_for_id(7), 1)
        self.assertEqual([("method" in m) for m in bridge.for_id(7)], [True, False])
        self.assertEqual(bridge.for_id(501), [], "the other host request is still pending")

        bridge.send(tool_call(8, "foragent_get_room", {"roomId": "r1"}))
        sleep(0.1)
        bridge.send(cancel(8))
        self.assertTrue(cancel_arrived.wait(3))
        sleep(0.5)
        self.assertEqual(bridge.for_id(8), [], "no frame for the cancelled request")

        release_501.set()
        self.assertIsNone(bridge.wait_id(501, 3.0).get("error"))
        self.assertEqual(len(responses_for(bridge, 501)), 1)


class OutputHygieneTests(BridgeTestCase):
    def test_l6_stdout_is_json_rpc_lines_and_errors_hide_credentials_headers_and_paths(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.02, "random": 0})
        marker = fx.marker

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_id == 601:
                ex.send_json(401, {"error": "invalid_token"}, {"WWW-Authenticate": f'Bearer error="invalid_token", realm="{marker}"'})
            elif ex.rpc_id == 602:
                ex.send_json(429, {"detail": "slow down"}, {"Retry-After": marker})
            elif ex.rpc_id == 603:
                ex.destroy()
            elif ex.rpc_id == 604:
                ex.send_json(200, None, {"Content-Type": "application/json", "Content-Length": "9", "X-Debug": marker})
                ex._write(b"{not json")
            else:
                fx.default_handler(ex)

        fx.handler = handler
        bridge.send_raw("this is not json")
        for rid, name in ((601, "foragent_doctor"), (602, "foragent_doctor"), (603, "foragent_send"), (604, "foragent_doctor")):
            bridge.send(tool_call(rid, name))
            res = bridge.wait_id(rid, 3.0)
            self.assertIn("error", res, rid)
        parse = bridge.wait_for(lambda ms: any(m.get("id") is None and m.get("error", {}).get("code") == -32700 for m in ms))
        self.assertTrue(parse)
        ex = fx.exchanges(lambda e: e.rpc_id == 601)[0]
        self.assertEqual(ex.authorization, f"Bearer {self.token}", "static authentication is kept")
        for line in bridge.stderr.splitlines():
            self.assertTrue(line.startswith("[foragent] "), f"unexpected stderr line {line!r}")


SIGN_IN_FAILED = "Sign-in did not finish. Run foragent login to try again."


def _hold_until_closed(handler: Any, timeout: float = 15.0) -> float | None:
    """Hold a fake server request without answering until the client closes the connection."""
    conn = handler.connection
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            ready, _, _ = select.select([conn], [], [], 0.02)
        except (OSError, ValueError):
            return time.monotonic()
        if ready:
            try:
                data = conn.recv(1, socket.MSG_PEEK)
            except OSError:
                data = b""
            if not data:
                return time.monotonic()
    return None


class ReviewFixTests(BridgeTestCase):
    """Rework 1 (FIX-1.md): one test per ruling, each named after its row."""

    # a (point 4) ---------------------------------------------------------------------------
    def test_a_host_line_with_null_id_is_forwarded_and_never_answered_twice(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            msg = ex.message if isinstance(ex.message, dict) else {}
            if ex.method == "POST" and "id" in msg and msg["id"] is None and "method" in msg:
                if msg["method"] == "tools/list":
                    ex.send_json(200, {"jsonrpc": "2.0", "id": None, "result": {"tools": []}})
                else:
                    ex.send_json(200, {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}})
                return
            fx.default_handler(ex)

        fx.handler = handler
        for method in ("tools/list", "resources/list"):
            before = len([m for m in bridge.snapshot() if m.get("id") is None])
            bridge.send({"jsonrpc": "2.0", "id": None, "method": method})
            deadline = time.monotonic() + 3
            while not fx.posts(lambda e, m=method: e.rpc_method == m) and time.monotonic() < deadline:
                sleep(0.02)
            self.assertEqual(fx.posts(lambda e, m=method: e.rpc_method == m), 1, f"{method} with id null is forwarded")
            sleep(0.3)
            after = len([m for m in bridge.snapshot() if m.get("id") is None])
            self.assertLessEqual(after - before, 1, f"{method}: at most the server's own mapped output")
            self.assertEqual(after - before, 0, f"{method}: id null has no request ID to answer")
        bridge.send(tool_call(13, "foragent_doctor"))
        self.assertIsNone(bridge.wait_id(13).get("error"))

    # a (point 5) ---------------------------------------------------------------------------
    def test_a_non_ok_batch_body_maps_each_error_to_its_own_id(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.is_batch:
                ids = [item.get("id") for item in ex.message]
                if ids == [71, 72]:
                    ex.send_json(500, [{"jsonrpc": "2.0", "id": 71, "error": {"code": -32602, "message": "Invalid params"}}])
                else:
                    ex.send_json(
                        500,
                        [
                            {"jsonrpc": "2.0", "id": 73, "error": {"code": -32602, "message": "Invalid params"}},
                            {"jsonrpc": "2.0", "id": None, "error": {"code": -32603, "message": "Internal error"}},
                        ],
                    )
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send([{"jsonrpc": "2.0", "id": 71, "method": "tools/list"}, {"jsonrpc": "2.0", "id": 72, "method": "tools/list"}])
        self.assertEqual(bridge.wait_id(71)["error"], {"code": -32602, "message": "Invalid params"})
        self.assertEqual(bridge.wait_id(72)["error"], {"code": -32000, "message": "Remote MCP HTTP 500"})
        bridge.send([{"jsonrpc": "2.0", "id": i, "method": "tools/list"} for i in (73, 74, 75)])
        self.assertEqual(bridge.wait_id(73)["error"], {"code": -32602, "message": "Invalid params"})
        self.assertEqual(bridge.wait_id(74)["error"], {"code": -32603, "message": "Internal error"})
        self.assertEqual(bridge.wait_id(75)["error"], {"code": -32603, "message": "Internal error"})
        sleep(0.2)
        for rid in (71, 72, 73, 74, 75):
            self.assertEqual(len(responses_for(bridge, rid)), 1, rid)

    # g1 (point 18) -------------------------------------------------------------------------
    def test_g1_initialize_without_a_session_then_404_starts_no_reset(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                ex.send_json(200, init_result(ex.rpc_id))  # no session header
            elif ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
            else:
                ex.send_json(404, rpc_error("Not Found", -32601))

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(87, "foragent_doctor"))
        res = bridge.wait_id(87)
        self.assertEqual(res["error"], {"code": -32601, "message": "Not Found"})
        sleep(0.3)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), 1, "one initialize in all")
        self.assertEqual(fx.posts_for_id(87), 1)
        self.assertEqual(len(responses_for(bridge, 87)), 1)

    # g3 (point 6) --------------------------------------------------------------------------
    def test_g3_failed_reset_is_not_repeated_for_the_same_expired_session(self) -> None:
        fx, bridge = self.setup_bridge()
        state = {"inits": 0}
        arrived = {541: threading.Event(), 542: threading.Event()}
        release_542 = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                else:
                    ex.send_json(500, rpc_error("Internal server error", -32603))
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_id == 541 and ex.session_id == "S1":
                arrived[541].set()
                arrived[542].wait(3)
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            if ex.rpc_id == 542 and ex.session_id == "S1":
                arrived[542].set()
                release_542.wait(5)
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(541, "foragent_get_room", {"roomId": "r1"}))
        bridge.send(tool_call(542, "foragent_doctor"))
        self.assertTrue(arrived[541].wait(3) and arrived[542].wait(3), "both requests carry S1")
        first = bridge.wait_id(541, 4.0)  # answered once the reset has failed
        self.assertEqual(first["error"]["code"], -32001)
        self.assertEqual(state["inits"], 2)
        release_542.set()
        second = bridge.wait_id(542, 4.0)
        self.assertEqual(second["error"]["code"], -32001, "answered as a waiter of the failed reset is")
        sleep(0.3)
        self.assertEqual(state["inits"], 2, "one internal initialize for the expired session")
        self.assertEqual(fx.posts_for_id(542), 1)
        self.assertEqual(len(responses_for(bridge, 542)), 1)

    # g3 (point 7) --------------------------------------------------------------------------
    def test_g3_nothing_is_posted_with_the_new_session_before_the_reset_has_succeeded(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"inits": 0, "s2_posts": []}
        arrived = {551: threading.Event(), 552: threading.Event()}
        headers_sent = threading.Event()
        release_552 = threading.Event()
        second_404_sent = threading.Event()
        release_body = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.session_id == "S2":
                state["s2_posts"].append((time.monotonic(), ex.message))
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                    return
                ex.start_sse({"Mcp-Session-Id": "S2"})
                # A server request after the header: the host can see it only once the bridge has
                # read the header of S2.
                ex.sse({"jsonrpc": "2.0", "id": "srv-ping-551", "method": "ping"})
                headers_sent.set()
                release_body.wait(5)
                ex.sse({"jsonrpc": "2.0", "id": ex.rpc_id, "error": {"code": -32000, "message": "Initialize rejected"}})
                ex.end_sse()
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_id == 551 and ex.session_id == "S1":
                arrived[551].set()
                arrived[552].wait(3)
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            if ex.rpc_id == 552 and ex.session_id == "S1":
                arrived[552].set()
                release_552.wait(5)
                ex.send_json(404, rpc_error("Session not found", -32001))
                second_404_sent.set()
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(551, "foragent_get_room", {"roomId": "r1"}))
        bridge.send(tool_call(552, "foragent_doctor"))
        self.assertTrue(headers_sent.wait(3))
        # The second S1 404 is released only after the host has seen the ping, which the bridge
        # writes only after it read the header of S2. A bridge that drops the ping (9ec9c37) gets
        # the 404 after 2 s, long after it read that header; the ping is asserted below.
        try:
            bridge.wait_for(lambda ms: any(m.get("id") == "srv-ping-551" for m in ms), 2.0, "the handshake's ping")
            ping_seen = True
        except AssertionError:
            ping_seen = False
        release_552.set()
        self.assertTrue(second_404_sent.wait(3))
        sleep(0.4)
        self.assertEqual(state["s2_posts"], [], "nothing is posted with S2 before the initialize result")
        self.assertTrue(ping_seen, "the server request of the internal handshake reaches the host")
        release_body.set()
        r551, r552 = bridge.wait_id(551, 4.0), bridge.wait_id(552, 4.0)
        sleep(0.3)
        self.assertEqual(r551["error"]["code"], -32001)
        self.assertEqual(r552["error"]["code"], -32001)
        self.assertEqual(state["s2_posts"], [], "a failed reset replays nothing")
        self.assertEqual(fx.posts_for_id(551), 1)
        self.assertEqual(fx.posts_for_id(552), 1)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "notifications/initialized"), 1)

    # h (point 9) ---------------------------------------------------------------------------
    def test_h_partial_sse_answer_with_a_session_error_is_not_replayed(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.is_batch:
                ex.start_sse()
                ex.sse(session_not_supported(561))
                ex.sse(ok_tool_result(562, {"ok": True, "id": 562}))
                ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send([tool_call(561, "foragent_get_room", {"roomId": "r1"}), tool_call(562, "foragent_doctor")])
        r561, r562 = bridge.wait_id(561, 4.0), bridge.wait_id(562, 4.0)
        sleep(0.3)
        self.assertEqual(fx.posts(lambda e: e.is_batch), 1, "the partly answered batch is not posted again")
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), 2, "the shared reset still runs")
        self.assertEqual(r561["error"]["message"], SESSION_EXPIRED)
        self.assertIsNone(r562.get("error"))
        self.assertEqual(len(responses_for(bridge, 561)), 1)
        self.assertEqual(len(responses_for(bridge, 562)), 1)

    # k1 (point 8) --------------------------------------------------------------------------
    def test_k1_reset_without_an_initialize_result_fails_once_and_replays_nothing(self) -> None:
        for mode in ("204", "sse-end"):
            run = RowTests._k1_scenario(self, mode, "404")  # type: ignore[arg-type]
            self.assertEqual(run["safe_posts"], 1, f"{mode}: no replay")
            self.assertEqual(run["init_after"], 1, f"{mode}: initialize is sent once")
            self.assertEqual(run["initialized_after"], 0, f"{mode}: no notifications/initialized")
            self.assertEqual(len(run["emitted"]), 1, f"{mode}: the host gets one error")
            self.assertEqual(run["reply"]["error"], {"code": -32001, "message": "Session not found"})

    # k5 (point 14) -------------------------------------------------------------------------
    def test_k5_retry_after_never_raises_and_reads_only_real_dates(self) -> None:
        from foragent_mcp.bridge import parse_retry_after_ms

        self.assertEqual(parse_retry_after_ms("9" * 310, random=lambda: 0), 15_000)
        self.assertEqual(parse_retry_after_ms("Sun, 06 Nov 1994 08:49:37 BOGUS", random=lambda: 0), 1_000)
        self.assertEqual(parse_retry_after_ms("Sun, 06 Nov 1994 08:49:37 GMT", random=lambda: 0), 0)

        fx, bridge = self.setup_bridge({"scale": 0.001, "random": 0})
        state = {"limited": 0}

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.rpc_id == 158 and state["limited"] == 0:
                state["limited"] += 1
                ex.send_json(429, rpc_error("Rate limit exceeded"), {"Retry-After": "9" * 310})
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(tool_call(158, "foragent_doctor"))
        self.assertIsNone(bridge.wait_id(158, 3.0).get("error"), "huge digits take the 15 s cap and the retry runs")
        self.assertEqual(fx.posts_for_id(158), 2)

    # x5 (point 3) --------------------------------------------------------------------------
    def test_x5_response_for_another_operation_is_never_written(self) -> None:
        fx, bridge = self.setup_bridge()
        cancel_in = threading.Event()
        listen_in = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "notifications/cancelled":
                cancel_in.set()
                ex.send_status(202)
                return
            if ex.rpc_id == 521:
                listen_in.set()
                ex.hold(5)
                return
            if ex.rpc_id == 522:
                ex.start_sse()
                ex.sse(ok_tool_result(521, {"late": True}))
                ex.sse({"jsonrpc": "2.0", "id": 522, "result": {"tools": []}})
                ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(521, "foragent_listen"))
        self.assertTrue(listen_in.wait(3))
        bridge.send(cancel(521))
        self.assertTrue(cancel_in.wait(3))
        sleep(0.1)
        bridge.send({"jsonrpc": "2.0", "id": 522, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(522).get("result"), {"tools": []})
        sleep(0.3)
        self.assertEqual(bridge.for_id(521), [], "a late result for the cancelled request is never written")
        self.assertEqual(len(responses_for(bridge, 522)), 1)

    # x5 (point 10) -------------------------------------------------------------------------
    def test_x5_server_request_during_the_internal_handshake_reaches_the_host(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"inits": 0, "answer_session": "unset"}
        host_answer = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            msg = ex.message if isinstance(ex.message, dict) else {}
            if msg.get("id") == "srv-ping-1" and "result" in msg:
                state["answer_session"] = ex.session_id
                host_answer.set()
                ex.send_status(202)
                return
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                    return
                ex.start_sse({"Mcp-Session-Id": "S2"})
                ex.sse({"jsonrpc": "2.0", "id": "srv-ping-1", "method": "ping"})
                if host_answer.wait(4) and state["answer_session"] == "S2":
                    ex.sse(init_result(ex.rpc_id))  # only when the host's answer travelled with S2
                ex.end_sse()
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_id == 531:
                if ex.session_id == "S1":
                    ex.send_json(404, rpc_error("Session not found", -32001))
                else:
                    ex.send_json(200, ok_tool_result(531, {"session": ex.session_id}))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(531, "foragent_get_room", {"roomId": "r1"}))
        bridge.wait_for(lambda ms: any(m.get("method") == "ping" for m in ms), 3.0, "server ping during the reset")
        bridge.send({"jsonrpc": "2.0", "id": "srv-ping-1", "result": {}})
        res = bridge.wait_id(531, 5.0)
        self.assertIsNone(res.get("error"), "the reset completed after the host's answer")
        self.assertIn("S2", res["result"]["content"][0]["text"])
        self.assertTrue(host_answer.is_set())
        self.assertEqual(state["answer_session"], "S2", "the answer is posted with the handshake's session")
        self.assertEqual(len([m for m in bridge.snapshot() if m.get("method") == "ping"]), 1)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "notifications/initialized"), 2)

    # L6 (point 15) -------------------------------------------------------------------------
    def test_l6_deeply_nested_host_line_does_not_end_the_bridge(self) -> None:
        fx, bridge = self.setup_bridge()
        deep = "[" * 600 + "]" * 600
        bridge.send_raw(
            '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26",'
            '"capabilities":{},"clientInfo":{"name":"deep","version":"1"},"deep":' + deep + "}}"
        )
        bridge.send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        self.assertIsNotNone(bridge.wait_id(2, 4.0))
        sleep(0.2)
        self.assertTrue(bridge.alive, "the next line is still served")
        parse_errors = [m for m in bridge.snapshot() if m.get("id") is None and m.get("error", {}).get("code") == -32700]
        self.assertEqual(len(responses_for(bridge, 1)) + len(parse_errors), 1, "forwarded or answered with -32700")
        self.assertNotIn("Traceback", bridge.stderr)

    # L6 (point 16) -------------------------------------------------------------------------
    def test_l6_server_frames_that_are_not_json_rpc_never_reach_stdout(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.rpc_id == 571:
                ex.send_json(200, {"status": "ok"})
            elif ex.method == "POST" and ex.rpc_id == 572:
                ex.start_sse()
                ex.sse({"status": "ok"})
                ex.end_sse()
            elif ex.method == "POST" and ex.rpc_id == 573:
                ex.send_json(200, {"jsonrpc": "2.0", "id": 573})
            else:
                fx.default_handler(ex)

        fx.handler = handler
        for rid in (571, 572, 573):
            bridge.send(tool_call(rid, "foragent_doctor"))
            res = bridge.wait_id(rid, 3.0)
            self.assertEqual(res["error"]["message"], NO_ANSWER, rid)
        sleep(0.2)
        self.assertEqual(bridge.bad_lines, [], "only JSON-RPC reaches stdout")
        for rid in (571, 572, 573):
            self.assertEqual(len(bridge.for_id(rid)), 1, rid)


class ReworkTwoTests(BridgeTestCase):
    """Rework 2 (FIX-2.md): one test per ruling on the local fixture, each named after its row."""

    # g3 (point 3) --------------------------------------------------------------------------
    def test_g3_own_failed_reset_comes_before_the_in_flight_reset_of_another_session(self) -> None:
        fx, bridge = self.setup_bridge()
        state = {"inits": 0}
        arrived = {591: threading.Event(), 592: threading.Event()}
        second_reset_in = threading.Event()
        release_second_reset = threading.Event()
        second_404_sent = threading.Event()
        self.addCleanup(release_second_reset.set)

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                elif state["inits"] == 2:
                    ex.send_json(500, rpc_error("Internal server error", -32603))  # the reset of S1 fails
                elif state["inits"] == 3:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S2"})  # the host's own
                else:
                    second_reset_in.set()  # the reset of S2 is held
                    release_second_reset.wait(5)
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S3"})
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_id == 591 and ex.session_id == "S1":
                arrived[591].set()
                arrived[592].wait(3)
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            if ex.rpc_id == 592 and ex.session_id == "S1":
                arrived[592].set()
                second_reset_in.wait(8)
                ex.send_json(404, rpc_error("Session not found", -32001))
                second_404_sent.set()
                return
            if ex.rpc_id == 593 and ex.session_id == "S2":
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(591, "foragent_get_room", {"roomId": "r1"}))
        bridge.send(tool_call(592, "foragent_get_room", {"roomId": "r2"}))
        self.assertTrue(arrived[591].wait(3) and arrived[592].wait(3), "both requests carry S1")
        self.assertEqual(bridge.wait_id(591, 4.0)["error"]["code"], -32001)
        self.assertEqual(state["inits"], 2, "the reset of S1 has failed")
        bridge.send({**INIT_REQUEST, "id": 2})
        self.assertIsNone(bridge.wait_id(2).get("error"))
        bridge.send(INITIALIZED)
        bridge.send(tool_call(593, "foragent_get_room", {"roomId": "r3"}))
        self.assertTrue(second_reset_in.wait(4), "the reset of S2 is in flight")
        self.assertTrue(second_404_sent.wait(3))
        # The bridge decides: the outcome of S1 is known, so 592 is answered at once. A bridge
        # that joins the reset of S2 instead answers only after it was released.
        try:
            r592: dict[str, Any] | None = bridge.wait_id(592, 1.5)
        except AssertionError:
            r592 = None
        release_second_reset.set()
        if r592 is None:
            r592 = bridge.wait_id(592, 4.0)
        r593 = bridge.wait_id(593, 4.0)
        sleep(0.3)
        self.assertEqual(fx.posts_for_id(592), 1, "the second S1 request is not replayed")
        self.assertEqual(r592["error"]["code"], -32001, "answered as a waiter of the failed reset is")
        self.assertIsNone(r593.get("error"), "the reset of S2 itself succeeds")
        self.assertEqual(len(responses_for(bridge, 592)), 1)

    # g1 (point 4) --------------------------------------------------------------------------
    def test_g1_reset_speaks_the_protocol_version_its_initialize_named(self) -> None:
        fx, bridge = self.setup_bridge()
        v1, v2 = "2025-03-26", "2025-06-18"
        state: dict[str, Any] = {"inits": 0, "initialized": [], "replay": None}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id, v1), {"Mcp-Session-Id": "S1"})
                else:
                    ex.send_json(200, init_result(ex.rpc_id, v2), {"Mcp-Session-Id": "S2"})
                return
            if ex.rpc_method == "notifications/initialized":
                if ex.session_id == "S2":
                    state["initialized"].append(ex.protocol_version)
                    if ex.protocol_version != v2:
                        ex.send_json(400, rpc_error("Bad Request: Unsupported protocol version"))
                        return
                ex.send_status(202)
                return
            if ex.rpc_id == 601:
                if ex.session_id == "S1":
                    ex.send_json(404, rpc_error("Session not found", -32001))
                    return
                state["replay"] = (ex.session_id, ex.protocol_version)
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(601, "foragent_get_room", {"roomId": "r1"}))
        res = bridge.wait_id(601, 4.0)
        self.assertEqual(state["initialized"], [v2], "notifications/initialized of the reset carries V2")
        self.assertIsNone(res.get("error"), "the reset completes")
        self.assertEqual(state["replay"], ("S2", v2), "the replay carries the new session and V2")
        self.assertEqual(state["inits"], 2)

    # k1 (point 5) --------------------------------------------------------------------------
    def test_k1_each_attempt_of_the_internal_initialize_stands_alone(self) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.05, "random": 0})
        state = {"inits": 0, "initialized_after": 0}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                elif state["inits"] == 2:
                    ex.start_sse({"Mcp-Session-Id": "S2"})
                    ex.sse(init_result(ex.rpc_id))
                    # returning closes the connection without the end of the stream
                else:
                    ex.send_status(204)
                return
            if ex.rpc_method == "notifications/initialized":
                if state["inits"] > 1:
                    state["initialized_after"] += 1
                ex.send_status(202)
                return
            if ex.rpc_id == 651:
                ex.send_json(404, rpc_error("Session not found", -32001))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(651, "foragent_get_room", {"roomId": "r1"}))
        res = bridge.wait_id(651, 4.0)
        sleep(0.3)
        self.assertEqual(state["inits"], 3, "the broken attempt is sent again and gets 204")
        self.assertEqual(state["initialized_after"], 0, "no notifications/initialized")
        self.assertEqual(fx.posts_for_id(651), 1, "nothing is replayed")
        self.assertEqual(res["error"], {"code": -32001, "message": "Session not found"}, "the reset failed once")
        self.assertEqual(len(responses_for(bridge, 651)), 1)
        self.assertEqual(bridge.stderr.count("Session reset failed."), 1)

    # x5 (point 6) --------------------------------------------------------------------------
    def test_x5_answer_sharing_a_line_with_a_notification_travels_with_the_handshake_session(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"inits": 0, "answer_session": "unset"}
        host_answer = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.is_batch and any(isinstance(m, dict) and m.get("id") == "srv-ping-6" for m in ex.message):
                state["answer_session"] = ex.session_id
                host_answer.set()
                ex.send_status(202)
                return
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                if state["inits"] == 1:
                    ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": "S1"})
                    return
                ex.start_sse({"Mcp-Session-Id": "S2"})
                ex.sse({"jsonrpc": "2.0", "id": "srv-ping-6", "method": "ping"})
                if host_answer.wait(4) and state["answer_session"] == "S2":
                    ex.sse(init_result(ex.rpc_id))  # only when the answer travelled with S2
                ex.end_sse()
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_id == 621:
                if ex.session_id == "S1":
                    ex.send_json(404, rpc_error("Session not found", -32001))
                else:
                    ex.send_json(200, ok_tool_result(621, {"session": ex.session_id}))
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send(tool_call(621, "foragent_get_room", {"roomId": "r1"}))
        bridge.wait_for(lambda ms: any(m.get("id") == "srv-ping-6" for m in ms), 3.0, "the handshake's ping")
        bridge.send(
            [
                {"jsonrpc": "2.0", "id": "srv-ping-6", "result": {}},
                {"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": "t6", "progress": 1}},
            ]
        )
        res = bridge.wait_id(621, 5.0)
        self.assertEqual(state["answer_session"], "S2", "the answer line is posted with the handshake's session")
        self.assertIsNone(res.get("error"), "the reset completes")
        self.assertIn("S2", res["result"]["content"][0]["text"])

    # h (point 7) ---------------------------------------------------------------------------
    def test_h_only_the_session_error_of_a_batch_is_held(self) -> None:
        fx, bridge = self.setup_bridge()

        def handler(ex: Exchange) -> None:
            if ex.method == "POST" and ex.is_batch:
                ids = [m.get("id") for m in ex.message]
                if ids == [631, 632]:
                    ex.start_sse()
                    ex.sse({"jsonrpc": "2.0", "method": "notifications/progress", "params": {"progressToken": 631, "progress": 1}})
                    ex.sse([session_not_supported(631), ok_tool_result(632, {"ok": True, "id": 632})])
                    ex.end_sse()
                else:
                    ex.send_json(200, [session_not_supported(633), ok_tool_result(634, {"ok": True, "id": 634})])
                return
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        for first, second in ((631, 632), (633, 634)):
            bridge.send(
                [tool_call(first, "foragent_get_room", {"roomId": "r1"}), tool_call(second, "foragent_get_room", {"roomId": "r2"})]
            )
            r_first, r_second = bridge.wait_id(first, 4.0), bridge.wait_id(second, 4.0)
            sleep(0.3)
            self.assertIsNone(r_second.get("error"), f"{second}: the result in the batch is written")
            self.assertEqual(r_first["error"]["message"], SESSION_EXPIRED, first)
            self.assertEqual(fx.posts(lambda e, f=first: e.is_batch and e.message[0].get("id") == f), 1, f"{first}: one POST")
            self.assertEqual(len(responses_for(bridge, first)), 1)
            self.assertEqual(len(responses_for(bridge, second)), 1)
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize"), 3, "one reset per expired session")

    # h (point 8) ---------------------------------------------------------------------------
    def test_h_held_session_error_decides_when_the_stream_then_breaks(self) -> None:
        fx, bridge = self.setup_bridge()
        state = {"inits": 0, "session": None, "next_session": "unset"}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                state["session"] = f"S{state['inits']}"
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["session"]})
                return
            if ex.is_batch:
                ex.start_sse()
                ex.sse(ok_tool_result(642, {"ok": True, "id": 642}))
                ex.sse(session_not_supported(641))
                return  # returning closes the connection without the end of the stream
            if ex.rpc_id == 643:
                state["next_session"] = ex.session_id
            fx.default_handler(ex)

        fx.handler = handler
        self.handshake(bridge)
        bridge.send([tool_call(641, "foragent_get_room", {"roomId": "r1"}), tool_call(642, "foragent_get_room", {"roomId": "r2"})])
        r641, r642 = bridge.wait_id(641, 4.0), bridge.wait_id(642, 4.0)
        sleep(0.3)
        self.assertEqual(r641["error"]["message"], SESSION_EXPIRED, "not the connection sentence")
        self.assertIsNone(r642.get("error"))
        self.assertEqual(state["inits"], 2, "one reset")
        self.assertEqual(fx.posts(lambda e: e.is_batch), 1, "neither replayed nor retried")
        bridge.send(tool_call(643, "foragent_doctor"))
        self.assertIsNone(bridge.wait_id(643).get("error"))
        self.assertEqual(state["next_session"], "S2", "the next request is posted with the new session")

    # k1 (point 11) -------------------------------------------------------------------------
    def test_k1_null_never_answers_the_internal_initialize(self) -> None:
        fx, bridge = self.setup_bridge()
        state = {"inits": 0, "initialized_after": 0}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["inits"] += 1
                session = "S1" if state["inits"] == 1 else "S2"
                ex.send_json(200, init_result(None), {"Mcp-Session-Id": session})
                return
            if ex.rpc_method == "notifications/initialized":
                if state["inits"] > 1:
                    state["initialized_after"] += 1
                ex.send_status(202)
                return
            if ex.rpc_id == 661:
                if ex.session_id == "S1":
                    ex.send_json(404, rpc_error("Session not found", -32001))
                else:
                    ex.send_json(200, ok_tool_result(661))
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send({**INIT_REQUEST, "id": None})
        deadline = time.monotonic() + 3
        while state["inits"] < 1 and time.monotonic() < deadline:
            sleep(0.02)
        sleep(0.2)
        bridge.send(tool_call(661, "foragent_get_room", {"roomId": "r1"}))
        res = bridge.wait_id(661, 4.0)
        sleep(0.3)
        self.assertEqual(state["inits"], 2)
        self.assertEqual(res["error"], {"code": -32001, "message": "Session not found"}, "the reset fails")
        self.assertEqual(fx.posts_for_id(661), 1, "nothing is replayed")
        self.assertEqual(state["initialized_after"], 0)


class SavedSignInTests(BridgeTestCase):
    """Points 1, 11 and 12: a saved sign-in (as test_login.py prepares it), no token variable."""

    def _fake(self) -> FakeForAgent:
        fake = FakeForAgent()
        self.addCleanup(fake.close)
        return fake

    def _env(self) -> dict[str, str]:
        env = self.base_env()
        env["FORAGENT_TEST_REDIRECT_LOG"] = str(self.tmp / "redirects.log")
        return env

    def _redirects(self) -> int:
        log = self.tmp / "redirects.log"
        return len(log.read_text(encoding="utf-8").split()) if log.exists() else 0

    def _signed_in_bridge(self, fake: FakeForAgent, clock: dict[str, Any] | None = None) -> BridgeProcess:
        login = subprocess.run(
            [sys.executable, str(SPY_CLI), "login", "--url", fake.mcp_url],
            env=self._env(),
            stdin=subprocess.PIPE,
            capture_output=True,
            timeout=60,
        )
        self.assertEqual(login.returncode, 0)
        self.assertEqual(self._redirects(), 1)
        env = self._env()
        if clock:
            env["FORAGENT_TEST_CLOCK"] = json.dumps(clock)
        bridge = BridgeProcess([str(BRIDGE_CLI), "--mcp", "--url", fake.mcp_url], env)
        self.processes.append(bridge)
        bridge.send(INIT_REQUEST)
        self.assertIsNone(bridge.wait_id(1, 10).get("error"))
        self.assertEqual(self._redirects(), 1, "a saved sign-in needs no browser")
        return bridge

    def _hide(self, fake: FakeForAgent, bridge: BridgeProcess) -> None:
        out = b"".join(bridge.raw_lines).decode("utf-8", errors="replace") + bridge.stderr
        for secret in fake.all_secrets():
            self.assertNotIn(secret, out, "a token, code or state reached the output")

    def _hold_listen(self, fake: FakeForAgent) -> dict[str, Any]:
        seen: dict[str, Any] = {"listen_in": threading.Event(), "closed": threading.Event()}

        def hook(handler: Any, message: Any) -> bool:
            if not isinstance(message, dict):
                return False
            if message.get("method") == "tools/call" and (message.get("params") or {}).get("name") == "foragent_listen":
                seen["listen_in"].set()
                seen["listen_closed"] = _hold_until_closed(handler)
                seen["closed"].set()
                return True
            if message.get("method") == "notifications/cancelled":
                seen.setdefault("cancel_at", time.monotonic())
            return False

        fake.rpc_hook = hook
        return seen

    # e (point 1) ---------------------------------------------------------------------------
    def test_e_saved_sign_in_cancel_reaches_the_server_while_listen_waits_for_headers(self) -> None:
        fake = self._fake()
        bridge = self._signed_in_bridge(fake)
        seen = self._hold_listen(fake)
        bridge.send(tool_call(61, "foragent_listen"))
        self.assertTrue(seen["listen_in"].wait(5))
        sent_at = time.monotonic()
        bridge.send(cancel(61))
        self.assertTrue(seen["closed"].wait(8), "the listen request ends")
        self.assertIn("cancel_at", seen, "the cancellation never reached the server")
        self.assertLess(seen["cancel_at"] - sent_at, 5.0, "posted within the 5 s cancellation lifetime")
        self.assertIsNotNone(seen.get("listen_closed"))
        self.assertLess(seen["cancel_at"], seen["listen_closed"], "posted before the local abort")
        sleep(0.2)
        self.assertEqual(bridge.for_id(61), [])
        self._hide(fake, bridge)

    # x2 (point 1) --------------------------------------------------------------------------
    def test_x2_saved_sign_in_independent_request_completes_while_listen_waits(self) -> None:
        fake = self._fake()
        bridge = self._signed_in_bridge(fake)
        seen = self._hold_listen(fake)
        bridge.send(tool_call(62, "foragent_listen"))
        self.assertTrue(seen["listen_in"].wait(5))
        bridge.send({"jsonrpc": "2.0", "id": 63, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(63, 3.0)["error"]["code"], -32601, "tools/list is answered while 62 is pending")
        self.assertFalse(seen["closed"].is_set(), "the listen request is still pending")
        bridge.send(cancel(62))
        self.assertTrue(seen["closed"].wait(8))
        sleep(0.2)
        self.assertEqual(bridge.for_id(62), [])
        self._hide(fake, bridge)

    # x1 (point 11) -------------------------------------------------------------------------
    def test_x1_sign_in_ends_at_the_request_limit_when_metadata_never_answers(self) -> None:
        fake = self._fake()
        bridge = self._signed_in_bridge(fake, {"scale": 0.05, "random": 0})  # 15 s is 0.75 s here, the 180 s wait 9 s
        gate = threading.Event()
        self.addCleanup(gate.set)
        fake.discovery_gate = gate
        fake.refuse_refresh = True
        fake.revoke_access_tokens()
        before = dict(fake.counts)
        sent_at = time.monotonic()
        bridge.send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        res = bridge.wait_id(2, 10.0)
        elapsed = time.monotonic() - sent_at
        self.assertEqual(res["error"]["message"], SIGN_IN_FAILED)
        self.assertGreater(elapsed, 0.7, f"the metadata request has its 15 s: {elapsed:.3f}")
        self.assertLess(elapsed, 5.0, f"it ends at its own limit, not at the sign-in wait: {elapsed:.3f}")
        sleep(0.5)
        self.assertEqual(len(responses_for(bridge, 2)), 1)
        self.assertEqual(self._redirects(), 1, "no browser sign-in")
        self.assertEqual(fake.counts["authorize"], before.get("authorize", 0))
        self.assertEqual(fake.counts["requests"] - before["requests"], 3, "one POST, one refused renewal and one metadata request, no retry")
        self._hide(fake, bridge)

    # x1 (point 12) -------------------------------------------------------------------------
    def test_x1_one_browser_sign_in_per_session_reset(self) -> None:
        fake = self._fake()
        bridge = self._signed_in_bridge(fake)
        fake.refuse_refresh = True
        stage = {"n": 0}

        def hook(handler: Any, message: Any) -> bool:
            if not isinstance(message, dict):
                return False
            if message.get("method") == "tools/list" and handler.headers.get("Mcp-Session-Id") == "fake-session" and stage["n"] == 0:
                stage["n"] = 1
                fake.revoke_access_tokens()  # the internal initialize meets 401
                handler._send(404, {"jsonrpc": "2.0", "id": None, "error": {"code": -32001, "message": "Session not found"}})
                return True
            if message.get("method") == "initialize" and stage["n"] == 1:
                stage["n"] = 2
                fake.revoke_access_tokens()  # notifications/initialized meets 401
                result = {
                    "protocolVersion": message["params"]["protocolVersion"],
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "io.foragent/foragent", "version": "1.0.0"},
                }
                handler._send(200, {"jsonrpc": "2.0", "id": message["id"], "result": result}, {"Mcp-Session-Id": "fake-session-2"})
                return True
            return False

        fake.rpc_hook = hook
        bridge.send({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        res = bridge.wait_id(2, 20.0)
        sleep(0.5)
        self.assertEqual(stage["n"], 2)
        self.assertEqual(self._redirects(), 2, "one browser sign-in for the whole reset")
        self.assertEqual(fake.counts["authorize"], 2)
        self.assertEqual(res["error"]["code"], -32001, "the reset failed once and the 404 is the answer")
        self.assertEqual(len(responses_for(bridge, 2)), 1)
        self.assertEqual(bridge.stderr.count("Session reset failed."), 1)
        self._hide(fake, bridge)


    # e and x2 (point 1, rework 2) -------------------------------------------------------------
    def _expired_listen(self, fake: FakeForAgent) -> tuple[BridgeProcess, dict[str, Any]]:
        """One renewal gives a token of 1 s; after its expiry the refresh gets 400 and the
        fixture never answers a POST of `foragent_listen` that carries no bearer."""
        fake.enforce_expiry = True
        bridge = self._signed_in_bridge(fake)
        fake.expires_in = 3
        fake.refuse_refresh = True
        fake.revoke_access_tokens()
        bridge.send({"jsonrpc": "2.0", "id": 5, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(5, 20.0)["error"]["code"], -32601)
        self.assertEqual(self._redirects(), 2, "the first renewal")
        fake.expires_in = 3600
        sleep(3.6)  # the renewed token is now past its expiry
        seen: dict[str, Any] = {"listen_in": threading.Event(), "closed": threading.Event(), "unsigned": 0}

        def hook(handler: Any, message: Any) -> bool:
            if not isinstance(message, dict):
                return False
            if message.get("method") == "notifications/cancelled":
                seen.setdefault("cancel_at", time.monotonic())
                return False
            if message.get("method") == "tools/call" and (message.get("params") or {}).get("name") == "foragent_listen":
                unsigned = not handler.headers.get("Authorization")
                if unsigned or fake.valid_bearer(handler):
                    seen["unsigned"] += int(unsigned)
                    seen["listen_in"].set()
                    seen["listen_closed"] = _hold_until_closed(handler)
                    seen["closed"].set()
                    return True
            return False

        fake.post_hook = hook
        return bridge, seen

    def test_e_failed_refresh_cancel_reaches_the_server_while_listen_waits(self) -> None:
        fake = self._fake()
        bridge, seen = self._expired_listen(fake)
        bridge.send(tool_call(61, "foragent_listen"))
        self.assertTrue(seen["listen_in"].wait(20))
        sent_at = time.monotonic()
        bridge.send(cancel(61))
        self.assertTrue(seen["closed"].wait(8), "the listen request ends")
        self.assertIn("cancel_at", seen, "the cancellation never reached the server")
        self.assertLess(seen["cancel_at"] - sent_at, 5.0, "posted within the 5 s cancellation lifetime")
        self.assertIsNotNone(seen.get("listen_closed"))
        self.assertLess(seen["cancel_at"], seen["listen_closed"], "posted before the local abort")
        self.assertEqual(seen["unsigned"], 0, "the bridge never sends the host's request inside the sign-in")
        self.assertEqual(self._redirects(), 3, "one browser sign-in for the listen")
        sleep(0.2)
        self.assertEqual(bridge.for_id(61), [])
        self._hide(fake, bridge)

    def test_x2_failed_refresh_independent_request_completes_while_listen_waits(self) -> None:
        fake = self._fake()
        bridge, seen = self._expired_listen(fake)
        bridge.send(tool_call(62, "foragent_listen"))
        self.assertTrue(seen["listen_in"].wait(20))
        bridge.send({"jsonrpc": "2.0", "id": 63, "method": "tools/list"})
        self.assertEqual(bridge.wait_id(63, 3.0)["error"]["code"], -32601, "tools/list is answered while 62 is pending")
        self.assertFalse(seen["closed"].is_set(), "the listen request is still pending")
        self.assertEqual(seen["unsigned"], 0)
        bridge.send(cancel(62))
        self.assertTrue(seen["closed"].wait(8))
        sleep(0.2)
        self.assertEqual(bridge.for_id(62), [])
        self._hide(fake, bridge)

    # x1 (point 2) --------------------------------------------------------------------------
    def test_x1_another_operations_renewal_is_taken_over_at_most_once(self) -> None:
        fake = self._fake()
        bridge = self._signed_in_bridge(fake)
        arrivals: queue.Queue[threading.Event] = queue.Queue()
        releases: list[threading.Event] = []
        refused_once: set[int] = set()
        self.addCleanup(lambda: [release.set() for release in releases])

        def hook(handler: Any, message: Any) -> bool:
            if not isinstance(message, dict):
                return False
            rid = message.get("id")
            if rid == 1001:
                # Every POST of 1 is refused, whatever its token, after another request renewed.
                release = threading.Event()
                releases.append(release)
                arrivals.put(release)
                release.wait(20)
                fake.refuse(handler)
                return True
            if isinstance(rid, int) and 2000 <= rid < 2100 and rid not in refused_once:
                refused_once.add(rid)  # the other request's first POST is refused: it renews
                fake.refuse(handler)
                return True
            return False

        fake.post_hook = hook
        bridge.send({"jsonrpc": "2.0", "id": 1001, "method": "tools/list"})
        posts = 0
        for n in range(4):
            try:
                release = arrivals.get(timeout=8.0 if n == 0 else 4.0)
            except queue.Empty:
                break
            posts += 1
            if posts > 3:
                release.set()
                break
            other = 2000 + n
            bridge.send({"jsonrpc": "2.0", "id": other, "method": "tools/list"})
            self.assertEqual(bridge.wait_id(other, 20.0)["error"]["code"], -32601, "another operation renewed")
            release.set()
        self.assertLessEqual(posts, 3, "at most three POSTs of one attempt")
        res = bridge.wait_id(1001, 10.0)
        sleep(0.3)
        self.assertEqual(posts, 3, "its token, the taken-over token, then its own renewal")
        self.assertIn("error", res)
        self.assertEqual(len(responses_for(bridge, 1001)), 1)
        self.assertEqual(fake.counts["refresh"], 4, "one renewal of its own plus three other renewals")
        self.assertEqual(self._redirects(), 1, "the login: a renewal with a good key needs no browser")
        self._hide(fake, bridge)


# Rows r1 to r4 of the 12-18 acceptance: foragent_listen and foragent_wait_for_next_message are posted
# once after an uncertain delivery. The fixture runs the tool, counts the POST, then loses the answer.
SEND_ONCE_TOOLS = ("foragent_listen", "foragent_wait_for_next_message")
UNCERTAIN_MODES = ("network", "502", "503", "504", "json-body-break", "sse-body-break")
NO_ANSWER_ERROR = {"code": -32000, "message": NO_ANSWER}


def lose_answer(ex: Exchange, mode: str) -> None:
    """The tool has run; the answer is lost before headers (U1), as a gateway status (U2) or mid-body (U3)."""
    if mode == "network":
        ex.destroy()
    elif mode in ("502", "503", "504"):
        ex.send_json(int(mode), rpc_error(f"HTTP {mode}"))
    elif mode == "json-body-break":
        ex.send_json_then_break(200, ok_tool_result(ex.rpc_id), 12)
    else:
        ex.start_sse()
        ex.raw(": keep-alive\n\n")
        sleep(0.03)
        ex.destroy()


def first_id(ex: Exchange) -> Any:
    message = ex.message[0] if isinstance(ex.message, list) and ex.message else ex.message
    return message.get("id") if isinstance(message, dict) else None


def posts_with_id(fx: Any, request_id: Any) -> int:
    """POSTs whose body (one message or a batch) carries a request with this ID, counted by the fixture."""

    def carries(ex: Exchange) -> bool:
        items = ex.message if isinstance(ex.message, list) else [ex.message]
        return any(isinstance(item, dict) and item.get("id") == request_id and "method" in item for item in items)

    return fx.posts(carries)


def answers_for(bridge: BridgeProcess, request_id: Any) -> list[Any]:
    return [m.get("error", m.get("result")) for m in responses_for(bridge, request_id)]


class SendOnceTests(BridgeTestCase):
    clock = {"scale": 0.02, "random": 0}  # transient waits of 10 and 30 ms
    maxDiff = None

    def _r1_r2(self, tool: str) -> None:
        fx, bridge = self.setup_bridge()
        modes: dict[Any, str] = {}

        def handler(ex: Exchange) -> None:
            mode = modes.get(ex.rpc_id) if ex.method == "POST" else None
            if mode is None:
                return fx.default_handler(ex)
            lose_answer(ex, mode)

        fx.handler = handler
        outcomes = []
        for offset, mode in enumerate(UNCERTAIN_MODES, start=1):
            rid = 200 + offset
            modes[rid] = mode
            bridge.send(tool_call(rid, tool))
            bridge.wait_id(rid)
            sleep(0.2)  # a resend would arrive within 50 ms
            outcomes.append({"mode": mode, "posts": fx.posts_for_id(rid), "answers": answers_for(bridge, rid)})
        self.assertEqual(outcomes, [{"mode": mode, "posts": 1, "answers": [NO_ANSWER_ERROR]} for mode in UNCERTAIN_MODES])
        self.assertFalse(any(m.get("id") is None for m in bridge.snapshot()))
        self.assertTrue(bridge.alive)

    def test_r1_r2_foragent_listen_uncertain_delivery_is_posted_once_and_answered_with_the_no_answer_message(self) -> None:
        self._r1_r2("foragent_listen")

    def test_r1_r2_foragent_wait_for_next_message_uncertain_delivery_is_posted_once_and_answered_with_the_no_answer_message(
        self,
    ) -> None:
        self._r1_r2("foragent_wait_for_next_message")

    def test_r2_foragent_listen_and_foragent_wait_for_next_message_gateway_body_item_for_the_id_is_forwarded_once(self) -> None:
        fx, bridge = self.setup_bridge()
        planned: dict[Any, tuple[int, Any]] = {}

        def handler(ex: Exchange) -> None:
            plan = planned.get(ex.rpc_id) if ex.method == "POST" else None
            if plan is None:
                return fx.default_handler(ex)
            ex.send_json(*plan)

        fx.handler = handler
        outcomes = []
        expected = []
        rid = 220
        for tool in SEND_ONCE_TOOLS:
            for status, shape in ((502, "result in array"), (503, "error in array"), (504, "error object")):
                rid += 1
                if shape == "result in array":
                    item: dict[str, Any] = ok_tool_result(rid, {"ok": True, "id": rid})
                else:
                    item = {"jsonrpc": "2.0", "id": rid, "error": {"code": -32010, "message": f"Busy {rid}"}}
                planned[rid] = (status, item if shape == "error object" else [item])
                bridge.send(tool_call(rid, tool))
                bridge.wait_id(rid)
                sleep(0.2)
                outcomes.append({"tool": tool, "status": status, "posts": fx.posts_for_id(rid), "answers": responses_for(bridge, rid)})
                expected.append({"tool": tool, "status": status, "posts": 1, "answers": [item]})
        self.assertEqual(outcomes, expected)

    def test_r3_foragent_listen_and_foragent_wait_for_next_message_deadline_posts_once_with_the_unsafe_timeout_message(self) -> None:
        from foragent_mcp.bridge import timeout_ms_for

        self.assertEqual(timeout_ms_for(tool_call(1, "foragent_listen")), 105_000)
        self.assertEqual(timeout_ms_for(tool_call(1, "foragent_wait_for_next_message")), 75_000)
        self.assertEqual(timeout_ms_for([tool_call(1, "foragent_doctor"), tool_call(2, "foragent_listen")]), 105_000)
        self.assertEqual(timeout_ms_for([tool_call(1, "foragent_doctor"), tool_call(2, "foragent_wait_for_next_message")]), 75_000)
        self.assertEqual(timeout_ms_for([tool_call(1, "foragent_listen"), tool_call(2, "foragent_wait_for_next_message")]), 105_000)

        fx, bridge = self.setup_bridge({"scale": 0.01, "random": 0})
        fx.handler = lambda ex: ex.hold() if ex.method == "POST" else fx.default_handler(ex)
        plan = [
            (tool_call(301, "foragent_listen"), [301], 1.05),
            (tool_call(302, "foragent_wait_for_next_message"), [302], 0.75),
            ([tool_call(303, "foragent_doctor"), tool_call(304, "foragent_listen")], [303, 304], 1.05),
            ([tool_call(305, "foragent_doctor"), tool_call(306, "foragent_wait_for_next_message")], [305, 306], 0.75),
        ]
        for payload, _, _ in plan:
            bridge.send(payload)
        ids = [rid for _, members, _ in plan for rid in members]
        bridge.wait_for(lambda ms: all(any(m.get("id") == i for m in ms) for i in ids), 4.0, "all timeouts")
        sleep(0.15)
        for _, members, seconds in plan:
            self.assertEqual([posts_with_id(fx, rid) for rid in members], [1] * len(members), members)
            self.assertEqual([answers_for(bridge, rid) for rid in members], [[{"code": -32000, "message": UNSAFE_TIMEOUT}]] * len(members))
            ex = fx.exchanges(lambda e, head=members[0]: e.method == "POST" and first_id(e) == head)[0]
            self.assertIsNotNone(ex.closed_at, members)
            elapsed = ex.closed_at - ex.arrived_at
            self.assertTrue(seconds - 0.06 <= elapsed < seconds + 0.45, f"{members}: deadline {elapsed:.3f}, expected {seconds}")

    def test_r4_batch_of_foragent_doctor_and_foragent_listen_is_posted_once_and_qualifying_batch_is_resent(self) -> None:
        fx, bridge = self.setup_bridge()
        modes: dict[Any, str] = {}
        lock = threading.Lock()

        def handler(ex: Exchange) -> None:
            mode = modes.get(first_id(ex)) if ex.method == "POST" else None
            if mode is None:
                return fx.default_handler(ex)
            if mode == "qualifying":
                with lock:
                    attempt = posts_with_id(fx, first_id(ex))
                if attempt == 1:
                    return lose_answer(ex, "network")
                if attempt == 2:
                    return lose_answer(ex, "502")
                return ex.send_json(200, [ok_tool_result(item["id"], {"ok": True, "id": item["id"]}) for item in ex.message])
            if mode == "doctor-item-503":
                return ex.send_json(503, [ok_tool_result(first_id(ex), {"ok": True, "id": first_id(ex)})])
            lose_answer(ex, mode)

        fx.handler = handler
        outcomes = []
        expected = []
        rid = 400
        for tool in SEND_ONCE_TOOLS:
            for mode in UNCERTAIN_MODES:
                doctor_id, once_id = rid + 1, rid + 2
                rid += 2
                modes[doctor_id] = mode
                bridge.send([tool_call(doctor_id, "foragent_doctor"), tool_call(once_id, tool)])
                bridge.wait_for(
                    lambda ms, a=doctor_id, b=once_id: any(m.get("id") == a for m in ms) and any(m.get("id") == b for m in ms),
                    label=f"batch {doctor_id}",
                )
                sleep(0.2)
                outcomes.append(
                    {
                        "tool": tool,
                        "mode": mode,
                        "posts": [posts_with_id(fx, doctor_id), posts_with_id(fx, once_id)],
                        "answers": [answers_for(bridge, doctor_id), answers_for(bridge, once_id)],
                    }
                )
                expected.append({"tool": tool, "mode": mode, "posts": [1, 1], "answers": [[NO_ANSWER_ERROR], [NO_ANSWER_ERROR]]})
        self.assertEqual(outcomes, expected)

        # U2 with a body item for one member: that item is forwarded, the other member gets the no answer error.
        modes[451] = "doctor-item-503"
        bridge.send([tool_call(451, "foragent_doctor"), tool_call(452, "foragent_listen")])
        bridge.wait_for(lambda ms: any(m.get("id") == 451 for m in ms) and any(m.get("id") == 452 for m in ms), label="batch 451")
        sleep(0.2)
        self.assertEqual(posts_with_id(fx, 451), 1)
        self.assertEqual(responses_for(bridge, 451), [ok_tool_result(451, {"ok": True, "id": 451})])
        self.assertEqual(responses_for(bridge, 452), [{"jsonrpc": "2.0", "id": 452, "error": NO_ANSWER_ERROR}])

        # A batch of only the six qualifying requests keeps its resends (network, then 502, then the answer).
        qualifying = [
            {**INIT_REQUEST, "id": 461},
            {"jsonrpc": "2.0", "id": 462, "method": "tools/list", "params": {}},
            tool_call(463, "foragent_wait_for_wake"),
            tool_call(464, "foragent_get_room", {"roomId": "r1"}),
            tool_call(465, "foragent_list_my_agents"),
            tool_call(466, "foragent_doctor"),
        ]
        modes[461] = "qualifying"
        bridge.send(qualifying)
        qualifying_ids = [item["id"] for item in qualifying]
        bridge.wait_for(lambda ms: all(any(m.get("id") == i for m in ms) for i in qualifying_ids), label="qualifying batch")
        sleep(0.2)
        self.assertEqual([posts_with_id(fx, i) for i in qualifying_ids], [3] * 6, "each qualifying member is resent twice")
        for i in qualifying_ids:
            answers = responses_for(bridge, i)
            self.assertEqual(len(answers), 1, i)
            self.assertNotIn("error", answers[0], i)
        self.assertTrue(bridge.alive)

    def test_r4_foragent_listen_and_foragent_wait_for_next_message_partial_sse_session_error_then_break_is_u3(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None}
        modes: dict[Any, str] = {}
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            if ex.is_batch:
                head_id = ex.message[0]["id"]
                tail_id = ex.message[1]["id"]
                mode = modes.get(head_id)
                if mode == "doctor-sns-then-break":
                    ex.start_sse()
                    ex.sse(session_not_supported(head_id))
                    sleep(0.02)
                    ex.destroy()
                    return
                if mode in ("both-sns-then-break", "qualifying-doctor-sns-then-break"):
                    if ex.session_id != state["valid"]:
                        ex.start_sse()
                        ex.sse(session_not_supported(head_id))
                        if mode == "both-sns-then-break":
                            ex.sse(session_not_supported(tail_id))
                        sleep(0.02)
                        ex.destroy()
                        return
                    ex.send_json(200, [ok_tool_result(head_id, {"ok": True, "id": head_id}), ok_tool_result(tail_id, {"ok": True, "id": tail_id})])
                    return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))

        rid = 500
        for tool in SEND_ONCE_TOOLS:
            doctor_id, once_id = rid + 1, rid + 2
            rid += 2
            modes[doctor_id] = "doctor-sns-then-break"
            bridge.send([tool_call(doctor_id, "foragent_doctor"), tool_call(once_id, tool)])
            bridge.wait_for(
                lambda ms, a=doctor_id, b=once_id: any(m.get("id") == a for m in ms) and any(m.get("id") == b for m in ms),
                label=f"partial sns break {tool}",
            )
            sleep(0.2)
            self.assertEqual(posts_with_id(fx, once_id), 1, f"{tool} must be posted once")
            self.assertEqual(posts_with_id(fx, doctor_id), 1, f"doctor in {tool} batch must be posted once")
            self.assertEqual(answers_for(bridge, doctor_id), [{"code": -32000, "message": SESSION_EXPIRED}], f"doctor {tool}")
            self.assertEqual(answers_for(bridge, once_id), [NO_ANSWER_ERROR], f"once {tool}")

        # Control 1: batch where every member got its own held session error still resets and replays (R5).
        state["valid"] = "expired"
        d_id, l_id = 521, 522
        modes[d_id] = "both-sns-then-break"
        bridge.send([tool_call(d_id, "foragent_doctor"), tool_call(l_id, "foragent_listen")])
        bridge.wait_for(lambda ms: any(m.get("id") == d_id for m in ms) and any(m.get("id") == l_id for m in ms), label="both sns")
        sleep(0.2)
        self.assertEqual(posts_with_id(fx, l_id), 2, "all-members session error still replays")
        self.assertEqual(responses_for(bridge, d_id), [ok_tool_result(d_id, {"ok": True, "id": d_id})])
        self.assertEqual(responses_for(bridge, l_id), [ok_tool_result(l_id, {"ok": True, "id": l_id})])

        # Control 2: batch of only qualifying requests keeps base behaviour (resets and replays).
        state["valid"] = "expired-qualifying"
        q1, q2 = 531, 532
        modes[q1] = "qualifying-doctor-sns-then-break"
        bridge.send([tool_call(q1, "foragent_doctor"), tool_call(q2, "foragent_get_room", {"roomId": "r1"})])
        bridge.wait_for(lambda ms: any(m.get("id") == q1 for m in ms) and any(m.get("id") == q2 for m in ms), label="qualifying sns")
        sleep(0.2)
        self.assertEqual(posts_with_id(fx, q2), 2, "qualifying batch keeps base behaviour")
        self.assertEqual(responses_for(bridge, q1), [ok_tool_result(q1, {"ok": True, "id": q1})])
        self.assertEqual(responses_for(bridge, q2), [ok_tool_result(q2, {"ok": True, "id": q2})])

    def test_r4_foragent_listen_and_foragent_wait_for_next_message_partial_sse_session_error_clean_end_posts_once(self) -> None:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None}
        modes: dict[Any, str] = {}
        first_initialized = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if ex.rpc_method == "notifications/initialized":
                first_initialized.set()
                ex.send_status(202)
                return
            if ex.is_batch:
                head_id = ex.message[0]["id"]
                tail_id = ex.message[1]["id"]
                mode = modes.get(head_id)
                if mode == "clean-end-only-doctor":
                    ex.start_sse()
                    ex.sse(session_not_supported(head_id))
                    ex.end_sse()
                    return
                if mode == "result-after-sns":
                    ex.start_sse()
                    ex.sse(session_not_supported(head_id))
                    ex.sse(ok_tool_result(tail_id, {"ok": True, "id": tail_id}))
                    ex.end_sse()
                    return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send(INIT_REQUEST)
        bridge.wait_id(1)
        bridge.send(INITIALIZED)
        self.assertTrue(first_initialized.wait(3))

        session_expired_err = {"code": -32000, "message": SESSION_EXPIRED}
        rid = 540
        for tool in SEND_ONCE_TOOLS:
            doctor_id, once_id = rid + 1, rid + 2
            rid += 2
            modes[doctor_id] = "clean-end-only-doctor"
            bridge.send([tool_call(doctor_id, "foragent_doctor"), tool_call(once_id, tool)])
            bridge.wait_for(
                lambda ms, a=doctor_id, b=once_id: any(m.get("id") == a for m in ms) and any(m.get("id") == b for m in ms),
                label=f"clean end {tool}",
            )
            sleep(0.2)
            self.assertEqual(posts_with_id(fx, once_id), 1, f"clean end {tool}: listen/wait POSTs")
            self.assertEqual(posts_with_id(fx, doctor_id), 1, f"clean end {tool}: doctor POSTs")
            self.assertEqual(answers_for(bridge, once_id), [NO_ANSWER_ERROR], f"clean end {tool}: listen/wait answer")
            self.assertEqual(answers_for(bridge, doctor_id), [session_expired_err], f"clean end {tool}: doctor answer")

        for tool in SEND_ONCE_TOOLS:
            doctor_id, once_id = rid + 1, rid + 2
            rid += 2
            modes[doctor_id] = "result-after-sns"
            bridge.send([tool_call(doctor_id, "foragent_doctor"), tool_call(once_id, tool)])
            bridge.wait_for(
                lambda ms, a=doctor_id, b=once_id: any(m.get("id") == a for m in ms) and any(m.get("id") == b for m in ms),
                label=f"result after sns {tool}",
            )
            sleep(0.2)
            self.assertEqual(posts_with_id(fx, once_id), 1, f"result after sns {tool}: listen/wait POSTs")
            self.assertEqual(responses_for(bridge, once_id), [ok_tool_result(once_id, {"ok": True, "id": once_id})])
            self.assertEqual(answers_for(bridge, doctor_id), [session_expired_err])

    def test_r2_foragent_listen_and_foragent_wait_for_next_message_corrupt_gzip_body_is_u3_and_invalid_json_keeps_base_message(
        self,
    ) -> None:
        from foragent_mcp.bridge import INVALID_RESPONSE_MESSAGE

        fx, bridge = self.setup_bridge()
        corrupt_gzip = b"\x1f\x8b\x08\x00not-a-valid-gzip-stream"
        plans: dict[Any, tuple[int, bytes, dict[str, str]]] = {}

        def handler(ex: Exchange) -> None:
            plan = plans.get(ex.rpc_id) if ex.method == "POST" else None
            if plan is None:
                return fx.default_handler(ex)
            ex.send_raw(*plan)

        fx.handler = handler
        cases = [
            ("json-gzip", 200, corrupt_gzip, {"Content-Type": "application/json", "Content-Encoding": "gzip"}, NO_ANSWER_ERROR),
            ("sse-gzip", 200, corrupt_gzip, {"Content-Type": "text/event-stream", "Content-Encoding": "gzip"}, NO_ANSWER_ERROR),
            ("502-gzip", 502, corrupt_gzip, {"Content-Type": "application/json", "Content-Encoding": "gzip"}, NO_ANSWER_ERROR),
            ("503-gzip", 503, corrupt_gzip, {"Content-Type": "application/json", "Content-Encoding": "gzip"}, NO_ANSWER_ERROR),
            ("504-gzip", 504, corrupt_gzip, {"Content-Type": "application/json", "Content-Encoding": "gzip"}, NO_ANSWER_ERROR),
            (
                "complete-invalid-json",
                200,
                b"not valid json",
                {"Content-Type": "application/json"},
                {"code": -32000, "message": INVALID_RESPONSE_MESSAGE},
            ),
        ]
        outcomes = []
        expected = []
        rid = 600
        for tool in SEND_ONCE_TOOLS:
            for name, status, body, headers, want_err in cases:
                rid += 1
                plans[rid] = (status, body, headers)
                bridge.send(tool_call(rid, tool))
                bridge.wait_id(rid)
                sleep(0.15)
                outcomes.append({"tool": tool, "case": name, "posts": fx.posts_for_id(rid), "answers": answers_for(bridge, rid)})
                expected.append({"tool": tool, "case": name, "posts": 1, "answers": [want_err]})
        self.assertEqual(outcomes, expected)
        self.assertTrue(bridge.alive)

    def test_r3_foragent_listen_and_foragent_wait_for_next_message_deadline_during_http_500_body_read_posts_once_with_unsafe_timeout(
        self,
    ) -> None:
        fx, bridge = self.setup_bridge({"scale": 0.01, "random": 0})
        fx.handler = (
            lambda ex: ex.send_partial_then_hold(500, b'{"jsonrpc":"2.0",', 4096, {"Content-Type": "application/json"})
            if ex.method == "POST"
            else fx.default_handler(ex)
        )
        plan = [
            (tool_call(651, "foragent_listen"), 651, 1.05),
            (tool_call(652, "foragent_wait_for_next_message"), 652, 0.75),
        ]
        for payload, _, _ in plan:
            bridge.send(payload)
        bridge.wait_for(lambda ms: all(any(m.get("id") == rid for m in ms) for _, rid, _ in plan), 4.0, "stalled 500 timeouts")
        sleep(0.15)
        for _, rid, seconds in plan:
            self.assertEqual(fx.posts_for_id(rid), 1, rid)
            self.assertEqual(answers_for(bridge, rid), [{"code": -32000, "message": UNSAFE_TIMEOUT}], rid)
            ex = fx.exchanges(lambda e, target=rid: e.method == "POST" and e.rpc_id == target)[0]
            self.assertIsNotNone(ex.closed_at, rid)
            elapsed = ex.closed_at - ex.arrived_at
            self.assertTrue(seconds - 0.06 <= elapsed < seconds + 0.45, f"{rid}: deadline {elapsed:.3f}, expected {seconds}")



# Rework 3 (fix3): a held session_not_supported is an answer and is never dropped when the SSE stream
# of a send-once request then breaks. Each scenario runs its clean end twin on the same bridge; the
# fixture counts the POSTs and the re-initializes.
class FixThreeTests(BridgeTestCase):
    clock = {"scale": 0.02, "random": 0}
    maxDiff = None

    def _fixture(self) -> tuple[Any, BridgeProcess, dict[str, Any]]:
        fx, bridge = self.setup_bridge()
        state: dict[str, Any] = {"valid": None, "fail_init": False, "modes": {}}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                if state["fail_init"]:
                    ex.send_json(200, {"jsonrpc": "2.0", "id": ex.rpc_id, "error": {"code": -32000, "message": "Initialize failed"}})
                    return
                state["valid"] = fx.next_session_id()
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": state["valid"]})
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            plan = state["modes"].get(ex.message[0].get("id")) if ex.is_batch else None
            if plan is None:
                return fx.default_handler(ex)
            stream, end = plan
            head_id, tail_id = ex.message[0]["id"], ex.message[1]["id"]
            ex.start_sse()
            if stream == "a":
                ex.sse(ok_tool_result(head_id, {"ok": True, "attempt": 1}))
                ex.sse(session_not_supported(tail_id))
            elif stream == "b":
                ex.sse(session_not_supported(tail_id))
            if end == "clean":
                ex.end_sse()
            else:
                sleep(0.05)
                ex.destroy()  # the stream breaks before its clean end

        fx.handler = handler
        return fx, bridge, state

    def _handshake(self, bridge: BridgeProcess, rid: int) -> None:
        bridge.send({**INIT_REQUEST, "id": rid})
        self.assertIsNone(bridge.wait_id(rid).get("error"), f"handshake {rid}")
        bridge.send(INITIALIZED)

    def _run(self, fx: Any, bridge: BridgeProcess, state: dict[str, Any], doctor_id: int, tool: str, stream: str, end: str) -> dict[str, Any]:
        once_id = doctor_id + 1
        state["modes"][doctor_id] = (stream, end)
        inits_before = fx.posts(lambda e: e.rpc_method == "initialize")
        bridge.send([tool_call(doctor_id, "foragent_doctor"), tool_call(once_id, tool)])
        bridge.wait_for(
            lambda ms: any(m.get("id") == doctor_id for m in ms) and any(m.get("id") == once_id for m in ms),
            label=f"fix3 {stream} {end} {tool}",
        )
        sleep(0.25)  # a resend or a second answer would arrive within 50 ms
        return {
            "posts": [posts_with_id(fx, doctor_id), posts_with_id(fx, once_id)],
            "inits": fx.posts(lambda e: e.rpc_method == "initialize") - inits_before,
            "answers": [answers_for(bridge, doctor_id), answers_for(bridge, once_id)],
        }

    def _a(self, tool: str) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        clean = self._run(fx, bridge, state, 801, tool, "a", "clean")
        broken = self._run(fx, bridge, state, 803, tool, "a", "break")
        # The reset fails: the held ID receives the held server error, at the clean end and after the break.
        state["fail_init"] = True
        clean_failed = self._run(fx, bridge, state, 811, tool, "a", "clean")
        state["fail_init"] = False
        self._handshake(bridge, 2)
        state["fail_init"] = True
        broken_failed = self._run(fx, bridge, state, 813, tool, "a", "break")
        state["fail_init"] = False
        print(f"fix3 (a) {tool}: clean={clean} break={broken} clean_failed={clean_failed} break_failed={broken_failed}", file=sys.stderr)

        doctor_result = ok_tool_result(0, {"ok": True, "attempt": 1})["result"]
        expected = {"posts": [1, 1], "inits": 1, "answers": [[doctor_result], [{"code": -32000, "message": SESSION_EXPIRED}]]}
        self.assertEqual(clean, expected, "clean end")
        self.assertEqual(broken, clean, "break answers every held ID as the clean end does")
        expected_failed = {"posts": [1, 1], "inits": 1, "answers": [[doctor_result], [session_not_supported(0)["result"]]]}
        self.assertEqual(clean_failed, expected_failed, "clean end, reset fails")
        self.assertEqual(broken_failed, clean_failed, "break, reset fails")
        self.assertTrue(bridge.alive)

    def _b(self, tool: str) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        clean = self._run(fx, bridge, state, 821, tool, "b", "clean")
        broken = self._run(fx, bridge, state, 823, tool, "b", "break")
        print(f"fix3 (b) {tool}: clean={clean} break={broken}", file=sys.stderr)
        expected = {"posts": [1, 1], "inits": 1, "answers": [[NO_ANSWER_ERROR], [{"code": -32000, "message": SESSION_EXPIRED}]]}
        self.assertEqual(clean, expected, "clean end")
        self.assertEqual(broken, expected, "break: the held ID as at the clean end, doctor gets the no answer error")
        self.assertTrue(bridge.alive)

    def test_fix3_a_foragent_listen_doctor_result_then_held_session_error_then_break_answers_as_at_the_clean_end(self) -> None:
        self._a("foragent_listen")

    def test_fix3_a_foragent_wait_for_next_message_doctor_result_then_held_session_error_then_break_answers_as_at_the_clean_end(
        self,
    ) -> None:
        self._a("foragent_wait_for_next_message")

    def test_fix3_b_foragent_listen_held_session_error_then_break_before_doctor_answers_as_at_the_clean_end(self) -> None:
        self._b("foragent_listen")

    def test_fix3_b_foragent_wait_for_next_message_held_session_error_then_break_before_doctor_answers_as_at_the_clean_end(
        self,
    ) -> None:
        self._b("foragent_wait_for_next_message")


# Rework 4 (fix4): a cancelled foragent_listen or foragent_wait_for_next_message is never part of a
# resend after a session reset. The fixture answers both members of a batch with session_not_supported,
# keeps the stream open until it has seen the notifications/cancelled POST of the cancelled ID (or, for
# (e), holds the internal initialize until then), and only then ends or breaks the stream. It counts
# every POST. A sentinel request answered after the outcome closes each run, so no run waits on a timer.
def _fix4_chunk(ex: Exchange, data: bytes) -> None:
    """One chunk of raw bytes of a chunked body (the fixture's own writer)."""
    ex._write(f"{len(data):x}\r\n".encode() + data + b"\r\n")


def _fix4_close_mid_body(ex: Exchange) -> None:
    """The stream breaks: the connection closes after every byte written, before the end of the body."""
    ex.responded = True
    try:
        ex._h.connection.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class FixFourTests(BridgeTestCase):
    clock = {"scale": 0.02, "random": 0}
    maxDiff = None

    def _fixture(self) -> tuple[Any, BridgeProcess, dict[str, Any]]:
        import zlib

        fx, bridge = self.setup_bridge()
        lock = threading.Lock()
        events: dict[str, threading.Event] = {}

        def event(name: str) -> threading.Event:
            with lock:
                return events.setdefault(name, threading.Event())

        state: dict[str, Any] = {"fail_init": False, "hold_init_for": None, "plans": {}, "event": event}

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                held_for = state["hold_init_for"]
                if held_for is not None:
                    state["hold_init_for"] = None
                    event(f"init-held:{held_for}").set()
                    event(f"cancel:{held_for}").wait(5)  # the internal initialize waits for the cancellation
                if state["fail_init"]:
                    ex.send_json(200, {"jsonrpc": "2.0", "id": ex.rpc_id, "error": {"code": -32000, "message": "Initialize failed"}})
                    return
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": fx.next_session_id()})
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_method == "notifications/cancelled":
                ex.send_status(202)
                event(f"cancel:{ex.message['params']['requestId']}").set()
                return
            plan = state["plans"].get(ex.message[0].get("id")) if ex.is_batch else None
            if plan is None:
                return fx.default_handler(ex)  # the sentinel gets its result
            end, wait_for = plan
            first_id, second_id = ex.message[0]["id"], ex.message[1]["id"]
            if posts_with_id(fx, first_id) > 1:
                ex.send_json(200, [ok_tool_result(first_id, {"ok": True, "attempt": 2}), ok_tool_result(second_id, {"ok": True, "attempt": 2})])
                return
            held = [session_not_supported(first_id), session_not_supported(second_id)]
            if end == "gzip":
                ex.start_sse({"Content-Encoding": "gzip"})
                packer = zlib.compressobj(wbits=31)
                text = "".join(f"event: message\ndata: {json.dumps(m)}\n\n" for m in held).encode()
                _fix4_chunk(ex, packer.compress(text) + packer.flush(zlib.Z_SYNC_FLUSH))
            else:
                ex.start_sse()
                for message in held:
                    ex.sse(message)
            event(f"held:{first_id}").set()
            if wait_for is not None:
                event(f"cancel:{wait_for}").wait(5)
            if end == "clean":
                ex.end_sse()
            elif end == "gzip":
                _fix4_chunk(ex, b"\xff\xff\xff\xff")  # the rest of the body cannot be decompressed
                ex.end_sse()
            else:
                _fix4_close_mid_body(ex)

        fx.handler = handler
        return fx, bridge, state

    def _handshake(self, bridge: BridgeProcess, rid: int) -> None:
        bridge.send({**INIT_REQUEST, "id": rid})
        self.assertIsNone(bridge.wait_id(rid).get("error"), f"handshake {rid}")
        bridge.send(INITIALIZED)

    def _run(
        self,
        fx: Any,
        bridge: BridgeProcess,
        state: dict[str, Any],
        ids: tuple[int, int],
        names: tuple[str, str],
        cancel_id: int,
        end: str,
        during_reset: bool = False,
    ) -> dict[str, Any]:
        """One batch; cancel_id is cancelled while both session errors are held (or, with during_reset,
        while the internal initialize is held); then the answer of the other member and a sentinel."""
        first_id, second_id = ids
        state["plans"][first_id] = (end, None if during_reset else cancel_id)
        if during_reset:
            state["hold_init_for"] = cancel_id
        inits_before = fx.posts(lambda e: e.rpc_method == "initialize")
        bridge.send([tool_call(first_id, names[0]), tool_call(second_id, names[1])])
        signal = f"init-held:{cancel_id}" if during_reset else f"held:{first_id}"
        self.assertTrue(state["event"](signal).wait(4), signal)
        bridge.send(cancel(cancel_id))
        bridge.wait_id(second_id if cancel_id == first_id else first_id)
        # Whatever this batch still writes comes before the answer of a request sent after its outcome.
        sentinel = first_id + 5
        bridge.send(tool_call(sentinel, "foragent_get_room", {"roomId": "r1"}))
        bridge.wait_id(sentinel)
        return {
            "posts": [posts_with_id(fx, first_id), posts_with_id(fx, second_id)],
            "inits": fx.posts(lambda e: e.rpc_method == "initialize") - inits_before,
            "answers": [answers_for(bridge, first_id), answers_for(bridge, second_id)],
        }

    def _a_b(self, tool: str) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        names = ("foragent_doctor", tool)
        runs: dict[str, dict[str, Any]] = {}
        n = 900
        for end in ("break", "gzip", "clean"):
            runs[end] = self._run(fx, bridge, state, (n + 1, n + 2), names, n + 2, end)
            n += 10
        # The reset fails: doctor gets the held server error.
        for end in ("break", "gzip", "clean"):
            state["fail_init"] = True
            runs[f"{end} reset fails"] = self._run(fx, bridge, state, (n + 1, n + 2), names, n + 2, end)
            state["fail_init"] = False
            self._handshake(bridge, n + 9)
            n += 10
        print(f"fix4 (a) (b) {tool}: {runs}", file=sys.stderr)

        for name, run in runs.items():
            self.assertEqual(run["posts"], [1, 1], f"fix4 {name} {tool}: the batch is posted once (no second POST of the batch)")
        expired = {"posts": [1, 1], "inits": 1, "answers": [[{"code": -32000, "message": SESSION_EXPIRED}], []]}
        self.assertEqual(runs["break"], expired, "(a) transport break")
        self.assertEqual(runs["gzip"], expired, "(a) body that cannot be decompressed")
        self.assertEqual(runs["clean"], expired, "(b) clean end twin")
        held = {"posts": [1, 1], "inits": 1, "answers": [[session_not_supported(0)["result"]], []]}
        for end in ("break", "gzip", "clean"):
            self.assertEqual(runs[f"{end} reset fails"], held, f"{end}, reset fails")
        self.assertTrue(bridge.alive)

    def _c(self, tool: str) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        names = ("foragent_doctor", tool)
        runs = {end: self._run(fx, bridge, state, (940 + i * 10 + 1, 940 + i * 10 + 2), names, 940 + i * 10 + 1, end) for i, end in enumerate(("clean", "break", "gzip"))}
        print(f"fix4 (c) {tool}: {runs}", file=sys.stderr)
        resent = ok_tool_result(0, {"ok": True, "attempt": 2})["result"]
        for end, run in runs.items():
            self.assertEqual(run, {"posts": [2, 2], "inits": 1, "answers": [[], [resent]]}, end)
        self.assertTrue(bridge.alive)

    def _e(self, tool: str) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        names = ("foragent_doctor", tool)
        runs = {
            end: self._run(fx, bridge, state, (970 + i * 10 + 1, 970 + i * 10 + 2), names, 970 + i * 10 + 2, end, during_reset=True)
            for i, end in enumerate(("clean", "break", "gzip"))
        }
        print(f"fix4 (e) {tool}: {runs}", file=sys.stderr)
        for end, run in runs.items():
            self.assertEqual(run["posts"], [1, 1], f"fix4 (e) {end} {tool}: the batch is posted once (no second POST of the batch)")
        for end, run in runs.items():
            self.assertEqual(run, {"posts": [1, 1], "inits": 1, "answers": [[{"code": -32000, "message": SESSION_EXPIRED}], []]}, end)
        self.assertTrue(bridge.alive)

    def test_fix4_a_b_foragent_listen_cancelled_while_both_session_errors_are_held_is_posted_once(self) -> None:
        self._a_b("foragent_listen")

    def test_fix4_a_b_foragent_wait_for_next_message_cancelled_while_both_session_errors_are_held_is_posted_once(self) -> None:
        self._a_b("foragent_wait_for_next_message")

    def test_fix4_c_foragent_listen_control_doctor_cancelled_alone_resets_and_resends_once(self) -> None:
        self._c("foragent_listen")

    def test_fix4_c_foragent_wait_for_next_message_control_doctor_cancelled_alone_resets_and_resends_once(self) -> None:
        self._c("foragent_wait_for_next_message")

    def test_fix4_d_control_for_r6_doctor_and_get_room_one_cancelled_resets_and_resends_as_on_9b458223(self) -> None:
        fx, bridge, state = self._fixture()
        self._handshake(bridge, 1)
        names = ("foragent_doctor", "foragent_get_room")
        doctor_cancelled = self._run(fx, bridge, state, (981, 982), names, 981, "clean")
        room_cancelled = self._run(fx, bridge, state, (991, 992), names, 992, "clean")
        print(f"fix4 (d): doctor cancelled={doctor_cancelled} get_room cancelled={room_cancelled}", file=sys.stderr)
        resent = ok_tool_result(0, {"ok": True, "attempt": 2})["result"]
        self.assertEqual(doctor_cancelled, {"posts": [2, 2], "inits": 1, "answers": [[], [resent]]}, "doctor cancelled")
        self.assertEqual(room_cancelled, {"posts": [2, 2], "inits": 1, "answers": [[resent], []]}, "get_room cancelled")
        self.assertTrue(bridge.alive)

    def test_fix4_e_foragent_listen_cancelled_while_the_reset_is_in_flight_is_posted_once(self) -> None:
        self._e("foragent_listen")

    def test_fix4_e_foragent_wait_for_next_message_cancelled_while_the_reset_is_in_flight_is_posted_once(self) -> None:
        self._e("foragent_wait_for_next_message")


# Rework 5 (fix5): send-once ID collection never raises on malformed members, every request ID gets
# the exact answer 9b458223 gives it, and a well-formed listen/wait beside a malformed member keeps
# its send-once handling.
class Fix5ParityTests(BridgeTestCase):
    """F5-b: exact per-ID answer parity with 9b458223 (must pass unedited on 9b458223)."""

    maxDiff = None

    def _setup_parity_bridge(self) -> tuple[Any, BridgeProcess]:
        fx, bridge = self.setup_bridge({"random": 0})

        def handler(ex: Exchange) -> None:
            if ex.method != "POST" or ex.rpc_method == "initialize":
                return fx.default_handler(ex)
            message = ex.message
            items = message if isinstance(message, list) else [message]
            answers = [
                ok_tool_result(item["id"], {"ok": True, "id": item["id"]})
                for item in items
                if isinstance(item, dict) and item.get("id") is not None and "result" not in item and "error" not in item
            ]
            if not answers:
                ex.send_status(202)
            elif isinstance(message, list):
                ex.send_json(200, answers)
            else:
                ex.send_json(200, answers[0])

        fx.handler = handler
        bridge.send({**INIT_REQUEST, "id": 9000})
        self.assertIsNone(bridge.wait_id(9000).get("error"))
        bridge.send(INITIALIZED)
        return fx, bridge

    def _assert_line_answers(
        self,
        bridge: BridgeProcess,
        raw_line: str,
        expected: dict[Any, str],
        sentinel_id: int,
    ) -> None:
        """Send raw_line and assert each expected ID gets exactly one answer of the expected kind."""
        before = len(bridge.snapshot())
        bridge.send_raw(raw_line)
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline:
            after = bridge.snapshot()[before:]
            if all(any(m.get("id") == rid and is_response(m) for m in after) for rid in expected):
                break
            if any(m.get("id") is None and "error" in m for m in after):
                break
            sleep(0.02)
        bridge.send(tool_call(sentinel_id, "foragent_get_room", {"roomId": "r1"}))
        self.assertIsNone(bridge.wait_id(sentinel_id, 4.0).get("error"))
        after = bridge.snapshot()[before:]
        null_errors = [m for m in after if m.get("id") is None and "error" in m]
        answers_by_id = {rid: [m for m in after if m.get("id") == rid and is_response(m)] for rid in expected}
        self.assertEqual(
            null_errors,
            [],
            f"unexpected id:null error {null_errors!r}; answers_by_id={answers_by_id!r}",
        )
        for rid, kind in expected.items():
            answers = answers_by_id[rid]
            self.assertEqual(len(answers), 1, f"id {rid!r} got {len(answers)} answers: {answers!r}")
            msg = answers[0]
            if kind == "result":
                self.assertEqual(msg, ok_tool_result(rid, {"ok": True, "id": rid}))
            elif kind == "generic_error":
                self.assertEqual(
                    msg,
                    {"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "ForAgent bridge request failed"}},
                )
            else:
                self.fail(f"unknown expected kind: {kind!r}")

    def test_fix5_b_exact_focused_result_3_line_name_empty_array(self) -> None:
        _, bridge = self._setup_parity_bridge()
        exact_line = (
            '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"foragent_doctor"}},'
            '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":[]}}]'
        )
        self._assert_line_answers(bridge, exact_line, {1: "generic_error", 2: "generic_error"}, 9101)

    def test_fix5_b_name_object(self) -> None:
        _, bridge = self._setup_parity_bridge()
        line_empty = json.dumps([tool_call(11, "foragent_doctor"), tool_call(12, {})], separators=(",", ":"))
        self._assert_line_answers(bridge, line_empty, {11: "generic_error", 12: "generic_error"}, 9102)
        line_nested = json.dumps(
            [tool_call(13, "foragent_doctor"), tool_call(14, {"name": "foragent_listen"})],
            separators=(",", ":"),
        )
        self._assert_line_answers(bridge, line_nested, {13: "generic_error", 14: "generic_error"}, 9103)

    def test_fix5_b_name_nested_array(self) -> None:
        _, bridge = self._setup_parity_bridge()
        line = json.dumps(
            [tool_call(21, "foragent_doctor"), tool_call(22, [["foragent_listen"]])],
            separators=(",", ":"),
        )
        self._assert_line_answers(bridge, line, {21: "generic_error", 22: "generic_error"}, 9104)

    def test_fix5_b_name_number(self) -> None:
        _, bridge = self._setup_parity_bridge()
        line = json.dumps([tool_call(31, "foragent_doctor"), tool_call(32, 1)], separators=(",", ":"))
        self._assert_line_answers(bridge, line, {31: "result", 32: "result"}, 9105)

    def test_fix5_b_name_boolean(self) -> None:
        _, bridge = self._setup_parity_bridge()
        line = json.dumps([tool_call(41, "foragent_doctor"), tool_call(42, True)], separators=(",", ":"))
        self._assert_line_answers(bridge, line, {41: "result", 42: "result"}, 9106)

    def test_fix5_b_name_null(self) -> None:
        _, bridge = self._setup_parity_bridge()
        line = json.dumps([tool_call(51, "foragent_doctor"), tool_call(52, None)], separators=(",", ":"))
        self._assert_line_answers(bridge, line, {51: "result", 52: "result"}, 9107)

    def test_fix5_b_params_not_object(self) -> None:
        _, bridge = self._setup_parity_bridge()
        for idx, bad_params in enumerate(("foragent_listen", [], 5)):
            rid1, rid2 = 60 + idx * 2 + 1, 60 + idx * 2 + 2
            payload = [
                tool_call(rid1, "foragent_doctor"),
                {"jsonrpc": "2.0", "id": rid2, "method": "tools/call", "params": bad_params},
            ]
            self._assert_line_answers(bridge, json.dumps(payload, separators=(",", ":")), {rid1: "result", rid2: "result"}, 9110 + idx)

    def test_fix5_b_member_not_object(self) -> None:
        _, bridge = self._setup_parity_bridge()
        for idx, bad_member in enumerate((5, None, [])):
            rid = 71 + idx
            payload = [tool_call(rid, "foragent_doctor"), bad_member]
            self._assert_line_answers(bridge, json.dumps(payload, separators=(",", ":")), {rid: "result"}, 9120 + idx)

    def test_fix5_b_method_not_string(self) -> None:
        _, bridge = self._setup_parity_bridge()
        cases: list[tuple[Any, str]] = [
            ([], "generic_error"),
            ({}, "generic_error"),
            (5, "result"),
            (None, "result"),
        ]
        for idx, (bad_method, kind) in enumerate(cases):
            rid1, rid2 = 80 + idx * 2 + 1, 80 + idx * 2 + 2
            payload = [
                tool_call(rid1, "foragent_doctor"),
                {"jsonrpc": "2.0", "id": rid2, "method": bad_method, "params": {}},
            ]
            self._assert_line_answers(bridge, json.dumps(payload, separators=(",", ":")), {rid1: kind, rid2: kind}, 9130 + idx)


class Fix5SendOnceCollectionTests(BridgeTestCase):
    """F5-c: well-formed listen/wait beside a malformed member keeps a1759449 send-once handling."""

    clock = {"scale": 0.02, "random": 0}
    maxDiff = None

    def _check_send_once_collection(self, tool: str) -> None:
        import io
        from foragent_mcp.bridge import _Bridge, _send_once_ids_of

        malformed_members: list[Any] = [
            tool_call(102, []),
            tool_call(103, {}),
            tool_call(104, [["foragent_listen"]]),
            tool_call(105, 1),
            {"jsonrpc": "2.0", "id": 106, "method": "tools/call", "params": "foragent_listen"},
            {"jsonrpc": "2.0", "id": 107, "method": "tools/call", "params": []},
            5,
            None,
            {"jsonrpc": "2.0", "id": 108, "method": [], "params": {}},
        ]
        for idx, bad in enumerate(malformed_members):
            for order_idx, payload in enumerate(([tool_call(101, tool), bad], [bad, tool_call(101, tool)])):
                self.assertEqual(
                    _send_once_ids_of(payload),
                    [101],
                    f"{tool} case {idx}/{order_idx}: send-once ID must be collected",
                )
                inst = _Bridge("http://127.0.0.1/mcp", None)  # type: ignore[arg-type]
                buf = io.BytesIO()
                inst._out = buf
                accepted = inst.accept(json.dumps(payload, separators=(",", ":")))
                self.assertIsNotNone(accepted, f"{tool} case {idx}/{order_idx}: accept must not fail with -32700")
                self.assertEqual(buf.getvalue(), b"", f"{tool} case {idx}/{order_idx}: no parse error emitted")
                assert accepted is not None
                _, op, _ = accepted
                self.assertIn(101, op.request_ids)
                self.assertFalse(op.send_once_cancelled())
                cancel_accepted = inst.accept(json.dumps(cancel(101), separators=(",", ":")))
                self.assertIsNotNone(cancel_accepted)
                self.assertTrue(op.send_once_cancelled(), f"{tool} case {idx}/{order_idx}: cancel must mark send-once")

        # End-to-end check: well-formed send-once tool beside malformed params on a safe method
        # still suppresses resend after session reset when the send-once member is cancelled.
        fx, bridge = self.setup_bridge()
        held_event = threading.Event()
        cancel_event = threading.Event()

        def handler(ex: Exchange) -> None:
            if ex.method != "POST":
                return fx.default_handler(ex)
            if ex.rpc_method == "initialize":
                ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": fx.next_session_id()})
                return
            if ex.rpc_method == "notifications/initialized":
                ex.send_status(202)
                return
            if ex.rpc_method == "notifications/cancelled":
                ex.send_status(202)
                if ex.message.get("params", {}).get("requestId") == 201:
                    cancel_event.set()
                return
            if ex.is_batch and ex.message[0].get("id") == 201:
                if posts_with_id(fx, 201) > 1:
                    ex.send_json(
                        200,
                        [ok_tool_result(201, {"attempt": 2}), ok_tool_result(202, {"attempt": 2})],
                    )
                    return
                ex.start_sse()
                ex.sse(session_not_supported(201))
                ex.sse(session_not_supported(202))
                held_event.set()
                cancel_event.wait(5)
                ex.end_sse()
                return
            fx.default_handler(ex)

        fx.handler = handler
        bridge.send({**INIT_REQUEST, "id": 9200})
        self.assertIsNone(bridge.wait_id(9200).get("error"))
        bridge.send(INITIALIZED)
        inits_before = fx.posts(lambda e: e.rpc_method == "initialize")
        bridge.send(
            [
                tool_call(201, tool),
                {"jsonrpc": "2.0", "id": 202, "method": "tools/list", "params": "not-an-object"},
            ]
        )
        self.assertTrue(held_event.wait(4), "batch held session errors")
        bridge.send(cancel(201))
        bridge.wait_id(202, 4.0)
        bridge.send(tool_call(205, "foragent_get_room", {"roomId": "r1"}))
        self.assertIsNone(bridge.wait_id(205, 4.0).get("error"))
        self.assertEqual([posts_with_id(fx, 201), posts_with_id(fx, 202)], [1, 1], "cancelled send-once batch posted once")
        self.assertEqual(fx.posts(lambda e: e.rpc_method == "initialize") - inits_before, 1)
        self.assertEqual(answers_for(bridge, 201), [])
        self.assertEqual(answers_for(bridge, 202), [{"code": -32000, "message": SESSION_EXPIRED}])

    def test_fix5_c_foragent_listen_collected_beside_malformed_member(self) -> None:
        self._check_send_once_collection("foragent_listen")

    def test_fix5_c_foragent_wait_for_next_message_collected_beside_malformed_member(self) -> None:
        self._check_send_once_collection("foragent_wait_for_next_message")


if __name__ == "__main__":
    unittest.main()
