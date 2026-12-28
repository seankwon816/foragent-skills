"""Bidirectional MCP stdio-to-Streamable-HTTP bridge.

Each host line is one operation: it is posted on its own, and the bridge owns its lifetime
(pending, answered, cancelled, timed out, or settled by a transport error). Rate limits,
transient failures, lost sessions, cancellation, batches and end of input follow the npm
bridge 1.2.2 and the 2026-12-15 design. Sign-in uses the SDK's OAuth provider through its public
names: the bridge gives it the saved sign-in to renew and keeps passing failures away from it.
"""

from __future__ import annotations

import functools
import io
import json
import logging
import math
import os
import random as _random
import re
import sys
import threading
import time
from collections.abc import AsyncIterator, Callable
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from typing import Any

import anyio
import httpx2
from mcp.client.auth import OAuthClientProvider
from mcp.client.session import ClientSession
from mcp.client.streamable_http import create_mcp_http_client, streamable_http_client
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthToken

from .auth import FileTokenStorage, LoopbackCallbackServer

DEFAULT_MCP_URL = "https://foragent.io/mcp"

# Delays and deadlines of the 2026-12-15 design, in milliseconds. The only place they are set.
MAX_RETRIES = 2  # per budget, after the first attempt; rate limit and transient budgets are separate
RETRY_AFTER_DEFAULT_MS = 1_000
RETRY_AFTER_CAP_MS = 15_000
RETRY_AFTER_JITTER_MS = 1_000
TRANSIENT_STATUSES = frozenset({502, 503, 504})
TRANSIENT_BACKOFF_MS = (500, 1_500)
TRANSIENT_JITTER_MS = 250
SAFE_TIMEOUT_MS = 30_000
UNSAFE_TIMEOUT_MS = 120_000
CANCEL_TIMEOUT_MS = 5_000
DELETE_TIMEOUT_MS = 1_000
SHUTDOWN_DRAIN_MS = 500
SIGN_IN_WAIT_MS = 180_000  # the browser sign-in wait of auth.py; bounds the pause for a renewal
OAUTH_REQUEST_TIMEOUT_MS = 15_000  # each metadata, registration and token request, body included
TOOL_TIMEOUTS_MS = {
    "foragent_listen": 105_000,  # server listen window 90 s + 15 s
    "foragent_wait_for_next_message": 75_000,  # server message wait window 60 s + 15 s
    "foragent_wait_for_wake": 65_000,  # server wake wait limit 50 s + 15 s
}

# Sent again after an uncertain delivery (connection lost, 502/503/504, broken body).
SAFE_METHODS = frozenset({"initialize", "tools/list"})
SAFE_TOOLS = frozenset(
    {
        "foragent_wait_for_wake",
        "foragent_get_room",
        "foragent_list_my_agents",
        "foragent_doctor",
    }
)
# Sent once after an uncertain delivery: the server may have run them, and a second call would
# not return the same turn or message. They are still sent again after a certain non-delivery
# (a successful session reset, the 401 renewal, a 429 wait) and keep their deadlines.
SEND_ONCE_TOOLS = frozenset({"foragent_listen", "foragent_wait_for_next_message"})

SAFE_TIMEOUT_MESSAGE = "Request timed out."
UNSAFE_TIMEOUT_MESSAGE = "Request timed out. It may have gone through, so check before you retry."
NO_ANSWER_MESSAGE = "No answer came back. It may have gone through, so check before you retry."
SESSION_EXPIRED_MESSAGE = "Session expired. Retry this request."
CONNECTION_FAILED_MESSAGE = "Remote MCP connection failed."
INVALID_RESPONSE_MESSAGE = "Remote MCP response was not valid JSON."
SIGN_IN_FAILED_MESSAGE = "Sign-in did not finish. Run foragent login to try again."
GENERIC_FAILURE_MESSAGE = "ForAgent bridge request failed"
SESSION_RESET_FAILED_LOG = "Session reset failed."

_AUTH_STATE = "foragent_bridge_auth"
_LONG_PAST = 1.0  # an expiry time that has passed; 0 would mean "unknown" to the SDK
_NUMBER = re.compile(r"^\d+(?:\.\d+)?$")


class Clock:
    """Real time and real jitter. Request lifetimes and retry waits are scaled by `scale`.

    The cancellation, drain, DELETE and exit bounds never go through `scale`. Tests replace
    the module's CLOCK from their own launcher; the CLI offers no way to change it.
    """

    def __init__(self, scale: float = 1.0, random_source: Callable[[], float] | None = None) -> None:
        self.scale = scale
        self._random = random_source or _random.random

    def now_ms(self) -> float:
        return time.time() * 1000

    def random(self) -> float:
        return self._random()

    def seconds(self, ms: float) -> float:
        return ms * self.scale / 1000


CLOCK = Clock()


def _log(message: str) -> None:
    # Fixed bridge messages only: never headers, tokens, paths or exception text.
    try:
        sys.stderr.write(f"[foragent] {message}\n")
        sys.stderr.flush()
    except (OSError, ValueError):
        pass


def _items(payload: Any) -> list[Any]:
    return payload if isinstance(payload, list) else [payload]


def _is_safe_item(item: Any) -> bool:
    if not isinstance(item, dict):
        return False
    if item.get("method") in SAFE_METHODS:
        return True
    if item.get("method") == "tools/call":
        params = item.get("params")
        return isinstance(params, dict) and params.get("name") in SAFE_TOOLS
    return False


def _is_send_once_item(item: Any) -> bool:
    name = _tool_name(item)
    return isinstance(name, str) and name in SEND_ONCE_TOOLS


def _resends_after_reset(item: Any) -> bool:
    return _is_safe_item(item) or _is_send_once_item(item)


def is_safe_to_retry(payload: Any) -> bool:
    """Safe to send again after an uncertain delivery: a nonempty set of read or wait calls."""
    items = _items(payload)
    return bool(items) and all(_is_safe_item(item) for item in items)


def _is_safe_after_reset(payload: Any) -> bool:
    """Safe to send again after a certain non-delivery (the session reset succeeded)."""
    items = _items(payload)
    return bool(items) and all(_resends_after_reset(item) for item in items)


def _holds_send_once_tool(payload: Any) -> bool:
    """A request or batch that holds foragent_listen or foragent_wait_for_next_message."""
    return any(_is_send_once_item(item) for item in _items(payload))


def _tool_name(item: Any) -> Any:
    if isinstance(item, dict) and item.get("method") == "tools/call" and isinstance(item.get("params"), dict):
        return item["params"].get("name")
    return None


def _is_cancel_only(payload: Any) -> bool:
    items = _items(payload)
    return bool(items) and all(isinstance(item, dict) and item.get("method") == "notifications/cancelled" for item in items)


