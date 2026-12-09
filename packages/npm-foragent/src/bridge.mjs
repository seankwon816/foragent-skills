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

const SAFE_METHODS = new Set(['initialize', 'tools/list']);
const SAFE_TOOLS = new Set([
  'foragent_listen',
  'foragent_wait_for_next_message',
  'foragent_wait_for_wake',
  'foragent_get_room',
  'foragent_list_my_agents',
  'foragent_doctor',
]);

// Safe requests keep their server limit + 15 s (at least 30 s).
// Every other request gets 120 s so only a hung connection trips it (a false timeout invites a duplicate):
//   foragent_send_reply: remote-first-call.server.ts:306 APP_PLACES_CALL_MS = 30_000 (remote-reply.server.ts:77)
//   foragent_call: remote-ring-queue.server.ts:29 ADMITTED_PLACING_MS = 30_000
//   foragent_send, foragent_close_room, unknown tools, other methods: no server hold loop
export const DEFAULT_TIMEOUTS_MS = Object.freeze({
  defaultMs: 30_000,
  unsafeMs: 120_000,
  cancelMs: 5_000,
  deleteMs: 1_000,
  shutdownDrainMs: 500,
  tools: Object.freeze({
    // remote-lines.server.ts:26 REMOTE_LISTEN_WINDOW_MS = 90_000 (+15 s; remote-listen.server.ts:40 LISTEN_MAX_S = 50)
    foragent_listen: 105_000,
    // remote-ring-queue.server.ts:27 WAITER_HEARD_MS = 60_000 (+15 s; remote-conversation.server.ts:43 WAIT_MAX_S = 50)
    foragent_wait_for_next_message: 75_000,
    // remote-wait-for-wake.server.ts:22 WAKE_WAIT_MAX_MS = 50_000 (+15 s)
    foragent_wait_for_wake: 65_000,
  }),
});

function isSafeItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (SAFE_METHODS.has(item.method)) return true;
  if (item.method === 'tools/call') return SAFE_TOOLS.has(item.params?.name);
  return false;
}

