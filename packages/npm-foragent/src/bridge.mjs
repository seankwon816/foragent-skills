import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { ForAgentOAuthClient } from './oauth.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const LOGIN_INITIALIZE_REQUEST = Object.freeze({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'foragent', version: pkg.version },
  },
});

const log = (msg) => process.stderr.write(`[foragent] ${msg}\n`);

const MAX_RETRIES = 2;
const RETRY_AFTER_DEFAULT_MS = 1_000;
const RETRY_AFTER_CAP_MS = 15_000;
const RETRY_AFTER_JITTER_MS = 1_000;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_BACKOFF_MS = [500, 1_500];
const TRANSIENT_JITTER_MS = 250;

const SAFE_TIMEOUT_MESSAGE = 'Request timed out.';
const UNSAFE_TIMEOUT_MESSAGE = 'Request timed out. It may have gone through, so check before you retry.';
const NO_ANSWER_MESSAGE = 'No answer came back. It may have gone through, so check before you retry.';

// Sent again after an uncertain delivery (connection lost, 502/503/504, broken body).
const SAFE_METHODS = new Set(['initialize', 'tools/list']);
const SAFE_TOOLS = new Set([
  'foragent_wait_for_wake',
  'foragent_get_room',
  'foragent_list_my_agents',
  'foragent_doctor',
]);
// Sent once after an uncertain delivery: the server may have run them, and a second call
// would not return the same turn or message. They are still sent again after a certain
// non-delivery (a successful session reset, the 401 renewal, a 429 wait) and keep their deadlines.
const SEND_ONCE_TOOLS = new Set([
  'foragent_listen',
  'foragent_wait_for_next_message',
]);

// Safe and send-once requests keep their server limit + 15 s (at least 30 s).
// Every other request gets 120 s so only a hung connection trips it (a false timeout invites a duplicate):
//   foragent_send_reply: server may hold the call up to 30 s
//   foragent_call: server may hold the call up to 30 s
//   foragent_send, foragent_close_room, unknown tools, other methods: no server hold loop
export const DEFAULT_TIMEOUTS_MS = Object.freeze({
  defaultMs: 30_000,
  unsafeMs: 120_000,
  cancelMs: 5_000,
  deleteMs: 1_000,
  shutdownDrainMs: 500,
  tools: Object.freeze({
    // Server listen window 90 s (+15 s; max listen wait 50 s)
    foragent_listen: 105_000,
    // Server message wait window 60 s (+15 s; max wait 50 s)
    foragent_wait_for_next_message: 75_000,
    // Server wake wait limit 50 s (+15 s)
    foragent_wait_for_wake: 65_000,
  }),
});

function isSafeItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (SAFE_METHODS.has(item.method)) return true;
  if (item.method === 'tools/call') return SAFE_TOOLS.has(item.params?.name);
  return false;
}

function isSendOnceItem(item) {
  return Boolean(item && typeof item === 'object' && item.method === 'tools/call' && SEND_ONCE_TOOLS.has(item.params?.name));
}

function isResendableAfterResetItem(item) {
  return isSafeItem(item) || isSendOnceItem(item);
}

// Safe to send again after an uncertain delivery: a nonempty set of safe requests.
export function isSafeToRetry(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0) return false;
  return items.every(isSafeItem);
}

// Safe to send again after a certain non-delivery (the session reset succeeded).
function isSafeToResendAfterReset(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0) return false;
  return items.every(isResendableAfterResetItem);
}

// A request (or batch) that holds foragent_listen or foragent_wait_for_next_message.
function holdsSendOnceTool(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  return items.some(isSendOnceItem);
}

export function timeoutMsFor(payload, timeouts = DEFAULT_TIMEOUTS_MS) {
  const defaultMs = timeouts?.defaultMs ?? DEFAULT_TIMEOUTS_MS.defaultMs;
  const unsafeMs = timeouts?.unsafeMs ?? DEFAULT_TIMEOUTS_MS.unsafeMs;
  const cancelMs = timeouts?.cancelMs ?? DEFAULT_TIMEOUTS_MS.cancelMs;
  const toolMap = { ...DEFAULT_TIMEOUTS_MS.tools, ...(timeouts?.tools || {}) };
  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0) return defaultMs;
  if (items.every((item) => item?.method === 'notifications/cancelled')) return cancelMs;
  let maxMs = 0;
  for (const item of items) {
    let itemMs;
    if (isResendableAfterResetItem(item)) {
      const name = item.method === 'tools/call' ? item.params?.name : null;
      itemMs = (typeof name === 'string' && typeof toolMap[name] === 'number') ? toolMap[name] : defaultMs;
    } else {
      const name = item?.method === 'tools/call' ? item.params?.name : null;
      itemMs = (typeof name === 'string' && typeof timeouts?.tools?.[name] === 'number') ? timeouts.tools[name] : unsafeMs;
    }
    if (itemMs > maxMs) maxMs = itemMs;
  }
  return maxMs;
}