def timeout_ms_for(payload: Any) -> int:
    """Request lifetime in ms. A batch takes the largest lifetime of its members."""
    items = _items(payload)
    if not items:
        return SAFE_TIMEOUT_MS
    if _is_cancel_only(payload):
        return CANCEL_TIMEOUT_MS
    longest = 0
    for item in items:
        if _resends_after_reset(item):
            name = _tool_name(item)
            item_ms = TOOL_TIMEOUTS_MS.get(name, SAFE_TIMEOUT_MS) if isinstance(name, str) else SAFE_TIMEOUT_MS
        else:
            item_ms = UNSAFE_TIMEOUT_MS
        longest = max(longest, item_ms)
    return longest


def parse_retry_after_ms(
    value: str | None,
    *,
    now_ms: float | None = None,
    random: Callable[[], float] | None = None,
    jitter_cap_ms: int = RETRY_AFTER_JITTER_MS,
) -> int:
    """Wait before a 429 retry: seconds or an HTTP date, capped at 15 s, plus 0 to 999 ms jitter.

    Negative numbers, a missing value and anything unreadable give 1 s; zero stays zero; a past
    date gives zero (as npm 1.2.2).
    """
    base = RETRY_AFTER_DEFAULT_MS
    if isinstance(value, str) and value.strip():
        text = value.strip()
        if _NUMBER.match(text):
            ms = float(text) * 1000  # digits of any length: inf or huge values take the cap
            base = RETRY_AFTER_CAP_MS if not ms < RETRY_AFTER_CAP_MS else min(RETRY_AFTER_CAP_MS, math.floor(ms + 0.5))
        elif not _looks_numeric(text):
            when = _parse_http_date(text)
            if when is not None:
                now = CLOCK.now_ms() if now_ms is None else now_ms
                base = int(min(RETRY_AFTER_CAP_MS, max(0.0, when - now)))
    pick = random if random is not None else CLOCK.random
    jitter = math.floor(max(0.0, min(0.999999, pick())) * jitter_cap_ms) if jitter_cap_ms > 0 else 0
    return int(base + jitter)


def _looks_numeric(text: str) -> bool:
    try:
        number = float(text)
    except ValueError:
        return False
    return not math.isnan(number)


def _parse_http_date(text: str) -> float | None:
    try:
        parsed = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError, OverflowError):
        return None
    if parsed is None or parsed.tzinfo is None:
        return None  # an unknown zone is not a real HTTP date
    try:
        return parsed.timestamp() * 1000
    except (OverflowError, ValueError, OSError):
        return None


async def forward_sse_body(response: Any, on_message: Callable[[Any], None]) -> None:
    """Deliver each JSON `data:` event of an SSE body. Comments and non-JSON frames are skipped.

    If `on_message` raises, the response stream is closed at once, nothing more is delivered,
    and the error reaches the caller once.
    """
    data_lines: list[str] = []

    def flush() -> None:
        if not data_lines:
            return
        payload = "\n".join(data_lines).strip()
        data_lines.clear()
        if not payload:
            return
        try:
            parsed = json.loads(payload)
        except ValueError:
            return
        on_message(parsed)

    lines: AsyncIterator[str] = response.aiter_lines()
    try:
        async for line in lines:
            if line == "":
                flush()
            elif line.startswith("data:"):
                data_lines.append(line[5:].lstrip())
        flush()
    except Exception:
        await response.aclose()
        raise


def _key(request_id: Any) -> str:
    try:
        return json.dumps(request_id, sort_keys=True)
    except (TypeError, ValueError, RecursionError):
        try:
            return repr(request_id)
        except RecursionError:
            return f"<id {id(request_id)}>"


def _request_ids_of(payload: Any) -> list[Any]:
    ids = []
    for item in _items(payload):
        # `id: null` is not a request ID: such a line is forwarded and never answered by the bridge.
        if isinstance(item, dict) and item.get("id") is not None and "result" not in item and "error" not in item:
            ids.append(item["id"])
    return ids


def _send_once_ids_of(payload: Any) -> list[Any]:
    """The IDs of the members that call foragent_listen or foragent_wait_for_next_message."""
    return [item["id"] for item in _items(payload) if _is_send_once_item(item) and item.get("id") is not None]


def _is_answer_only(payload: Any) -> bool:
    """A host line that answers server requests: at least one response and no request with an ID.

    Notifications may share the line; a line that also holds a request of its own is not one.
    """
    answers = any(
        isinstance(item, dict) and "method" not in item and ("result" in item or "error" in item)
        for item in _items(payload)
    )
    return answers and not _request_ids_of(payload)


def _is_jsonrpc_frame(message: Any) -> bool:
    """A JSON-RPC 2.0 request, notification or response; nothing else reaches standard output."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return False
    if "method" in message:
        return isinstance(message["method"], str)
    return "id" in message and ("result" in message or "error" in message)


def _cancelled_ids_of(payload: Any) -> list[Any]:
    ids = []
    for item in _items(payload):
        if isinstance(item, dict) and item.get("method") == "notifications/cancelled":
            params = item.get("params")
            rid = params.get("requestId") if isinstance(params, dict) else None
            if rid is not None:
                ids.append(rid)
    return ids


def _find_initialize(payload: Any) -> dict[str, Any] | None:
    for item in _items(payload):
        if isinstance(item, dict) and item.get("method") == "initialize":
            return item
    return None


def _is_session_not_supported(message: Any) -> bool:
    if not isinstance(message, dict):
        return False
    result = message.get("result")
    if not isinstance(result, dict) or result.get("isError") is not True or not isinstance(result.get("content"), list):
        return False
    for block in result["content"]:
        if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str):
            continue
        try:
            parsed = json.loads(block["text"])
        except ValueError:
            continue
        if isinstance(parsed, dict) and parsed.get("error") == "session_not_supported":
            return True
    return False


def _split_session_errors(message: Any) -> tuple[list[Any], list[Any]]:
    """The session error items of a message (held) and the others (written as they arrive)."""
    items = message if isinstance(message, list) else [message]
    held = [item for item in items if _is_session_not_supported(item)]
    if not held:
        return [], []
    return held, [item for item in items if not _is_session_not_supported(item)]


def _held_session_ids(op: _Operation, held: list[Any]) -> set[str]:
    ids: set[str] = set()
    for item in held:
        if isinstance(item, dict):
            rid = item.get("id")
            if rid is not None and op.has(rid):
                ids.add(_key(rid))
    return ids


def _all_ids_held(op: _Operation, held: list[Any]) -> bool:
    if not op.request_ids:
        return False
    held_ids = _held_session_ids(op, held)
    return all(_key(rid) in held_ids for rid in op.request_ids)


class _BodyReadError(Exception):
    """A response body read failed before any message reached the host (U3 for send-once)."""


class _BridgeError(Exception):
    """A settled failure with a fixed message for the host (never raw exception text)."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class _RenewalFailedError(Exception):
    """A renewal failed for a moment only: the saved sign-in stays as it is."""


