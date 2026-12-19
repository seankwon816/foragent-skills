"""Programmable local MCP endpoint for the bridge tests. Tests only; listens on 127.0.0.1.

Each request to /mcp becomes an `Exchange` handed to `fixture.handler`. The handler answers
with JSON, a status, or a server-sent event stream it writes step by step, breaks the
connection, or leaves the request open until the client goes away. Every request is
counted in `fixture.log`, so counts in the tests come from the server, not the bridge.
Every response carries a marked header the bridge must never print.
"""

from __future__ import annotations

import json
import secrets
import select
import socket
import struct
import threading
import time
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

MARKER_HEADER = "X-Fixture-Marker"


def init_result(request_id: Any, protocol_version: str = "2025-03-26") -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "result": {
            "protocolVersion": protocol_version,
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "io.foragent/foragent", "version": "1.0.0"},
        },
    }


def ok_tool_result(request_id: Any, data: Any = None) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "result": {"content": [{"type": "text", "text": json.dumps({"ok": True} if data is None else data)}]},
    }


def session_not_supported(request_id: Any) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "result": {
            "isError": True,
            "content": [
                {
                    "type": "text",
                    "text": json.dumps(
                        {
                            "youAre": "@06",
                            "ok": False,
                            "error": "session_not_supported",
                            "message": "This AI app does not keep an MCP session, so a call line cannot be held here.",
                        }
                    ),
                }
            ],
        },
    }


def rpc_error(status_message: str, code: int = -32000) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "error": {"code": code, "message": status_message}, "id": None}


class Exchange:
    """One HTTP request and the tools to answer it."""

    def __init__(self, fixture: BridgeFixture, handler: BaseHTTPRequestHandler, method: str, body: bytes) -> None:
        self.fixture = fixture
        self._h = handler
        self.method = method
        self.headers = handler.headers
        self.session_id: str | None = handler.headers.get("Mcp-Session-Id")
        self.protocol_version: str | None = handler.headers.get("MCP-Protocol-Version")
        self.authorization: str | None = handler.headers.get("Authorization")
        self.body = body
        try:
            self.message: Any = json.loads(body) if body else None
        except ValueError:
            self.message = None
        self.responded = False
        self.arrived_at = time.monotonic()
        self.closed_at: float | None = None

    # What was sent
    @property
    def rpc_method(self) -> str | None:
        return self.message.get("method") if isinstance(self.message, dict) else None

    @property
    def rpc_id(self) -> Any:
        return self.message.get("id") if isinstance(self.message, dict) else None

    @property
    def tool(self) -> str | None:
        if isinstance(self.message, dict) and self.message.get("method") == "tools/call":
            return (self.message.get("params") or {}).get("name")
        return None

    @property
    def is_batch(self) -> bool:
        return isinstance(self.message, list)

    # Answers
    def _write(self, data: bytes) -> bool:
        try:
            self._h.wfile.write(data)
            return True
        except OSError:
            return False

    def _start(self, status: int, headers: dict[str, str]) -> None:
        self.responded = True
        self._h.send_response(status)
        self._h.send_header(MARKER_HEADER, self.fixture.marker)
        self._h.send_header("Connection", "close")
        for name, value in headers.items():
            self._h.send_header(name, value)
        try:
            self._h.end_headers()
        except OSError:
            pass

    def send_json(self, status: int, payload: Any = None, headers: dict[str, str] | None = None) -> None:
        body = b"" if payload is None else json.dumps(payload).encode()
        merged = {"Content-Length": str(len(body))}
        if payload is not None:
            merged["Content-Type"] = "application/json"
        merged.update(headers or {})
        self._start(status, merged)
        self._write(body)

    def send_json_slowly(self, status: int, payload: Any, first_bytes: int, pause: float) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode()
        self._start(status, {"Content-Type": "application/json", "Content-Length": str(len(body))})
        self._write(body[:first_bytes])
        time.sleep(pause)
        self._write(body[first_bytes:])

    def send_json_then_break(self, status: int, payload: Any, first_bytes: int, pause: float = 0.03) -> None:
        """Announce the whole body, write its first bytes, then break the connection."""
        body = json.dumps(payload, separators=(",", ":")).encode()
        self._start(status, {"Content-Type": "application/json", "Content-Length": str(len(body))})
        self._write(body[:first_bytes])
        time.sleep(pause)
        self.destroy()

    def send_raw(self, status: int, body: bytes, headers: dict[str, str] | None = None) -> None:
        merged = {"Content-Length": str(len(body))}
        merged.update(headers or {})
        self._start(status, merged)
        self._write(body)

    def send_partial_then_hold(
        self, status: int, partial: bytes, content_length: int, headers: dict[str, str] | None = None, timeout: float = 20.0
    ) -> bool:
        """Announce a longer body, write its first bytes, then leave the socket open until the client closes."""
        merged = {"Content-Length": str(content_length)}
        merged.update(headers or {})
        self._start(status, merged)
        self._write(partial)
        return self.wait_closed(timeout)

    def send_status(self, status: int = 202) -> None:
        self.send_json(status)

    def start_sse(self, headers: dict[str, str] | None = None) -> None:
        merged = {"Content-Type": "text/event-stream", "Cache-Control": "no-store", "Transfer-Encoding": "chunked"}
        merged.update(headers or {})
        self._start(200, merged)

    def raw(self, text: str) -> bool:
        data = text.encode()
        return self._write(f"{len(data):x}\r\n".encode() + data + b"\r\n")

    def sse(self, message: Any) -> bool:
        return self.raw(f"event: message\ndata: {json.dumps(message)}\n\n")

    def end_sse(self) -> None:
        self._write(b"0\r\n\r\n")

    def destroy(self) -> None:
        """Break the connection at once (TCP reset), without finishing any response."""
        self.responded = True
        sock = self._h.connection
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        except OSError:
            pass
        try:
            sock.close()
        except OSError:
            pass

    def wait_closed(self, timeout: float) -> bool:
        """Wait until the client closes this connection. True when it did within `timeout`."""
        sock = self._h.connection
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and not self.fixture.closed:
            try:
                ready, _, _ = select.select([sock], [], [], 0.02)
            except (OSError, ValueError):
                self.closed_at = time.monotonic()
                return True
            if ready:
                try:
                    data = sock.recv(1024)
                except OSError:
                    data = b""
                if not data:
                    self.closed_at = time.monotonic()
                    return True
        return False

    def hold(self, timeout: float = 20.0) -> bool:
        """Leave the request open until the client goes away."""
        self.responded = True
        return self.wait_closed(timeout)