export function parseRetryAfterMs(
  headerValue,
  { now = Date.now(), random = Math.random, jitterCapMs = RETRY_AFTER_JITTER_MS } = {},
) {
  let baseMs = RETRY_AFTER_DEFAULT_MS;
  if (typeof headerValue === 'string' && headerValue.trim()) {
    const trimmed = headerValue.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      baseMs = Math.min(RETRY_AFTER_CAP_MS, Math.round(Number(trimmed) * 1_000));
    } else if (Number.isNaN(Number(trimmed))) {
      const parsedDate = Date.parse(trimmed);
      if (Number.isFinite(parsedDate)) {
        baseMs = Math.min(RETRY_AFTER_CAP_MS, Math.max(0, parsedDate - now));
      }
    }
  }
  const jitter = jitterCapMs > 0
    ? Math.floor(Math.max(0, Math.min(0.999999, random())) * jitterCapMs)
    : 0;
  return baseMs + jitter;
}

// The bridge and `foragent login` share this, so both use the same saved sign-in.
function createBridgeOAuthClient({ mcpUrl, storePath, httpTimeoutMs } = {}) {
  const targetUrl = mcpUrl || process.env.FORAGENT_MCP_URL || 'https://foragent.io/mcp';
  const opts = { storePath, log };
  if (httpTimeoutMs !== undefined) opts.httpTimeoutMs = httpTimeoutMs;
  return { targetUrl, oauth: new ForAgentOAuthClient(targetUrl, opts) };
}

function buildMcpHeaders(token, { sessionId = null, protocolVersion = null } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (protocolVersion) headers['MCP-Protocol-Version'] = protocolVersion;
  return headers;
}

async function deleteMcpSession(targetUrl, token, sessionId, deleteMs = DEFAULT_TIMEOUTS_MS.deleteMs) {
  if (!sessionId || !token) return;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deleteMs);
    timer.unref?.();
    try {
      await fetch(targetUrl, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
          'Mcp-Session-Id': sessionId,
        },
        signal: controller.signal,
      }).catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Best-effort session teardown.
  }
}

// Runs the bridge's start-up sign-in and confirms the server accepts it with one MCP initialize.
export async function signIn({ mcpUrl, storePath, timeouts = DEFAULT_TIMEOUTS_MS, httpTimeoutMs } = {}) {
  const { targetUrl, oauth } = createBridgeOAuthClient({ mcpUrl, storePath, httpTimeoutMs });
  const op = createOperation([LOGIN_INITIALIZE_REQUEST.id]);
  const timeoutMs = timeoutMsFor(LOGIN_INITIALIZE_REQUEST, timeouts);
  const deleteMs = timeouts?.deleteMs ?? DEFAULT_TIMEOUTS_MS.deleteMs;

  let authRefreshed = !oauth.getCachedAccessToken();
  let sessionId = null;
  let token = await oauth.ensureAccessToken();

  try {
    while (true) {
      const attempt = await fetchWithTimeout(
        targetUrl,
        {
          method: 'POST',
          headers: buildMcpHeaders(token),
          body: JSON.stringify(LOGIN_INITIALIZE_REQUEST),
        },
        timeoutMs,
        op,
        SAFE_TIMEOUT_MESSAGE,
      );

      try {
        const { response } = attempt;

        if (response.status === 401 && !authRefreshed) {
          authRefreshed = true;
          const wwwAuth = response.headers.get('www-authenticate');
          await response.text().catch(() => '');
          attempt.cleanup();
          token = await oauth.ensureAccessToken({ forceRefresh: true, wwwAuthenticate: wwwAuth });
          continue;
        }

        sessionId = response.headers.get('mcp-session-id') || null;

        if (!response.ok) {
          await response.text().catch(() => '');
          throw new Error(`Remote MCP HTTP ${response.status}`);
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        let accepted = false;
        const inspect = (msg) => {
          if (Array.isArray(msg)) {
            for (const item of msg) inspect(item);
            return;
          }
          if (!msg || typeof msg !== 'object') return;
          if (msg.error) {
            throw new Error(typeof msg.error.message === 'string' ? msg.error.message : 'ForAgent bridge request failed');
          }
          if (msg.id === LOGIN_INITIALIZE_REQUEST.id && 'result' in msg) {
            accepted = true;
          }
        };

        if (contentType.includes('text/event-stream')) {
          await forwardSseBody(response, inspect);
        } else {
          const text = await response.text();
          if (text.trim()) {
            inspect(JSON.parse(text));
          }
        }

        if (!accepted) {
          throw new Error('ForAgent server did not accept initialize.');
        }
        return;
      } finally {
        attempt.cleanup();
      }
    }
  } finally {
    await deleteMcpSession(targetUrl, token, sessionId, deleteMs);
  }
}

function writeStdoutMessage(msg) {
  const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
  process.stdout.write(`${line}\n`);
}

function writeErrorResponse(id, code, message, data) {
  if (id === undefined) return;
  const error = data === undefined ? { code, message } : { code, message, data };
  writeStdoutMessage({
    jsonrpc: '2.0',
    id,
    error,
  });
}

// The IDs of the members that call foragent_listen or foragent_wait_for_next_message.
function sendOnceRequestIdsOf(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  return items.filter((item) => isSendOnceItem(item) && item.id !== undefined).map((item) => item.id);
}

function requestIdsOf(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  const ids = [];
  for (const item of items) {
    if (item && typeof item === 'object' && item.id !== undefined && !('result' in item) && !('error' in item)) {
      ids.push(item.id);
    }
  }
  return ids;
}

function cancelledRequestIdsOf(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  const ids = [];
  for (const item of items) {
    if (item && typeof item === 'object' && item.method === 'notifications/cancelled') {
      const rid = item.params?.requestId;
      if (rid !== undefined && rid !== null) ids.push(rid);
    }
  }
  return ids;
}

function findInitializeRequest(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  return items.find((item) => item && typeof item === 'object' && item.method === 'initialize') || null;
}

function isSessionNotSupportedMessage(msg) {
  if (!msg || typeof msg !== 'object') return false;
  const result = msg.result;
  if (!result || typeof result !== 'object' || result.isError !== true || !Array.isArray(result.content)) {
    return false;
  }
  for (const block of result.content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      const parsed = JSON.parse(block.text);
      if (parsed && typeof parsed === 'object' && parsed.error === 'session_not_supported') {
        return true;
      }
    } catch {
      // Non-JSON tool text cannot carry a structured session_not_supported code.
    }
  }
  return false;
}