class _ReplayCancelledError(Exception):
    """A foragent_listen or foragent_wait_for_next_message was cancelled before its batch was sent again."""


class _Operation:
    """The lifetime of one host line: its request IDs and what happened to each."""

    def __init__(self, request_ids: list[Any], send_once_ids: list[Any] | None = None) -> None:
        self.request_ids = request_ids
        self._ids = {_key(rid) for rid in request_ids}
        self._send_once = {_key(rid) for rid in send_once_ids or []}
        self._cancelled: set[str] = set()
        self._answered: set[str] = set()
        self._scopes: set[anyio.CancelScope] = set()
        self.aborted = False
        self.shutdown = False

    def has(self, rid: Any) -> bool:
        return _key(rid) in self._ids

    def is_cancelled(self, rid: Any) -> bool:
        return self.shutdown or _key(rid) in self._cancelled

    def is_answered(self, rid: Any) -> bool:
        return _key(rid) in self._answered

    def all_cancelled(self) -> bool:
        if self.shutdown:
            return True
        return bool(self.request_ids) and all(_key(rid) in self._cancelled for rid in self.request_ids)

    def send_once_cancelled(self) -> bool:
        """A member that calls foragent_listen or foragent_wait_for_next_message is cancelled."""
        return any(self.shutdown or key in self._cancelled for key in self._send_once)

    def mark_cancelled(self, rid: Any) -> None:
        self._cancelled.add(_key(rid))

    def mark_answered(self, rid: Any) -> None:
        if rid is not None:
            self._answered.add(_key(rid))

    def abort(self, shutdown: bool = False) -> None:
        if shutdown:
            self.shutdown = True
        if self.aborted:
            return
        self.aborted = True
        for scope in list(self._scopes):
            scope.cancel()

    @contextmanager
    def guard(self, deadline: float = math.inf):  # type: ignore[no-untyped-def]
        """A cancel scope that the operation's abort cancels, with an optional deadline."""
        scope = anyio.CancelScope(deadline=deadline)
        self._scopes.add(scope)
        if self.aborted:
            scope.cancel()
        try:
            with scope:
                yield scope
        finally:
            self._scopes.discard(scope)


class _Reset:
    """One shared reset of an expired session. Nothing it learns is used before it succeeded."""

    def __init__(self, failed_session: str) -> None:
        self.failed_session = failed_session
        self.done = anyio.Event()
        self.ok = False
        self.session: str | None = None  # the new session, published only when the reset succeeded
        self.protocol_version: str | None = None
        self.initialized = False  # a result for the internal initialize arrived


class _Send:
    """Per-operation send state, kept across attempts."""

    def __init__(self, payload: Any, suppress: bool, allow_reset: bool, skip_session: bool, reset: _Reset | None) -> None:
        init = _find_initialize(payload)
        self.is_init = init is not None
        self.init_id = init.get("id") if init is not None else None
        self.safe = is_safe_to_retry(payload)  # sent again after an uncertain delivery
        self.safe_after_reset = _is_safe_after_reset(payload)  # sent again after a successful reset
        self.send_once = _holds_send_once_tool(payload)
        self.answer_only = _is_answer_only(payload)
        self.suppress = suppress
        self.allow_reset = allow_reset
        self.skip_session = skip_session
        self.reset = reset  # set for the two sends of a session reset
        self.rate_retries = 0
        self.transient_retries = 0
        self.reset_done = False
        self.sent_session: str | None = None
        self.emitted = False


class _RenewalStorage(FileTokenStorage):
    """The provider's storage: it saves to the file and loads exactly what the renewal took from it."""

    tokens: OAuthToken | None = None
    client: OAuthClientInformationFull | None = None
    renewing = False  # a renewal is under way, not a sign-in by a person

    async def set_tokens(self, tokens: OAuthToken) -> None:
        if not (self.renewing and await self._overtaken()):
            await super().set_tokens(tokens)

    async def _overtaken(self) -> bool:
        """The file no longer holds the pair this renewal began with: a logout, or another bridge's newer pair."""
        try:
            found = await super().get_tokens()
        except ValueError:
            return False
        if found is None:
            return not self.path.exists()
        return self.tokens is not None and found.refresh_token != self.tokens.refresh_token

    async def get_tokens(self) -> OAuthToken | None:
        return self.tokens

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        return self.client