class BridgeFixture:
    def __init__(self) -> None:
        self.marker = f"hdr-marker-{secrets.token_hex(8)}"
        self.log: list[Exchange] = []
        self.closed = False
        self._lock = threading.Lock()
        self._session_seq = 0
        self.handler: Callable[[Exchange], None] = self.default_handler
        fixture = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def handle(self) -> None:
                self.close_connection = True
                try:
                    self.handle_one_request()
                except OSError:
                    pass

            def finish(self) -> None:
                try:
                    super().finish()
                except OSError:
                    pass

            def _dispatch(self, method: str) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                ex = Exchange(fixture, self, method, body)
                with fixture._lock:
                    fixture.log.append(ex)
                if self.path.split("?")[0] != "/mcp":
                    ex.send_json(404, {"error": "not_found"})
                    return
                fixture.handler(ex)
                if not ex.responded:
                    ex.hold()

            def do_POST(self) -> None:  # noqa: N802
                self._dispatch("POST")

            def do_GET(self) -> None:  # noqa: N802
                self._dispatch("GET")

            def do_DELETE(self) -> None:  # noqa: N802
                self._dispatch("DELETE")

        class Server(ThreadingHTTPServer):
            daemon_threads = True

        self._server = Server(("127.0.0.1", 0), Handler)
        self.mcp_url = f"http://127.0.0.1:{self._server.server_address[1]}/mcp"
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()

    def next_session_id(self) -> str:
        with self._lock:
            self._session_seq += 1
            return f"fixture-session-{self._session_seq}"

    def default_handler(self, ex: Exchange) -> None:
        if ex.method == "DELETE":
            ex.send_status(204)
        elif ex.method != "POST":
            ex.send_status(405)
        elif ex.rpc_method == "initialize":
            ex.send_json(200, init_result(ex.rpc_id), {"Mcp-Session-Id": self.next_session_id()})
        elif isinstance(ex.message, dict) and "id" not in ex.message:
            ex.send_status(202)
        elif isinstance(ex.message, dict) and ("result" in ex.message or "error" in ex.message):
            ex.send_status(202)
        else:
            ex.send_json(200, ok_tool_result(ex.rpc_id))

    # Counting (from the server side)
    def exchanges(self, predicate: Callable[[Exchange], bool] = lambda ex: True) -> list[Exchange]:
        with self._lock:
            return [ex for ex in self.log if predicate(ex)]

    def posts(self, predicate: Callable[[Exchange], bool] = lambda ex: True) -> int:
        return len(self.exchanges(lambda ex: ex.method == "POST" and predicate(ex)))

    def posts_for_id(self, request_id: Any) -> int:
        return self.posts(lambda ex: ex.rpc_id == request_id and "result" not in (ex.message or {}))

    def deletes(self) -> int:
        return len(self.exchanges(lambda ex: ex.method == "DELETE"))

    def close(self) -> None:
        self.closed = True
        self._server.shutdown()
        self._server.server_close()