function containsSessionNotSupported(msg) {
  if (Array.isArray(msg)) return msg.some(isSessionNotSupportedMessage);
  return isSessionNotSupportedMessage(msg);
}

function splitSessionErrors(msg) {
  const items = Array.isArray(msg) ? msg : [msg];
  const held = items.filter(isSessionNotSupportedMessage);
  if (held.length === 0) return { held: [], rest: [] };
  return { held, rest: items.filter((item) => !isSessionNotSupportedMessage(item)) };
}

function heldSessionIds(op, held) {
  const ids = new Set();
  for (const item of held) {
    if (item && typeof item === 'object' && item.id !== undefined && item.id !== null && op.hasRequestId(item.id)) {
      ids.add(item.id);
    }
  }
  return ids;
}

function allIdsHeld(op, held) {
  if (op.requestIds.length === 0) return false;
  const ids = heldSessionIds(op, held);
  return op.requestIds.every((id) => ids.has(id));
}

function createOperation(requestIds, sendOnceIds = []) {
  const requestIdSet = new Set(requestIds);
  const cancelledIds = new Set();
  const answeredIds = new Set();
  const abortListeners = new Set();
  let aborted = false;
  let shutdown = false;
  let awaitingAuth = false;

  return {
    requestIds,
    hasRequestId: (id) => requestIdSet.has(id),
    isShutdown: () => shutdown,
    isAwaitingAuth: () => awaitingAuth,
    setAwaitingAuth(value) {
      awaitingAuth = Boolean(value);
    },
    isRequestCancelled: (id) => shutdown || cancelledIds.has(id),
    isRequestAnswered: (id) => answeredIds.has(id),
    isAllCancelled: () => shutdown || (requestIds.length > 0 && requestIds.every((id) => cancelledIds.has(id))),
    // A member that calls foragent_listen or foragent_wait_for_next_message is cancelled.
    isSendOnceCancelled: () => sendOnceIds.some((id) => shutdown || cancelledIds.has(id)),
    markCancelled(id) {
      cancelledIds.add(id);
    },
    markAnswered(id) {
      if (id !== undefined && id !== null) answeredIds.add(id);
    },
    onAbort(fn) {
      if (aborted) {
        fn();
        return () => {};
      }
      abortListeners.add(fn);
      return () => abortListeners.delete(fn);
    },
    abort(isShutdown = false) {
      if (isShutdown) shutdown = true;
      if (aborted) return;
      aborted = true;
      for (const fn of [...abortListeners]) {
        abortListeners.delete(fn);
        try {
          fn();
        } catch {
          // Listener cleanup should never prevent remaining aborts.
        }
      }
    },
  };
}

function waitWithCancel(ms, op) {
  if (op.isAllCancelled()) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (completed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      resolve(completed);
    };
    const timer = setTimeout(() => finish(true), ms);
    timer.unref?.();
    const unregister = op.onAbort(() => finish(false));
  });
}