class _SavedSignIn(httpx2.Auth):
    """Sign-in for the bridge and `foragent login` without holding requests back.

    A request carries the saved access token (read through FileTokenStorage) as it is, also when
    it is past its expiry or missing, and waits for its response headers outside any lock, so a
    long `foragent_listen` never delays another request or its cancellation. Only the server's
    refusal (401, or 403 insufficient_scope) starts a renewal: one at a time, at most once per
    operation, with the request deadline paused for at most the browser sign-in wait.

    A renewal starts from the file, never from a key kept in memory, because another bridge may
    have renewed: a newer token in the file is tried first, once per operation. Then the SDK
    provider gets the saved pair marked as expired, so it renews before it signs in. It sees the
    answer only when the renewal succeeded or was refused; after a passing failure its flow is
    closed and the file and its key stay for the next request.

    The bridge never sends the host's request inside the provider flow; the flow is closed first,
    so neither lock is held while the request waits for its answer.
    """

    def __init__(self, provider: OAuthClientProvider, storage: FileTokenStorage) -> None:
        self._provider = provider
        self._storage = storage
        self._given = _RenewalStorage(provider.context.server_url, storage.path)
        provider.context.storage = self._given  # the provider loads it on its first flow
        self._lock: anyio.Lock | None = None
        self._loaded = False
        self._token: str | None = None

    async def _load(self) -> tuple[OAuthToken | None, OAuthClientInformationFull | None]:
        tokens = client = None
        try:
            tokens = await self._storage.get_tokens()
            client = await self._storage.get_client_info()
        except Exception:
            pass  # what cannot be read is as good as not there
        self._token = tokens.access_token if tokens is not None and tokens.access_token else None
        self._loaded = True
        return tokens, client

    def _give(self, tokens: OAuthToken | None, client: OAuthClientInformationFull | None, renew: bool) -> None:
        """Hand the provider the saved sign-in, marked as expired when its flow is to begin with the renewal."""
        context = self._provider.context
        renew = bool(renew and tokens is not None and tokens.refresh_token and client is not None)
        if renew and "bound_issuer" in OAuthToken.model_fields:
            # Since mcp 2.4 the provider renews only a pair marked with its client and the server it is
            # about to ask. The file holds one sign-in per MCP URL, but a pair saved earlier has no mark.
            metadata = context.oauth_metadata
            issuer = str(metadata.issuer) if metadata else f"{context.get_authorization_base_url(context.server_url)}/token"
            tokens = tokens.model_copy(update={"bound_issuer": issuer, "bound_client_id": client.client_id})
        context.current_tokens = self._given.tokens = tokens
        context.client_info = self._given.client = client
        context.token_expiry_time = _LONG_PAST if renew else None
        self._given.renewing = renew

    async def async_auth_flow(self, request: httpx2.Request):  # type: ignore[no-untyped-def, override]
        found = request.extensions.get(_AUTH_STATE)
        state: dict[str, Any] = found if isinstance(found, dict) else {}
        may_renew = not state.get("no_renew")
        if not self._loaded:
            await self._load()

        token = self._token
        while True:
            _set_bearer(request, token)
            response = yield request
            if not _is_auth_challenge(response) or not may_renew or state.get("renewed"):
                return
            _pause_deadline(state)
            if "replay_cancelled" in state:
                state["refusal"] = (response.status_code, response.headers.get("content-type", "").lower(), "")
                with anyio.fail_after(CLOCK.seconds(OAUTH_REQUEST_TIMEOUT_MS)):
                    state["refusal"] = await _read_refusal(response)
            _check_replay(state)
            current = self._token
            if current is not None and current != token and not state.get("took_over"):
                # Another operation renewed meanwhile: use its token, once per operation.
                state["took_over"] = True
                token = current
                _resume_deadline(state)
                continue
            # Read the refusal to its end before the file. Otherwise httpx reads it between the file and the
            # renewal, and a key that a logout or another bridge has replaced by then would still be sent.
            with anyio.fail_after(CLOCK.seconds(OAUTH_REQUEST_TIMEOUT_MS)):
                await response.aread()
            if self._lock is None:
                self._lock = anyio.Lock()
            async with self._lock:
                _check_replay(state)
                tokens, client = await self._load()
                current = self._token
                if current is not None and current != token and not state.get("took_over"):
                    # Another operation or another bridge renewed: its token counts as the take-over.
                    state["took_over"] = True
                    token = current
                    _resume_deadline(state)
                    continue

                state["renewed"] = True
                bad = token
                _set_bearer(request, None)
                # A renewal cannot add a scope, so only a 401 starts with one.
                self._give(tokens, client, renew=response.status_code == 401)
                challenge: httpx2.Response | None = response
                renewed: str | None = None
                flow = self._provider.async_auth_flow(request)
                try:
                    outgoing = await flow.__anext__()
                    while True:
                        if outgoing is request:
                            if renewed is not None:
                                # The provider sends no token that it takes for ended already (the bridge
                                # stood still, a clock jumped) and would renew or sign in again.
                                _set_bearer(request, renewed)
                            sent = _bearer_of(request)
                            if sent is not None and sent != bad:
                                break  # renewed: the request is sent outside both locks
                            if challenge is None:
                                break  # the refusal was used: the request is sent once outside the locks
                            reply, challenge = challenge, None  # the provider gets the refusal in hand
                        else:
                            # A sign-in request (metadata, registration, token). Before the provider
                            # used the refusal, it is the renewal.
                            limit = CLOCK.seconds(OAUTH_REQUEST_TIMEOUT_MS)
                            outgoing.extensions["timeout"] = httpx2.Timeout(limit).as_dict()
                            ends_at = anyio.current_time() + limit
                            reply = yield outgoing
                            with anyio.fail_after(ends_at - anyio.current_time()):
                                body = await reply.aread()
                            if challenge is not None:
                                if not _settles_renewal(reply.status_code, body):
                                    raise _RenewalFailedError
                                if reply.status_code == 200:
                                    renewed = OAuthToken.model_validate_json(body).access_token
                                else:
                                    self._given.renewing = False  # refused: a person signs in now
                        outgoing = await flow.asend(reply)
                except StopAsyncIteration:
                    return  # the provider let the refusal stand
                finally:
                    await flow.aclose()
                await self._load()
            _check_replay(state)
            _resume_deadline(state)
            yield request  # its answer stands
            return


async def _read_refusal(response: httpx2.Response) -> tuple[int, str, str]:
    """The status, content type and body of an answer that would lead to a resend."""
    text = await _read_text(response, propagate_timeout=True)
    return response.status_code, response.headers.get("content-type", "").lower(), text


def _check_replay(state: dict[str, Any]) -> None:
    """Stop before a renewal or a resend that would run a cancelled listen or wait for nobody."""
    cancelled = state.get("replay_cancelled")
    if cancelled is not None and cancelled():
        raise _ReplayCancelledError


def _settles_renewal(status: int, body: bytes) -> bool:
    """The renewal gave a token, or the key was refused. Everything else is a passing failure."""
    if status == 200:
        try:
            return bool(OAuthToken.model_validate_json(body).access_token)
        except ValueError:
            return False
    if status not in (400, 401):
        return False
    try:
        parsed = json.loads(body)
    except (ValueError, RecursionError):
        return True
    error = parsed.get("error") if isinstance(parsed, dict) else None
    return error not in ("temporarily_unavailable", "server_error")


def _set_bearer(request: httpx2.Request, token: str | None) -> None:
    if token:
        request.headers["Authorization"] = f"Bearer {token}"
    elif "authorization" in request.headers:
        del request.headers["authorization"]


def _bearer_of(request: httpx2.Request) -> str | None:
    value = request.headers.get("authorization", "")
    return value[7:] if value.startswith("Bearer ") else None


def _pause_deadline(state: dict[str, Any]) -> None:
    # The request lifetime stops while a renewal runs, for at most the browser sign-in wait.
    if "pause_until" not in state:
        state["pause_until"] = anyio.current_time() + CLOCK.seconds(SIGN_IN_WAIT_MS)
    state["paused"] = True
    scope = state.get("scope")
    if scope is not None:
        scope.deadline = state["pause_until"]


def _resume_deadline(state: dict[str, Any]) -> None:
    if not state.pop("paused", False):
        return
    scope = state.get("scope")
    if scope is not None:
        scope.deadline = anyio.current_time() + state.get("timeout_s", 0.0)


def _is_auth_challenge(response: httpx2.Response) -> bool:
    if response.status_code == 401:
        return True
    return response.status_code == 403 and "insufficient_scope" in response.headers.get("www-authenticate", "")