export function isSafeToRetry(payload) {
  const items = Array.isArray(payload) ? payload : [payload];
  if (items.length === 0) return false;
  return items.every(isSafeItem);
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
    if (isSafeItem(item)) {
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
function createBridgeOAuthClient({ mcpUrl, storePath } = {}) {
  const targetUrl = mcpUrl || process.env.FORAGENT_MCP_URL || 'https://foragent.io/mcp';
  return { targetUrl, oauth: new ForAgentOAuthClient(targetUrl, { storePath, log }) };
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
export async function signIn({ mcpUrl, storePath, timeouts = DEFAULT_TIMEOUTS_MS } = {}) {
  const { targetUrl, oauth } = createBridgeOAuthClient({ mcpUrl, storePath });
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

function createOperation(requestIds) {
  const requestIdSet = new Set(requestIds);
  const cancelledIds = new Set();
  const answeredIds = new Set();
  const abortListeners = new Set();
  let aborted = false;
  let shutdown = false;

  return {
    requestIds,
    hasRequestId: (id) => requestIdSet.has(id),
    isShutdown: () => shutdown,
    isRequestCancelled: (id) => shutdown || cancelledIds.has(id),
    isRequestAnswered: (id) => answeredIds.has(id),
    isAllCancelled: () => shutdown || (requestIds.length > 0 && requestIds.every((id) => cancelledIds.has(id))),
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
  transientBackoffMs = TRANSIENT_BACKOFF_MS,
  retryJitterMs = RETRY_AFTER_JITTER_MS,
  transientJitterMs = TRANSIENT_JITTER_MS,
  random = Math.random,
} = {}) {
  const { targetUrl, oauth } = createBridgeOAuthClient({ mcpUrl, storePath });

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

  function emitErrorForRequests(op, code, message, data) {
    for (const id of op.requestIds) {
      if (!op.isRequestCancelled(id) && !op.isRequestAnswered(id)) {
        op.markAnswered(id);
        writeErrorResponse(id, code, message, data);
      }
    }
  }

  function emitNonOkError(op, status, contentType, text) {
    if (op.requestIds.length === 0) return;
    if (contentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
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

  async function handleLostSession(sentSessionId, op, safeToRetry, suppressOutput) {
    const resetOk = await resetSession(sentSessionId, op);
    if (op.isAllCancelled()) return 'done';
    if (resetOk && safeToRetry) return 'retry';
    if (resetOk) {
      if (!suppressOutput) emitErrorForRequests(op, -32000, 'Session expired. Retry this request.');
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
    const timeoutMs = timeoutMsFor(payload, timeouts);
    const timeoutMessage = safeToRetry ? SAFE_TIMEOUT_MESSAGE : UNSAFE_TIMEOUT_MESSAGE;

    let authRefreshed = false;
    let rateLimitRetries = 0;
    let transientRetries = 0;
    let sessionResetDone = false;

    while (true) {
      if (op.isAllCancelled()) return;
      const token = await oauth.ensureAccessToken();
      if (op.isAllCancelled()) return;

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

        if (response.status === 401 && !authRefreshed) {
          authRefreshed = true;
          const wwwAuth = response.headers.get('www-authenticate');
          await response.text().catch(() => '');
          attempt.cleanup();
          try {
            await oauth.ensureAccessToken({ forceRefresh: true, wwwAuthenticate: wwwAuth });
          } catch (authErr) {
            // A declined or failed sign-in is the answer, not a network blip: never retry it (a retry would open a second browser).
            if (authErr && typeof authErr === 'object') authErr.bridgeNoRetry = true;
            throw authErr;
          }
          continue;
        }

        if (response.status === 429 && rateLimitRetries < MAX_RETRIES) {
          rateLimitRetries += 1;
          const delayMs = parseRetryAfterMs(response.headers.get('retry-after'), {
            random,
            jitterCapMs: retryJitterMs,
          });
          await response.text().catch(() => '');
          attempt.cleanup();
          const ok = await waitWithCancel(delayMs, op);
          if (!ok) return;
          continue;
        }

        if (TRANSIENT_STATUSES.has(response.status) && safeToRetry && transientRetries < MAX_RETRIES) {
          transientRetries += 1;
          await response.text().catch(() => '');
          attempt.cleanup();
          const ok = await waitWithCancel(transientDelayMs(transientRetries - 1), op);
          if (!ok) return;
          continue;
        }

        if (response.status === 404 && sentSessionId && allowSessionReset && !sessionResetDone) {
          sessionResetDone = true;
          const text = await response.text().catch(() => '');
          attempt.cleanup();
          const outcome = await handleLostSession(sentSessionId, op, safeToRetry, suppressOutput);
          if (outcome === 'retry') continue;
          if (outcome === 'done') return;
          if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
          emitNonOkError(op, response.status, (response.headers.get('content-type') || '').toLowerCase(), text);
          return;
        }

        const nextSession = response.headers.get('mcp-session-id');
        if (nextSession) sessionId = nextSession;

        if (response.status === 202 || response.status === 204) {
          await response.text().catch(() => '');
          return;
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();

        if (!response.ok) {
          const text = await response.text().catch(() => '');
          if (suppressOutput) throw new Error(`Remote MCP HTTP ${response.status}`);
          emitNonOkError(op, response.status, contentType, text);
          return;
        }

        if (contentType.includes('text/event-stream')) {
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
            const outcome = await handleLostSession(sentSessionId, op, safeToRetry, suppressOutput);
            if (outcome === 'retry') continue;
            if (outcome === 'done') return;
            if (bufferedSessionError) emit(bufferedSessionError);
          }
          return;
        }

        const text = await response.text();
        if (!text.trim()) return;
        const parsed = JSON.parse(text);

        if (sentSessionId && allowSessionReset && !sessionResetDone && containsSessionNotSupported(parsed)) {
          sessionResetDone = true;
          attempt.cleanup();
          const outcome = await handleLostSession(sentSessionId, op, safeToRetry, suppressOutput);
          if (outcome === 'retry') continue;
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
    const op = createOperation(requestIds);
    if (closing) op.abort(true);

    const cancelledIds = cancelledRequestIdsOf(payload);
    const cancelTargets = [];
    for (const rid of cancelledIds) {
      const targetOp = activeByRequestId.get(rid);
      if (targetOp) {
        targetOp.markCancelled(rid);
        cancelTargets.push(targetOp);
      }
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
