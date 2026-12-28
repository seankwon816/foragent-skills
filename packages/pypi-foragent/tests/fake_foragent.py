"""Local fake of the ForAgent authorization server and MCP endpoint. Tests only."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

SCOPES = ["foragent:read", "foragent:call", "foragent:receive"]


class FakeForAgent:
    def __init__(self) -> None:
        self.counts: Counter[str] = Counter()
        self.clients: set[str] = set()
        self.access_tokens: set[str] = set()
        self.refresh_tokens: dict[str, str] = {}
        self.secrets: set[str] = set()
        self.decline = False
        # Opt-in knobs for the bridge sign-in tests; the defaults keep the login tests' behaviour.
        self.expires_in = 3600
        self.refuse_refresh = False
        self.reject_all_tokens = False
        # enforce_expiry refuses an access token past its expires_in, as a real server does.
        self.enforce_expiry = False
        self._token_expiry: dict[str, float] = {}
        # rpc_hook(handler, message) may answer an authorized MCP post itself and return True.
        self.rpc_hook: Any = None
        # post_hook(handler, message) runs before the token check of an MCP post and may answer it itself.
        self.post_hook: Any = None
        # discovery_gate (a threading.Event) holds the protected resource metadata answer until set.
        self.discovery_gate: Any = None
        # refresh_hook(handler, form) runs before a renewal is judged and may answer it itself.
        self.refresh_hook: Any = None
        # Every renewal key and every MCP post (message, bearer) the server saw, in order.
        self.refresh_keys: list[str] = []
        self.mcp_posts: list[tuple[Any, str]] = []
        self._codes: dict[str, tuple[str, str]] = {}
        self._lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _body(self) -> bytes:
                return self.rfile.read(int(self.headers.get("Content-Length") or 0))

            def _send(self, status: int, payload: Any = None, headers: dict[str, str] | None = None) -> None:
                body = b"" if payload is None else json.dumps(payload).encode()
                self.send_response(status)
                if payload is not None:
                    self.send_header("Content-Type", "application/json")
                for name, value in (headers or {}).items():
                    self.send_header(name, value)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def _authorized(self) -> bool:
                bearer = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
                with fake._lock:
                    if bearer in fake.access_tokens and not fake.reject_all_tokens and not fake._expired(bearer):
                        return True
                self._send(
                    401,
                    {"error": "invalid_token"},
                    {
                        "WWW-Authenticate": 'Bearer error="invalid_token", '
                        f'resource_metadata="{fake.origin}/.well-known/oauth-protected-resource/mcp"'
                    },
                )
                return False

            def do_GET(self) -> None:  # noqa: N802
                fake._count("requests")
                url = urlparse(self.path)
                if url.path.startswith("/.well-known/oauth-protected-resource"):
                    if fake.discovery_gate is not None:
                        fake.discovery_gate.wait(30)
                    self._send(
                        200,
                        {
                            "resource": fake.mcp_url,
                            "authorization_servers": [f"{fake.origin}/"],
                            "scopes_supported": SCOPES,
                        },
                    )
                elif url.path == "/.well-known/oauth-authorization-server":
                    self._send(
                        200,
                        {
                            "issuer": f"{fake.origin}/",
                            "authorization_endpoint": f"{fake.origin}/authorize",
                            "token_endpoint": f"{fake.origin}/token",
                            "registration_endpoint": f"{fake.origin}/register",
                            "response_types_supported": ["code"],
                            "grant_types_supported": ["authorization_code", "refresh_token"],
                            "code_challenge_methods_supported": ["S256"],
                            "token_endpoint_auth_methods_supported": ["none"],
                            "scopes_supported": SCOPES,
                        },
                    )
                elif url.path == "/authorize":
                    self._authorize({k: v[0] for k, v in parse_qs(url.query).items()})
                elif url.path == "/mcp":
                    if self._authorized():
                        self._send(405)
                else:
                    self._send(404)

            def _authorize(self, params: dict[str, str]) -> None:
                fake._count("authorize")
                state = params.get("state", "")
                with fake._lock:
                    fake.secrets.update({state, params.get("code_challenge", "")})
                    known = params.get("client_id") in fake.clients
                if fake.decline or not known or params.get("code_challenge_method") != "S256":
                    answer = {"error": "access_denied", "state": state}
                else:
                    code = fake._issue("code")
                    with fake._lock:
                        fake._codes[code] = (params["client_id"], params.get("code_challenge", ""))
                    answer = {"code": code, "state": state}
                self.send_response(302)
                self.send_header("Location", f"{params['redirect_uri']}?{urlencode(answer)}")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                fake._count("requests")
                path = urlparse(self.path).path
                raw = self._body()
                if path == "/register":
                    fake._count("register")
                    meta = json.loads(raw)
                    client_id = f"client_{secrets.token_hex(6)}"
                    with fake._lock:
                        fake.clients.add(client_id)
                    self._send(
                        201,
                        {
                            "client_id": client_id,
                            "client_id_issued_at": 0,
                            "redirect_uris": meta["redirect_uris"],
                            "grant_types": meta.get("grant_types", ["authorization_code", "refresh_token"]),
                            "response_types": ["code"],
                            "token_endpoint_auth_method": "none",
                            "client_name": meta.get("client_name"),
                        },
                    )
                elif path == "/token":
                    self._token({k: v[0] for k, v in parse_qs(raw.decode()).items()})
                elif path == "/mcp":
                    bearer = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
                    with fake._lock:
                        fake.mcp_posts.append((json.loads(raw), bearer))
                    if fake.post_hook is not None and fake.post_hook(self, json.loads(raw)):
                        return
                    if self._authorized():
                        self._rpc(json.loads(raw))
                else:
                    self._send(404)

            def _token(self, form: dict[str, str]) -> None:
                client_id = None
                if form.get("grant_type") == "refresh_token":
                    with fake._lock:
                        fake.refresh_keys.append(form.get("refresh_token", ""))
                    if fake.refresh_hook is not None and fake.refresh_hook(self, form):
                        return
                with fake._lock:
                    if form.get("grant_type") == "authorization_code":
                        record = fake._codes.pop(form.get("code", ""), None)
                        digest = hashlib.sha256(form.get("code_verifier", "").encode()).digest()
                        challenge = base64.urlsafe_b64encode(digest).decode().rstrip("=")
                        if record and record[1] == challenge:
                            fake.counts["code_exchange"] += 1
                            client_id = record[0]
                    elif form.get("grant_type") == "refresh_token":
                        fake.counts["refresh_attempt"] += 1
                        client_id = None if fake.refuse_refresh else fake.refresh_tokens.pop(form.get("refresh_token", ""), None)
                        if client_id:
                            fake.counts["refresh"] += 1
                if not client_id:
                    self._send(400, {"error": "invalid_grant"})
                    return
                access_token = fake._issue("access")
                refresh_token = fake._issue("refresh")
                with fake._lock:
                    fake.access_tokens.add(access_token)
                    fake._token_expiry[access_token] = time.monotonic() + fake.expires_in
                    fake.refresh_tokens[refresh_token] = client_id
                self._send(
                    200,
                    {
                        "access_token": access_token,
                        "token_type": "Bearer",
                        "expires_in": fake.expires_in,
                        "refresh_token": refresh_token,
                        "scope": " ".join(SCOPES),
                    },
                )

            def _rpc(self, message: Any) -> None:
                fake._count("mcp_post")
                if fake.rpc_hook is not None and fake.rpc_hook(self, message):
                    return
                if not isinstance(message, dict):
                    self._send(202)
                elif message.get("method") == "initialize":
                    fake._count("initialize")
                    self._send(
                        200,
                        {
                            "jsonrpc": "2.0",
                            "id": message["id"],
                            "result": {
                                "protocolVersion": message["params"]["protocolVersion"],
                                "capabilities": {"tools": {}},
                                "serverInfo": {"name": "io.foragent/foragent", "version": "1.0.0"},
                            },
                        },
                        {"Mcp-Session-Id": "fake-session"},
                    )
                elif "id" not in message:
                    self._send(202)
                else:
                    self._send(
                        200,
                        {"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Method not found"}},
                    )

            def do_DELETE(self) -> None:  # noqa: N802
                fake._count("requests")
                if self._authorized():
                    self._send(204)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.origin = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.mcp_url = f"{self.origin}/mcp"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def _count(self, name: str) -> None:
        with self._lock:
            self.counts[name] += 1

    def _issue(self, prefix: str) -> str:
        value = f"{prefix}_{secrets.token_hex(12)}"
        with self._lock:
            self.secrets.add(value)
        return value

    def refuse(self, handler: Any) -> None:
        """Answer a post as the token check refuses it (for post_hook)."""
        handler._send(
            401,
            {"error": "invalid_token"},
            {
                "WWW-Authenticate": 'Bearer error="invalid_token", '
                f'resource_metadata="{self.origin}/.well-known/oauth-protected-resource/mcp"'
            },
        )

    def valid_bearer(self, handler: Any) -> bool:
        bearer = (handler.headers.get("Authorization") or "").removeprefix("Bearer ")
        with self._lock:
            return bool(bearer) and bearer in self.access_tokens and not self._expired(bearer)

    def _expired(self, token: str) -> bool:
        # Called with self._lock held.
        return self.enforce_expiry and time.monotonic() > self._token_expiry.get(token, float("inf"))

    def issue_saved_sign_in(self) -> dict[str, Any]:
        """A finished sign-in as the bridge saves it: the client and a pair the server knows."""
        client_id = f"client_{secrets.token_hex(6)}"
        access_token, refresh_token = self._issue("access"), self._issue("refresh")
        with self._lock:
            self.clients.add(client_id)
            self.access_tokens.add(access_token)
            self.refresh_tokens[refresh_token] = client_id
        return {
            "client_info": {
                "client_id": client_id,
                "client_id_issued_at": 0,
                "redirect_uris": ["http://127.0.0.1:1/callback"],
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
                "token_endpoint_auth_method": "none",
                "issuer": f"{self.origin}/",
            },
            "tokens": {
                "access_token": access_token,
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": " ".join(SCOPES),
                "refresh_token": refresh_token,
            },
        }

    def revoke_access_tokens(self) -> None:
        with self._lock:
            self.access_tokens.clear()

    def all_secrets(self) -> list[str]:
        with self._lock:
            return [value for value in self.secrets if value]

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