def _classify(exc: Exception, signing_in: bool) -> str:
    # A failure while the provider renews the sign-in is never retried (a retry would sign in again).
    if signing_in:
        return "sign-in"
    if isinstance(exc, httpx2.TimeoutException):
        return "timeout"
    if isinstance(exc, (httpx2.TransportError, httpx2.StreamError, _BodyReadError)):
        return "network"  # StreamError: the HTTP client read a refusal again whose body had broken off
    if isinstance(exc, ValueError):
        return "invalid"
    return "other"


def _target_url(mcp_url: str | None) -> str:
    return mcp_url or os.environ.get("FORAGENT_MCP_URL") or DEFAULT_MCP_URL


def _oauth_provider(target_url: str) -> tuple[OAuthClientProvider, LoopbackCallbackServer]:
    """The bridge and `foragent login` share this, so both use the same saved sign-in."""
    callback_server = LoopbackCallbackServer()
    client_metadata = OAuthClientMetadata(
        client_name="ForAgent MCP Bridge (PyPI)",
        client_uri="https://foragent.io",
        redirect_uris=[callback_server.redirect_uri],
        grant_types=["authorization_code", "refresh_token"],
        response_types=["code"],
        token_endpoint_auth_method="none",
    )
    oauth_provider = OAuthClientProvider(
        server_url=target_url,
        client_metadata=client_metadata,
        storage=FileTokenStorage(target_url),
        redirect_handler=callback_server.redirect_handler,
        callback_handler=callback_server.callback_handler,
    )
    return oauth_provider, callback_server


async def sign_in(mcp_url: str = DEFAULT_MCP_URL) -> None:
    """Sign in once, as the bridge does at start-up, so a bridge started later finds it saved.

    The SDK provider signs in only when a request needs it, so this sends one
    `initialize` through it; FileTokenStorage saves the result.
    """
    target_url = _target_url(mcp_url)
    oauth_provider, callback_server = _oauth_provider(target_url)
    auth = _SavedSignIn(oauth_provider, FileTokenStorage(target_url))
    try:
        async with create_mcp_http_client(auth=auth) as http_client:
            async with streamable_http_client(target_url, http_client=http_client) as (read_stream, write_stream):
                async with ClientSession(read_stream, write_stream) as session:
                    await session.initialize()
    finally:
        callback_server.close()