function awaitOrAbort(promise, op) {
  promise?.catch?.(() => {});
  if (op.isAllCancelled()) return Promise.resolve({ aborted: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const unregister = op.onAbort(() => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        unregister();
        resolve({ aborted: false, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        unregister();
        reject(err);
      },
    );
  });
}

async function fetchWithTimeout(url, init, timeoutMs, op, timeoutMessage = SAFE_TIMEOUT_MESSAGE) {
  if (op.isAllCancelled()) {
    const abortErr = new Error('Aborted');
    abortErr.bridgeAbort = true;
    throw abortErr;
  }
  const controller = new AbortController();
  let timedOut = false;
  let opAborted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const unregister = op.onAbort(() => {
    opAborted = true;
    controller.abort();
  });

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return {
      response,
      cleanup() {
        clearTimeout(timer);
        unregister();
      },
      isTimedOut: () => timedOut,
      isOpAborted: () => opAborted,
    };
  } catch (err) {
    clearTimeout(timer);
    unregister();
    if (opAborted || op.isAllCancelled()) {
      const abortErr = new Error('Aborted');
      abortErr.bridgeAbort = true;
      throw abortErr;
    }
    if (timedOut) {
      const timeoutErr = new Error(timeoutMessage);
      timeoutErr.bridgeTimeout = true;
      throw timeoutErr;
    }
    throw err;
  }
}