class _Bridge:
    def __init__(self, target_url: str, client: httpx2.AsyncClient) -> None:
        self.url = target_url
        self.client = client
        self.session_id: str | None = None
        self.protocol_version: str | None = None
        self.saved_initialize: str | None = None
        self.closing = False
        self.ops: set[_Operation] = set()
        self.active: dict[str, _Operation] = {}
        self.inflight = 0
        self._reset: _Reset | None = None
        self._reset_outcomes: dict[str, bool] = {}  # expired session -> whether its one reset succeeded
        self._tg: Any = None
        self._out = sys.stdout.buffer
        self._out_broken = False

    # Output: the only writer of standard output.
    def write(self, message: Any) -> None:
        if self._out_broken:
            return
        data = (json.dumps(message, separators=(",", ":")) + "\n").encode("utf-8")
        try:
            self._out.write(data)
            self._out.flush()
        except (OSError, ValueError):
            self._out_broken = True

    def write_error(self, rid: Any, code: int, message: str, data: Any = None, has_data: bool = False) -> None:
        error: dict[str, Any] = {"code": code, "message": message}
        if has_data:
            error["data"] = data
        self.write({"jsonrpc": "2.0", "id": rid, "error": error})

    def emit_errors(
        self,
        op: _Operation,
        code: int,
        message: str,
        data: Any = None,
        has_data: bool = False,
        only_ids: set[str] | None = None,
    ) -> None:
        for rid in op.request_ids:
            if only_ids is not None and _key(rid) not in only_ids:
                continue
            if not op.is_cancelled(rid) and not op.is_answered(rid):
                op.mark_answered(rid)
                self.write_error(rid, code, message, data, has_data)

    def emit_non_ok(self, op: _Operation, status: int, content_type: str, text: str) -> None:
        """A non-OK body: each error answers its own ID, an `id: null` error answers the rest."""
        if not op.request_ids:
            return
        fallback = f"Remote MCP HTTP {status}"
        parsed: Any = None
        if "application/json" in content_type:
            try:
                parsed = json.loads(text)
            except (ValueError, RecursionError):
                parsed = None
        if isinstance(parsed, (list, dict)):
            shared: Any = None
            for item in _items(parsed):
                if not _is_jsonrpc_frame(item) or "method" in item:
                    continue
                rid = item.get("id")
                if rid is None:
                    if shared is None and isinstance(item.get("error"), dict):
                        shared = item["error"]
                    continue
                if op.has(rid) and not op.is_cancelled(rid) and not op.is_answered(rid):
                    op.mark_answered(rid)
                    self.write(item)
            if shared is not None:
                self._emit_rpc_error(op, shared, fallback, -32000)
        self.emit_errors(op, -32000, fallback)

    def forward_own_items(self, op: _Operation, content_type: str, text: str) -> None:
        """A 502, 503 or 504 for a send-once request: only items for its own IDs are written.

        The caller answers every other ID with NO_ANSWER_MESSAGE.
        """
        if not op.request_ids or "application/json" not in content_type:
            return
        try:
            parsed = json.loads(text)
        except (ValueError, RecursionError):
            return
        if not isinstance(parsed, (list, dict)):
            return
        for item in _items(parsed):
            if not _is_jsonrpc_frame(item) or "method" in item:
                continue
            rid = item.get("id")
            if rid is not None and op.has(rid) and not op.is_cancelled(rid) and not op.is_answered(rid):
                op.mark_answered(rid)
                self.write(item)

    def _emit_rpc_error(self, op: _Operation, err: Any, fallback_message: str, fallback_code: int) -> None:
        err = err if isinstance(err, dict) else {}
        code = err.get("code")
        message = err.get("message")
        self.emit_errors(
            op,
            code if isinstance(code, (int, float)) and not isinstance(code, bool) else fallback_code,
            message if isinstance(message, str) else fallback_message,
            err.get("data"),
            "data" in err,
        )

    def emit(self, op: _Operation, st: _Send, message: Any) -> None:
        if isinstance(message, list):
            for item in message:
                self.emit(op, st, item)
            return
        if not _is_jsonrpc_frame(message):
            return  # standard output carries JSON-RPC only
        is_response = "method" not in message
        rid = message.get("id")
        if st.is_init and is_response and isinstance(message.get("result"), dict):
            version = message["result"].get("protocolVersion")
            if isinstance(version, str) and version:
                if st.reset is not None:
                    st.reset.protocol_version = version
                else:
                    self.protocol_version = version
        if st.suppress:
            # The internal handshake: its responses never reach the host, server requests do.
            if is_response:
                if st.is_init and st.reset is not None:
                    if rid is not None and rid == st.init_id and "result" in message:
                        st.reset.initialized = True  # only the saved initialize's own ID, never null
                    elif rid in (st.init_id, None) and "error" in message:
                        raise _BridgeError(SESSION_RESET_FAILED_LOG)
                return
            self.write(message)
            return
        if is_response:
            if rid is None:
                if "error" in message and op.request_ids:
                    st.emitted = True
                    self._emit_rpc_error(op, message["error"], GENERIC_FAILURE_MESSAGE, -32000)
                return  # a result for `id: null` answers nothing
            if not op.has(rid) or op.is_cancelled(rid) or op.is_answered(rid):
                return  # never a response for another operation, a cancelled or an answered ID
            op.mark_answered(rid)
        elif op.all_cancelled():
            return
        st.emitted = True
        self.write(message)

    # Waiting and timing
    async def wait(self, op: _Operation, ms: float) -> bool:
        """Wait before a retry; False when the operation was cancelled meanwhile."""
        if op.all_cancelled():
            return False
        if ms <= 0:
            return True
        with op.guard() as scope:
            await anyio.sleep(CLOCK.seconds(ms))
        return not scope.cancel_called

    def transient_delay_ms(self, retry_index: int) -> int:
        base = TRANSIENT_BACKOFF_MS[min(retry_index, len(TRANSIENT_BACKOFF_MS) - 1)]
        jitter = math.floor(max(0.0, min(0.999999, CLOCK.random())) * TRANSIENT_JITTER_MS)
        return base + jitter

    @staticmethod
    def deadline_seconds(payload: Any) -> float:
        if _is_cancel_only(payload):
            return CANCEL_TIMEOUT_MS / 1000  # real time, never scaled
        return CLOCK.seconds(timeout_ms_for(payload))

    # Session reset
    async def reset_session(self, failed_session: str, op: _Operation) -> bool:
        """One shared reset per expired session; True only once the whole reset has succeeded."""
        if op.all_cancelled():
            return False
        if failed_session in self._reset_outcomes:
            # This session was already reset once; its own outcome comes before any in-flight
            # reset of another session.
            return self._reset_outcomes[failed_session]
        reset = self._reset
        if reset is None:
            if not self.saved_initialize:
                return False
            if self.session_id == failed_session:
                self.session_id = None
            reset = _Reset(failed_session)
            self._reset = reset
            reset_op = _Operation([])
            if self.closing:
                reset_op.abort(shutdown=True)
            self.ops.add(reset_op)
            self._tg.start_soon(self._run_reset, reset, reset_op, self.saved_initialize)
        with op.guard() as scope:
            await reset.done.wait()
        if scope.cancel_called:
            return False
        return reset.ok

    async def wait_for_reset(self, op: _Operation) -> bool:
        """A request that meets an in-flight reset waits for it; False when cancelled meanwhile."""
        reset = self._reset
        if reset is None:
            return True
        with op.guard() as scope:
            await reset.done.wait()
        return not scope.cancel_called and not op.all_cancelled()

    async def _run_reset(self, reset: _Reset, reset_op: _Operation, saved_initialize: str) -> None:
        auth_state: dict[str, Any] = {}  # both sends of one reset share one renewal
        try:
            initialize = json.loads(saved_initialize)
            await self.send(
                initialize, reset_op, suppress=True, allow_reset=False, skip_session=True, reset=reset, auth_state=auth_state
            )
            if reset_op.aborted or not reset.initialized:
                raise _BridgeError(SESSION_RESET_FAILED_LOG)
            await self.send(
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                reset_op,
                suppress=True,
                allow_reset=False,
                reset=reset,
                auth_state=auth_state,
            )
            if reset_op.aborted:
                raise _BridgeError(SESSION_RESET_FAILED_LOG)
            reset.ok = True
        except Exception:
            _log(SESSION_RESET_FAILED_LOG)
        finally:
            self.ops.discard(reset_op)
            if reset.ok:
                self.session_id = reset.session
                if reset.protocol_version:
                    self.protocol_version = reset.protocol_version
            else:
                self.session_id = None  # a failed reset leaves the bridge without a session
            self._reset_outcomes[reset.failed_session] = reset.ok
            if self._reset is reset:
                self._reset = None
            reset.done.set()

    async def handle_lost_session(
        self,
        sent_session: str,
        op: _Operation,
        st: _Send,
        partial: bool,
        only_ids: set[str] | None = None,
    ) -> str:
        reset_ok = await self.reset_session(sent_session, op)
        if op.all_cancelled():
            return "done"
        # A cancelled listen or wait is never sent again: the resend would run it once more and its
        # answer could never reach the host. The other members are answered as for a partial attempt.
        if reset_ok and st.safe_after_reset and not partial and not op.send_once_cancelled():
            return "retry"
        if reset_ok:
            if not st.suppress:
                self.emit_errors(op, -32000, SESSION_EXPIRED_MESSAGE, only_ids=only_ids)
            return "done"
        return "failed"

    def _session_for(self, st: _Send) -> str | None:
        if st.skip_session or st.is_init:
            return None
        if st.reset is not None:
            return st.reset.session
        if self._reset is not None and st.answer_only:
            return self._reset.session  # an answer to a server request of the internal handshake
        return self.session_id

    def _version_for(self, st: _Send) -> str | None:
        """The protocol version header: a reset's sends speak the version its initialize named."""
        if st.is_init:
            return None
        reset = st.reset
        if reset is None and self._reset is not None and st.answer_only:
            reset = self._reset
        if reset is not None and reset.protocol_version:
            return reset.protocol_version
        return self.protocol_version

    # HTTP
    async def send(
        self,
        payload: Any,
        op: _Operation,
        *,
        suppress: bool = False,
        allow_reset: bool = True,
        skip_session: bool = False,
        reset: _Reset | None = None,
        auth_state: dict[str, Any] | None = None,
    ) -> None:
        st = _Send(payload, suppress, allow_reset, skip_session, reset)
        timeout_s = self.deadline_seconds(payload)
        timeout_message = SAFE_TIMEOUT_MESSAGE if st.safe else UNSAFE_TIMEOUT_MESSAGE
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        auth_state = {} if auth_state is None else auth_state
        if st.send_once:
            auth_state["replay_cancelled"] = op.send_once_cancelled
        # What the other members get when a cancelled listen or wait stops the next attempt.
        instead: Callable[[], None] | None = None

        while True:
            if op.all_cancelled():
                return
            if reset is None and op.request_ids and not await self.wait_for_reset(op):
                return
            if instead is not None and op.send_once_cancelled():
                instead()
                return
            instead = None
            if reset is not None and st.is_init:
                # Each attempt of the internal initialize stands alone: what an earlier attempt
                # gave (its result, session and version) never decides the reset.
                reset.initialized = False
                reset.session = None
                reset.protocol_version = None
            st.sent_session = self._session_for(st)
            st.emitted = False
            headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
            if st.sent_session:
                headers["Mcp-Session-Id"] = st.sent_session
            version = self._version_for(st)
            if version:
                headers["MCP-Protocol-Version"] = version

            step: tuple[Any, ...] | None = None
            failure: str | None = None
            replay_cancelled = False
            with op.guard(anyio.current_time() + timeout_s) as scope:
                auth_state["scope"] = scope
                auth_state["timeout_s"] = timeout_s
                try:
                    async with self.client.stream(
                        "POST", self.url, content=body, headers=headers, extensions={_AUTH_STATE: auth_state}
                    ) as response:
                        step = await self._read(response, op, st)
                except _BridgeError:
                    raise
                except _ReplayCancelledError:
                    replay_cancelled = True
                except Exception as exc:
                    failure = _classify(exc, signing_in=bool(auth_state.get("paused")))
            signing_in = bool(auth_state.pop("paused", False))
            auth_state["scope"] = None

            if op.aborted or op.all_cancelled():
                return
            sign_in_failed = failure == "sign-in" or (scope.cancelled_caught and signing_in)
            if replay_cancelled or (sign_in_failed and st.send_once and op.send_once_cancelled()):
                # The refusal is the answer, never the sign-in that ran for the resend.
                self.emit_non_ok(op, *auth_state["refusal"])
                return
            if sign_in_failed:
                raise _BridgeError(SIGN_IN_FAILED_MESSAGE)  # never retried: a retry would sign in again
            if scope.cancelled_caught or failure == "timeout":
                raise _BridgeError(timeout_message)
            if failure == "network":
                if not st.emitted and st.safe and st.transient_retries < MAX_RETRIES:
                    st.transient_retries += 1
                    if not await self.wait(op, self.transient_delay_ms(st.transient_retries - 1)):
                        return
                    continue
                raise _BridgeError(CONNECTION_FAILED_MESSAGE if st.safe else NO_ANSWER_MESSAGE)
            if failure == "invalid":
                raise _BridgeError(INVALID_RESPONSE_MESSAGE)
            if failure == "other" or step is None:
                raise _BridgeError(GENERIC_FAILURE_MESSAGE)

            kind = step[0]
            if kind == "done":
                return
            if kind == "wait":
                kept = step[2]
                if kept is not None:
                    instead = functools.partial(self.emit_non_ok, op, *kept)
                    if op.send_once_cancelled():
                        continue  # cancelled before the answer came: no wait for a resend that never comes
                if not await self.wait(op, step[1]):
                    return
                continue
            # A lost session ("lost", trigger, sent session, detail, partial, broken stream error)
            _, trigger, sent_session, detail, partial, broken = step
            only_ids = _held_session_ids(op, detail) if st.send_once and trigger != "http404" else None
            outcome = await self.handle_lost_session(sent_session, op, st, partial, only_ids)
            if outcome == "retry":
                instead = functools.partial(self.emit_errors, op, -32000, SESSION_EXPIRED_MESSAGE, only_ids=only_ids)
                continue
            if outcome == "failed":
                if trigger == "http404":
                    if st.suppress:
                        raise _BridgeError("Remote MCP HTTP 404")
                    content_type, text = detail
                    self.emit_non_ok(op, 404, content_type, text)
                    return
                self.emit(op, st, detail)
            if broken is None or op.aborted or op.all_cancelled():
                return
            if all(op.is_answered(rid) or op.is_cancelled(rid) for rid in op.request_ids):
                return
            # The stream of a send-once request broke after its held session errors: each ID still
            # without an answer gets what the break alone gives it (st.safe is False here).
            failure = _classify(broken, signing_in=False)
            if failure == "network":
                raise _BridgeError(NO_ANSWER_MESSAGE)
            raise _BridgeError(INVALID_RESPONSE_MESSAGE if failure == "invalid" else GENERIC_FAILURE_MESSAGE)

    async def _read(self, response: httpx2.Response, op: _Operation, st: _Send) -> tuple[Any, ...]:
        status = response.status_code
        if status == 429 and st.rate_retries < MAX_RETRIES:
            st.rate_retries += 1
            kept = await _read_refusal(response) if st.send_once else None
            return ("wait", parse_retry_after_ms(response.headers.get("retry-after")), kept)
        if status in TRANSIENT_STATUSES and st.safe and st.transient_retries < MAX_RETRIES:
            st.transient_retries += 1
            return ("wait", self.transient_delay_ms(st.transient_retries - 1), None)
        content_type = response.headers.get("content-type", "").lower()
        if status == 404 and st.sent_session and st.allow_reset and not st.reset_done:
            st.reset_done = True
            text = await _read_text(response, propagate_timeout=st.send_once)
            return ("lost", "http404", st.sent_session, (content_type, text), False, None)

        next_session = response.headers.get("mcp-session-id")
        if next_session:
            if st.reset is not None:
                st.reset.session = next_session  # published only when the whole reset succeeded
            else:
                self.session_id = next_session

        if status in (202, 204):
            return ("done",)
        if not 200 <= status < 300:
            if st.send_once and status in TRANSIENT_STATUSES:
                try:
                    raw = await response.aread()
                except httpx2.TimeoutException:
                    raise
                except Exception as exc:
                    raise _BodyReadError() from exc
                text = raw.decode("utf-8", errors="replace")
                if st.suppress:
                    raise _BridgeError(f"Remote MCP HTTP {status}")
                self.forward_own_items(op, content_type, text)
                return ("done",)
            text = await _read_text(response, propagate_timeout=st.send_once)
            if st.suppress:
                raise _BridgeError(f"Remote MCP HTTP {status}")
            self.emit_non_ok(op, status, content_type, text)
            return ("done",)

        if "text/event-stream" in content_type:
            lost: list[Any] = []

            def on_message(message: Any) -> None:
                if op.all_cancelled():
                    return
                if st.sent_session and st.allow_reset and not st.reset_done:
                    held, rest = _split_session_errors(message)
                    if held:
                        lost.extend(held)  # only the session error is held
                        if rest:
                            self.emit(op, st, rest)
                        return
                self.emit(op, st, message)

            broken: Exception | None = None
            try:
                await forward_sse_body(response, on_message)
            except _BridgeError:
                raise
            except Exception as exc:
                if not st.send_once:
                    if not (lost and isinstance(exc, httpx2.TransportError)):
                        raise
                    # A held session error decides also when the stream then breaks.
                elif isinstance(exc, httpx2.TimeoutException):
                    raise
                elif lost:
                    # A held session error is an answer: it is handled as at a clean end, then each
                    # ID still without an answer gets what the break alone gives it.
                    broken = exc if st.emitted else _BodyReadError()
                elif not st.emitted:
                    raise _BodyReadError() from exc
                else:
                    raise
            if lost:
                st.reset_done = True
                # Anything written to the host in this attempt, before or after the session
                # error, rules out a replay of the attempt. For a send-once request, every
                # member with an ID must also be answered by its own held session error.
                partial = st.emitted or (st.send_once and not _all_ids_held(op, lost))
                return ("lost", "sse", st.sent_session, lost, partial, broken)
            return ("done",)

        try:
            raw = await response.aread()
        except httpx2.TimeoutException:
            raise
        except Exception as exc:
            if st.send_once and not st.emitted:
                raise _BodyReadError() from exc
            raise
        text = raw.decode("utf-8", errors="replace")
        if not text.strip():
            return ("done",)
        parsed = json.loads(text)
        if st.sent_session and st.allow_reset and not st.reset_done:
            held, rest = _split_session_errors(parsed)
            if held:
                st.reset_done = True
                if rest:
                    self.emit(op, st, rest)  # the other items of a batch are written as they are
                partial = st.emitted or (st.send_once and not _all_ids_held(op, held))
                return ("lost", "json", st.sent_session, held, partial, None)
        self.emit(op, st, parsed)
        return ("done",)

    # Host lines
    def accept(self, line: str) -> tuple[Any, _Operation, list[_Operation]] | None:
        """Register one host line. Any line is either forwarded or answered with -32700."""
        trimmed = line.strip()
        if not trimmed:
            return None
        try:
            payload = json.loads(trimmed)
            initialize = _find_initialize(payload)
            saved = json.dumps(initialize, separators=(",", ":")) if initialize is not None else None
            json.dumps(payload, separators=(",", ":"))  # what send() will post must serialize
            request_ids = _request_ids_of(payload)
            send_once_ids = _send_once_ids_of(payload)
            keys = [_key(rid) for rid in request_ids]
            cancel_keys = [(rid, _key(rid)) for rid in _cancelled_ids_of(payload)]
        except (ValueError, TypeError, RecursionError):
            self.write_error(None, -32700, "Parse error")
            return None
        if saved is not None:
            self.saved_initialize = saved  # memory only, for a session reset
        op = _Operation(request_ids, send_once_ids)
        if self.closing:
            op.abort(shutdown=True)
        targets = []
        for rid, key in cancel_keys:
            target = self.active.get(key)
            if target is not None:
                target.mark_cancelled(rid)
                targets.append(target)
        self.ops.add(op)
        for key in keys:
            self.active[key] = op
        self.inflight += 1
        return payload, op, targets

    async def run_line(self, payload: Any, op: _Operation, targets: list[_Operation]) -> None:
        try:
            await self.send(payload, op)
            if not op.all_cancelled():
                self.emit_errors(op, -32000, NO_ANSWER_MESSAGE)
        except _BridgeError as exc:
            if not op.all_cancelled():
                _log(exc.message)
                self.emit_errors(op, -32000, exc.message)
        except Exception:
            if not op.all_cancelled():
                _log(GENERIC_FAILURE_MESSAGE)
                self.emit_errors(op, -32000, GENERIC_FAILURE_MESSAGE)
        finally:
            self.ops.discard(op)
            for rid in op.request_ids:
                if self.active.get(_key(rid)) is op:
                    del self.active[_key(rid)]
            for target in targets:
                if target.all_cancelled():
                    target.abort()
            self.inflight -= 1

    async def run(self, on_eof: Callable[[], None] | None = None) -> None:
        async with anyio.create_task_group() as tg:
            self._tg = tg
            async with anyio.create_task_group() as lines_tg:
                stdin = anyio.wrap_file(io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", errors="replace"))
                async for line in stdin:
                    accepted = self.accept(line)
                    if accepted is not None:
                        lines_tg.start_soon(self.run_line, *accepted)
                # End of input: stop intake, cancel everything, drain briefly.
                self.closing = True
                if on_eof is not None:
                    on_eof()
                for op in list(self.ops):
                    op.abort(shutdown=True)
                with anyio.move_on_after(SHUTDOWN_DRAIN_MS / 1000):
                    while self.inflight:
                        await anyio.sleep(0.01)
                lines_tg.cancel_scope.cancel()
            tg.cancel_scope.cancel()
        if self.session_id:
            await self._delete_session(self.session_id)

    async def _delete_session(self, session_id: str) -> None:
        headers = {"Mcp-Session-Id": session_id}
        if self.protocol_version:
            headers["MCP-Protocol-Version"] = self.protocol_version
        with anyio.move_on_after(DELETE_TIMEOUT_MS / 1000):
            try:
                response = await self.client.request(
                    "DELETE", self.url, headers=headers, extensions={_AUTH_STATE: {"no_renew": True}}
                )
                await response.aclose()
            except Exception:
                pass


async def run_bridge(mcp_url: str = DEFAULT_MCP_URL) -> None:
    target_url = _target_url(mcp_url)
    static_token = os.environ.get("FORAGENT_ACCESS_TOKEN")
    # SDK and HTTP library log records can carry sign-in values or exception text; the bridge
    # writes its own fixed lines instead.
    logging.disable(logging.CRITICAL)

    callback_server: LoopbackCallbackServer | None = None
    headers: dict[str, str] | None = None
    auth: httpx2.Auth | None = None

    if static_token:
        headers = {"Authorization": f"Bearer {static_token}"}
    else:
        oauth_provider, callback_server = _oauth_provider(target_url)
        auth = _SavedSignIn(oauth_provider, FileTokenStorage(target_url))

    closer: threading.Thread | None = None

    def close_callback_server() -> None:
        # The loopback server takes up to its poll interval to stop; start that at end of input
        # so it overlaps the drain and the DELETE instead of adding to the exit time.
        nonlocal closer
        if callback_server is not None and closer is None:
            closer = threading.Thread(target=callback_server.close, daemon=True)
            closer.start()

    try:
        async with create_mcp_http_client(headers=headers, auth=auth) as http_client:
            await _Bridge(target_url, http_client).run(on_eof=close_callback_server)
    finally:
        if callback_server is not None:
            if closer is None:
                callback_server.close()
            else:
                closer.join(timeout=0.3)


async def _read_text(response: httpx2.Response, *, propagate_timeout: bool = False) -> str:
    try:
        raw = await response.aread()
    except httpx2.TimeoutException:
        if propagate_timeout:
            raise
        return ""
    except httpx2.HTTPError:
        return ""
    return raw.decode("utf-8", errors="replace")