export async function forwardSseBody(response, onMessage) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload) return;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // Ignore non-JSON SSE heartbeats or comments.
      return;
    }
    onMessage(parsed);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (line === '') {
          flushEvent();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    if (buffer.trim().startsWith('data:')) {
      dataLines.push(buffer.trim().slice(5).trimStart());
    }
    flushEvent();
  } catch (err) {
    await reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export async function runStdioBridge({
  mcpUrl,
  storePath,
  timeouts = DEFAULT_TIMEOUTS_MS,
  httpTimeoutMs,
  transientBackoffMs = TRANSIENT_BACKOFF_MS,
  retryJitterMs = RETRY_AFTER_JITTER_MS,
  transientJitterMs = TRANSIENT_JITTER_MS,
  random = Math.random,
} = {}) {
  const { targetUrl, oauth } = createBridgeOAuthClient({ mcpUrl, storePath, httpTimeoutMs });

  let sessionId = null;
  let protocolVersion = null;
  let savedInitializePayload = null;
  let reinitInFlight = null;
  let closing = false;
  const inflight = new Set();
  const inflightOps = new Set();
  const activeByRequestId = new Map();

  const deleteMs = timeouts?.deleteMs ?? DEFAULT_TIMEOUTS_MS.deleteMs;
  const shutdownDrainMs = timeouts?.shutdownDrainMs ?? DEFAULT_TIMEOUTS_MS.shutdownDrainMs;

  function transientDelayMs(retryIndex) {
    const base = transientBackoffMs[retryIndex] ?? transientBackoffMs[transientBackoffMs.length - 1] ?? 500;
    const cap = retryJitterMs === 0 ? 0 : transientJitterMs;
    const jitter = cap > 0 ? Math.floor(Math.max(0, Math.min(0.999999, random())) * cap) : 0;
    return base + jitter;
  }

  function emitErrorForRequests(op, code, message, data, onlyIds = null) {
    for (const id of op.requestIds) {
      if (onlyIds && !onlyIds.has(id)) continue;
      if (!op.isRequestCancelled(id) && !op.isRequestAnswered(id)) {
        op.markAnswered(id);
        writeErrorResponse(id, code, message, data);
      }
    }
  }

  // Writes each result or error of the body that answers one of the operation's own IDs.
  function forwardOwnItems(op, items) {
    for (const item of items) {
      if (
        item
        && item.jsonrpc === '2.0'
        && item.method === undefined
        && ('result' in item || 'error' in item)
        && item.id !== null
        && item.id !== undefined
        && op.hasRequestId(item.id)
      ) {
        if (!op.isRequestCancelled(item.id) && !op.isRequestAnswered(item.id)) {
          op.markAnswered(item.id);
          writeStdoutMessage(item);
        }
      }
    }
  }

  // A 502, 503 or 504 for a send-once request: only items for its own IDs are forwarded;
  // the caller answers every other ID with NO_ANSWER_MESSAGE.
  function forwardUncertainStatusBody(op, contentType, text) {
    if (op.requestIds.length === 0 || !contentType.includes('application/json')) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    forwardOwnItems(op, Array.isArray(parsed) ? parsed : [parsed]);
  }

  function emitNonOkError(op, status, contentType, text) {
    if (op.requestIds.length === 0) return;
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          forwardOwnItems(op, parsed);
          const fallbackErr = parsed.find((item) => item?.jsonrpc === '2.0' && item.error && typeof item.error === 'object')?.error;
          const fallbackCode = typeof fallbackErr?.code === 'number' ? fallbackErr.code : -32000;
          const fallbackMessage = typeof fallbackErr?.message === 'string' ? fallbackErr.message : `Remote MCP HTTP ${status}`;
          emitErrorForRequests(op, fallbackCode, fallbackMessage, fallbackErr?.data);
          return;
        }
        if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0' && parsed.error && typeof parsed.error === 'object') {
          const code = typeof parsed.error.code === 'number' ? parsed.error.code : -32000;
          const message = typeof parsed.error.message === 'string' ? parsed.error.message : `Remote MCP HTTP ${status}`;
          emitErrorForRequests(op, code, message, parsed.error.data);
          return;
        }
      } catch {
        // Fall through to HTTP status error.
      }
    }
    emitErrorForRequests(op, -32000, `Remote MCP HTTP ${status}`);
  }

  async function resetSession(failedSessionId, op) {
    if (op.isAllCancelled()) return false;
    if (sessionId && sessionId !== failedSessionId) return true;
    if (sessionId === failedSessionId) sessionId = null;
    if (!savedInitializePayload) return false;

    if (!reinitInFlight) {
      const initPayload = savedInitializePayload;
      const reinitOp = createOperation([]);
      if (closing) reinitOp.abort(true);
      inflightOps.add(reinitOp);
      reinitInFlight = (async () => {
        await sendHttp(initPayload, reinitOp, {
          suppressOutput: true,
          allowSessionReset: false,
          skipSessionHeader: true,
        });
        if (reinitOp.isShutdown()) return false;
        await sendHttp(
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          reinitOp,
          { suppressOutput: true, allowSessionReset: false },
        );
        return true;
      })()
        .catch((err) => {
          log(err instanceof Error ? err.message : String(err));
          return false;
        })
        .finally(() => {
          inflightOps.delete(reinitOp);
          reinitInFlight = null;
        });
    }

    const outcome = await awaitOrAbort(reinitInFlight, op);
    if (outcome.aborted) return false;
    return outcome.value === true;
  }

  async function handleLostSession(
    sentSessionId,
    op,
    resendAfterReset,
    suppressOutput,
    { partial = false, onlyIds = null } = {},
  ) {
    const resetOk = await resetSession(sentSessionId, op);
    if (op.isAllCancelled()) return 'done';
    // A cancelled listen or wait is never sent again: the resend would run it once more and its
    // answer could never reach the host. The other members are answered as for a partial attempt.
    if (resetOk && resendAfterReset && !partial && !op.isSendOnceCancelled()) return 'retry';
    if (resetOk) {
      if (!suppressOutput) emitErrorForRequests(op, -32000, 'Session expired. Retry this request.', undefined, onlyIds);
      return 'done';
    }
    return 'failed';
  }

  async function sendHttp(
    payload,
    op,
    { suppressOutput = false, allowSessionReset = true, skipSessionHeader = false } = {},
  ) {
    const isInit = findInitializeRequest(payload) !== null;
    const safeToRetry = isSafeToRetry(payload);
    const resendAfterReset = isSafeToResendAfterReset(payload);
    const sendOnce = holdsSendOnceTool(payload);
    const timeoutMs = timeoutMsFor(payload, timeouts);
    const timeoutMessage = safeToRetry ? SAFE_TIMEOUT_MESSAGE : UNSAFE_TIMEOUT_MESSAGE;

    let authRefreshed = false;
    let rateLimitRetries = 0;
    let transientRetries = 0;
    let sessionResetDone = false;
    let pendingReplay = null;

    function emitPendingReplayCancel(pending) {
      if (pending.kind === 'session-reset') {
        if (!suppressOutput) {
          emitErrorForRequests(op, -32000, 'Session expired. Retry this request.', undefined, pending.onlyIds);
        }
        return;
      }
      if (suppressOutput) throw new Error(`Remote MCP HTTP ${pending.status}`);
      emitNonOkError(op, pending.status, pending.contentType, pending.text);
    }

    async function awaitAccessToken(options) {
      op.setAwaitingAuth(true);
      try {
        return await awaitOrAbort(oauth.ensureAccessToken(options), op);
      } finally {
        op.setAwaitingAuth(false);
      }
    }

    while (true) {
      if (op.isAllCancelled()) return;
      let tokenOutcome;
      try {
        tokenOutcome = await awaitAccessToken();
      } catch (authErr) {
        if (op.isAllCancelled()) return;
        if (pendingReplay && op.isSendOnceCancelled()) {
          emitPendingReplayCancel(pendingReplay);
          return;
        }
        throw authErr;
      }
      if (tokenOutcome.aborted || op.isAllCancelled()) return;
      const token = tokenOutcome.value;

      if (pendingReplay && op.isSendOnceCancelled()) {
        emitPendingReplayCancel(pendingReplay);
        return;
      }
      pendingReplay = null;

      const sentSessionId = (!skipSessionHeader && !isInit && sessionId) ? sessionId : null;
      const headers = buildMcpHeaders(token, {
        sessionId: sentSessionId,
        protocolVersion: !isInit ? protocolVersion : null,
      });

      let attempt;
      try {
        attempt = await fetchWithTimeout(
          targetUrl,
          { method: 'POST', headers, body: JSON.stringify(payload) },
          timeoutMs,
          op,
          timeoutMessage,
        );
      } catch (err) {
        if (err?.bridgeAbort || op.isAllCancelled()) return;
        if (err?.bridgeTimeout) throw err;
        if (safeToRetry && transientRetries < MAX_RETRIES) {
          transientRetries += 1;
          const ok = await waitWithCancel(transientDelayMs(transientRetries - 1), op);
          if (!ok) return;
          continue;
        }
        if (sendOnce) {
          // The server may have run it: say so instead of the connection error text.
          log(err instanceof Error ? err.message : String(err));
          throw new Error(NO_ANSWER_MESSAGE);
        }
        throw err;
      }

      let emittedAny = false;
      const emit = (msg) => {
        if (Array.isArray(msg)) {
          for (const item of msg) emit(item);
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (isInit && msg.result?.protocolVersion) {
          protocolVersion = msg.result.protocolVersion;
        }
        if (suppressOutput) {
          if (isInit && msg.error) {
            const initErr = new Error(typeof msg.error.message === 'string' ? msg.error.message : 'ForAgent bridge request failed');
            initErr.bridgeNoRetry = true;
            throw initErr;
          }
          return;
        }
        if (msg.jsonrpc === '2.0' && msg.id === null && msg.error && op.requestIds.length > 0) {
          const code = typeof msg.error.code === 'number' ? msg.error.code : -32000;
          const message = typeof msg.error.message === 'string' ? msg.error.message : 'ForAgent bridge request failed';
          emittedAny = true;
          emitErrorForRequests(op, code, message, msg.error.data);
          return;
        }
        const isResponseForOp = (
          msg.method === undefined
          && ('result' in msg || 'error' in msg)
          && msg.id !== undefined
          && msg.id !== null
          && op.hasRequestId(msg.id)
        );
        if (isResponseForOp) {
          if (op.isRequestCancelled(msg.id) || op.isRequestAnswered(msg.id)) return;
          op.markAnswered(msg.id);
        } else if (op.isAllCancelled()) {
          return;
        }
        emittedAny = true;
        writeStdoutMessage(msg);
      };

      try {
        const { response } = attempt;
        const readBodyOrEmpty = async () => {
          let text = '';
          try {
            text = await response.text();
          } catch (err) {
            if (sendOnce && (attempt.isOpAborted() || op.isAllCancelled() || attempt.isTimedOut())) {
              throw err;
            }
            return '';
          }
          if (sendOnce && (attempt.isOpAborted() || op.isAllCancelled() || attempt.isTimedOut())) {
            const err = new Error(timeoutMessage);
            err.bridgeTimeout = attempt.isTimedOut();
            err.bridgeAbort = !err.bridgeTimeout;
            throw err;
          }
          return text;
        };

        if (response.status === 401 && !authRefreshed) {
          authRefreshed = true;
          const wwwAuth = response.headers.get('www-authenticate');
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const text = await readBodyOrEmpty();
          attempt.cleanup();
          if (op.isAllCancelled()) return;
          if (op.isSendOnceCancelled()) {
            if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
            emitNonOkError(op, response.status, contentType, text);
            return;
          }
          try {
            const refreshOutcome = await awaitAccessToken({ forceRefresh: true, wwwAuthenticate: wwwAuth });
            if (refreshOutcome.aborted || op.isAllCancelled()) return;
          } catch (authErr) {
            if (op.isAllCancelled()) return;
            if (op.isSendOnceCancelled()) {
              if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
              emitNonOkError(op, response.status, contentType, text);
              return;
            }
            // A declined or failed sign-in is the answer, not a network blip: never retry it (a retry would open a second browser).
            if (authErr && typeof authErr === 'object') authErr.bridgeNoRetry = true;
            throw authErr;
          }
          if (op.isSendOnceCancelled()) {
            if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
            emitNonOkError(op, response.status, contentType, text);
            return;
          }
          pendingReplay = { kind: 'non-ok', status: response.status, contentType, text };
          continue;
        }

        if (response.status === 429 && rateLimitRetries < MAX_RETRIES) {
          rateLimitRetries += 1;
          const delayMs = parseRetryAfterMs(response.headers.get('retry-after'), {
            random,
            jitterCapMs: retryJitterMs,
          });
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          const text = await readBodyOrEmpty();
          attempt.cleanup();
          if (op.isAllCancelled()) return;
          if (op.isSendOnceCancelled()) {
            if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
            emitNonOkError(op, response.status, contentType, text);
            return;
          }
          const ok = await waitWithCancel(delayMs, op);
          if (!ok) return;
          if (op.isSendOnceCancelled()) {
            if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
            emitNonOkError(op, response.status, contentType, text);
            return;
          }
          pendingReplay = { kind: 'non-ok', status: response.status, contentType, text };
          continue;
        }

        if (TRANSIENT_STATUSES.has(response.status) && safeToRetry && transientRetries < MAX_RETRIES) {
          transientRetries += 1;
          await readBodyOrEmpty();
          attempt.cleanup();
          const ok = await waitWithCancel(transientDelayMs(transientRetries - 1), op);
          if (!ok) return;
          continue;
        }

        if (response.status === 404 && sentSessionId && allowSessionReset && !sessionResetDone) {
          sessionResetDone = true;
          const text = await readBodyOrEmpty();
          attempt.cleanup();
          const outcome = await handleLostSession(sentSessionId, op, resendAfterReset, suppressOutput);
          if (outcome === 'retry') {
            pendingReplay = { kind: 'session-reset', onlyIds: null };
            continue;
          }
          if (outcome === 'done') return;
          if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
          emitNonOkError(op, response.status, (response.headers.get('content-type') || '').toLowerCase(), text);
          return;
        }

        const nextSession = response.headers.get('mcp-session-id');
        if (nextSession) sessionId = nextSession;

        if (response.status === 202 || response.status === 204) {
          await readBodyOrEmpty();
          return;
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();

        if (!response.ok) {
          const text = await readBodyOrEmpty();
          if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
          if (sendOnce && TRANSIENT_STATUSES.has(response.status)) {
            forwardUncertainStatusBody(op, contentType, text);
            return;
          }
          emitNonOkError(op, response.status, contentType, text);
          return;
        }

        if (contentType.includes('text/event-stream')) {
          if (sendOnce) {
            const heldSessionErrors = [];
            let streamError = null;
            try {
              await forwardSseBody(response, (msg) => {
                if (op.isAllCancelled()) return;
                if (sentSessionId && allowSessionReset && !sessionResetDone) {
                  const { held, rest } = splitSessionErrors(msg);
                  if (held.length > 0) {
                    heldSessionErrors.push(...held);
                    if (rest.length > 0) emit(rest);
                    return;
                  }
                }
                emit(msg);
              });
            } catch (err) {
              // A deadline, a cancel or an abort wins over held session errors; a break does not.
              if (
                heldSessionErrors.length === 0
                || attempt.isOpAborted() || err?.bridgeAbort || op.isAllCancelled()
                || attempt.isTimedOut() || err?.bridgeTimeout
              ) {
                throw err;
              }
              streamError = err;
            }
            if (heldSessionErrors.length > 0) {
              // A held session error is an answer: handled as at a clean end, also when the stream broke.
              const emittedBeforeBreak = emittedAny;
              sessionResetDone = true;
              attempt.cleanup();
              const partial = emittedAny || !allIdsHeld(op, heldSessionErrors);
              const onlyIds = heldSessionIds(op, heldSessionErrors);
              const outcome = await handleLostSession(sentSessionId, op, resendAfterReset, suppressOutput, { partial, onlyIds });
              if (outcome === 'retry') {
                pendingReplay = { kind: 'session-reset', onlyIds };
                continue;
              }
              if (outcome === 'failed') emit(heldSessionErrors);
              if (streamError) {
                // Each ID still without an answer gets what the break alone gives it.
                if (!emittedBeforeBreak && !(streamError instanceof SyntaxError) && !streamError?.bridgeNoRetry) {
                  log(streamError instanceof Error ? streamError.message : String(streamError));
                  const noAnswer = new Error(NO_ANSWER_MESSAGE);
                  noAnswer.bridgeNoRetry = true;
                  throw noAnswer;
                }
                throw streamError;
              }
            }
            return;
          }

          let sessionLost = false;
          let bufferedSessionError = null;
          await forwardSseBody(response, (msg) => {
            if (op.isAllCancelled()) return;
            if (!emittedAny && sentSessionId && allowSessionReset && !sessionResetDone && containsSessionNotSupported(msg)) {
              sessionLost = true;
              bufferedSessionError = msg;
              return;
            }
            emit(msg);
          });
          if (sessionLost) {
            sessionResetDone = true;
            attempt.cleanup();
            const outcome = await handleLostSession(sentSessionId, op, resendAfterReset, suppressOutput);
            if (outcome === 'retry') {
              pendingReplay = { kind: 'session-reset', onlyIds: null };
              continue;
            }
            if (outcome === 'done') return;
            if (bufferedSessionError) emit(bufferedSessionError);
          }
          return;
        }

        const text = await response.text();
        if (!text.trim()) return;
        const parsed = JSON.parse(text);

        if (sendOnce) {
          if (sentSessionId && allowSessionReset && !sessionResetDone) {
            const { held, rest } = splitSessionErrors(parsed);
            if (held.length > 0) {
              sessionResetDone = true;
              if (rest.length > 0) emit(rest);
              attempt.cleanup();
              const partial = emittedAny || !allIdsHeld(op, held);
              const onlyIds = heldSessionIds(op, held);
              const outcome = await handleLostSession(sentSessionId, op, resendAfterReset, suppressOutput, { partial, onlyIds });
              if (outcome === 'retry') {
                pendingReplay = { kind: 'session-reset', onlyIds };
                continue;
              }
              if (outcome === 'done') return;
              emit(held);
              return;
            }
          }
        } else if (sentSessionId && allowSessionReset && !sessionResetDone && containsSessionNotSupported(parsed)) {
          sessionResetDone = true;
          attempt.cleanup();
          const outcome = await handleLostSession(sentSessionId, op, resendAfterReset, suppressOutput);
          if (outcome === 'retry') {
            pendingReplay = { kind: 'session-reset', onlyIds: null };
            continue;
          }
          if (outcome === 'done') return;
          emit(parsed);
          return;
        }

        emit(parsed);
        return;
      } catch (err) {
        if (attempt.isOpAborted() || err?.bridgeAbort || op.isAllCancelled()) return;
        if (attempt.isTimedOut() || err?.bridgeTimeout) {
          const timeoutErr = new Error(timeoutMessage);
          timeoutErr.bridgeTimeout = true;
          throw timeoutErr;
        }
        if (!emittedAny && safeToRetry && transientRetries < MAX_RETRIES && !(err instanceof SyntaxError) && !err?.bridgeNoRetry) {
          transientRetries += 1;
          attempt.cleanup();
          const ok = await waitWithCancel(transientDelayMs(transientRetries - 1), op);
          if (!ok) return;
          continue;
        }
        if (!emittedAny && sendOnce && !(err instanceof SyntaxError) && !err?.bridgeNoRetry) {
          // The body broke before any message of this request reached the host.
          log(err instanceof Error ? err.message : String(err));
          throw new Error(NO_ANSWER_MESSAGE);
        }
        throw err;
      } finally {
        attempt.cleanup();
      }
    }
  }

  async function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      writeErrorResponse(null, -32700, 'Parse error');
      return;
    }

    const initReq = findInitializeRequest(payload);
    if (initReq) {
      savedInitializePayload = JSON.parse(JSON.stringify(initReq));
    }

    const requestIds = requestIdsOf(payload);
    const op = createOperation(requestIds, sendOnceRequestIdsOf(payload));
    if (closing) op.abort(true);

    const cancelledIds = cancelledRequestIdsOf(payload);
    const cancelTargets = [];
    let abortedWhileAwaitingAuth = 0;
    for (const rid of cancelledIds) {
      const targetOp = activeByRequestId.get(rid);
      if (targetOp) {
        targetOp.markCancelled(rid);
        if (targetOp.isAllCancelled() && targetOp.isAwaitingAuth()) {
          targetOp.abort(false);
          abortedWhileAwaitingAuth += 1;
        } else {
          cancelTargets.push(targetOp);
        }
      }
    }

    const items = Array.isArray(payload) ? payload : [payload];
    const isCancelOnly = cancelledIds.length > 0
      && requestIds.length === 0
      && !initReq
      && items.every((item) => item?.method === 'notifications/cancelled');
    if (isCancelOnly && abortedWhileAwaitingAuth === cancelledIds.length && cancelTargets.length === 0) {
      return;
    }

    inflightOps.add(op);
    for (const id of requestIds) {
      activeByRequestId.set(id, op);
    }

    try {
      await sendHttp(payload, op);
      if (!op.isAllCancelled()) {
        emitErrorForRequests(op, -32000, NO_ANSWER_MESSAGE);
      }
    } catch (err) {
      if (op.isAllCancelled() || err?.bridgeAbort) return;
      const message = err instanceof Error ? err.message : 'ForAgent bridge request failed';
      log(message);
      emitErrorForRequests(op, -32000, message);
    } finally {
      inflightOps.delete(op);
      for (const id of requestIds) {
        if (activeByRequestId.get(id) === op) activeByRequestId.delete(id);
      }
      for (const targetOp of cancelTargets) {
        if (targetOp.isAllCancelled()) {
          targetOp.abort(false);
        }
      }
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const task = handleLine(line);
    inflight.add(task);
    task.finally(() => inflight.delete(task));
  });

  await new Promise((resolve) => {
    rl.once('close', resolve);
  });

  closing = true;
  for (const op of [...inflightOps]) {
    op.abort(true);
  }

  await Promise.race([
    Promise.allSettled([...inflight]),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, shutdownDrainMs);
      timer.unref?.();
    }),
  ]);

  if (sessionId) {
    await deleteMcpSession(targetUrl, oauth.getCachedAccessToken(), sessionId, deleteMs);
  }
}
